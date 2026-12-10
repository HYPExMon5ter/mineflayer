// Picks the JDK and JVM flags to run a vanilla server version with.
//
// Environment:
//   MC_JAVA_PATH    Java home or binary to use for every version
//   MC_JAVA_<major> Java home or binary to use whenever that major is picked (MC_JAVA_8, MC_JAVA_21, ...)
//   MC_FAST_JVM=0   plain 1 GB heap flags, to benchmark the tuned ones against
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const JAVA_EXE = process.platform === 'win32' ? 'java.exe' : 'java'

// Newest first; the first rule whose `since` is not newer than the server applies.
// `preferred` wins when installed, then the lowest other major from `required` to `max`.
const JAVA_RULES = [
  { since: '26.1', required: 25, preferred: 25, max: Infinity },
  { since: '1.20.5', required: 21, preferred: 21, max: Infinity },
  { since: '1.18', required: 17, preferred: 21, max: 21 },
  { since: '1.17', required: 16, preferred: 21, max: 21 },
  { since: '1.13', required: 8, preferred: 8, max: 17 },
  // Nashorn and the URLClassLoader system class loader are gone from newer JDKs
  { since: '0', required: 8, preferred: 8, max: 8 }
]

function atLeast (mcVersion, minimum) {
  const a = mcVersion.split('.').map(Number)
  const b = minimum.split('.').map(Number)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0)
    if (difference) return difference > 0
  }
  return true
}

function ruleFor (mcVersion) {
  return JAVA_RULES.find(rule => atLeast(mcVersion, rule.since))
}

function requiredJavaMajor (mcVersion) {
  return ruleFor(mcVersion).required
}

// The major in a version or JDK directory name: 25 for jdk-25.0.5+8, 8 for corretto-1.8.0_292.
function parseJavaMajor (name) {
  const match = /(\d+)(?:\.(\d+))?/.exec(name)
  if (!match) return null
  return Number(match[1] === '1' && match[2] ? match[2] : match[1])
}

function javaBinOf (home) {
  return [path.join(home, 'bin', JAVA_EXE), path.join(home, 'Contents', 'Home', 'bin', JAVA_EXE)]
    .find(bin => fs.existsSync(bin))
}

function probeMajor (javaBin) {
  let release
  try {
    release = fs.readFileSync(path.join(path.dirname(javaBin), '..', 'release'), 'utf8')
  } catch {}
  const version = /^JAVA_VERSION="(.+?)"/m.exec(release)?.[1] ??
    /version "(.+?)"/.exec(spawnSync(javaBin, ['-version'], { encoding: 'utf8', windowsHide: true }).stderr)?.[1]
  return version ? parseJavaMajor(version) : null
}

function inspectHome (home) {
  const javaBin = javaBinOf(home)
  if (!javaBin) return null
  // GraalVM directories are named after the GraalVM release, not the Java one
  const name = path.basename(home)
  const major = (/graalvm/i.test(name) ? null : parseJavaMajor(name)) ?? probeMajor(javaBin)
  return major ? { javaBin, major } : null
}

function subdirectories (dir) {
  try {
    return fs.readdirSync(dir).sort().map(name => path.join(dir, name))
  } catch {
    return []
  }
}

function once (compute) {
  let result
  return () => (result ??= compute())
}

const installedJavas = once(() => {
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
  const roots = [path.join(os.homedir(), '.jdks')]
  if (process.platform === 'win32') roots.push(path.join(programFiles, 'Java'), path.join(programFiles, 'Eclipse Adoptium'))
  else roots.push('/usr/lib/jvm', '/Library/Java/JavaVirtualMachines')
  const homes = roots.flatMap(subdirectories)
  if (process.env.JAVA_HOME) homes.unshift(process.env.JAVA_HOME)
  return homes.map(inspectHome).filter(Boolean)
})

// Reading these majors can mean running each java, so they are the last resort.
const pathJavas = once(() => (process.env.PATH || '').split(path.delimiter)
  .filter(Boolean)
  .map(dir => path.join(dir, JAVA_EXE))
  .filter(javaBin => fs.existsSync(javaBin))
  .map(javaBin => ({ javaBin, major: probeMajor(javaBin) }))
  .filter(java => java.major))

function envJava (name) {
  const value = process.env[name]
  if (!value) return null
  const javaBin = fs.statSync(value, { throwIfNoEntry: false })?.isFile() ? value : javaBinOf(value)
  if (!javaBin) throw new Error(`${name} is neither a java binary nor a Java home: ${value}`)
  return javaBin
}

function envJavas () {
  return Object.keys(process.env)
    .map(name => ({ name, major: Number(/^MC_JAVA_(\d+)$/i.exec(name)?.[1]) }))
    .filter(({ name, major }) => major && process.env[name])
    .map(({ name, major }) => ({ javaBin: envJava(name), major }))
}

const forcedJava = once(() => {
  const javaBin = envJava('MC_JAVA_PATH')
  return javaBin ? { javaBin, major: probeMajor(javaBin) } : undefined
})

function pickJava (javas, { required, preferred, max }) {
  const usable = javas.filter(({ major }) => major >= required && major <= max)
  return usable.find(({ major }) => major === preferred) ??
    usable.sort((a, b) => a.major - b.major)[0]
}

// `major` is null when no suitable Java was found and plain `java` has to do.
function resolveJavaForVersion (mcVersion) {
  const rule = ruleFor(mcVersion)
  const { javaBin, major } = forcedJava() ??
    pickJava([...envJavas(), ...installedJavas()], rule) ??
    pickJava(pathJavas(), rule) ??
    { javaBin: 'java', major: null }
  return { javaBin, major }
}

// 1.18 compiles its data fixers on every core while it boots, which fills most of the heap
const isDataFixerHeavy = mcVersion => atLeast(mcVersion, '1.18') && !atLeast(mcVersion, '1.19')

// Heap sizes a flat world with a few bots runs in, and the peak resident memory of a server given
// them. Measured: with less, servers of the same version freeze for up to a second at a time to
// collect garbage, which slows down their boot and fails tests.
function getHeapBudgetMb (mcVersion) {
  if (atLeast(mcVersion, '1.21')) return { xms: 192, xmx: process.env.RUN_EXCLUDED_TESTS ? 640 : 512, estimatedRssMb: 720 }
  if (isDataFixerHeavy(mcVersion)) return { xms: 192, xmx: 768, estimatedRssMb: 1250 }
  if (atLeast(mcVersion, '1.17')) return { xms: 192, xmx: 768, estimatedRssMb: 1050 }
  if (atLeast(mcVersion, '1.13')) return { xms: 128, xmx: 512, estimatedRssMb: 640 }
  return { xms: 96, xmx: 256, estimatedRssMb: 350 }
}

// cdsArchive is an AppCDS archive to start from. With createCds a missing one is written when
// the JVM exits by itself (a `stop` command): killing the process leaves no archive.
function getJvmArgsForVersion (mcVersion, { cdsArchive, createCds } = {}) {
  if (process.env.MC_FAST_JVM === '0') return ['-Xms1024M', '-Xmx1024M']
  const { xms, xmx } = getHeapBudgetMb(mcVersion)
  const args = [`-Xms${xms}M`, `-Xmx${xmx}M`]
  // A single-threaded collector cannot keep up with 1.18's boot, which would take minutes.
  if (!isDataFixerHeavy(mcVersion)) args.push('-XX:+UseSerialGC')
  // Measured: C1 code alone boots newer servers faster, but slows down the older ones
  if (atLeast(mcVersion, '1.20')) args.push('-XX:TieredStopAtLevel=1')
  args.push('-XX:-UsePerfData')
  if (cdsArchive && resolveJavaForVersion(mcVersion).major >= 17) {
    if (fs.existsSync(cdsArchive)) args.push('-Xshare:auto', `-XX:SharedArchiveFile=${cdsArchive}`)
    else if (createCds) args.push(`-XX:ArchiveClassesAtExit=${cdsArchive}`)
  }
  return args
}

module.exports = { requiredJavaMajor, resolveJavaForVersion, getHeapBudgetMb, getJvmArgsForVersion, parseJavaMajor }

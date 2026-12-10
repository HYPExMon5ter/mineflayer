// Runs the internal suites of several versions, one after another, in one process, so that only
// the first pays for loading mocha and mineflayer. Forked by run-versions.js, which sends
//   { type: 'run', version, logPath, durationsFile, mochaArgs }
// and gets back
//   { type: 'done', version, code, passing, pending, failing, durationMs, peakRssMb }
const fs = require('fs')
const Mocha = require('mocha')
const { loadOptions } = require('mocha/lib/cli/options')
const minecraftData = require('minecraft-data')
require('../')

const suiteFile = require.resolve('./internalTest')
const reporter = require.resolve('./common/durationsReporter')

// The mocha command line's handling of its arguments: its option parser returns the dashed
// names, which its yargs layer then turns into the camel case that the Mocha class reads.
function mochaOptions (args) {
  const camelCase = name => name.replace(/-(\w)/g, (_, letter) => letter.toUpperCase())
  return Object.fromEntries(Object.entries(loadOptions(['--reporter', reporter, ...args]))
    .map(([name, value]) => [camelCase(name), value]))
}

// Sends everything printed through the process's streams to the file. Appending, because
// run-versions.js adds what node itself prints (warnings, a crash) to the same file.
function redirectOutput (file) {
  const fd = fs.openSync(file, 'a')
  const write = (chunk, encoding, callback = encoding) => {
    fs.appendFileSync(fd, chunk)
    if (typeof callback === 'function') callback()
    return true
  }
  process.stdout.write = process.stderr.write = write
  return () => {
    delete process.stdout.write
    delete process.stderr.write
    fs.closeSync(fd)
  }
}

async function runSuite ({ version, logPath, durationsFile, mochaArgs }) {
  const begun = Date.now()
  const restoreOutput = redirectOutput(logPath)
  process.env.MC_VERSION = version
  process.env.DURATIONS = durationsFile

  // The suite edits the registry's login packet in place, and several versions share one:
  // give each its own copy, or a version would start with the previous one's edits.
  const data = minecraftData(version)
  data.loginPacket = structuredClone(data.loginPacket)

  let code = 1
  let stats
  try {
    Mocha.unloadFile(suiteFile)
    const mocha = new Mocha(mochaOptions(mochaArgs)).addFile(suiteFile)
    const failures = await new Promise(resolve => { stats = mocha.run(resolve).stats })
    mocha.dispose()
    code = Math.min(failures, 255)
  } catch (err) {
    console.error(err)
  } finally {
    restoreOutput()
  }
  return {
    type: 'done',
    version,
    code,
    passing: stats?.passes,
    pending: stats?.pending,
    failing: stats?.failures,
    durationMs: Date.now() - begun,
    peakRssMb: Math.round(process.resourceUsage().maxRSS / 1024)
  }
}

// mocha's default spec (test/*.js) loads this file too when it is given no files
if (require.main === module) {
  Error.stackTraceLimit = Infinity // as the mocha command line does
  // A bot's timeouts can outlive its suite. Their rejections, which mocha ignores while it runs,
  // must not end the process between two suites either.
  process.on('unhandledRejection', () => {})
  process.on('message', async job => process.send(await runSuite(job)))
  process.on('disconnect', () => process.exit())
}

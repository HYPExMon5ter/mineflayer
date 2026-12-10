// Runs the internal and external (vanilla server) suites of every tested version in parallel,
// newest version first. The internal suites share a pool of long-lived processes
// (internalWorker.js); each external suite is a mocha process of its own, with a vanilla server,
// and starts when there is memory for it.
// The internal suites run first, on their own: their timing tests failed under the CPU load
// of several vanilla servers booting at once.
//
// usage: node test/run-versions.js [options] [version...] [-- mocha options]
//   --suite internal|external  run only that suite (default: both)
//   --jobs N                   most external suites (vanilla servers) at once (default: two per
//                              3 CPUs, up to 14); fewer run while memory is short
//   --workers N                bots that share each server and run its tests at the same time
//                              (default: MC_WORKERS, else 4); 1 with mocha's --grep or --fgrep, or with shards
//   --shards auto|N            split each external version across N isolated servers (default: auto,
//                              up to 4 shards when fewer versions than --jobs are requested and
//                              --workers is 1)
//   --internal-jobs N          internal suites at once (default: one per CPU)
//   --no-pool                  run each internal suite in a process of its own
//   --logs DIR                 where logs, durations and traces go (default test-results)
//   --keep-traces              keep the full packet traces of passing external suites too, whatever
//                              TRACE_MODE is
// Versions default to MC_VERSION, else every tested version.
//
// Each suite writes <logs>/<suite>-<version>.log and durations-<suite>-<version>.json; an
// external suite also writes trace-<version>.jsonl, deleted when all of it passes without a retry
// (full traces run to ~100 MB per version, so by default TRACE_MODE=ring only keeps the latest
// packets). The run writes <logs>/benchmark-summary.json. A failing suite's mocha report is printed
// at the end.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { fork, spawn } = require('child_process')
const { parseArgs } = require('util')
const { testedVersions } = require('../lib/version')
const { getHeapBudgetMb } = require('./common/javaResolver')
const { selectsTests } = require('./common/mochaArgs')

const SUITES = ['internal', 'external']

// Free memory, in MB, that starting external suites leaves to everything else.
const MEMORY_FLOOR_MB = 2048
const freeMemoryMb = () => os.freemem() / 2 ** 20

// Memory, in MB, an external suite takes: its server's and its mocha process's (with 4 bots).
const MOCHA_RSS_MB = 440
function estimateSuiteMb (version) {
  const serverMb = process.env.MC_FAST_JVM === '0' ? 1500 : getHeapBudgetMb(version).estimatedRssMb
  return serverMb + MOCHA_RSS_MB
}

function parseOptions (argv) {
  const cpus = os.availableParallelism()
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      suite: { type: 'string' },
      jobs: { type: 'string', default: String(Math.max(1, Math.min(14, Math.floor(cpus / 1.5)))) },
      workers: { type: 'string', default: process.env.MC_WORKERS || '4' },
      shards: { type: 'string', default: 'auto' },
      // An internal suite mostly waits on timers, so a small pool is slow whatever it saves on
      // startup: on 24 CPUs all versions took 36 s with 8 workers, 21 s with 16 and 18 s with 24.
      'internal-jobs': { type: 'string', default: String(cpus) },
      'no-pool': { type: 'boolean', default: false },
      logs: { type: 'string', default: 'test-results' },
      'keep-traces': { type: 'boolean', default: false }
    }
  })
  if (values.suite && !SUITES.includes(values.suite)) throw new Error(`unknown suite ${values.suite}`)
  const limit = name => {
    const n = Number(values[name])
    if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer`)
    return n
  }
  const shards = values.shards === 'auto' ? 'auto' : limit('shards')
  // parseArgs returns everything after -- as positionals too
  const separator = argv.indexOf('--')
  const mochaArgs = separator === -1 ? [] : argv.slice(separator + 1)
  return {
    suites: values.suite ? [values.suite] : SUITES,
    limits: { internal: limit('internal-jobs'), external: limit('jobs') },
    workers: limit('workers'),
    shards,
    pooled: !values['no-pool'],
    logDir: path.resolve(values.logs),
    keepTraces: values['keep-traces'],
    versionArgs: positionals.slice(0, positionals.length - mochaArgs.length),
    mochaArgs
  }
}

// How many servers the tests of an external version are split across
function externalShardCount ({ shards, workers, limits, mochaArgs }, versionCount) {
  if (shards !== 'auto') return shards
  if (selectsTests(mochaArgs) || workers > 1 || versionCount >= limits.external) return 1
  return Math.max(1, Math.min(4, Math.floor(limits.external / versionCount)))
}

// --keep-traces asks for the full traces, which a TRACE_MODE in the environment must not override
function externalTraceMode ({ keepTraces }) {
  return keepTraces ? 'full' : process.env.TRACE_MODE ?? 'ring'
}

// Processes that each run one internal suite at a time, started as needed and then reused. A
// process that dies fails the suite it was running, and another one takes its place.
function createWorkerPool () {
  const idle = new Set()

  function startWorker () {
    const child = fork(path.join(__dirname, 'internalWorker.js'), { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    const worker = { child, logPath: undefined, finish: undefined }
    // A suite's own output goes straight to its log; this is what node prints, such as a crash.
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', chunk => fs.appendFileSync(worker.logPath, chunk))
    }
    child.on('message', reply => worker.finish(reply))
    child.on('error', err => {
      fs.appendFileSync(worker.logPath, `\n${err.stack}\n`)
      worker.finish({ code: 1 })
    })
    child.on('close', (code, signal) => {
      idle.delete(worker)
      worker.finish({ code: code || signal || 1 })
    })
    return worker
  }

  return {
    async run (job) {
      const [worker = startWorker()] = idle
      idle.delete(worker)
      fs.writeFileSync(job.logPath, '')
      worker.logPath = job.logPath
      const reply = await new Promise(resolve => {
        worker.finish = resolve
        worker.child.send({ type: 'run', ...job })
      })
      if (worker.child.connected) idle.add(worker)
      return reply
    },
    close () {
      for (const { child } of idle) child.disconnect()
    }
  }
}

function runProcess (args, env, logPath) {
  const out = fs.openSync(logPath, 'w')
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', out, out] })
  fs.closeSync(out)
  return new Promise(resolve => {
    child.on('error', err => {
      fs.appendFileSync(logPath, `\n${err.stack}\n`)
      resolve({ code: 1 })
    })
    child.on('exit', (code, signal) => resolve({ code: code ?? signal }))
  })
}

function main () {
  const options = parseOptions(process.argv.slice(2))
  if (options.versionArgs.length) process.env.MC_VERSION = options.versionArgs.join(' ')
  const versions = require('./common/versions').getTestVersions()
  const newestFirst = [...versions].sort((a, b) => testedVersions.indexOf(b) - testedVersions.indexOf(a))
  fs.mkdirSync(options.logDir, { recursive: true })

  const mocha = require.resolve('mocha/bin/mocha.js')
  const started = Date.now()
  const secondsSince = since => (Date.now() - since) / 1000
  const workers = createWorkerPool()
  let maxConcurrent = 0

  async function run (suite, version, shard) {
    const sharded = shard.total > 1
    const suffix = sharded ? `-s${shard.index}` : ''
    const log = path.join(options.logDir, `${suite}-${version}${suffix}.log`)
    const trace = path.join(options.logDir, `trace-${version}${suffix}.jsonl`)
    const durationsFile = path.join(options.logDir, `durations-${suite}-${version}${suffix}.json`)
    const begun = Date.now()
    let result
    if (suite === 'internal' && options.pooled) {
      result = await workers.run({ version, logPath: log, durationsFile, mochaArgs: options.mochaArgs })
    } else {
      const env = { ...process.env, MC_VERSION: version, DURATIONS: durationsFile }
      if (suite === 'external') {
        env.TRACE = trace
        env.TRACE_MODE = externalTraceMode(options)
        env.MC_WORKERS = String(options.workers)
      }
      if (sharded) env.MC_SHARD = `${shard.index}/${shard.total}`
      const args = [mocha, '--reporter', path.join(__dirname, 'common/durationsReporter.js'), '--exit', path.join(__dirname, `${suite}Test.js`), ...options.mochaArgs]
      result = await runProcess(args, env, log)
    }
    const seconds = secondsSince(begun)
    const { code } = result
    const text = fs.readFileSync(log, 'utf8')
    const counts = {}
    for (const kind of ['passing', 'pending', 'failing']) {
      counts[kind] = result[kind] ?? Number(text.match(new RegExp(`^\\s+(\\d+) ${kind}`, 'm'))?.[1] ?? 0)
    }
    // Attempts that failed and were made again
    counts.retried = text.match(/^ {2}\[retry \d+\] /gm)?.length ?? 0
    const printedCounts = Object.entries(counts).filter(([, n]) => n).map(([kind, n]) => `${n} ${kind}`).join(', ')
    if (code === 0 && !counts.retried && suite === 'external' && !options.keepTraces) fs.rmSync(trace, { force: true })
    const label = sharded ? `${version} [${shard.index}/${shard.total}]` : version
    console.log(`[${secondsSince(started).toFixed(0).padStart(4)}s] ${code === 0 ? 'ok  ' : 'FAIL'} ${suite} ${label} in ${seconds.toFixed(0)}s (${printedCounts || `exit ${code}`})`)
    return { suite, version, shard, code, seconds, counts, log, text, durationsFile }
  }

  async function runSuite (suite) {
    const shards = suite === 'external' ? externalShardCount(options, versions.length) : 1
    const queue = newestFirst.flatMap(version => Array.from({ length: shards }, (_, i) => ({
      version,
      shard: { index: i + 1, total: shards },
      memoryMb: suite === 'external' ? estimateSuiteMb(version) : 0
    })))
    const results = []
    const running = new Set()
    const memoryBudgetMb = freeMemoryMb() - MEMORY_FLOOR_MB
    let inFlightMb = 0

    // A suite may always run alone, so that one is always left to wake up the queue.
    function canStart ({ memoryMb }) {
      if (running.size === 0) return true
      if (running.size >= options.limits[suite]) return false
      return memoryMb === 0 || (inFlightMb + memoryMb <= memoryBudgetMb && freeMemoryMb() > MEMORY_FLOOR_MB)
    }
    async function start ({ version, shard, memoryMb }) {
      inFlightMb += memoryMb
      results.push(await run(suite, version, shard))
      inFlightMb -= memoryMb
    }
    while (queue.length || running.size) {
      while (queue.length && canStart(queue[0])) {
        const job = start(queue.shift()).finally(() => running.delete(job))
        running.add(job)
        maxConcurrent = Math.max(maxConcurrent, running.size)
      }
      await Promise.race(running)
    }
    if (shards > 1) {
      for (const version of versions) {
        const merged = {}
        for (const r of results.filter(r => r.version === version)) {
          if (fs.existsSync(r.durationsFile)) {
            Object.assign(merged, JSON.parse(fs.readFileSync(r.durationsFile, 'utf8')))
            fs.rmSync(r.durationsFile, { force: true })
          }
        }
        fs.writeFileSync(path.join(options.logDir, `durations-${suite}-${version}.json`), JSON.stringify(merged, null, 2))
      }
    }
    return results
  }

  async function runSuites () {
    const results = []
    for (const suite of options.suites) {
      results.push(...await runSuite(suite))
      workers.close()
    }
    return results
  }

  return runSuites().then(results => {
    const totalSeconds = secondsSince(started)
    const failed = results.filter(result => result.code !== 0)
    for (const { suite, version, log, text } of failed) {
      // mocha's report of the failures follows its "N passing" summary line
      const summary = text.search(/^\s+\d+ passing/m)
      console.log(`\n===== FAILED: ${suite} ${version} (${log})\n${summary === -1 ? text.slice(-20000) : text.slice(summary)}`)
    }
    fs.writeFileSync(path.join(options.logDir, 'benchmark-summary.json'), JSON.stringify({
      startedAt: new Date(started).toISOString(),
      totalSeconds,
      suites: options.suites,
      maxConcurrent,
      versions: results.map(({ suite, version, shard, code, seconds, counts }) => ({ suite, version, shard, code, seconds, counts }))
    }, null, 2))
    console.log(`\n${results.length - failed.length} of ${results.length} suites passed in ${totalSeconds.toFixed(0)}s; logs in ${options.logDir}`)
    process.exitCode = failed.length ? 1 : 0
  })
}

module.exports = { parseOptions, externalShardCount, externalTraceMode }

// mocha's default spec (test/*.js) loads this file too when it is given no files
if (require.main === module) main()

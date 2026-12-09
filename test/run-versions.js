// Runs the internal and external (vanilla server) suites of every tested version, one mocha
// process per suite and version, in parallel. The internal suites mostly wait on timers, so
// more of them run at once than there are CPUs; the external suites each start a vanilla
// server, so --jobs limits them.
// The internal suites run first, on their own: their timing tests failed under the CPU load
// of several vanilla servers booting at once.
//
// usage: node test/run-versions.js [options] [version...] [-- mocha options]
//   --suite internal|external  run only that suite (default: both)
//   --jobs N                   external suites (vanilla servers) at once (default: one per 3 CPUs
//                              and 1.5 GB of free memory)
//   --shards auto|N            split each external version across N isolated servers (default: auto,
//                              up to 4 shards when fewer versions than --jobs are requested)
//   --internal-jobs N          internal suites at once (default: 1.25 per CPU)
//   --logs DIR                 where logs, durations and traces go (default test-results)
//   --keep-traces              keep the packet traces of passing external suites too
// Versions default to MC_VERSION, else every tested version.
//
// Each suite writes <logs>/<suite>-<version>.log and durations-<suite>-<version>.json; an
// external suite also writes trace-<version>.jsonl, deleted when it passes (traces run to
// ~100 MB per version). A failing suite's mocha report is printed at the end.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const { parseArgs } = require('util')

const SUITES = ['internal', 'external']

function parseOptions (argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      suite: { type: 'string' },
      // A booting server keeps about three cores busy, and a suite with its server takes up to
      // 1.3 GB: 8 at once on 24 cores ran clean, with the CPU saturated 10% of the time.
      jobs: { type: 'string', default: String(Math.max(1, Math.min(Math.floor(os.availableParallelism() / 3), Math.floor(os.freemem() / 1.5 / 2 ** 30)))) },
      shards: { type: 'string', default: 'auto' },
      // An internal suite keeps about a third of a core busy: 30 on 24 cores averaged 43% CPU.
      'internal-jobs': { type: 'string', default: String(Math.ceil(os.availableParallelism() * 1.25)) },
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
    shards,
    logDir: path.resolve(values.logs),
    keepTraces: values['keep-traces'],
    versionArgs: positionals.slice(0, positionals.length - mochaArgs.length),
    mochaArgs
  }
}

function main () {
  const options = parseOptions(process.argv.slice(2))
  if (options.versionArgs.length) process.env.MC_VERSION = options.versionArgs.join(' ')
  const versions = require('./common/versions').getTestVersions()
  fs.mkdirSync(options.logDir, { recursive: true })

  const mocha = require.resolve('mocha/bin/mocha.js')
  const started = Date.now()
  const seconds = since => ((Date.now() - since) / 1000).toFixed(0)
  const hasGrep = options.mochaArgs.some(arg => arg === '-g' || arg === '--grep' || arg.startsWith('--grep='))

  function externalShardCount () {
    if (options.shards !== 'auto') return options.shards
    if (hasGrep || versions.length >= options.limits.external) return 1
    return Math.max(1, Math.min(4, Math.floor(options.limits.external / versions.length)))
  }

  function run (suite, version, shard) {
    const suffix = shard && shard.total > 1 ? `-s${shard.index}` : ''
    const log = path.join(options.logDir, `${suite}-${version}${suffix}.log`)
    const trace = path.join(options.logDir, `trace-${version}${suffix}.jsonl`)
    const durationsFile = path.join(options.logDir, `durations-${suite}-${version}${suffix}.json`)
    const env = { ...process.env, MC_VERSION: version, DURATIONS: durationsFile }
    if (suite === 'external') env.TRACE = trace
    if (shard && shard.total > 1) env.MC_SHARD = `${shard.index}/${shard.total}`
    const args = [mocha, '--reporter', path.join(__dirname, 'common/durationsReporter.js'), '--exit', path.join(__dirname, `${suite}Test.js`), ...options.mochaArgs]
    const out = fs.openSync(log, 'w')
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', out, out] })
    fs.closeSync(out)
    const begun = Date.now()
    return new Promise(resolve => {
      child.on('error', err => {
        fs.appendFileSync(log, `\n${err.stack}\n`)
        resolve(1)
      })
      child.on('exit', (code, signal) => resolve(code ?? signal))
    }).then(code => {
      const text = fs.readFileSync(log, 'utf8')
      const counts = ['passing', 'pending', 'failing']
        .map(kind => text.match(new RegExp(`^\\s+\\d+ ${kind}`, 'm'))?.[0].trim())
        .filter(Boolean).join(', ')
      if (code === 0 && suite === 'external' && !options.keepTraces) fs.rmSync(trace, { force: true })
      const label = shard && shard.total > 1 ? `${version} [${shard.index}/${shard.total}]` : version
      console.log(`[${seconds(started).padStart(4)}s] ${code === 0 ? 'ok  ' : 'FAIL'} ${suite} ${label} in ${seconds(begun)}s (${counts || `exit ${code}`})`)
      return { suite, version, shard, code, log, text, durationsFile }
    })
  }

  // One queue per suite, drained by that suite's number of workers.
  async function pool (suite) {
    const shards = suite === 'external' ? externalShardCount() : 1
    const queue = []
    for (const version of versions) {
      for (let index = 1; index <= shards; index++) {
        queue.push({ version, shard: { index, total: shards } })
      }
    }
    const results = []
    const worker = async () => {
      while (queue.length) {
        const job = queue.shift()
        results.push(await run(suite, job.version, job.shard))
      }
    }
    await Promise.all(Array.from({ length: Math.min(options.limits[suite], queue.length) }, worker))
    if (shards > 1) {
      for (const version of versions) {
        const merged = {}
        for (const r of results.filter(r => r.suite === suite && r.version === version)) {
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
    for (const suite of options.suites) results.push(...await pool(suite))
    return results
  }

  return runSuites().then(results => {
    const failed = results.filter(result => result.code !== 0)
    for (const { suite, version, log, text } of failed) {
      // mocha's report of the failures follows its "N passing" summary line
      const summary = text.search(/^\s+\d+ passing/m)
      console.log(`\n===== FAILED: ${suite} ${version} (${log})\n${summary === -1 ? text.slice(-20000) : text.slice(summary)}`)
    }
    console.log(`\n${results.length - failed.length} of ${results.length} suites passed in ${seconds(started)}s; logs in ${options.logDir}`)
    process.exitCode = failed.length ? 1 : 0
  })
}

// mocha's default spec (test/*.js) loads this file too when it is given no files
if (require.main === module) main()

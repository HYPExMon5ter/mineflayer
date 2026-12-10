// Runs the bots of examples/ in worker threads. Loading Mineflayer and a version's data takes most
// of the time an example needs to join, so a worker can do that ahead of time.
//
// Environment:
//   MC_SPAWN_EXAMPLES=1   run each example in a node process of its own, as users do
const path = require('path')
const { spawn } = require('child_process')
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads')

if (isMainThread) {
  module.exports = { startExample, warmUpExample }
} else {
  parentPort.on('message', ({ file, args }) => {
    if (!file) process.exit() // ends the worker only
    // Waiting for the stop message does not keep an example that has finished from exiting
    parentPort.unref()
    process.argv.splice(1, Infinity, file, ...args)
    require(file)
  })
  loadVersion(workerData.version)
}

// Fills the caches that a bot joining a server of the version reads from
function loadVersion (version) {
  require('mineflayer')
  const mc = require('minecraft-protocol')
  const registry = require('prismarine-registry')(version)
  const states = [mc.states.LOGIN, mc.states.PLAY]
  if (registry.supportFeature('hasConfigurationState')) states.push(mc.states.CONFIGURATION)
  for (const state of states) {
    mc.createSerializer({ state, version, isServer: false })
    mc.createDeserializer({ state, version, isServer: false })
  }
}

function startWorker (version) {
  const worker = new Worker(__filename, { workerData: { version }, stdout: true, stderr: true })
  let error
  worker.on('error', err => { error = err })
  const exited = new Promise(resolve => worker.once('exit', code => resolve({ code, error })))
  // Waiting for an example does not keep the tests from exiting
  worker.unref()
  return { version, worker, exited }
}

// Has the worker exit by itself. Node aborts the whole process when worker.terminate() interrupts
// the creation of a zlib stream, which a bot does for every compressed packet.
function stopWorker ({ worker, exited }) {
  worker.postMessage({})
  return exited
}

let spare

// Starts a worker for the next example, unless one is waiting already.
function warmUpExample (version) {
  if (process.env.MC_SPAWN_EXAMPLES === '1' || spare?.version === version) return
  if (spare) stopWorker(spare)
  spare = startWorker(version)
}

// Starts an example. `exited` resolves with a description of how it ended, and stop() ends it.
function startExample (file, args, { version, onStdout, onStderr }) {
  if (process.env.MC_SPAWN_EXAMPLES === '1') {
    const child = spawn(process.execPath, [file, ...args])
    child.stdout.on('data', onStdout)
    child.stderr.on('data', onStderr)
    const exited = new Promise(resolve => child.once('close', (code, signal) => resolve(`code ${code}, signal ${signal}`)))
    return {
      exited,
      async stop () {
        child.kill()
        await exited
      }
    }
  }

  warmUpExample(version)
  const { worker, exited } = spare
  spare = startWorker(version)
  worker.ref()
  worker.stdout.on('data', onStdout)
  worker.stderr.on('data', onStderr)
  worker.postMessage({ file: path.resolve(file), args })
  return {
    exited: exited.then(({ code, error }) => {
      // Node prints the uncaught exception of a process, but not that of a worker
      if (error) onStderr(error.stack ?? String(error))
      return `code ${code}`
    }),
    async stop () {
      await stopWorker({ worker, exited })
    }
  }
}

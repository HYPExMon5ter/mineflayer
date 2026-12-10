/* eslint-env mocha */

const assert = require('assert')
const mineflayer = require('../')
const commonTest = require('./externalTests/plugins/testCommon')
const mc = require('minecraft-protocol')
const fs = require('fs')
const path = require('path')
const readline = require('readline')
const { spawn } = require('child_process')
const { promisify } = require('util')
const { nameToMcOfflineUUID } = require('minecraft-protocol/src/datatypes/uuid')

const { warmUpExample } = require('./common/exampleWorker')
const { getPort } = require('./common/util')
const { resolveJavaForVersion, getJvmArgsForVersion } = require('./common/javaResolver')
const { startLatencyProxy } = require('./common/latencyProxy')
const { watchPacketErrors } = require('./common/packetErrors')
const serverCache = require('./common/serverCache')
const trace = require('./common/trace')
const { once, onceWithCleanup } = require('../lib/promise_utils')

// set this to false if you want to test without starting a server automatically
const START_THE_SERVER = true
// if you want to have time to look what's happening increase this (milliseconds)
const TEST_TIMEOUT_MS = 90000

// MC_LATENCY_MS=n connects the bots through a proxy that delays everything by n ms each way.
const LATENCY_MS = Number(process.env.MC_LATENCY_MS || 0)

// Optional MC_SHARD=index/total (1-based) splits external test files across isolated
// server processes with balanced weights so single-version runs can use multiple cores.
function parseShard () {
  const raw = process.env.MC_SHARD
  if (!raw) return { index: 1, total: 1 }
  const match = /^(\d+)\/(\d+)$/.exec(raw.trim())
  if (!match) throw new Error(`Invalid MC_SHARD: ${raw} (expected index/total)`)
  const index = Number(match[1])
  const total = Number(match[2])
  if (total < 1 || index < 1 || index > total) throw new Error(`Invalid MC_SHARD: ${raw}`)
  return { index, total }
}
const SHARD = parseShard()

// Relative duration weights (tenths of a second) for LPT bin-packing across shards.
const TEST_WEIGHTS = {
  fishing: 60,
  exampleBee: 55,
  elytra: 43,
  toolSpeeds: 42,
  nether: 38,
  exampleInventory: 31,
  exampleDigger: 28,
  consume: 26,
  anvil: 25,
  exampleBlockFinder: 22,
  trade: 20,
  placeEntity: 20,
  digAndBuild: 19,
  useChests: 15,
  enchanting: 13,
  spawnEvent: 12,
  rain: 10,
  placeBlock: 9,
  furnace: 8,
  crafting: 8,
  creative: 7,
  digWaterSpeed: 6
}

function selectShardFiles (files, shard) {
  if (shard.total <= 1) return files
  const sorted = [...files].sort((a, b) => {
    const wa = TEST_WEIGHTS[path.basename(a, '.js')] ?? 2
    const wb = TEST_WEIGHTS[path.basename(b, '.js')] ?? 2
    return wb - wa || a.localeCompare(b)
  })
  const bins = Array.from({ length: shard.total }, () => ({ weight: 0, files: [] }))
  for (const file of sorted) {
    let minBin = bins[0]
    for (let i = 1; i < bins.length; i++) {
      if (bins[i].weight < minBin.weight) minBin = bins[i]
    }
    minBin.files.push(file)
    minBin.weight += TEST_WEIGHTS[path.basename(file, '.js')] ?? 2
  }
  return bins[shard.index - 1].files
}

// digEverything digs every diggable block, which takes far longer than the rest of the suite.
// Set RUN_EXCLUDED_TESTS=1 to include it.
const excludedTests = process.env.RUN_EXCLUDED_TESTS ? [] : ['digEverything']

// Bots the server already has as operators when it starts
const OPERATORS = ['flatbot', ...Array.from({ length: 8 }, (_, i) => `bot${i}`)]

const propOverrides = {
  'level-type': 'FLAT',
  'spawn-npcs': 'true',
  'spawn-animals': 'false',
  'online-mode': 'false',
  // Keep the harness responsive before its first bot joins on modern servers.
  'pause-when-empty-seconds': '0',
  gamemode: '1',
  'spawn-monsters': 'false',
  'generate-structures': 'false',
  'enable-command-block': 'true',
  // 26.4 turned the whitelist on by default
  'white-list': 'false',
  // 8 is the floor: nether portal travel force-generates ±128 blocks (8 chunks)
  // regardless, and blockfinder.js findBlocks uses maxDistance 128
  'view-distance': '8',
  'simulation-distance': '8',
  // Ephemeral test worlds are deleted in after(), so synchronous disk fsyncs only stall startup/nether/shutdown.
  'sync-chunk-writes': 'false',
  'use-native-transport': 'false' // java 16 throws errors without this, https://www.spigotmc.org/threads/unable-to-access-address-of-buffer.311602
}

const Wrap = require('minecraft-wrap').Wrap
const download = require('minecraft-wrap').download

const MC_SERVER_PATH = path.join(__dirname, 'server')

// The server is up when it logs "Done", which precedes
// it answering status requests — by ~80ms on 26.1. That gap is version
// dependent, so retry rather than sleep a fixed time, and keep closeTimeout well
// under the 120s hook budget so the retries fit.
async function pingUntilReady (port, host, version, attempts = 15) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await mc.ping({ port, host, version, closeTimeout: 5 * 1000 })
    } catch (err) {
      console.log(`ping attempt ${attempt} failed: ${err.message}`)
      if (attempt === attempts) throw err
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
}

const packetErrors = watchPacketErrors()

for (const supportedVersion of require('./common/versions').getTestVersions()) {
  let PORT = 25565
  const registry = require('prismarine-registry')(supportedVersion)
  const version = registry.version
  const MC_SERVER_JAR_DIR = process.env.MC_SERVER_JAR_DIR || `${process.cwd()}/server_jars`
  const MC_SERVER_JAR = `${MC_SERVER_JAR_DIR}/minecraft_server.${version.minecraftVersion}.jar`
  const serverDir = `${MC_SERVER_PATH}_${supportedVersion}${SHARD.total > 1 ? `_s${SHARD.index}` : ''}`
  // Servers start on a copy of a world generated once per version, unless a seed is asked for
  const usesWorldTemplate = !process.env.LEVEL_SEED
  // While it boots, 1.18 compiles its data fixers, which leave no room in the default heap for
  // reading a world
  const jvmOptions = version.majorVersion === '1.18' ? { maxMemMb: 768 } : {}
  function cleanServerData () {
    fs.rmSync(serverDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }

  const wrap = new Wrap(MC_SERVER_JAR, serverDir)
  wrap.on('line', (line) => {
    console.log(line)
  })

  // Pre-compile protocol serializers and block/chunk/item factories while Java is
  // booting the server so flatbot connects immediately after Done without paying ~1.5 s.
  function warmUpProtocol () {
    setImmediate(() => {
      try {
        const states = [mc.states.LOGIN, mc.states.PLAY]
        if (registry.supportFeature('hasConfigurationState')) states.push(mc.states.CONFIGURATION)
        for (const state of states) {
          mc.createSerializer({ state, version: supportedVersion, isServer: false })
          mc.createDeserializer({ state, version: supportedVersion, isServer: false })
        }
        require('prismarine-block')(registry)
        require('prismarine-chunk')(registry)
        require('prismarine-item')(registry)
      } catch {}
    })
  }

  async function downloadServer () {
    if (fs.statSync(MC_SERVER_JAR, { throwIfNoEntry: false })?.size > 0) {
      console.log('starting cached server')
      return
    }
    console.log('downloading and starting server')
    await promisify(download)(version.minecraftVersion, MC_SERVER_JAR)
  }

  function writeServerFiles () {
    cleanServerData()
    fs.mkdirSync(serverDir, { recursive: true })
    const props = { ...propOverrides, 'server-port': PORT }
    if (process.env.LEVEL_SEED) props['level-seed'] = process.env.LEVEL_SEED
    fs.writeFileSync(path.join(serverDir, 'server.properties'), Object.entries(props).map(([key, value]) => `${key}=${value}\n`).join(''))
    fs.writeFileSync(path.join(serverDir, 'eula.txt'), 'eula=true')
    const ops = OPERATORS.map(name => ({ uuid: nameToMcOfflineUUID(name), name, level: 4, bypassesPlayerLimit: false }))
    fs.writeFileSync(path.join(serverDir, 'ops.json'), JSON.stringify(ops))
    if (usesWorldTemplate) serverCache.copyWorldTemplate(version.minecraftVersion, serverDir)
  }

  // Starts the server on the JDK its version needs and resolves once it is up. 1.18+ jars are
  // bundlers: the jars they hold are launched from the server cache, which all versions share.
  // Older jars are launched as they are.
  async function startServer () {
    const bundler = serverCache.ensureBundlerClasspath(version.minecraftVersion, MC_SERVER_JAR)
    const launch = bundler ? ['-cp', bundler.classpath.join(path.delimiter), bundler.mainClass] : ['-jar', MC_SERVER_JAR]
    const { javaBin } = resolveJavaForVersion(version.minecraftVersion)
    const proc = spawn(javaBin, [...getJvmArgsForVersion(version.minecraftVersion, jvmOptions), ...launch, 'nogui'], { cwd: serverDir })
    wrap.mcServer = proc
    const recentLines = []
    for (const stream of [proc.stdout, proc.stderr]) {
      readline.createInterface({ input: stream }).on('line', line => {
        recentLines.push(line)
        if (recentLines.length > 10) recentLines.shift()
        wrap.emit('line', line)
      })
    }
    proc.once('close', () => { wrap.mcServer = null })
    await new Promise((resolve, reject) => {
      wrap.on('line', line => {
        if (/\[.+\]: Done/.test(line)) resolve()
        else if (/FAILED TO BIND TO PORT/.test(line)) reject(new Error('failed to bind to port'))
      })
      proc.once('error', reject)
      proc.once('close', code => reject(new Error(`${javaBin} exited before the server was ready (code ${code}): ${recentLines.join(' | ')}`)))
    })
  }

  // Keeps the world the server has just generated for the version's next runs to start on, with the
  // part of the Nether that the nether test visits, which takes most of that test to generate.
  async function saveWorldTemplate () {
    const save = async () => {
      const saved = onceWithCleanup(wrap, 'line', { timeout: 60000, checkCondition: line => /Saved the (game|world)/.test(line) })
      wrap.writeServer('save-all flush\n')
      await saved
    }
    if (registry.supportFeature('hasExecuteCommand')) {
      wrap.writeServer('execute in minecraft:the_nether run forceload add -48 -48 47 47\n')
      await save() // waits until the chunks are generated
      wrap.writeServer('execute in minecraft:the_nether run forceload remove all\n')
    }
    await save()
    serverCache.saveWorldTemplate(version.minecraftVersion, serverDir)
  }

  describe(`mineflayer_external ${supportedVersion}v`, function () {
    let bot
    let latencyProxy = null
    this.timeout(10 * 60 * 1000)
    before(async function () {
      PORT = await getPort()
      console.log(`Port chosen: ${PORT}`)
    })
    let ready = false
    before(async function () {
      this.timeout(1000 * 120)
      if (START_THE_SERVER) {
        await downloadServer()
        writeServerFiles()
        warmUpProtocol()
        trace.log('starting server', { version: version.minecraftVersion, port: PORT })
        await startServer()
        // The world is thrown away after the run, so nothing in it is worth writing to disk
        wrap.writeServer('save-off\n')
        // The seed is otherwise unrecoverable from a failed run: the log never
        // prints it and the login packet only carries a hash of it.
        wrap.writeServer('seed\n')
        if (usesWorldTemplate && !fs.existsSync(serverCache.getWorldTemplateDir(version.minecraftVersion))) await saveWorldTemplate()
        // mobs that tests summon and /kill must not leave loot that the bot picks up in a later test
        if (registry.supportFeature('gameRuleUsesResourceLocation')) {
          wrap.writeServer('gamerule minecraft:spawn_monsters false\n')
          wrap.writeServer('gamerule minecraft:mob_drops false\n')
        } else {
          wrap.writeServer('gamerule spawnMonsters false\n')
          wrap.writeServer('gamerule doMobLoot false\n')
        }
        console.log(`pinging ${version.minecraftVersion} port : ${PORT}`)
        trace.log('server started, pinging')
        const { latency } = await pingUntilReady(PORT, '127.0.0.1', supportedVersion)
        console.log('pong')
        trace.log('pong', { latency })
        assert.ok(latency >= 0)
        assert.ok(latency <= 1000)
        if (LATENCY_MS) {
          latencyProxy = await startLatencyProxy({ targetPort: PORT, latencyMs: LATENCY_MS })
          console.log(`bots connect through a ${LATENCY_MS} ms latency proxy on port ${latencyProxy.port}`)
        }
      }
      console.log('starting bot')
      await connectBot()
      ready = true
    })

    // Connects the bot the tests share and resolves once it has spawned.
    async function connectBot () {
      const newBot = mineflayer.createBot({
        username: 'flatbot',
        viewDistance: 'tiny',
        port: latencyProxy?.port ?? PORT,
        host: '127.0.0.1',
        version: supportedVersion,
        // Dimension travel can stall the server thread past the 30s
        // keepalive default; mocha's per-test timeout is the real watchdog.
        checkTimeoutInterval: TEST_TIMEOUT_MS
      })
      bot = newBot
      commonTest(bot, wrap)
      bot.test.port = latencyProxy?.port ?? PORT
      bot.test.latencyMs = LATENCY_MS
      // bot.entity survives a disconnect, so only the end event proves the
      // connection is gone; the flag dies with the bot on reconnect.
      bot.once('end', () => { newBot.test.disconnected = true })
      trace.log('bot created')
      bot._client.on('connect', () => trace.log('bot tcp connected'))
      bot._client.on('error', err => trace.log('bot client error', { error: err?.message ?? String(err) }))
      bot._client.on('end', reason => trace.log('bot client ended', { reason }))
      bot.once('login', () => trace.log('bot logged in'))
      await once(bot, 'spawn', 60000)
      trace.log('bot spawned')
    }

    after(async () => {
      // afterEach does this for the tests
      if (!ready) trace.flushToFile()
      if (bot) bot.quit()
      latencyProxy?.close()
      // The world is deleted right after, so there is nothing for the server to save on a regular stop
      const server = wrap.mcServer
      if (server) {
        const closed = once(server, 'close', 3000).catch(err => console.log(err))
        server.kill()
        await closed
      }
      cleanServerData()
    })

    // mocha doesn't cancel a test it kills at its timeout, it just stops waiting
    // for it: the attempt's example keeps running and its listeners keep
    // reacting to the shared bot, so the next test (or retry) would run the
    // example twice at once. This hook runs after every attempt, retries too.
    afterEach(() => bot?.test?.abortRunningExample?.())

    // A packet the protocol could not decode is dropped with only a log line, and a test can still
    // pass without it. Report every one once the version's suite has run.
    const undecodedPackets = []
    afterEach(function () {
      const reports = packetErrors.take()
      for (const report of reports) undecodedPackets.push(`${this.currentTest.title}: ${report}`)
      // A failed attempt that mocha is going to retry has no state
      const passed = (this.currentTest.state === 'passed' || this.currentTest.isPending()) && !reports.length
      if (passed) trace.clear()
      else trace.flushToFile()
    })
    after(function () {
      for (const report of packetErrors.take()) undecodedPackets.push(`after the suite: ${report}`)
      if (undecodedPackets.length) throw new Error(`${undecodedPackets.length} packet(s) could not be decoded:\n${undecodedPackets.join('\n')}`)
    })

    async function reconnectBot () {
      console.log('  Bot disconnected, reconnecting...')
      try { bot.end() } catch (e) { /* ignore */ }
      await new Promise(resolve => setTimeout(resolve, 1000))
      await connectBot()
      console.log('  Bot reconnected')
    }

    const externalTestsFolder = path.resolve(__dirname, './externalTests')
    let distinctFailures = 0
    // Sort test files so example tests (which spawn child processes and can
    // crash/disconnect the bot) run last, limiting their blast radius.
    const dangerousTests = ['exampleBee', 'exampleDigger', 'exampleInventory']
    const allTestFiles = fs.readdirSync(externalTestsFolder)
      .filter(file => fs.statSync(path.join(externalTestsFolder, file)).isFile())
      .filter(file => excludedTests.indexOf(path.basename(file, '.js')) === -1)
    const testFiles = selectShardFiles(allTestFiles, SHARD)
    before(() => {
      if (testFiles.some(file => file.startsWith('example'))) warmUpExample(supportedVersion)
    })
    testFiles
      .sort((a, b) => {
        const aName = path.basename(a, '.js')
        const bName = path.basename(b, '.js')
        const aDangerous = dangerousTests.includes(aName) ? 1 : 0
        const bDangerous = dangerousTests.includes(bName) ? 1 : 0
        return aDangerous - bDangerous
      })
      .forEach((test) => {
        test = path.basename(test, '.js')
        const testFunctions = require(`./externalTests/${test}`)(supportedVersion)
        const runTest = (testName, testFunction) => {
          return function (done) {
            this.timeout(TEST_TIMEOUT_MS)
            // Disable retries if too many different tests have already failed
            // on their first attempt (indicates a systemic issue, not flakiness)
            if (distinctFailures >= 3) this.retries(0)
            if (this.test._currentRetry > 0) {
              console.log(`  [retry ${this.test._currentRetry}] ${testName}`)
            }
            trace.beginTest(testName)
            // Reconnect if bot got disconnected by a previous test
            const reconnect = (!bot.entity || bot.test.disconnected)
              ? reconnectBot()
              : Promise.resolve()
            reconnect.then(() => bot.test.resetState())
              .then(() => {
                bot.test.sayEverywhere(`### Starting ${testName}`)
                return testFunction(bot, done)
              })
              .then(res => done())
              .catch(e => {
                if (this.test._currentRetry === 0) {
                  distinctFailures++
                }
                done(e)
              })
          }
        }
        if (excludedTests.indexOf(test) === -1) {
          if (typeof testFunctions === 'object') {
            for (const testFunctionName in testFunctions) {
              if (testFunctions[testFunctionName] !== undefined) {
                it(`${test} ${testFunctionName}`, (testFunctionName => runTest(`${test} ${testFunctionName}`, testFunctions[testFunctionName]))(testFunctionName))
              }
            }
          } else {
            it(test, runTest(test, testFunctions))
          }
        }
      })
  })
}

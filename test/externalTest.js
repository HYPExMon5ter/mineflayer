/* eslint-env mocha */

const assert = require('assert')
const mineflayer = require('../')
const commonTest = require('./externalTests/plugins/testCommon')
const { getTestMeta } = require('./externalTests/manifest')
const mc = require('minecraft-protocol')
const fs = require('fs')
const path = require('path')
const readline = require('readline')
const { spawn } = require('child_process')
const { promisify } = require('util')
const { Vec3 } = require('vec3')
const { nameToMcOfflineUUID } = require('minecraft-protocol/src/datatypes/uuid')

const { warmUpExample } = require('./common/exampleWorker')
const { getPort } = require('./common/util')
const { resolveJavaForVersion, getJvmArgsForVersion } = require('./common/javaResolver')
const { createJobs, runLanes } = require('./common/lanes')
const { startLatencyProxy } = require('./common/latencyProxy')
const { watchPacketErrors } = require('./common/packetErrors')
const serverCache = require('./common/serverCache')
const trace = require('./common/trace')
const { once, onceWithCleanup, sleep, withTimeout } = require('../lib/promise_utils')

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

// MC_WORKERS=n shares the server between n bots that run tests at the same time, each in a plot of
// its own (common/lanes.js). A shard, or a selection of tests, runs on a single bot.
function parseWorkers () {
  const workers = Number(process.env.MC_WORKERS || 1)
  if (!Number.isInteger(workers) || workers < 1) throw new Error(`Invalid MC_WORKERS: ${process.env.MC_WORKERS} (expected a positive integer)`)
  const selectsTests = process.argv.some(arg => /^(-[gf]|--f?grep)/.test(arg))
  // Without the pregenerated world, the Nether test freezes an old server for longer than tests wait
  const generatesWorld = Boolean(process.env.LEVEL_SEED)
  return SHARD.total > 1 || selectsTests || generatesWorld ? 1 : workers
}
const WORKERS = parseWorkers()
const BOT_NAMES = ['flatbot', ...Array.from({ length: WORKERS - 1 }, (_, i) => `bot${i + 1}`)]
// Far enough apart that no bot sees, hears or loads what is in another's plot
const PLOT_SPACING = 512
const PREGENERATED_PLOTS = 4

function selectShardFiles (files, shard) {
  if (shard.total <= 1) return files
  const weightOf = file => getTestMeta(file).weight
  const sorted = [...files].sort((a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b))
  const bins = Array.from({ length: shard.total }, () => ({ weight: 0, files: [] }))
  for (const file of sorted) {
    let minBin = bins[0]
    for (let i = 1; i < bins.length; i++) {
      if (bins[i].weight < minBin.weight) minBin = bins[i]
    }
    minBin.files.push(file)
    minBin.weight += weightOf(file)
  }
  return bins[shard.index - 1].files
}

// digEverything digs every diggable block, which takes far longer than the rest of the suite.
// Set RUN_EXCLUDED_TESTS=1 to include it.
const excludedTests = process.env.RUN_EXCLUDED_TESTS ? [] : ['digEverything']

const propOverrides = {
  'level-type': 'FLAT',
  // A server that catches up on ticks would kick a bot for floating for a moment
  'allow-flight': 'true',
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
  // Each bot keeps this many chunks around it loaded. Examples run 50 blocks (4 chunks) from theirs.
  'view-distance': '5',
  'simulation-distance': '5',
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
  // The height that bots stand at on the flat world
  const GROUND_Y = registry.supportFeature('tallWorld') ? -60 : 4
  // Servers start on a copy of a world generated once per version, unless a seed is asked for
  const usesWorldTemplate = !process.env.LEVEL_SEED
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
    const ops = BOT_NAMES.map(name => ({ uuid: nameToMcOfflineUUID(name), name, level: 4, bypassesPlayerLimit: false }))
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
    const proc = spawn(javaBin, [...getJvmArgsForVersion(version.minecraftVersion), ...launch, 'nogui'], { cwd: serverDir })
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
  // bots' plots and the part of the Nether that the nether test visits. Generating those during the
  // tests can keep an old server from doing anything else for over 10 seconds, which fails them.
  async function saveWorldTemplate () {
    const save = async () => {
      const saved = onceWithCleanup(wrap, 'line', { timeout: 180000, checkCondition: line => /Saved the (game|world)/.test(line) })
      wrap.writeServer('save-all flush\n')
      await saved
    }
    // Examples join while other tests run, so they must not appear where flatbot's tests build
    wrap.writeServer(`setworldspawn 0 ${GROUND_Y} 64\n`)
    if (registry.supportFeature('hasExecuteCommand')) {
      const load = (dimension, x, radius) => wrap.writeServer(`execute in minecraft:${dimension} run forceload add ${x - radius} ${-radius} ${x + radius - 1} ${radius - 1}\n`)
      for (let plot = 0; plot < PREGENERATED_PLOTS; plot++) load('overworld', plot * PLOT_SPACING, 96)
      // Versions before 1.15 look for a portal in all chunks within 128 blocks of the arrival
      load('the_nether', 0, registry.version['>=']('1.15') ? 48 : 128)
      await save() // waits until the chunks are generated
      for (const dimension of ['overworld', 'the_nether']) wrap.writeServer(`execute in minecraft:${dimension} run forceload remove all\n`)
      await save()
    } else {
      const explorer = await visitNether()
      await save()
      explorer.end()
    }
    serverCache.saveWorldTemplate(version.minecraftVersion, serverDir)
  }

  // Generates the Nether within 128 blocks of the spawn on servers that cannot force-load chunks, by
  // sending a bot through a portal
  async function visitNether () {
    const explorer = mineflayer.createBot({ username: 'explorer', port: PORT, host: '127.0.0.1', version: supportedVersion, checkTimeoutInterval: 60000 })
    await once(explorer, 'spawn', 60000)
    const teleported = onceWithCleanup(explorer, 'forcedMove', { timeout: 10000, checkCondition: () => explorer.entity.position.xzDistanceTo(new Vec3(0.5, 0, 0.5)) < 1 })
    wrap.writeServer(`tp explorer 0.5 ${GROUND_Y} 0.5\n`)
    await teleported
    await explorer.waitForChunksToLoad()
    const position = `0 ${GROUND_Y} 0`
    const arrived = onceWithCleanup(explorer, 'spawn', { timeout: 60000 })
    wrap.writeServer(`setblock ${position} ${registry.blocksByName.nether_portal ? 'nether_portal' : 'portal'}\n`)
    await arrived
    wrap.writeServer(`setblock ${position} air\n`)
    return explorer
  }

  describe(`mineflayer_external ${supportedVersion}v`, function () {
    let latencyProxy = null
    this.timeout(10 * 60 * 1000)
    before(async function () {
      PORT = await getPort()
      console.log(`Port chosen: ${PORT}`)
    })
    let ready = false
    before(async function () {
      this.timeout(1000 * 300) // generating the world template takes minutes while other servers do too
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
      console.log(`starting ${BOT_NAMES.join(', ')}`)
      // 1.20.2 can drop a bot (a ConcurrentModificationException) if the first ones join at once
      const [firstBot, ...otherBots] = testBots
      await firstBot.connect()
      await Promise.all(otherBots.map(testBot => testBot.connect()))
      if (tests.some(({ file }) => file.startsWith('example'))) warmUpExample(supportedVersion)
      if (WORKERS > 1) lanes = runLanes({ bots: testBots, jobs: createJobs(tests, getTestMeta), runTest: (testBot, test) => testBot.runTest(test) })
      ready = true
    })

    // A bot that runs tests, in the plot of the flat world around originX
    function createTestBot (username, originX) {
      let bot
      // The attempt that has the bot, if any
      let running = null
      let lastAttemptFailed = false

      // Resolves once the bot has spawned and the server answers it. A 1.12.2–1.20.1 server can stop
      // reading a new connection for good (docs/AUDIT.md, "Stalled example connections"), and a 1.19
      // server drops one whose login uses the world's random numbers at the same time as another thread.
      async function connect (attemptsLeft = 3) {
        const newBot = mineflayer.createBot({
          username,
          viewDistance: 'tiny',
          port: latencyProxy?.port ?? PORT,
          host: '127.0.0.1',
          version: supportedVersion,
          // Dimension travel can stall the server thread past the 30s
          // keepalive default; the tests' own timeout is the real watchdog.
          checkTimeoutInterval: TEST_TIMEOUT_MS
        })
        bot = newBot
        commonTest(bot, wrap, originX)
        bot.test.port = latencyProxy?.port ?? PORT
        bot.test.latencyMs = LATENCY_MS
        // bot.entity survives a disconnect, so only the end event proves the
        // connection is gone; the flag dies with the bot on reconnect.
        bot.once('end', () => { newBot.test.disconnected = true })
        trace.log('bot created', { username })
        bot._client.on('connect', () => trace.log('bot tcp connected', { username }))
        bot._client.on('error', err => trace.log('bot client error', { username, error: err?.message ?? String(err) }))
        bot._client.on('end', reason => trace.log('bot client ended', { username, reason }))
        bot.once('login', () => trace.log('bot logged in', { username }))
        const join = async () => {
          await once(newBot, 'spawn', 60000)
          trace.log('bot spawned', { username })
          await withTimeout(newBot._client.requestStatistics(), 10000)
        }
        const ended = onceWithCleanup(newBot, 'end').then(([reason]) => { throw new Error(`disconnected (${reason})`) })
        try {
          await Promise.race([join(), ended])
        } catch (err) {
          if (attemptsLeft === 1) throw err
          console.log(`  stalled connection of ${username}: ${err.message}`)
          await reconnect(attemptsLeft - 1)
        }
      }

      async function reconnect (attemptsLeft) {
        console.log(`  Reconnecting ${username}...`)
        try { bot.end() } catch (e) { /* ignore */ }
        await sleep(1000)
        await connect(attemptsLeft)
        console.log(`  ${username} reconnected`)
      }

      async function attempt ({ title, file, run }) {
        trace.beginTest(`${title} (${username})`)
        // A test that ran out of time, or that mocha gave up on for an uncaught error, cannot be
        // stopped and would interfere with this one, so leave it the old bot
        const abandoned = running !== null
        const current = running = Symbol(title)
        try {
          if (abandoned || !bot.entity || bot.test.disconnected) await reconnect()
          await bot.test.resetState({ mutatesBlocks: lastAttemptFailed || getTestMeta(file).mutatesBlocks })
          bot.test.sayEverywhere(`### Starting ${title}`)
          await run(bot)
        } finally {
          if (running === current) running = null
        }
      }

      // Runs a test and resolves with how long it took and, if it failed, the error
      async function runTest (test) {
        const begun = Date.now()
        let error
        let timer
        const timeout = new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`${test.title} took more than ${TEST_TIMEOUT_MS} ms`)), TEST_TIMEOUT_MS)
        })
        try {
          await Promise.race([attempt(test), timeout])
        } catch (err) {
          error = err
        }
        clearTimeout(timer)
        lastAttemptFailed = error !== undefined
        // One that ran out of time leaves its example running and listening to the bot
        bot.test.abortRunningExample()
        // Other bots' tests that are running now can also be the ones that received the packet
        const reports = packetErrors.take()
        undecodedPackets.push(...reports.map(report => `${test.title}: ${report}`))
        if (error) console.log(`  [failed] ${test.title} (${username}): ${error.stack ?? error}`)
        if (error || reports.length) trace.flushToFile()
        else if (WORKERS === 1) trace.clear() // else it holds the other bots' tests too
        return { error, durationMs: Date.now() - begun }
      }

      return { connect, runTest, quit: () => bot?.quit() }
    }

    const testBots = BOT_NAMES.map((name, i) => createTestBot(name, i * PLOT_SPACING))
    // The tests' results when several bots run them, ahead of mocha, which then only reports them
    let lanes = null

    after(async () => {
      // afterEach does this for the tests
      if (!ready) trace.flushToFile()
      for (const testBot of testBots) testBot.quit()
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

    // Covers the uncaught errors that mocha fails a test for while it is still running
    afterEach(function () {
      if (this.currentTest.state !== 'passed' && !this.currentTest.isPending()) trace.flushToFile()
    })

    // A packet the protocol could not decode is dropped with only a log line, and a test can still
    // pass without it. Report every one once the version's suite has run.
    const undecodedPackets = []
    after(function () {
      for (const report of packetErrors.take()) undecodedPackets.push(`after the suite: ${report}`)
      if (undecodedPackets.length) throw new Error(`${undecodedPackets.length} packet(s) could not be decoded:\n${undecodedPackets.join('\n')}`)
    })

    const externalTestsFolder = path.resolve(__dirname, './externalTests')
    // Sort test files so example tests (which spawn child processes and can
    // crash/disconnect the bot) run last, limiting their blast radius.
    const dangerousTests = ['exampleBee', 'exampleDigger', 'exampleInventory']
    const allTestFiles = fs.readdirSync(externalTestsFolder)
      .filter(file => fs.statSync(path.join(externalTestsFolder, file)).isFile())
      .map(file => path.basename(file, '.js'))
      .filter(file => !excludedTests.includes(file))
    const testFiles = selectShardFiles(allTestFiles, SHARD)
      .sort((a, b) => dangerousTests.includes(a) - dangerousTests.includes(b))

    const tests = testFiles.flatMap(file => {
      const testFunctions = require(`./externalTests/${file}`)(supportedVersion)
      if (typeof testFunctions !== 'object') return [{ title: file, file, run: testFunctions }]
      return Object.entries(testFunctions)
        .filter(([, testFunction]) => testFunction !== undefined)
        .map(([name, testFunction]) => ({ title: `${file} ${name}`, file, run: testFunction }))
    })

    let distinctFailures = 0
    for (const test of tests) {
      const mochaTest = it(test.title, async function () {
        const retry = this.test._currentRetry
        // Disable retries if too many different tests have already failed
        // on their first attempt (indicates a systemic issue, not flakiness)
        if (distinctFailures >= 3) this.retries(0)
        let outcome
        if (lanes && retry === 0) {
          outcome = await lanes.outcomeOf(test)
        } else {
          if (retry > 0) console.log(`  [retry ${retry}] ${test.title}`)
          await lanes?.done
          outcome = await testBots[0].runTest(test)
        }
        this.test.ranForMs = outcome.durationMs
        if (!outcome.error) return
        if (retry === 0) distinctFailures++
        throw outcome.error
      })
      // A test that fails while other bots run theirs gets another try without them. They slow down the
      // server, which can even fail a test that they do not interfere with, such as one that digs.
      if (WORKERS > 1) mochaTest.retries(Math.max(mochaTest.retries(), 1))
    }
  })
}

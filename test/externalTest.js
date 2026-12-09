/* eslint-env mocha */

const assert = require('assert')
const mineflayer = require('../')
const commonTest = require('./externalTests/plugins/testCommon')
const mc = require('minecraft-protocol')
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')

const { getPort } = require('./common/util')
const { startLatencyProxy } = require('./common/latencyProxy')
const { watchPacketErrors } = require('./common/packetErrors')
const trace = require('./common/trace')
const { once } = require('../lib/promise_utils')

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

function collectJars (dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) collectJars(full, out)
    else if (entry.name.endsWith('.jar')) out.push(full)
  }
  return out
}

// digEverything digs every diggable block, which takes far longer than the rest of the suite.
// Set RUN_EXCLUDED_TESTS=1 to include it.
const excludedTests = process.env.RUN_EXCLUDED_TESTS ? [] : ['digEverything']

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

// wrap's start callback fires on the server's "Done" log line, which precedes
// the server answering status requests — by ~80ms on 26.1. That gap is version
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
  const sharedServerDir = `${MC_SERVER_PATH}_${supportedVersion}`
  const serverDir = SHARD.total > 1 ? `${sharedServerDir}_s${SHARD.index}` : sharedServerDir
  const preservedBundlerDirs = new Set(['versions', 'libraries'])
  const usesBundler = registry.version['>=']('1.18')
  // Keep 1.18+ server bundler unpacked JARs (versions/ and libraries/) across runs
  // while wiping world, logs, and config so every run starts on a fresh world without
  // re-unpacking ~60 MB of JARs each time.
  function cleanServerData () {
    if (!fs.existsSync(serverDir)) return
    if (!usesBundler) {
      fs.rmSync(serverDir, { recursive: true, force: true })
      return
    }
    for (const entry of fs.readdirSync(serverDir)) {
      if (preservedBundlerDirs.has(entry)) continue
      fs.rmSync(path.join(serverDir, entry), { recursive: true, force: true })
    }
    if (SHARD.total > 1 && fs.readdirSync(serverDir).length === 0) {
      fs.rmSync(serverDir, { recursive: true, force: true })
    }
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

  // When the shared serverDir already holds unpacked 1.18+ versions/ and libraries/,
  // launch net.minecraft.server.Main directly against that read-only classpath so
  // repeated runs and shards skip bundler startup and SHA-256 verification.
  function startServerFast (props, cb) {
    if (usesBundler) {
      const sharedJars = [
        ...collectJars(path.join(sharedServerDir, 'versions', version.minecraftVersion)),
        ...collectJars(path.join(sharedServerDir, 'libraries'))
      ]
      if (sharedJars.length > 5) {
        fs.mkdirSync(serverDir, { recursive: true })
        const defaultProps = {
          'generator-settings': '',
          'op-permission-level': '4',
          'allow-nether': 'true',
          'level-name': 'world',
          'enable-query': 'false',
          'allow-flight': 'false',
          'announce-player-achievements': true,
          'server-port': '25565',
          'level-type': 'DEFAULT',
          'enable-rcon': 'false',
          'force-gamemode': 'false',
          'level-seed': '',
          'server-ip': '',
          'max-build-height': '256',
          'spawn-npcs': 'true',
          'white-list': 'false',
          'spawn-animals': 'true',
          hardcore: 'false',
          'snooper-enabled': 'true',
          'online-mode': 'true',
          'resource-pack': '',
          pvp: 'true',
          difficulty: '1',
          'enable-command-block': 'false',
          gamemode: '0',
          'player-idle-timeout': '0',
          'max-players': '20',
          'spawn-monsters': 'true',
          'generate-structures': 'true',
          'view-distance': '10',
          'spawn-protection': '16',
          motd: 'A Minecraft Server',
          'use-native-transport': 'false',
          ...props
        }
        fs.writeFileSync(path.join(serverDir, 'server.properties'), Object.entries(defaultProps).map(([k, v]) => `${k}=${v}\n`).join(''))
        fs.writeFileSync(path.join(serverDir, 'eula.txt'), 'eula=true')
        for (const f of ['banned-players.json', 'banned-ips.json', 'ops.json', 'whitelist.json']) {
          fs.writeFileSync(path.join(serverDir, f), '[]')
        }
        const proc = spawn('java', ['-Xms1024M', '-Xmx1024M', '-cp', sharedJars.join(path.delimiter), 'net.minecraft.server.Main', 'nogui'], {
          stdio: 'pipe',
          detached: false,
          cwd: serverDir
        })
        wrap.mcServer = proc
        proc.stdin.setEncoding('utf8')
        proc.stdout.setEncoding('utf8')
        proc.stderr.setEncoding('utf8')
        let buffer = ''
        let settled = false
        const recentLines = []
        const finish = (err) => {
          if (settled) return
          settled = true
          cb(err)
        }
        const onData = (data) => {
          buffer += data
          const lines = buffer.split('\n')
          for (let i = 0; i < lines.length - 1; i++) {
            const line = lines[i]
            recentLines.push(line)
            if (recentLines.length > 10) recentLines.shift()
            wrap.emit('line', line)
            if (/\[.+\]: Done/.test(line)) finish(null)
            else if (/FAILED TO BIND TO PORT/.test(line)) finish(new Error('failed to bind to port'))
          }
          buffer = lines[lines.length - 1]
        }
        proc.stdout.on('data', onData)
        proc.stderr.on('data', onData)
        proc.on('error', finish)
        proc.on('close', (code) => {
          wrap.mcServer = null
          finish(new Error(`server exited before becoming ready (code ${code}): ${recentLines.join(' | ')}`))
        })
        return
      }
    }
    wrap.startServer(props, cb)
  }

  describe(`mineflayer_external ${supportedVersion}v`, function () {
    let bot
    // the port the bots connect to: the server's, or the latency proxy's in front of it
    let botPort
    let latencyProxy = null
    this.timeout(10 * 60 * 1000)
    before(async function () {
      PORT = await getPort()
      console.log(`Port chosen: ${PORT}`)
    })
    before(function (done) {
      this.timeout(1000 * 120)
      function begin () {
        bot = mineflayer.createBot({
          username: 'flatbot',
          viewDistance: 'tiny',
          port: botPort,
          host: '127.0.0.1',
          version: supportedVersion,
          // Dimension travel can stall the server thread past the 30s
          // keepalive default; mocha's per-test timeout is the real watchdog.
          checkTimeoutInterval: TEST_TIMEOUT_MS
        })
        commonTest(bot, wrap)
        bot.test.port = botPort
        bot.test.latencyMs = LATENCY_MS
        // bot.entity survives a disconnect, so only the end event proves the
        // connection is gone; the flag dies with the bot on reconnect.
        bot.once('end', () => { bot.test.disconnected = true })

        console.log('starting bot')
        trace.log('bot created')
        bot._client.on('connect', () => trace.log('bot tcp connected'))
        bot._client.on('error', err => trace.log('bot client error', { error: err?.message ?? String(err) }))
        bot._client.on('end', reason => trace.log('bot client ended', { reason }))
        bot.once('login', () => trace.log('bot logged in'))
        bot.once('spawn', () => {
          console.log('bot spawned, opping...')
          trace.log('bot spawned, opping')
          wrap.writeServer('op flatbot\n')
          // mobs that tests summon and /kill must not leave loot that the bot picks up in a later test
          if (bot.supportFeature('gameRuleUsesResourceLocation')) {
            wrap.writeServer('gamerule minecraft:spawn_monsters false\n')
            wrap.writeServer('gamerule minecraft:mob_drops false\n')
          } else {
            wrap.writeServer('gamerule spawnMonsters false\n')
            wrap.writeServer('gamerule doMobLoot false\n')
          }
          bot.once('messagestr', msg => {
            if (msg.includes('Made flatbot a server operator') || msg === '[Server: Opped flatbot]') {
              trace.log('bot opped, setup done')
              done()
            }
          })
        })
      }

      if (START_THE_SERVER) {
        const startWithJar = (err) => {
          if (err) {
            console.log(err)
            done(err)
            return
          }
          trace.log('server jar ready, starting server')
          cleanServerData()
          propOverrides['server-port'] = PORT
          if (process.env.LEVEL_SEED) propOverrides['level-seed'] = process.env.LEVEL_SEED
          warmUpProtocol()
          startServerFast(propOverrides, (err) => {
            if (err) return done(err)
            // The seed is otherwise unrecoverable from a failed run: the log never
            // prints it and the login packet only carries a hash of it.
            wrap.writeServer('seed\n')
            console.log(`pinging ${version.minecraftVersion} port : ${PORT}`)
            trace.log('server started, pinging')
            pingUntilReady(PORT, '127.0.0.1', supportedVersion).then(results => {
              console.log('pong')
              trace.log('pong', { latency: results.latency })
              assert.ok(results.latency >= 0)
              assert.ok(results.latency <= 1000)
              if (!LATENCY_MS) return
              return startLatencyProxy({ targetPort: PORT, latencyMs: LATENCY_MS }).then(proxy => {
                latencyProxy = proxy
                console.log(`bots connect through a ${LATENCY_MS} ms latency proxy on port ${proxy.port}`)
              })
            }).then(() => {
              botPort = latencyProxy?.port ?? PORT
              begin()
            }).catch(err => {
              trace.log('ping failed', { error: err?.message ?? String(err) })
              done(err)
            })
          })
        }
        // Skip Mojang manifest/download roundtrip when the server JAR is already cached on disk.
        const cachedJar = fs.existsSync(MC_SERVER_JAR) && fs.statSync(MC_SERVER_JAR).size > 0
        if (cachedJar) {
          console.log('starting cached server')
          trace.log('using cached server jar', { version: version.minecraftVersion, port: PORT })
          startWithJar(null)
        } else {
          console.log('downloading and starting server')
          trace.log('downloading server jar', { version: version.minecraftVersion, port: PORT })
          download(version.minecraftVersion, MC_SERVER_JAR, startWithJar)
        }
      } else {
        botPort = PORT
        begin()
      }
    })

    after((done) => {
      if (bot) bot.quit()
      latencyProxy?.close()
      let cleaned = false
      const finish = () => {
        if (cleaned) return
        cleaned = true
        try {
          cleanServerData()
          done()
        } catch (cleanErr) {
          console.log(cleanErr)
          done(cleanErr)
        }
      }
      // The ephemeral world is deleted immediately below, so terminate the server
      // process directly instead of waiting ~2 s for it to flush three dimensions to disk.
      if (wrap.mcServer && wrap.mcServer.exitCode === null) {
        const proc = wrap.mcServer
        const fallback = setTimeout(finish, 3000)
        proc.once('close', () => {
          clearTimeout(fallback)
          wrap.mcServer = null
          finish()
        })
        proc.kill()
      } else {
        wrap.stopServer(() => finish())
      }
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
      for (const report of packetErrors.take()) undecodedPackets.push(`${this.currentTest.title}: ${report}`)
    })
    after(function () {
      for (const report of packetErrors.take()) undecodedPackets.push(`after the suite: ${report}`)
      if (undecodedPackets.length) throw new Error(`${undecodedPackets.length} packet(s) could not be decoded:\n${undecodedPackets.join('\n')}`)
    })

    async function reconnectBot () {
      console.log('  Bot disconnected, reconnecting...')
      try { bot.end() } catch (e) { /* ignore */ }
      await new Promise(resolve => setTimeout(resolve, 1000))
      bot = mineflayer.createBot({
        username: 'flatbot',
        viewDistance: 'tiny',
        port: botPort,
        host: '127.0.0.1',
        version: supportedVersion,
        checkTimeoutInterval: TEST_TIMEOUT_MS
      })
      commonTest(bot, wrap)
      bot.test.port = botPort
      bot.test.latencyMs = LATENCY_MS
      bot.once('end', () => { bot.test.disconnected = true })
      await once(bot, 'spawn')
      console.log('  Bot reconnected')
      wrap.writeServer('op flatbot\n')
      await new Promise(resolve => setTimeout(resolve, 2000))
    }

    const externalTestsFolder = path.resolve(__dirname, './externalTests')
    let distinctFailures = 0
    // Sort test files so example tests (which spawn child processes and can
    // crash/disconnect the bot) run last, limiting their blast radius.
    const dangerousTests = ['exampleBee', 'exampleDigger', 'exampleInventory']
    const allTestFiles = fs.readdirSync(externalTestsFolder)
      .filter(file => fs.statSync(path.join(externalTestsFolder, file)).isFile())
      .filter(file => excludedTests.indexOf(path.basename(file, '.js')) === -1)
    selectShardFiles(allTestFiles, SHARD)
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

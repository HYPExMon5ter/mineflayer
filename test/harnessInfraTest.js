/* eslint-env mocha */

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

describe('test harness infrastructure', () => {
  let directory
  let savedEnv
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-'))
    savedEnv = { ...process.env }
    for (const name of Object.keys(process.env)) {
      if (/^(MC_JAVA_|MC_FAST_JVM$|MC_SERVER_CACHE_DIR$|RUN_EXCLUDED_TESTS$)/i.test(name)) delete process.env[name]
    }
  })
  afterEach(() => {
    for (const name of Object.keys(process.env)) {
      if (!(name in savedEnv)) delete process.env[name]
    }
    Object.assign(process.env, savedEnv)
    fs.rmSync(directory, { recursive: true, force: true })
  })

  function write (file, content = '') {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }

  describe('java resolver', () => {
    const JAVA_EXE = process.platform === 'win32' ? 'java.exe' : 'java'
    const SERIAL_GC = '-XX:+UseSerialGC'
    const C1_ONLY = '-XX:TieredStopAtLevel=1'
    const NO_PERF_DATA = '-XX:-UsePerfData'

    // The resolver remembers the JDKs it found, so each test takes a fresh copy.
    function loadResolver () {
      const file = require.resolve('./common/javaResolver')
      delete require.cache[file]
      return require(file)
    }

    // Points the home directory, the first place scanned, at a directory with these fake JDKs.
    function installFakeJdks (...names) {
      process.env.HOME = process.env.USERPROFILE = directory
      process.env.ProgramFiles = directory
      process.env.PATH = directory
      delete process.env.JAVA_HOME
      for (const name of names) write(fakeJava(name))
    }

    function fakeJava (name) {
      return path.join(directory, '.jdks', name, 'bin', JAVA_EXE)
    }

    it('knows which Java each version needs', () => {
      const { requiredJavaMajor } = loadResolver()
      const expected = { '1.8.8': 8, '1.12.2': 8, '1.16.5': 8, '1.17.1': 16, '1.18.2': 17, '1.20': 17, '1.20.4': 17, '1.20.6': 21, '1.21.11': 21, 26.1: 25, 26.4: 25 }
      for (const [version, major] of Object.entries(expected)) assert.strictEqual(requiredJavaMajor(version), major, version)
    })

    it('reads the major out of JDK names', () => {
      const { parseJavaMajor } = loadResolver()
      const expected = { 'jdk-25.0.5+8': 25, 'jdk-21.0.5.11-hotspot': 21, 'jdk-8.0.432.6-hotspot': 8, 'corretto-1.8.0_292': 8, 'jre1.8.0_513': 8, 'jdk-16.0.2': 16, 'java-17-openjdk-amd64': 17, 'java-1.8.0-openjdk': 8, 'temurin-21.jdk': 21, 'hytale-src': null }
      for (const [name, major] of Object.entries(expected)) assert.strictEqual(parseJavaMajor(name), major, name)
    })

    it('prefers Java 8, 21 and 25 over other majors that would do', () => {
      installFakeJdks('corretto-1.8.0_292', 'jdk-16.0.2', 'jdk-17.0.9', 'jdk-21.0.5.11-hotspot', 'jdk-25.0.5+8', 'tools')
      const { resolveJavaForVersion } = loadResolver()
      const jdks = { 8: 'corretto-1.8.0_292', 21: 'jdk-21.0.5.11-hotspot', 25: 'jdk-25.0.5+8' }
      const expected = { '1.8.8': 8, '1.16.5': 8, '1.17.1': 21, '1.18.2': 21, '1.21.11': 21, 26.1: 25, 26.4: 25 }
      for (const [version, major] of Object.entries(expected)) {
        assert.deepStrictEqual(resolveJavaForVersion(version), { javaBin: fakeJava(jdks[major]), major }, version)
      }
    })

    it('settles for the lowest other major that works', function () {
      if (process.platform !== 'win32') this.skip() // JDKs in /usr/lib/jvm would be found too
      installFakeJdks('jdk-16.0.2', 'jdk-17.0.9')
      const { resolveJavaForVersion } = loadResolver()
      assert.strictEqual(resolveJavaForVersion('1.16.5').major, 16)
      assert.strictEqual(resolveJavaForVersion('1.17.1').major, 16)
      assert.strictEqual(resolveJavaForVersion('1.20.4').major, 17)
      for (const version of ['1.8.8', '1.12.2', '1.20.6', '26.4']) {
        assert.deepStrictEqual(resolveJavaForVersion(version), { javaBin: 'java', major: null }, version)
      }
    })

    it('honours MC_JAVA_<major> and MC_JAVA_PATH', () => {
      installFakeJdks('jdk-21.0.5', 'mine')
      process.env.MC_JAVA_21 = path.join(directory, '.jdks', 'mine')
      assert.deepStrictEqual(loadResolver().resolveJavaForVersion('1.21.4'), { javaBin: fakeJava('mine'), major: 21 })

      write(path.join(directory, '.jdks', 'mine', 'release'), 'IMPLEMENTOR="x"\nJAVA_VERSION="25.0.5"\n')
      process.env.MC_JAVA_PATH = fakeJava('mine')
      assert.deepStrictEqual(loadResolver().resolveJavaForVersion('1.8.8'), { javaBin: fakeJava('mine'), major: 25 })

      process.env.MC_JAVA_PATH = path.join(directory, 'missing')
      assert.throws(() => loadResolver().resolveJavaForVersion('1.8.8'), /MC_JAVA_PATH/)
    })

    for (const [version, major] of [['1.8.8', 8], ['1.21.4', 21], ['26.4', 25]]) {
      it(`finds an installed JDK ${major} for ${version}`, function () {
        this.timeout(10000) // the PATH fallback runs each java it finds
        const java = loadResolver().resolveJavaForVersion(version)
        if (java.major === null) this.skip()
        if (major === 8) assert.strictEqual(java.major, 8)
        else assert.ok(java.major >= major)
        assert.ok(fs.existsSync(java.javaBin))
      })
    }

    it('sizes the heap by version', () => {
      const { getHeapBudgetMb } = loadResolver()
      const expected = {
        '1.12.2': { xms: 96, xmx: 256, estimatedRssMb: 350 },
        '1.13.2': { xms: 128, xmx: 512, estimatedRssMb: 640 },
        '1.16.5': { xms: 128, xmx: 512, estimatedRssMb: 640 },
        '1.17.1': { xms: 192, xmx: 768, estimatedRssMb: 1050 },
        '1.18.2': { xms: 192, xmx: 768, estimatedRssMb: 1250 },
        '1.20.6': { xms: 192, xmx: 768, estimatedRssMb: 1050 },
        1.21: { xms: 192, xmx: 512, estimatedRssMb: 720 },
        26.4: { xms: 192, xmx: 512, estimatedRssMb: 720 }
      }
      for (const [version, budget] of Object.entries(expected)) assert.deepStrictEqual(getHeapBudgetMb(version), budget, version)
      process.env.RUN_EXCLUDED_TESTS = '1'
      assert.strictEqual(getHeapBudgetMb('26.4').xmx, 640)
      assert.strictEqual(getHeapBudgetMb('1.18.2').xmx, 768)
    })

    it('builds the JVM arguments', () => {
      const { getJvmArgsForVersion } = loadResolver()
      const expected = {
        '1.8.8': ['-Xms96M', '-Xmx256M', SERIAL_GC, NO_PERF_DATA],
        '1.17.1': ['-Xms192M', '-Xmx768M', SERIAL_GC, NO_PERF_DATA],
        '1.18.2': ['-Xms192M', '-Xmx768M', NO_PERF_DATA],
        '1.19.4': ['-Xms192M', '-Xmx768M', SERIAL_GC, NO_PERF_DATA],
        '1.20.1': ['-Xms192M', '-Xmx768M', SERIAL_GC, C1_ONLY, NO_PERF_DATA],
        26.4: ['-Xms192M', '-Xmx512M', SERIAL_GC, C1_ONLY, NO_PERF_DATA]
      }
      for (const [version, args] of Object.entries(expected)) assert.deepStrictEqual(getJvmArgsForVersion(version), args, version)
      process.env.MC_FAST_JVM = '0'
      assert.deepStrictEqual(getJvmArgsForVersion('26.4'), ['-Xms1024M', '-Xmx1024M'])
    })

    it('uses a CDS archive on Java 17+, or has a missing one created', () => {
      installFakeJdks('corretto-1.8.0_292', 'jdk-25.0.5+8')
      const { getJvmArgsForVersion } = loadResolver()
      const cdsArchive = path.join(directory, '26.4.jsa')
      const cdsArgs = (version, options) => getJvmArgsForVersion(version, options).slice(getJvmArgsForVersion(version).length)

      assert.deepStrictEqual(cdsArgs('26.4', { cdsArchive }), [])
      assert.deepStrictEqual(cdsArgs('26.4', { cdsArchive, createCds: true }), [`-XX:ArchiveClassesAtExit=${cdsArchive}`])
      write(cdsArchive)
      assert.deepStrictEqual(cdsArgs('26.4', { cdsArchive, createCds: true }), ['-Xshare:auto', `-XX:SharedArchiveFile=${cdsArchive}`])
      assert.deepStrictEqual(cdsArgs('1.8.8', { cdsArchive, createCds: true }), [])
    })
  })

  describe('run-versions options', () => {
    const { parseOptions, externalShardCount, externalTraceMode } = require('./run-versions')

    for (const selection of [['-g', 'jukebox'], ['-gjukebox'], ['--grep', 'jukebox'], ['--grep=jukebox'], ['-f', 'jukebox'], ['-fjukebox'], ['--fgrep', 'jukebox'], ['--fgrep=jukebox']]) {
      it(`runs one server for the tests that ${selection.join(' ')} selects`, () => {
        const options = parseOptions(['--jobs', '2', '--workers', '1', '26.4', '--', ...selection])
        assert.deepStrictEqual(options.versionArgs, ['26.4'])
        assert.deepStrictEqual(options.mochaArgs, selection)
        assert.strictEqual(externalShardCount(options, 1), 1)
      })
    }

    it('shards a version whose tests are not selected by title', () => {
      for (const mochaArgs of [[], ['--', '--forbid-only']]) {
        assert.strictEqual(externalShardCount(parseOptions(['--jobs', '2', '--workers', '1', '26.4', ...mochaArgs]), 1), 2)
      }
    })

    it('keeps full traces with --keep-traces, whatever TRACE_MODE is', () => {
      process.env.TRACE_MODE = 'ring'
      assert.strictEqual(externalTraceMode(parseOptions(['--keep-traces'])), 'full')
      assert.strictEqual(externalTraceMode(parseOptions([])), 'ring')
      process.env.TRACE_MODE = 'full'
      assert.strictEqual(externalTraceMode(parseOptions([])), 'full')
      delete process.env.TRACE_MODE
      assert.strictEqual(externalTraceMode(parseOptions(['--keep-traces'])), 'full')
      assert.strictEqual(externalTraceMode(parseOptions([])), 'ring')
    })
  })

  describe('test lanes', () => {
    const { createJobs, runLanes } = require('./common/lanes')
    const { sleep } = require('../lib/promise_utils')

    const META = {
      nether: { lane: 'global', weight: 5 },
      rain: { lane: 'global', weight: 1 },
      bed: { lane: 'parallel', weight: 2 },
      dig: { lane: 'parallel', weight: 9 },
      exampleBee: { lane: 'parallel', weight: 3, group: 'examples' },
      exampleDigger: { lane: 'parallel', weight: 4, group: 'examples' }
    }
    const jobsOf = (...titles) => createJobs(titles.map(title => ({ title, file: title.split(' ')[0] })), file => META[file])
    const testsOf = jobs => jobs.flatMap(job => job.tests)

    it('makes a job of each file or group', () => {
      const jobs = jobsOf('bed sleeps', 'bed wakes', 'exampleBee', 'rain', 'exampleDigger')
      assert.deepStrictEqual(jobs.map(({ lane, weight, tests }) => ({ lane, weight, titles: tests.map(test => test.title) })), [
        { lane: 'parallel', weight: 2, titles: ['bed sleeps', 'bed wakes'] },
        { lane: 'parallel', weight: 7, titles: ['exampleBee', 'exampleDigger'] },
        { lane: 'global', weight: 1, titles: ['rain'] }
      ])
    })

    it('runs every test once, global ones on the first bot and no two of a group at a time', async () => {
      const jobs = jobsOf('rain', 'nether', 'bed', 'dig', 'exampleBee', 'exampleDigger')
      const started = []
      const ended = []
      const { outcomeOf, done } = runLanes({
        bots: ['flatbot', 'bot1', 'bot2'],
        jobs,
        runTest: async (bot, { title }) => {
          started.push({ bot, title, after: [...ended] })
          await sleep(title === 'nether' ? 50 : 5)
          ended.push(title)
          return { title }
        }
      })
      await done
      assert.deepStrictEqual(started.slice(0, 3).map(({ bot, title }) => `${bot} ${title}`), ['flatbot nether', 'bot1 dig', 'bot2 exampleBee'])
      assert.deepStrictEqual(ended.sort(), testsOf(jobs).map(test => test.title).sort())
      const startOf = title => started.find(start => start.title === title)
      assert.strictEqual(startOf('rain').bot, 'flatbot')
      assert.ok(startOf('rain').after.includes('nether'))
      assert.ok(startOf('exampleDigger').after.includes('exampleBee'))
      for (const test of testsOf(jobs)) assert.deepStrictEqual(await outcomeOf(test), { title: test.title })
    })

    it('has the first bot join the others once the global tests are done', async () => {
      const jobs = jobsOf('rain', 'dig', 'bed')
      const bots = new Map()
      await runLanes({
        bots: ['flatbot', 'bot1'],
        jobs,
        runTest: async (bot, { title }) => {
          bots.set(title, bot)
          await sleep(title === 'dig' ? 50 : 5)
        }
      }).done
      assert.deepStrictEqual(Object.fromEntries(bots), { rain: 'flatbot', dig: 'bot1', bed: 'flatbot' })
    })
  })

  describe('server cache', () => {
    const serverCache = require('./common/serverCache')
    beforeEach(() => { process.env.MC_SERVER_CACHE_DIR = path.join(directory, 'cache') })

    const serverJar = version => path.join(process.env.MC_SERVER_JAR_DIR || path.join(__dirname, '..', 'server_jars'), `minecraft_server.${version}.jar`)

    it('unpacks bundlers into one deduplicated classpath', function () {
      this.timeout(60000)
      const versions = ['26.3', '26.4']
      if (!versions.every(version => fs.existsSync(serverJar(version)))) this.skip()

      const servers = versions.map(version => serverCache.ensureBundlerClasspath(version, serverJar(version)))
      for (const [i, { mainClass, classpath }] of servers.entries()) {
        assert.strictEqual(mainClass, 'net.minecraft.server.Main')
        assert.strictEqual(path.basename(classpath[0]), `server-${versions[i]}.jar`)
        assert.ok(classpath.length > 20)
        for (const jar of classpath) assert.ok(fs.existsSync(jar), jar)
      }
      const jars = fs.readdirSync(process.env.MC_SERVER_CACHE_DIR, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
      const unique = new Set(servers.flatMap(({ classpath }) => classpath))
      assert.strictEqual(jars.length, unique.size)
      assert.ok(unique.size < servers[0].classpath.length + servers[1].classpath.length)

      const unpackedAt = fs.statSync(servers[1].classpath[0]).mtimeMs
      assert.deepStrictEqual(serverCache.ensureBundlerClasspath('26.4', serverJar('26.4')), servers[1])
      assert.strictEqual(fs.statSync(servers[1].classpath[0]).mtimeMs, unpackedAt)
    })

    it('returns null for a jar that is not a bundler', function () {
      if (!fs.existsSync(serverJar('1.17.1'))) this.skip()
      assert.strictEqual(serverCache.ensureBundlerClasspath('1.17.1', serverJar('1.17.1')), null)
    })

    it('rejects a file that is not a zip', () => {
      const jar = path.join(directory, 'broken.jar')
      write(jar, 'x'.repeat(100))
      assert.throws(() => serverCache.ensureBundlerClasspath('26.4', jar), /broken\.jar: not a zip file/)
    })

    it('saves a world without its lock and players, and copies it over a server\'s world', () => {
      const source = path.join(directory, 'source')
      const target = path.join(directory, 'target')
      const kept = ['level.dat', path.join('region', 'r.0.0.mca'), path.join('data', 'stats')]
      for (const file of kept) write(path.join(source, 'world', file), file)
      for (const file of ['session.lock', 'playerdata/a.dat', 'advancements/a.json', 'stats/a.json', 'players/data/a.dat']) write(path.join(source, 'world', file))
      write(path.join(target, 'world', 'leftover'))

      assert.strictEqual(serverCache.copyWorldTemplate('26.4', target), false)
      assert.deepStrictEqual(fs.readdirSync(path.join(target, 'world')), ['leftover'])

      assert.strictEqual(serverCache.saveWorldTemplate('26.4', source), true)
      assert.strictEqual(serverCache.saveWorldTemplate('26.4', source), false)
      assert.deepStrictEqual(fs.readdirSync(path.dirname(serverCache.getWorldTemplateDir('26.4'))), ['world'])

      assert.strictEqual(serverCache.copyWorldTemplate('26.4', target), true)
      for (const dir of [serverCache.getWorldTemplateDir('26.4'), path.join(target, 'world')]) {
        const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true })
          .filter(entry => entry.isFile())
          .map(entry => path.relative(dir, path.join(entry.parentPath, entry.name)))
        assert.deepStrictEqual(files.sort(), [...kept].sort())
      }
    })

    it('drops a session.lock that ended up in the template', () => {
      const template = serverCache.getWorldTemplateDir('1.8.8')
      write(path.join(template, 'level.dat'))
      write(path.join(template, 'session.lock'))
      serverCache.copyWorldTemplate('1.8.8', directory)
      assert.deepStrictEqual(fs.readdirSync(path.join(directory, 'world')), ['level.dat'])
    })
  })
})

/* eslint-env mocha */

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

describe('packet trace', () => {
  const RECORDS = 40
  const CHUNK_BYTES = 800000
  let directory
  beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-')) })
  afterEach(() => { fs.rmSync(directory, { recursive: true, force: true }) })

  // Records posted before an immediate process.exit must still reach disk.
  const child = `
    const trace = require(${JSON.stringify(path.resolve(__dirname, 'common/trace.js'))})
    const data = Buffer.alloc(${CHUNK_BYTES}, 1)
    const start = process.hrtime.bigint()
    for (let i = 0; i < ${RECORDS}; i++) trace.packet('S2C', 'map_chunk_bulk', { i, data })
    trace.log('done', { n: BigInt(${RECORDS}) })
    process.stdout.write(String(Number(process.hrtime.bigint() - start) / 1e6))
    process.exit(0)
  `

  it('does not block the caller and loses nothing on exit', function () {
    this.timeout(60000)
    const file = path.join(directory, 'trace.jsonl')
    const elapsedMs = Number(execFileSync(process.execPath, ['-e', child], { env: { ...process.env, TRACE_MODE: 'full', TRACE: file } }))

    assert.ok(elapsedMs < 500, `emitting ${RECORDS} records blocked the caller for ${elapsedMs}ms`)

    const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n')
    assert.strictEqual(lines.length, RECORDS + 1)

    const record = JSON.parse(lines[0])
    assert.strictEqual(typeof record.ts, 'number')
    delete record.ts
    const expected = { type: 'PACKET', dir: 'S2C', name: 'map_chunk_bulk', data: { i: 0, data: Buffer.alloc(CHUNK_BYTES, 1) } }
    assert.strictEqual(JSON.stringify(record), JSON.stringify(expected))

    assert.strictEqual(lines[RECORDS].slice(lines[RECORDS].indexOf('"type"')), `"type":"LOG","msg":"done","args":{"n":"${RECORDS}"}}`)
  })

  it('does not hang process exit when the output path cannot be opened', function () {
    this.timeout(10000)
    const script = `require(${JSON.stringify(path.resolve(__dirname, 'common/trace.js'))}).log('test'); process.exit(0)`
    execFileSync(process.execPath, ['-e', script], {
      env: { ...process.env, TRACE_MODE: 'full', TRACE: directory },
      timeout: 5000
    })
  })

  describe('in ring mode', function () {
    this.timeout(10000)

    // Runs the body in a child process with a ring trace, returning what it printed as JSON and
    // the records of the file it flushed. Any worker thread fails the child.
    function runRing (body, env = {}) {
      const file = path.join(directory, 'ring.jsonl')
      const script = `
        require('worker_threads').Worker = class { constructor () { throw new Error('worker spawned') } }
        const trace = require(${JSON.stringify(path.resolve(__dirname, 'common/trace.js'))})
        const print = value => process.stdout.write(JSON.stringify(value))
        ${body}
      `
      const childEnv = { ...process.env, TRACE: file, TRACE_MODE: 'ring', TRACE_KEEP: '', TRACE_CHUNKS: '', TRACE_RING_SIZE: '', ...env }
      const out = execFileSync(process.execPath, ['-e', script], { env: childEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      return { file, output: out && JSON.parse(out), records: () => readRecords(file) }
    }

    function readRecords (file) {
      return fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
    }

    it('writes nothing to disk unless flushed', () => {
      const { output } = runRing(`
        trace.beginTest('digging')
        trace.packet('S2C', 'map_chunk', { x: 1, chunkData: Buffer.alloc(${CHUNK_BYTES}) })
        const before = trace.getStats()
        trace.clear()
        trace.flushToFile()
        print([before, trace.getStats()])
      `)
      assert.deepStrictEqual(output, [
        { mode: 'ring', buffered: 2, bytesWritten: 0 },
        { mode: 'ring', buffered: 0, bytesWritten: 0 }
      ])
      assert.deepStrictEqual(fs.readdirSync(directory), [])
    })

    const payloads = `
      const light = new Array(2048).fill(15)
      trace.packet('S2C', 'map_chunk', { x: 1, chunkData: Buffer.alloc(5000), skyLight: [light, light], mask: new BigInt64Array(64) })
      trace.packet('S2C', 'custom_payload', { id: 7n, data: Buffer.from([1, 2]), mask: new BigInt64Array([3n]) })
      trace.flushToFile()
    `

    it('records large payloads by size and small ones whole', () => {
      const [chunk, small] = runRing(payloads).records().map(record => record.data)
      assert.deepStrictEqual(chunk, { x: 1, chunkData: { _bytes: 5000 }, skyLight: [{ _items: 2048 }, { _items: 2048 }], mask: { _bytes: 512 } })
      assert.deepStrictEqual(small, { id: '7', data: { type: 'Buffer', data: [1, 2] }, mask: ['3'] })
    })

    it('keeps large payloads whole with TRACE_CHUNKS=1', () => {
      const [chunk] = runRing(payloads, { TRACE_CHUNKS: '1' }).records().map(record => record.data)
      assert.strictEqual(chunk.chunkData.data.length, 5000)
      assert.strictEqual(chunk.skyLight[1].length, 2048)
      assert.strictEqual(chunk.mask.length, 64)
    })

    it('evicts the oldest records first', () => {
      const { records, output } = runRing(`
        for (let i = 0; i < 8; i++) trace.log('tick', { i })
        print(trace.getStats())
        trace.flushToFile()
      `, { TRACE_RING_SIZE: '3' })
      assert.strictEqual(output.buffered, 3)
      assert.deepStrictEqual(records().map(record => record.args.i), [5, 6, 7])
    })

    it('records values as they were when traced', () => {
      const { records } = runRing(`
        const data = { item: { count: 1 } }
        trace.write('MODEL', 'updateSlot', data)
        data.item.count = 2
        trace.flushToFile()
      `)
      assert.strictEqual(records()[0].data.item.count, 1)
    })

    it('collects each failure of a run in the file, replacing a previous run', () => {
      const stale = path.join(directory, 'ring.jsonl')
      fs.writeFileSync(stale, 'stale\n')
      const { file, records, output } = runRing(`
        for (const name of ['first', 'passing', 'second']) {
          trace.beginTest(name)
          trace.packet('C2S', 'chat', { message: name })
          if (name === 'passing') trace.clear()
          else trace.flushToFile()
        }
        print(trace.getStats())
      `)
      const summary = records().map(({ ts, ...record }) => {
        assert.strictEqual(typeof ts, 'number')
        return record
      })
      assert.deepStrictEqual(summary, ['first', 'second'].flatMap(name => [
        { type: 'LOG', msg: 'test started', args: { name } },
        { type: 'PACKET', dir: 'C2S', name: 'chat', data: { message: name } }
      ]))
      assert.deepStrictEqual(output, { mode: 'ring', buffered: 0, bytesWritten: fs.statSync(file).size })
    })

    it('flushes to a given path, creating its directory', () => {
      const target = path.join(directory, 'failures', 'nether.jsonl')
      runRing(`trace.log('done'); trace.flushToFile(${JSON.stringify(target)})`)
      assert.strictEqual(readRecords(target)[0].msg, 'done')
      assert.deepStrictEqual(fs.readdirSync(directory), ['failures'])
    })

    it('streams in full when TRACE_KEEP=1', () => {
      const script = `const trace = require(${JSON.stringify(path.resolve(__dirname, 'common/trace.js'))}); trace.log('kept'); process.exit(0)`
      const file = path.join(directory, 'kept.jsonl')
      execFileSync(process.execPath, ['-e', script], { env: { ...process.env, TRACE: file, TRACE_MODE: 'ring', TRACE_KEEP: '1' }, stdio: 'ignore' })
      assert.strictEqual(readRecords(file)[0].msg, 'kept')
    })
  })
})

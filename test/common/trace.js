// Writes one JSON stream for analysis with jq afterwards (path is printed when first opened;
// override it with TRACE=<file>):
//   {"ts":...,"type":"PACKET","dir":"S2C"|"C2S","name":<packet>,"data":{...}}   raw packets
//   {"ts":...,"type":"MODEL","name":"updateSlot","data":{...}}  inventory model writes
//   {"ts":...,"type":"LOG","msg":<message>,"args":{...}}        test boundaries & harness setup stages
//
// Two modes, chosen by TRACE_MODE:
//   full (default)  every record is streamed to the file. TRACE_KEEP=1 forces this mode.
//   ring            only the last TRACE_RING_SIZE (4000) records are kept, in memory, and nothing
//                   reaches the disk unless flushToFile() is called. Payloads over 256 bytes are
//                   recorded by size only ({"_bytes":n}, or {"_items":n} for number arrays such
//                   as chunk light); TRACE_CHUNKS=1 keeps them whole.
//
// In full mode serialization must never run on the bot's thread: a burst of chunk
// packets would stall its event loop. `pending` is the number of records posted but
// not yet on disk and must reach zero before the process exits.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads')

// pid keeps concurrent mocha processes (one per version in CI) from sharing a file
const file = process.env.TRACE ?? path.join(os.tmpdir(), `mineflayer-trace-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}.jsonl`)

if (!isMainThread) {
  const { file, pending } = workerData
  const stream = fs.createWriteStream(file, { flags: 'w' })
  const fail = (err) => {
    Atomics.store(pending, 1, 1)
    Atomics.notify(pending, 0)
    console.error(`trace write failed: ${err.message}`)
  }
  stream.on('error', fail)
  const BYTE_STR = Array.from({ length: 256 }, (_, i) => String(i))
  const BYTE_COMMA = Array.from({ length: 256 }, (_, i) => `,${i}`)
  // Serialize Uint8Arrays/Buffers directly into Buffer's {"type":"Buffer","data":[...]} JSON
  // without allocating an N-element JS array or invoking a JSON.stringify replacer per byte.
  const stringifyBuffer = (buf) => {
    const len = buf.length
    if (len === 0) return '{"type":"Buffer","data":[]}'
    const parts = ['{"type":"Buffer","data":[', BYTE_STR[buf[0]]]
    const CHUNK = 4096
    for (let i = 1; i < len; i += CHUNK) {
      const end = Math.min(i + CHUNK, len)
      let s = ''
      for (let j = i; j < end; j++) s += BYTE_COMMA[buf[j]]
      parts.push(s)
    }
    parts.push(']}')
    return parts.join('')
  }
  const stringify = (value) => {
    if (value === null) return 'null'
    const t = typeof value
    if (t === 'string') return JSON.stringify(value)
    if (t === 'number') return Number.isFinite(value) ? String(value) : 'null'
    if (t === 'boolean') return value ? 'true' : 'false'
    if (t === 'bigint') return `"${value.toString()}"`
    if (t !== 'object') return undefined
    if (value instanceof Uint8Array) return stringifyBuffer(value)
    if (typeof value.toJSON === 'function') return stringify(value.toJSON())
    if (Array.isArray(value)) {
      let out = '['
      for (let i = 0; i < value.length; i++) {
        if (i > 0) out += ','
        const item = stringify(value[i])
        out += item === undefined ? 'null' : item
      }
      return out + ']'
    }
    let out = '{'
    let first = true
    for (const k in value) {
      if (!Object.prototype.hasOwnProperty.call(value, k)) continue
      const item = stringify(value[k])
      if (item === undefined) continue
      if (!first) out += ','
      first = false
      out += JSON.stringify(k) + ':' + item
    }
    return out + '}'
  }
  parentPort.on('message', (record) => {
    if (Atomics.load(pending, 1)) return
    try {
      stream.write(`${stringify(record)}\n`, () => {
        Atomics.sub(pending, 0, 1)
        Atomics.notify(pending, 0)
      })
    } catch (err) {
      fail(err)
    }
  })
} else {
  const ringMode = process.env.TRACE_MODE === 'ring' && process.env.TRACE_KEEP !== '1'
  const { emit, flushToFile, clear, getStats } = ringMode ? createRing() : createStream()

  function createStream () {
    let worker
    let pending
    const getWorker = () => {
      if (worker) return worker
      pending = new Int32Array(new SharedArrayBuffer(8))
      worker = new Worker(__filename, { workerData: { file, pending } })
      worker.unref()
      worker.on('error', err => {
        Atomics.store(pending, 1, 1)
        console.error(`trace worker failed: ${err.message}`)
      })
      console.error(`trace: ${file}`)
      process.on('exit', () => {
        let n
        const deadline = Date.now() + 10000
        while ((n = Atomics.load(pending, 0)) > 0 && !Atomics.load(pending, 1)) {
          if (Date.now() >= deadline) {
            console.error(`trace flush timed out with ${n} records pending`)
            break
          }
          Atomics.wait(pending, 0, n, 100)
        }
      })
      return worker
    }

    return {
      emit (record) {
        const w = getWorker()
        Atomics.add(pending, 0, 1)
        try {
          w.postMessage({ ts: Date.now(), ...record })
        } catch (err) {
          Atomics.sub(pending, 0, 1)
          throw err
        }
      },
      // every record is already on its way to the file
      flushToFile () {},
      clear () {},
      getStats: () => ({
        mode: 'full',
        buffered: pending ? Atomics.load(pending, 0) : 0,
        bytesWritten: worker ? fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0 : 0
      })
    }
  }

  function createRing () {
    const MAX_PAYLOAD = 256
    const size = Number(process.env.TRACE_RING_SIZE || 4000)
    if (!Number.isInteger(size) || size < 1) throw new Error(`Invalid TRACE_RING_SIZE: ${process.env.TRACE_RING_SIZE} (expected a positive integer)`)
    const keepPayloads = process.env.TRACE_CHUNKS === '1'
    const ring = new Array(size)
    const flushedTo = new Set()
    let next = 0
    let buffered = 0
    let bytesWritten = 0

    // Copies a value into plain JSON data. Records outlive the packets they came from, so a
    // reference would show later mutations and keep the whole packet's memory alive.
    const snapshot = (value) => {
      if (typeof value === 'bigint') return value.toString()
      if (value === null || typeof value !== 'object') return value
      if (ArrayBuffer.isView(value)) {
        if (value.byteLength > MAX_PAYLOAD && !keepPayloads) return { _bytes: value.byteLength }
        return value instanceof Uint8Array ? Buffer.from(value) : Array.from(value, snapshot)
      }
      if (Array.isArray(value)) {
        // protodef decodes chunk light into plain arrays of 2048 numbers
        if (value.length > MAX_PAYLOAD && typeof value[0] === 'number' && !keepPayloads) return { _items: value.length }
        return value.map(snapshot)
      }
      if (typeof value.toJSON === 'function') return snapshot(value.toJSON())
      const copy = {}
      for (const key of Object.keys(value)) copy[key] = snapshot(value[key])
      return copy
    }

    const clear = () => {
      ring.fill(undefined)
      next = 0
      buffered = 0
    }

    return {
      emit (record) {
        ring[next] = snapshot({ ts: Date.now(), ...record })
        next = (next + 1) % size
        if (buffered < size) buffered++
      },
      // Moves the buffered records to the file. The first flush of a path replaces the file and
      // later ones append to it, so one run's failures end up together in order.
      flushToFile (targetPath = file) {
        if (buffered === 0) return
        const oldest = (next - buffered + size) % size
        let lines = ''
        for (let i = 0; i < buffered; i++) lines += `${JSON.stringify(ring[(oldest + i) % size])}\n`
        try {
          fs.mkdirSync(path.dirname(targetPath), { recursive: true })
          fs.writeFileSync(targetPath, lines, { flag: flushedTo.has(targetPath) ? 'a' : 'w' })
        } catch (err) {
          console.error(`trace write failed: ${err.message}`)
          return
        }
        if (!flushedTo.has(targetPath)) console.error(`trace: ${targetPath}`)
        flushedTo.add(targetPath)
        bytesWritten += Buffer.byteLength(lines)
        clear()
      },
      clear,
      getStats: () => ({ mode: 'ring', buffered, bytesWritten })
    }
  }

  function write (type, name, data = null) {
    emit({ type, name, data })
  }

  function packet (dir, name, data, bot) {
    emit({ type: 'PACKET', dir, name, bot, data })
  }

  function log (msg, args) {
    emit({ type: 'LOG', msg, args })
  }

  function beginTest (name) {
    log('test started', { name })
  }

  module.exports = { write, packet, log, beginTest, flushToFile, clear, getStats }
}

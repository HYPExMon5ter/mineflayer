// Writes one JSON stream for analysis with jq afterwards (path is printed when first opened;
// override it with TRACE=<file>):
//   {"ts":...,"type":"PACKET","dir":"S2C"|"C2S","name":<packet>,"data":{...}}   raw packets
//   {"ts":...,"type":"MODEL","name":"updateSlot","data":{...}}  inventory model writes
//   {"ts":...,"type":"LOG","msg":<message>,"args":{...}}        test boundaries & harness setup stages
//
// Serialization must never run on the bot's thread: a burst of chunk packets
// would stall its event loop. `pending` is the number of records posted but not
// yet on disk and must reach zero before the process exits.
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

  function emit (record) {
    const w = getWorker()
    Atomics.add(pending, 0, 1)
    try {
      w.postMessage({ ts: Date.now(), ...record })
    } catch (err) {
      Atomics.sub(pending, 0, 1)
      throw err
    }
  }

  function write (type, name, data = null) {
    emit({ type, name, data })
  }

  function packet (dir, name, data) {
    emit({ type: 'PACKET', dir, name, data })
  }

  function log (msg, args) {
    emit({ type: 'LOG', msg, args })
  }

  module.exports = { write, packet, log }
}

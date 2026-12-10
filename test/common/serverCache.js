// Files that vanilla test servers share between versions, runs and parallel workers, kept in
// MC_SERVER_CACHE_DIR (default test/server_cache):
//   versions/, libraries/              jars unpacked from the 1.18+ bundler jars, one copy of each
//   worlds-<revision>/<version>/world/ pre-generated world each server starts on a copy of
// Everything is written under a temporary name and renamed into place, so a file or world that
// exists is complete.
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')

// What a server running on the world leaves in it that must not reach the next one. 26.1 moved
// the player files into players/.
const VOLATILE_WORLD_FILES = new Set(['session.lock', 'playerdata', 'advancements', 'stats', 'players'])

// Raise it when the worlds to save change, so that none saved before is used
const WORLD_REVISION = 2

function cacheRoot () {
  return process.env.MC_SERVER_CACHE_DIR || path.join(__dirname, '..', 'server_cache')
}

function temporaryName (target) {
  return `${target}.${process.pid}.${crypto.randomUUID()}.tmp`
}

// Moves a finished temporary file or directory into place. Returns false when another process
// got there first: Windows does not replace a jar that a running server has open, and no
// platform replaces a directory.
function moveIntoPlace (temporary, target, attempts = 10) {
  try {
    fs.renameSync(temporary, target)
    return true
  } catch (err) {
    // Windows refuses to move files that something else, such as a virus scanner, is reading
    if (err.code === 'EPERM' && attempts > 1 && !fs.existsSync(target)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
      return moveIntoPlace(temporary, target, attempts - 1)
    }
    fs.rmSync(temporary, { recursive: true, force: true })
    if (!fs.existsSync(target)) throw err
    return false
  }
}

function readAt (fd, position, length) {
  const buffer = Buffer.alloc(length)
  const read = fs.readSync(fd, buffer, 0, length, position)
  if (read !== length) throw new Error('unexpected end of file')
  return buffer
}

// Calls use() with a function that returns a zip entry's content, or null without that entry.
function withZip (file, use) {
  const fd = fs.openSync(file, 'r')
  try {
    const fileSize = fs.fstatSync(fd).size
    // the end record is last, followed only by a comment of up to 64 KiB
    const tail = readAt(fd, Math.max(0, fileSize - 22 - 0xffff), Math.min(fileSize, 22 + 0xffff))
    const end = tail.lastIndexOf('PK\x05\x06')
    if (end === -1) throw new Error('not a zip file')
    const directory = readAt(fd, tail.readUInt32LE(end + 16), tail.readUInt32LE(end + 12))
    const entries = new Map()
    for (let at = 0; at < directory.length;) {
      const nameEnd = at + 46 + directory.readUInt16LE(at + 28)
      entries.set(directory.toString('utf8', at + 46, nameEnd), {
        method: directory.readUInt16LE(at + 10),
        compressedSize: directory.readUInt32LE(at + 20),
        offset: directory.readUInt32LE(at + 42)
      })
      at = nameEnd + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32)
    }
    return use(name => {
      const entry = entries.get(name)
      if (!entry) return null
      // the local header's extra field can differ in length from the central directory's
      const header = readAt(fd, entry.offset, 30)
      const start = entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28)
      const data = readAt(fd, start, entry.compressedSize)
      return entry.method === 0 ? data : zlib.inflateRawSync(data)
    })
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err.message}`, { cause: err })
  } finally {
    fs.closeSync(fd)
  }
}

// Unpacks the jars of a 1.18+ bundler jar that the cache lacks and returns what to launch the
// server with, or null when the jar is not a bundler (1.17.1 and older).
function ensureBundlerClasspath (mcVersion, serverJarPath) {
  return withZip(serverJarPath, readEntry => {
    const mainClass = readEntry('META-INF/main-class')
    if (!mainClass) return null

    const unpack = kind => {
      const list = readEntry(`META-INF/${kind}.list`)
      if (!list) throw new Error(`the ${mcVersion} bundler has no ${kind}.list`)
      return list.toString('utf8').split('\n').filter(line => line.trim()).map(line => {
        const [sha256, , file] = line.trim().split('\t')
        const target = path.join(cacheRoot(), kind, file)
        if (fs.existsSync(target)) return target
        const content = readEntry(`META-INF/${kind}/${file}`)
        if (!content) throw new Error(`the ${mcVersion} bundler has no ${file}`)
        if (crypto.createHash('sha256').update(content).digest('hex') !== sha256) throw new Error(`${file} is corrupt`)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        const temporary = temporaryName(target)
        fs.writeFileSync(temporary, content)
        moveIntoPlace(temporary, target)
        return target
      })
    }
    return { mainClass: mainClass.toString('utf8').trim(), classpath: [...unpack('versions'), ...unpack('libraries')] }
  })
}

function getWorldTemplateDir (mcVersion) {
  return path.join(cacheRoot(), `worlds-${WORLD_REVISION}`, mcVersion, 'world')
}

function copyWorld (source, target) {
  fs.cpSync(source, target, {
    recursive: true,
    filter: file => !VOLATILE_WORLD_FILES.has(path.relative(source, file))
  })
}

// Replaces the server's world with a copy of the template. Returns false, leaving the server as
// it was, when the version has no template yet.
function copyWorldTemplate (mcVersion, targetServerDir) {
  const template = getWorldTemplateDir(mcVersion)
  if (!fs.existsSync(template)) return false
  const world = path.join(targetServerDir, 'world')
  fs.rmSync(world, { recursive: true, force: true })
  copyWorld(template, world)
  return true
}

// Makes a stopped server's world the version's template. Returns false when the version already
// has one: workers of the same version all try, and the first wins.
function saveWorldTemplate (mcVersion, sourceServerDir) {
  const template = getWorldTemplateDir(mcVersion)
  if (fs.existsSync(template)) return false
  const temporary = temporaryName(template)
  copyWorld(path.join(sourceServerDir, 'world'), temporary)
  return moveIntoPlace(temporary, template)
}

module.exports = { ensureBundlerClasspath, getWorldTemplateDir, copyWorldTemplate, saveWorldTemplate }

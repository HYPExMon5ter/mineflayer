const mineflayer = require('mineflayer')
const { Vec3 } = require('vec3')
const { once, onceWithCleanup, withTimeout } = require('../../lib/promise_utils')

module.exports = () => async (bot) => {
  // Joins spawnbot, runs the step with it, and has it leave however the step ends
  async function withSpawnBot (step, attemptsLeft = 3) {
    const spawnBot = mineflayer.createBot({
      username: 'spawnbot',
      viewDistance: 'tiny',
      port: bot.test.port,
      host: '127.0.0.1',
      version: bot.version
    })
    let spawned = false
    spawnBot.once('spawn', () => { spawned = true })
    const ended = onceWithCleanup(spawnBot, 'end').then(([reason]) => { throw new Error(`spawnbot disconnected (${reason})`) })
    let error
    try {
      await Promise.race([step(spawnBot), ended])
    } catch (err) {
      error = err
    }
    // A 1.19 server can drop a bot that logs in (see connect() in externalTest.js)
    const dropped = spawnBot._client.ended && !spawned
    const stalled = await isStalled(spawnBot)
    await leave(spawnBot, stalled)
    if (!error) return
    if (attemptsLeft === 1 || !(dropped || stalled)) throw error
    console.log(`  ${stalled ? 'stalled' : 'dropped'} connection of spawnbot: ${error.message}`)
    await withSpawnBot(step, attemptsLeft - 1)
  }

  // A 1.12.2–1.20.1 server can stop reading a new connection for good (docs/AUDIT.md, "Stalled
  // example connections"). It then answers nothing at all, not only what a step waits for.
  async function isStalled (spawnBot) {
    if (!bot.test.connectionsCanStall() || spawnBot._client.ended) return false
    return withTimeout(spawnBot._client.requestStatistics(), 5000).then(() => false, () => !spawnBot._client.ended)
  }

  // Resolves once the server has processed the disconnection, which a stalled one does not notice
  async function leave (spawnBot, stalled) {
    const left = bot.players.spawnbot && onceWithCleanup(bot, 'playerLeft', { timeout: 20000, checkCondition: player => player.username === 'spawnbot' })
    spawnBot.end()
    if (stalled) {
      bot.chat('/kick spawnbot')
      await bot.test.awaitCommandsProcessed('spawnbot-kicked') // it must not kick the next spawnbot
    }
    await left
  }

  // Runs the async action in spawnbot's spawn listener
  const onSpawn = (spawnBot, action) => withTimeout(new Promise(resolve => {
    spawnBot.once('spawn', () => resolve(action()))
  }), 30000)

  // Test spawn event on login
  await withSpawnBot(async (spawnBot) => {
    await once(spawnBot, 'spawn')
    const received = onceWithCleanup(spawnBot.inventory, 'updateSlot', { timeout: 10000, checkCondition: (slot, oldItem, newItem) => newItem?.name === 'snowball' })
    bot.chat('/give spawnbot snowball 16')
    await received
  })

  const center = bot.entity.position.floored()
  const x = (center.x >> 4) * 16 + 8
  const z = (center.z >> 4) * 16 + 8
  const y = bot.test.groundY
  const chestPosition = new Vec3(x - 1, y + 1, z)

  await withSpawnBot(async (spawnBot) => {
    // A spawn listener can use items at once: 1.21.4+ servers ignore item use until the client
    // has reported its level loaded, which must therefore happen before spawn is announced.
    await onSpawn(spawnBot, async () => {
      if (spawnBot.heldItem?.name !== 'snowball') throw new Error(`spawned holding ${spawnBot.heldItem?.name}`)
      const thrown = onceWithCleanup(spawnBot, 'entitySpawn', { timeout: 10000, checkCondition: entity => /snowball/i.test(entity.name) })
      spawnBot.activateItem()
      await thrown.catch(() => { throw new Error('the server ignored an item used on spawn') })
    })

    // Have the bot rejoin facing a chest at eye level, centred in the chunk so that the terrain
    // under the bot and the chest arrive together.
    // Operators bypass spawn protection, which would otherwise refuse the click this close to spawn
    bot.chat('/op spawnbot')
    // Earlier tests can leave holes outside the area the world reset restores
    bot.chat(`/fill ${x - 2} ${y - 1} ${z - 1} ${x + 1} ${y - 1} ${z + 1} stone`)
    bot.chat(`/fill ${x - 2} ${y} ${z - 1} ${x + 1} ${y + 2} ${z + 1} air`)
    // setBlock would take the chest of an earlier attempt, which the fill removes, for the new one
    if (bot.blockAt(chestPosition).name !== 'air') {
      await onceWithCleanup(bot.world, `blockUpdate:${chestPosition}`, { timeout: 10000, checkCondition: (oldBlock, newBlock) => newBlock?.name === 'air' })
    }
    await bot.test.setBlock({ ...chestPosition, blockName: 'chest' })
    const standing = new Vec3(x + 0.5, y, z + 0.5)
    const moved = onceWithCleanup(spawnBot, 'forcedMove', { timeout: 10000, checkCondition: () => spawnBot.entity.position.distanceTo(standing) < 0.01 })
    bot.chat(`/tp spawnbot ${standing.x} ${standing.y} ${standing.z} 90 0`)
    await moved
  })

  // A spawn listener can activate a block at once: servers refuse block interactions until the
  // client confirms their latest teleport (and, on 1.21.4+, reports its level loaded). The bot
  // spawns facing the chest, so activating the face under its crosshair needs no turn.
  await withSpawnBot(spawnBot => onSpawn(spawnBot, async () => {
    // 1.21.4+ spawn waits for the chunk under the bot, which holds the chest. Earlier versions
    // announce spawn without waiting for terrain, so there the chest is clicked once it loads.
    const seesChest = () => spawnBot.blockAt(chestPosition)?.name === 'chest'
    if (!seesChest() && !spawnBot.supportFeature('sendsPlayerLoadedPacket')) {
      await onceWithCleanup(spawnBot, 'chunkColumnLoad', { timeout: 10000, checkCondition: seesChest })
        .catch(() => {}) // the next check reports what is there instead
    }
    const chest = spawnBot.blockAtCursor(4)
    if (!chest?.position.equals(chestPosition) || !seesChest()) {
      const { position, yaw, pitch } = spawnBot.entity
      throw new Error(`spawned facing ${chest?.name ?? 'nothing'} at ${chest?.position}, from ${position} yaw ${yaw} pitch ${pitch}, with ${spawnBot.blockAt(chestPosition)?.name} at ${chestPosition}`)
    }
    let windowOpened = false
    spawnBot._client.once('open_window', () => { windowOpened = true })
    // The server answers every block click with the clicked block, after opening the chest if it accepted the click
    const answered = onceWithCleanup(spawnBot._client, 'block_change', { timeout: 10000, checkCondition: packet => chestPosition.equals(new Vec3(packet.location.x, packet.location.y, packet.location.z)) })
    await spawnBot.activateBlock(chest, new Vec3(1, 0, 0), chest.intersect.minus(chest.position))
    await answered.catch(() => { throw new Error('the server did not answer a block activated on spawn') })
    if (!windowOpened) throw new Error('the server refused a block activated on spawn')
  }))

  // Test spawn event on death
  bot.test.sayEverywhere(`/kill ${bot.username}`)
  await once(bot, 'spawn')
}

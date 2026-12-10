const assert = require('assert')
const Vec3 = require('vec3')
const { sleep, onceWithCleanup } = require('../../lib/promise_utils')

module.exports = () => async (bot) => {
  // Test spawn event on death
  const Item = require('prismarine-item')(bot.registry)
  const portalName = bot.registry.blocksByName.nether_portal ? 'nether_portal' : 'portal'

  let signItem = null
  for (const name in bot.registry.itemsByName) {
    if (name.includes('sign') && !name.includes('hanging')) signItem = bot.registry.itemsByName[name]
  }
  assert.notStrictEqual(signItem, null)

  // A dimension change puts the player on portal cooldown for 10 ticks, and the server
  // refreshes that cooldown every tick the player stands in any portal, so the bot must be
  // clear of every portal for more than 10 ticks before it enters the next one. Servers that
  // cannot sprint through them send update_time every 20 ticks, so two of them prove at least 20
  // ticks have passed. Generating the Nether can stall an old server for over 10 seconds. 1.8 counts
  // the bot's movement packets instead, which a server that catches up on ticks gets fewer of.
  const portalCooldown = async () => {
    if (bot.registry.version['>=']('1.20.3')) return bot.test.sprintTicks(25)
    const serverTicks = async () => {
      await onceWithCleanup(bot, 'time', { timeout: 30000 })
      await onceWithCleanup(bot, 'time', { timeout: 30000 })
    }
    await Promise.all([serverTicks(), bot.waitForTicks(20)])
  }
  // A failed attempt leaves its portal standing until the next reset's fills
  // remove it, and the reset teleports the bot to the origin first. Portals
  // therefore never go at the origin, and stay inside the fill area so the
  // reset removes them.
  const spots = [new Vec3(4, 0, 0), new Vec3(-4, 0, 0), new Vec3(0, 0, 4), new Vec3(0, 0, -4)]
  bot.test.netherAttempts ??= 0
  const attempt = bot.test.netherAttempts++
  const spot = spots[attempt % spots.length]
  // Only a retry can still be on portal cooldown from an earlier dimension change.
  let cooldown = attempt > 0 ? portalCooldown() : Promise.resolve()
  await bot.test.teleport(new Vec3(spot.x, bot.test.groundY, spot.z))
  await cooldown
  // The server sends the arrival teleport with the respawn but update_health, which
  // emits spawn, only on a later tick: the teleport may be answered before or after
  // spawn, so wait for both once the dimension has changed.
  let changedDimension = false
  bot.once('respawn', () => { changedDimension = true })
  const afterDimensionChange = { timeout: 30000, checkCondition: () => changedDimension }
  const arrive = Promise.all([
    onceWithCleanup(bot, 'spawn', afterDimensionChange),
    onceWithCleanup(bot, 'forcedMove', afterDimensionChange)
  ])
  bot.chat(`/setblock ~ ~ ~ ${portalName}`)
  await arrive
  // Acknowledge the dimension-arrival position before issuing another move.
  bot.test.sayEverywhere('/tp 0 128 0')

  // Wait for the teleport to 0 128 0 itself: 26.3 can send the arrival position again after the
  // client reports it has loaded, which under latency arrives after the command was sent.
  await onceWithCleanup(bot, 'forcedMove', { timeout: 10000, checkCondition: () => bot.entity.position.distanceTo(new Vec3(0.5, 128, 0.5)) < 1 })
  // The teleport took the bot out of the exit portal.
  cooldown = portalCooldown()
  await bot.waitForChunksToLoad()

  // Poll until the block below is loaded and non-air before placing.
  // On slow CI, chunks may report as loaded before block data is ready.
  let lowerBlock = bot.blockAt(bot.entity.position.offset(0, -1, 0))
  const terrainDeadline = Date.now() + 10000
  while (!lowerBlock || lowerBlock.name === 'air') {
    assert(Date.now() < terrainDeadline, `Nether roof not loaded: dimension=${bot.game.dimension}, position=${bot.entity.position}`)
    await sleep(100)
    lowerBlock = bot.blockAt(bot.entity.position.offset(0, -1, 0))
  }

  // The roof can grow a mushroom where the sign goes, and a sign does not replace one
  await bot.test.setBlock({ ...lowerBlock.position.offset(0, 1, 0), blockName: 'air' })

  await bot.lookAt(lowerBlock.position, true)
  await bot.test.setInventorySlot(36, new Item(signItem.id, 1, 0))
  const signOpen = onceWithCleanup(bot, 'signOpen', { timeout: 5000 })
  await bot.placeBlock(lowerBlock, new Vec3(0, 1, 0))

  // The server opens the sign editor once the sign is placed.
  const [sign] = await signOpen
  bot.updateSign(sign, '1\n2\n3\n')

  // Wait for the server to echo the new text back rather than polling: it
  // usually lands within a tick, but can take longer on slow CI.
  await onceWithCleanup(bot, 'blockEntityData', {
    timeout: 5000,
    checkCondition: (block) => block?.position?.equals(sign.position) && block.signText?.trimEnd() === '1\n2\n3'
  })
  const updated = bot.blockAt(sign.position)
  console.log('Updated sign', updated)

  assert.strictEqual(updated.signText.trimEnd(), '1\n2\n3')

  if (updated.blockEntity) {
    // Check block update
    bot.activateBlock(updated)
    assert.notStrictEqual(updated.blockEntity, undefined)
  }

  await cooldown
  bot.chat(`/setblock ~ ~ ~ ${portalName}`)
  await onceWithCleanup(bot, 'spawn', { timeout: 30000 })
  // The overworld column must be back before a later test reads blocks from it.
  await bot.waitForChunksToLoad()
}

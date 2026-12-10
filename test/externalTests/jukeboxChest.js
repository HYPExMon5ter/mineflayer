const assert = require('assert')
const { onceWithCleanup } = require('../../lib/promise_utils')

// From 26.4 a single chest directly above a jukebox opens as the jukebox's playlist. The jukebox
// plays the discs of the chest, swapping each one into itself; other items stay in the chest.
module.exports = () => async (bot) => {
  if (!bot.registry.isNewerOrEqualTo('26.4')) return

  const jukeboxPos = bot.entity.position.floored().offset(2, 0, 0)
  const chestPos = jukeboxPos.offset(0, 1, 0)
  await bot.test.setBlock({ x: jukeboxPos.x, y: jukeboxPos.y, z: jukeboxPos.z, blockName: 'jukebox' })
  await bot.test.setBlock({ x: chestPos.x, y: chestPos.y, z: chestPos.z, blockName: 'chest' })
  await bot.test.awaitItemReceived(`/give ${bot.username} bone 3`)
  await bot.test.awaitItemReceived(`/give ${bot.username} music_disc_13 1`)
  await bot.test.becomeSurvival()

  await assert.rejects(bot.openContainer(bot.blockAt(jukeboxPos)), /neither a block nor an entity/)

  const { bone, music_disc_13: disc } = bot.registry.itemsByName
  const chest = await bot.openContainer(bot.blockAt(chestPos))
  assert.strictEqual(chest.type, 'minecraft:jukebox')
  assert.strictEqual(chest.slots.length, 63)
  assert.strictEqual(chest.inventoryStart, 27)

  await chest.deposit(bone.id, null, 3)
  assert.strictEqual(chest.slots[0]?.type, bone.id)

  // The server empties the disc's slot once the jukebox has taken the disc
  const discTaken = onceWithCleanup(chest, 'updateSlot:1', { timeout: 5000, checkCondition: (oldItem, newItem) => oldItem?.type === disc.id && newItem == null })
  const discInserted = onceWithCleanup(bot.world, `blockUpdate:${jukeboxPos}`, { timeout: 5000, checkCondition: (oldBlock, newBlock) => newBlock.getProperties().has_record })
  await Promise.all([chest.deposit(disc.id, null, 1), discTaken, discInserted])

  await chest.withdraw(bone.id, null, 3)
  assert.strictEqual(chest.containerItems().length, 0)
  assert.deepStrictEqual(chest.items().map(item => `${item.count}x ${item.name}`), ['3x bone'])
  chest.close()
}

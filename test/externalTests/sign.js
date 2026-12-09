const assert = require('assert')
const Vec3 = require('vec3')
const { onceWithCleanup } = require('../../lib/promise_utils')

module.exports = () => async (bot) => {
  const Item = require('prismarine-item')(bot.registry)
  const lowerBlock = bot.blockAt(bot.entity.position.offset(0, -1, 0))

  let signItem = null
  for (const name in bot.registry.itemsByName) {
    if (name.includes('sign') && !name.includes('hanging')) signItem = bot.registry.itemsByName[name]
  }
  assert.notStrictEqual(signItem, null)

  const signOpen = onceWithCleanup(bot._client, 'open_sign_entity', { timeout: 5000 })
  await bot.lookAt(lowerBlock.position, true)
  await bot.test.setInventorySlot(36, new Item(signItem.id, 1, 0))
  await bot.placeBlock(lowerBlock, new Vec3(0, 1, 0))

  const [packet] = await signOpen
  const sign = bot.blockAt(new Vec3(packet.location))
  const updatedEvent = onceWithCleanup(bot, 'blockEntityData', {
    timeout: 5000,
    checkCondition: (block) => block?.position?.equals(sign.position) && block.signText?.trimEnd() === '1\n2\n3'
  })
  bot.updateSign(sign, '1\n2\n3\n')
  await updatedEvent

  const updated = bot.blockAt(bot.entity.position)
  assert.strictEqual(updated.signText.trimEnd(), '1\n2\n3')

  if (updated.blockEntity) {
    // Awaited so the interact is at least on the wire before the next
    // test's reset; on 1.20+ (editable signs) it can still share a tick
    // with the reset fills and desync the client, which the reset's
    // resync path repairs.
    await bot.activateBlock(updated)
    assert.notStrictEqual(updated.blockEntity, undefined)
  }
}

const assert = require('assert')
const { once, onceWithCleanup } = require('../../lib/promise_utils')

// Places a bed next to the bot and returns the positions of its foot and head
async function placeBed (bot) {
  // The bed is placed relative to the bot; blockAt cannot see it until the
  // surrounding chunks are loaded.
  await bot.waitForChunksToLoad()
  const bedItem = bot.registry.itemsArray.find(item => item.name.endsWith('bed'))
  const bedPos1 = bot.entity.position.offset(2, 0, 0).floored()
  const bedPos2 = bedPos1.offset(0, 0, 1)

  assert(bedItem)

  // Put the bed
  const bedUpdates = [bedPos1, bedPos2].map(pos => onceWithCleanup(bot.world, `blockUpdate:(${pos.x}, ${pos.y}, ${pos.z})`, { timeout: 5000 }))
  if (bot.supportFeature('setBlockUsesMetadataNumber', bot.version)) {
    bot.chat(`/setblock ${bedPos1.toArray().join(' ')} ${bedItem.name} 0`) // Footer
    bot.chat(`/setblock ${bedPos2.toArray().join(' ')} ${bedItem.name} 8`) // Head
  } else {
    bot.chat(`/setblock ${bedPos1.toArray().join(' ')} ${bedItem.name}[part=foot,facing=south]`)
    bot.chat(`/setblock ${bedPos2.toArray().join(' ')} ${bedItem.name}[part=head,facing=south]`)
  }
  await Promise.all(bedUpdates)
  return [bedPos1, bedPos2]
}

module.exports = () => async (bot) => {
  const [bedPos1, bedPos2] = await placeBed(bot)
  const midnight = 18000
  bot.chat(`/time set ${midnight}`)
  // Periodic time packets can carry the pre-set time, so wait for one that
  // reflects the change.
  await onceWithCleanup(bot, 'time', { timeout: 5000, checkCondition: () => bot.time.timeOfDay >= midnight })
  // The server announces the time at once but only makes it dark, which sleeping takes, when it ticks
  await bot.test.waitForServerTick()

  console.log(bot.time.timeOfDay, bot.blockAt(bedPos1).name, bot.blockAt(bedPos2).name)
  const blockAtBed1 = bot.blockAt(bedPos1)
  const blockAtBed2 = bot.blockAt(bedPos2)
  assert(bot.time.timeOfDay >= midnight)
  assert(blockAtBed1?.name?.endsWith('bed'), `Expected ${bedPos1} to be bed, got ${JSON.stringify(blockAtBed1)}`)
  assert(blockAtBed2?.name?.endsWith('bed'), `Expected ${bedPos2} to be bed, got ${JSON.stringify(blockAtBed2)}`)

  // Sleep
  assert(!bot.isSleeping)
  const wakePromise = once(bot, 'wake')
  await bot.sleep(bot.blockAt(bedPos1))

  // Wake
  assert(bot.isSleeping)
  await bot.wake()
  await wakePromise
  assert(!bot.isSleeping)
}

module.exports.placeBed = placeBed

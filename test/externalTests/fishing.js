const assert = require('assert')
const { onceWithCleanup } = require('../../lib/promise_utils')

module.exports = () => async (bot) => {
  const Item = require('prismarine-item')(bot.registry)

  bot.test.sayEverywhere('/fill ~-10 ~-1 ~-10 ~10 ~-1 ~10 water')
  bot.test.sayEverywhere('/weather rain') // rain shortens the vanilla bite wait
  // The server rolls the bite wait as nextInt(100, fishingBiteDelayMaxTicks)
  // then subtracts Lure level x100 ticks; a non-positive roll just rerolls
  // next tick. This Lure level is the maximum viable: it leaves only 1-100
  // tick waits (expected ~2.5s, hard cap 5s). One level higher and the roll
  // can never go positive - the hook never bites. /enchant caps at Lure III.
  // Component-era servers silently strip enchantments written by the client
  // into a creative slot, so there the rod must come from a server /give.
  const lure = (bot.supportFeature('fishingBiteDelayMaxTicks') - 100) / 100
  if (bot.supportFeature('enchantmentsComponentIsFlat')) {
    await bot.test.give(`minecraft:fishing_rod[minecraft:enchantments={"minecraft:lure":${lure}}]`)
  } else if (bot.supportFeature('itemsWithComponents')) {
    await bot.test.give(`minecraft:fishing_rod[minecraft:enchantments={levels:{"minecraft:lure":${lure}}}]`)
  } else {
    const rod = new Item(bot.registry.itemsByName.fishing_rod.id, 1, 0)
    rod.enchants = [{ name: 'lure', lvl: lure }]
    await bot.test.setInventorySlot(36, rod)
  }
  await bot.lookAt(bot.entity.position) // dont force the position

  // The bot must reel in within 20 ticks of the bite. At triple speed that is still a third of a
  // second, enough unless the suite runs through the latency proxy.
  if (!bot.test.latencyMs) await bot.test.setTickRate(60)
  try {
    // A bite is over before the bot can react to it while the server catches up on ticks
    let caught = null
    for (let cast = 0; cast < 3 && !caught; cast++) {
      const collected = onceWithCleanup(bot, 'playerCollect', { checkCondition: (collector, collected) => collected.name.toLowerCase() === 'item' || collected.type === 'object' })
      await bot.fish()
      caught = await Promise.race([collected, bot.test.wait(5000)])
    }
    assert.ok(caught, 'caught nothing')
    bot.test.sayEverywhere('I caught: ' + caught[1].displayName)
  } finally {
    await bot.test.setTickRate(20)
  }

  bot.test.sayEverywhere('/weather clear')
}

const assert = require('assert')
const { once } = require('../../lib/promise_utils')

module.exports = () => async (bot) => {
  // The rain gets 1% stronger or weaker per tick. The server announces that it started or stopped at
  // 20%, which is all a bot goes by that last heard of the rain before it changed dimension.
  async function setWeather (weather, ticks) {
    const changed = once(bot, 'rain')
    bot.test.sayEverywhere(`/weather ${weather}`)
    await bot.test.sprintTicks(ticks)
    await changed
  }

  if (bot.isRaining) await setWeather('clear', 100)
  assert.strictEqual(bot.isRaining, false)
  await setWeather('rain', 25)
  assert.strictEqual(bot.isRaining, true)
  await setWeather('clear', 25)
  assert.strictEqual(bot.isRaining, false)
}

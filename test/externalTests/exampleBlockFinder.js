const assert = require('assert')

module.exports = () => async (bot) => {
  await bot.test.runExample('examples/blockfinder.js', 'finder', async (name) => {
    // The example answers 'Ready!' only after its own waitForChunksToLoad,
    // so its world is already queryable here. It times the search by the clock, so a busy machine
    // can slow one down: the fastest of a few is what the search takes.
    const times = []
    do {
      await bot.test.tellAndListen(name, 'find dirt', (message) => {
        const matches = message.match(/^I found ([0-9]+) (.+?) blocks in (.+?) ms$/)
        if (!matches || matches[1] === '0' || matches[2] !== 'dirt') {
          assert.fail(`Unexpected message: ${message}`) // error
        }
        times.push(parseFloat(matches[3]))
        return true // stop listening
      }, 15000)
    } while (times.at(-1) > 500 && times.length < 3)
    assert.ok(times.at(-1) <= 500, `every search took over 500 ms: ${times}`)
  })
}

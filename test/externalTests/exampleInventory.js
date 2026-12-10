const assert = require('assert')

const tests = [
  {
    command: 'list',
    wantedMessage: 'dirt x 64, stick x 7, iron_ore x 64, diamond_boots x 1'
  },
  {
    command: 'equip off-hand dirt',
    wantedMessage: 'equipped dirt'
  },
  {
    command: 'list',
    wantedMessage: 'stick x 7, iron_ore x 64, diamond_boots x 1, dirt x 64'
  },
  {
    command: 'equip hand dirt',
    wantedMessage: 'equipped dirt'
  },
  {
    command: 'toss 64 dirt',
    wantedMessage: 'tossed 64 x dirt'
  },
  {
    command: 'craft 1 ladder',
    wantedMessage: 'I can make ladder'
  },
  {
    command: '',
    wantedMessage: 'did the recipe for ladder 1 times'
  },
  {
    command: 'equip feet diamond_boots',
    wantedMessage: 'equipped diamond_boots'
  },
  {
    command: 'toss iron_ore',
    wantedMessage: 'tossed iron_ore'
  },
  {
    command: 'unequip feet',
    wantedMessage: 'unequipped'
  },
  { // after tests layout
    command: 'list',
    wantedMessage: 'ladder x 3, diamond_boots x 1'
  }
]
module.exports = () => async (bot) => {
  await bot.test.runExample('examples/inventory.js', 'inventory', async (name) => {
    bot.chat('/op inventory') // to counteract spawn protection
    bot.chat('/clear inventory')
    // Two blocks from the example, wherever runExample put it
    const { x, z } = bot.players[name].entity.position.floored().offset(2, 0, 0)
    const y = bot.test.groundY
    await bot.test.setBlock({ x, y, z, blockName: 'crafting_table' })
    bot.chat('/give inventory dirt 64')
    bot.chat('/give inventory stick 7')
    bot.chat('/give inventory iron_ore 64')
    bot.chat('/give inventory diamond_boots 1')
    // 1.8 has no off hand: leave out that command and the list after it
    const offHand = tests.findIndex(test => test.command.includes('off-hand'))
    const supported = bot.registry.isOlderThan('1.9') ? tests.toSpliced(offHand, 2) : tests
    for (const test of supported) {
      await makeTest(test.command, test.wantedMessage)()
    }
    // cleanup
    bot.chat(`/setblock ${x} ${y} ${z} air`)

    function makeTest (inStr, outStr) {
      return () => bot.test.tellAndListen(name, inStr, makeListener(outStr))
    }
  })
}

function makeListener (wantedMessage) {
  return (message) => {
    if (!message.startsWith(wantedMessage)) {
      assert.fail(`Unexpected message: ${message}, wanted ${wantedMessage}`) // error
    }
    return true // stop listening
  }
}

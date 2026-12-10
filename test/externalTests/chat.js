const assert = require('assert')
const { once, onceWithCleanup } = require('../../lib/promise_utils')

module.exports = () => {
  async function awaitTestBanner (bot, name) {
    await onceWithCleanup(bot, 'messagestr', {
      timeout: 5000,
      checkCondition: (msg) => msg.includes(`### Starting chat ${name}`)
    })
  }

  // Other bots on the server chat and run commands at any time, so a wait must name its message
  function nextMessage (bot, checkCondition) {
    return onceWithCleanup(bot, 'message', { timeout: 20000, checkCondition })
  }

  async function runTest (bot, name, testFunction) {
    await awaitTestBanner(bot, name)
    await testFunction(bot)
  }

  const tests = []

  function addTest (name, f) {
    tests[name] = bot => runTest(bot, name, f)
  }

  addTest('start tests', async (bot) => {
    // Banner already awaited by runTest
  })

  addTest('test message event', async (bot) => {
    bot.chat(`/tellraw ${bot.username} {"translate":"language.name"}`)
    const [json] = await nextMessage(bot, message => message.translate === 'language.name')
    const str = json.toString()
    assert.strictEqual(str, 'English')
  })

  addTest('test chatAddPattern', async (bot) => {
    bot.chat(`/tellraw ${bot.username} {"translate":"chat.type.text", "with":["U9G", "Hello World!"]}`)
    const [username, message, translate, chatMessage] = await onceWithCleanup(bot, 'chat', {
      timeout: 20000,
      checkCondition: (username) => username === 'U9G'
    })
    assert.strictEqual(username, 'U9G')
    assert.strictEqual(message, 'Hello World!')
    assert.strictEqual(translate, 'chat.type.text')
    assert.strictEqual(chatMessage.constructor.name, 'ChatMessage')
  })

  addTest('test addChatPattern', async (bot) => {
    bot.addChatPattern('theTest', /<.+> Hello World!!!!/, { repeat: false })
    bot.chat(`/tellraw ${bot.username} {"translate":"chat.type.text", "with":["U9G", "Hello World!!!!"]}`)
    const [[match]] = await once(bot, 'chat:theTest')
    assert.strictEqual(match, '<U9G> Hello World!!!!')
  })

  addTest('test parse', async (bot) => {
    bot.addChatPattern('theTest', /<.+> Hello World(!!!!)/, { repeat: false, parse: true })
    bot.chat(`/tellraw ${bot.username} {"translate":"chat.type.text", "with":["U9G", "Hello World!!!!"]}`)
    const [[matches]] = await once(bot, 'chat:theTest')
    assert.strictEqual(matches[0], '!!!!')
  })

  addTest('test addChatPatterns', async (bot) => {
    bot.addChatPatternSet('theTest', [/<.+> Hello/, /<.+> World/], { repeat: false })
    bot.chat(`/tellraw ${bot.username} {"translate":"chat.type.text", "with":["U9G", "Hello"]}`)
    bot.chat(`/tellraw ${bot.username} {"translate":"chat.type.text", "with":["U9G", "World"]}`)
    const [[partOne, partTwo]] = await once(bot, 'chat:theTest')
    assert.strictEqual(partOne, '<U9G> Hello')
    assert.strictEqual(partTwo, '<U9G> World')
  })

  addTest('test removeChatPattern', async (bot) => {
    bot.addChatPattern('test', /<.+> Hello/)
    bot.removeChatPattern('test')
    let triggered = false
    const listener = () => { triggered = true }
    bot.once('chat:test', listener)
    bot.chat(`/tellraw ${bot.username} {"translate":"chat.type.text", "with":["U9G", "Hello"]}`)
    await nextMessage(bot, message => message.toString() === '<U9G> Hello')
    assert.ok(triggered === false)
    bot.off('chat:test', listener)
  })

  addTest('test awaitMessage', async (bot) => {
    const p1 = bot.awaitMessage(`<${bot.username}> hello`)
    bot.chat('hello')
    await p1
    const p2 = bot.awaitMessage([`<${bot.username}> hello`, `<${bot.username}> world`])
    bot.chat('world')
    await p2
    const p3 = bot.awaitMessage(/<.+> hello/)
    bot.chat('hello')
    await p3
    const p4 = bot.awaitMessage([/<.+> hello/, /<.+> world/])
    bot.chat('world')
    await p4
  })

  addTest('test removechatpattern with a number input', async (bot) => {
    const patternIndex = bot.addChatPattern('hello', /hello/)
    bot.chat('hello')
    await once(bot, 'chat:hello')
    bot.removeChatPattern(patternIndex)
    let listener
    await new Promise((resolve, reject) => {
      listener = (msg) => {
        console.log('reacting to msg: ')
        console.log(msg)
        reject(new Error("Hello event shouldn't work after removing it"))
      }
      bot.on('chat:hello', listener)
      nextMessage(bot, message => message.toString().includes('hello')).then(() => {
        // chat patterns run synchronously inside the message handler; a brief tick confirms nothing fires after
        setTimeout(() => resolve(), 50)
      }, reject)
      bot.chat('hello')
    })
    bot.off('chat:hello', listener)
  })

  return tests
}

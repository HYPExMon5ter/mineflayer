const { Vec3 } = require('vec3')

const assert = require('assert')
const { sleep, onceWithCleanup } = require('../../../lib/promise_utils')
const { startExample } = require('../../common/exampleWorker')
const trace = require('../../common/trace')

const timeout = 5000
// How far around its origin what a bot's tests leave is looked for. The examples run 50 blocks
// from it, and other bots' origins are 512 blocks away.
const PLOT_RADIUS = 128
module.exports = inject

// originX: where along x the plot is that the bot's tests build in
function inject (bot, wrap, originX = 0) {
  console.log(bot.version)

  bot.test = {}
  bot._client.on('packet', (data, meta) => trace.packet('S2C', meta.name, data, bot.username))
  const oldWrite = bot._client.write
  bot._client.write = function (name, data) {
    if (name === 'window_click') clickedSinceReset = true
    trace.packet('C2S', name, data, bot.username)
    oldWrite.apply(this, arguments)
  }
  bot.test.dumpMarker = msg => trace.log(msg)
  bot.once('spawn', () => {
    // Turn quickly during external tests (matching useChests.js) so block-placing
    // and container-opening tests do not spend seconds slowly rotating the bot's head.
    bot.physics.yawSpeed = bot.physics.pitchSpeed = 1e3
    const orig = bot.inventory.updateSlot.bind(bot.inventory)
    bot.inventory.updateSlot = (slot, item) => {
      trace.write('MODEL', 'updateSlot', { slot, item: item ? { name: item.name, count: item.count } : null })
      return orig(slot, item)
    }
  })
  bot.test.groundY = bot.supportFeature('tallWorld') ? -60 : 4
  // The block resetState stands the bot on; tests build around the bot
  bot.test.origin = new Vec3(originX, bot.test.groundY, 0)
  bot.test.sayEverywhere = sayEverywhere
  bot.test.clearInventory = clearInventory
  bot.test.becomeSurvival = becomeSurvival
  bot.test.becomeCreative = becomeCreative
  bot.test.fly = fly
  bot.test.teleport = teleport
  bot.test.resetState = resetState
  bot.test.awaitCommandsProcessed = awaitCommandsProcessed
  bot.test.waitForServerTick = waitForServerTick
  bot.test.setInventorySlot = setInventorySlot
  bot.test.placeBlock = placeBlock
  bot.test.runExample = runExample
  bot.test.connectionsCanStall = connectionsCanStall
  bot.test.tellAndListen = tellAndListen
  bot.test.selfKill = selfKill
  bot.test.killEntity = killEntity
  bot.test.digChecked = digChecked
  bot.test.removeDrops = removeDrops
  bot.test.isDroppedItem = isDroppedItem
  bot.test.give = (itemSpec, count = 1) => bot.test.awaitItemReceived(`/give ${bot.username} ${itemSpec} ${count}`)
  bot.test.sprintTicks = sprintTicks
  bot.test.setTickRate = setTickRate
  bot.test.wait = function (ms) {
    return new Promise((resolve) => { setTimeout(resolve, ms) })
  }

  bot.test.awaitItemReceived = async (command) => {
    // An unrelated slot update (e.g. the previous test's late correction) must not count
    const p = onceWithCleanup(bot.inventory, 'updateSlot', {
      timeout: 20000,
      checkCondition: (slot, oldItem, newItem) => newItem != null && (oldItem == null || newItem.type !== oldItem.type || newItem.count > oldItem.count)
    })
    bot.chat(command)
    await p // await getting the item
  }
  // setting relative to true makes x, y, & z relative using ~
  // `states` is appended to the block in the command, for example '[waterlogged=false]'
  bot.test.setBlock = async ({ x = 0, y = 0, z = 0, relative, blockName, states = '' }) => {
    const { x: _x, y: _y, z: _z } = relative ? bot.entity.position.floored().offset(x, y, z) : { x, y, z }
    const block = bot.blockAt(new Vec3(_x, _y, _z))
    if (block.name === blockName) {
      return
    }
    // Wait for the requested block: an update still in flight from an earlier change (such as
    // the previous test's reset) would otherwise end the wait first
    const p = onceWithCleanup(bot.world, `blockUpdate:(${_x}, ${_y}, ${_z})`, { timeout: 20000, checkCondition: (oldBlock, newBlock) => newBlock?.name === blockName })
    const prefix = relative ? '~' : ''
    bot.chat(`/setblock ${prefix}${x} ${prefix}${y} ${prefix}${z} ${blockName}${states}`)
    await p
  }

  let grassName
  if (bot.supportFeature('itemsAreNotBlocks')) {
    grassName = 'grass_block'
  } else if (bot.supportFeature('itemsAreAlsoBlocks')) {
    grassName = 'grass'
  }

  const layerNames = [
    'bedrock',
    'dirt',
    'dirt',
    grassName,
    'air',
    'air',
    'air',
    'air',
    'air'
  ]

  async function resetBlocksToSuperflat () {
    const groundY = 4
    const center = bot.entity.position.floored()
    const realGroundY = bot.test.groundY
    // Clear all 5 air layers in one fill, restore the grass layer in a second,
    // and kill any items those fills dropped (e.g. from breaking a bed) in the
    // same server command batch before awaiting the marker echo.
    bot.chat(`/fill ~-5 ${realGroundY} ~-5 ~5 ${realGroundY + 4} ~5 air`)
    bot.chat(`/fill ~-5 ${realGroundY - 1} ~-5 ~5 ${realGroundY - 1} ~5 ${grassName}`)
    bot.chat(`/kill ${inPlot(itemEntityType)}`)
    // The marker echo only proves the fills executed: command feedback is
    // sent immediately while block changes flush at tick end, so the client
    // can still hold pre-fill blocks after the echo.
    await awaitCommandsProcessed('superflat-reset-done')
    const staleBlock = () => {
      for (let y = groundY + 4; y >= groundY - 1; y--) {
        const realY = y + bot.test.groundY - 4
        const want = layerNames[y]
        if (!want) continue
        for (let dx = -5; dx <= 5; dx++) {
          for (let dz = -5; dz <= 5; dz++) {
            const block = bot.blockAt(new Vec3(center.x + dx, realY, center.z + dz))
            if (!block || block.name !== want) {
              return { pos: `${center.x + dx} ${realY} ${center.z + dz}`, want, desc: `${center.x + dx},${realY},${center.z + dz} is ${block?.name ?? 'unloaded'}, expected ${want}` }
            }
          }
        }
      }
      return null
    }
    const deadline = Date.now() + 5000
    let resyncAt = Date.now() + 250
    let stale
    while ((stale = staleBlock()) !== null) {
      if (Date.now() > deadline) throw new Error(`world not reset: ${stale.desc}`)
      if (Date.now() > resyncAt) {
        // A test can leave the client desynced on a block the server no
        // longer has (e.g. a sign destroyed in the tick of its own editor
        // interact), and then no correction ever comes. Two real changes
        // force the server to rebroadcast the block either way.
        bot.chat(`/setblock ${stale.pos} bedrock`)
        bot.chat(`/setblock ${stale.pos} ${stale.want}`)
        resyncAt = Date.now() + 500
      }
      // Corrections arrive as block updates or, past 64 changed blocks per
      // section, as a chunk resend, so wait on whichever comes first.
      await Promise.race([
        onceWithCleanup(bot.world, 'blockUpdate', { timeout: 100 }),
        onceWithCleanup(bot.world, 'chunkColumnLoad', { timeout: 100 })
      ]).catch(() => {})
    }
  }

  // Chat and commands run in order on the server's main thread, so the echo
  // of a message sent after a batch of commands proves the batch has executed.
  // Command feedback is sent immediately while block changes flush at tick
  // end, so a caller reading blocks a command just changed still has to wait
  // for them; but block interaction packets are not ordered behind commands
  // on 1.21.9+, so this must precede acting on such a block.
  async function awaitCommandsProcessed (marker) {
    // Every bot hears the others' markers
    const ownMarker = `${marker} [${bot.username}]`
    const echo = onceWithCleanup(bot, 'messagestr', {
      timeout: 5000,
      checkCondition: (message) => message.includes(ownMarker)
    })
    bot.chat(ownMarker)
    await echo
  }

  // Command selector for the entities of a type in the bot's plot, which leaves alone those of other
  // bots
  function inPlot (entityType) {
    const { x, y, z } = bot.test.origin
    const radius = bot.registry.isOlderThan('1.13') ? `r=${PLOT_RADIUS}` : `distance=..${PLOT_RADIUS}`
    return `@e[type=${entityType},x=${x},y=${y},z=${z},${radius}]`
  }

  async function placeBlock (slot, position) {
    bot.setQuickBarSlot(slot - 36)
    // always place the block on the top of the block below it, i guess.
    const referenceBlock = bot.blockAt(position.plus(new Vec3(0, -1, 0)))
    return bot.placeBlock(referenceBlock, new Vec3(0, 1, 0))
  }

  // Any block change since the last superflat repair marks the world dirty;
  // resetState uses it to skip the /fill roundtrips after read-only tests.
  // Fills themselves fire blockUpdate, so the flag is cleared after they
  // settle; a late-arriving update just makes the next reset conservative.
  // A large change (fishing's water fill) reaches the client as whole-chunk
  // resends without any blockUpdate, so a column load counts as a change too.
  let worldDirty = true
  let dropsMaybePresent = true
  let windowUsedSinceReset = false
  let clickedSinceReset = false
  // A respawned bot keeps the chunks it has if it stays in its world, but the server only updates
  // those that it sends again
  bot._client.on('respawn', () => {
    for (const { chunkX, chunkZ } of bot.world.getColumns()) bot.world.unloadColumn(chunkX, chunkZ)
  })
  bot.on('blockUpdate', () => { worldDirty = true })
  bot.on('chunkColumnLoad', () => { worldDirty = true })
  bot.on('entitySpawn', (entity) => { if (isDroppedItem(entity)) dropsMaybePresent = true })
  bot.on('windowOpen', () => { windowUsedSinceReset = true })
  bot._client.on('open_window', () => { windowUsedSinceReset = true })
  bot.once('spawn', () => {
    bot.inventory.on('updateSlot', () => { dropsMaybePresent = true })
  })

  // Always leaves you in creative mode. Blocks that changed since the last reset are repaired;
  // `mutatesBlocks: false` leaves that to a later reset, for a test that does not build on them.
  async function resetState ({ mutatesBlocks = true } = {}) {
    if (tickRate !== 20) await setTickRate(20) // a test that timed out has not restored it yet
    // From 1.21.9 commands overtake the last test's clicks, which wait for the server's next tick.
    // An item they toss would then escape the /kill, and the server's answer to them, the whole
    // inventory, could arrive in the middle of the next test.
    if (clickedSinceReset) {
      await bot._client.requestStatistics()
      clickedSinceReset = false
    }
    // The server leaves survival before it teleports, so a bot brought down from the air takes no
    // fall damage
    const creative = becomeCreative().then(() => bot.creative.startFlying())
    if (bot.quickBarSlot !== 0) bot.setQuickBarSlot(0)
    const hadWorldDirty = worldDirty && mutatesBlocks
    const returnToOrigin = async () => {
      // Tests build in the columns around the origin: the bot must be on the
      // origin block's centre, not merely within a block of it.
      const centre = bot.test.origin.offset(0.5, 0, 0.5)
      // The knockback of an explosion must not carry the bot off again
      bot.entity.velocity.set(0, 0, 0)
      if (bot.entity.position.distanceTo(centre) >= 0.1) {
        await teleport(centre)
        await bot.waitForChunksToLoad()
      }
    }
    await Promise.all([creative, returnToOrigin().then(async () => {
      if (hadWorldDirty) await resetBlocksToSuperflat()
    })])
    if (hadWorldDirty) worldDirty = false
    // After the fills, which drop items themselves: from 1.13, removing one half of a bed breaks the
    // other, which drops the bed item. When resetBlocksToSuperflat() ran, it already issued /kill
    // in the same command batch, so only wait for any client-visible drops to disappear.
    if (hadWorldDirty) {
      await awaitGone(Object.values(bot.entities).filter(isDroppedItem))
    } else if (dropsMaybePresent || Object.values(bot.entities).some(isDroppedItem)) {
      await removeAllDrops()
    }
    // Clear after the fills: they destroy the previous test's containers,
    // and those deferred closes return items into the inventory — the clear's
    // give-retry converges over those late returns.
    if (bot.inventory.slots.some((slot) => slot != null) || bot.inventory.selectedItem) {
      await clearInventory()
    }
    dropsMaybePresent = false
    windowUsedSinceReset = false
  }

  async function becomeCreative () {
    // console.log('become creative')
    return setCreativeMode(true)
  }

  async function becomeSurvival () {
    return setCreativeMode(false)
  }

  async function setCreativeMode (value) {
    const mode = value ? 'creative' : 'survival'
    const modeId = value ? 1 : 0
    if (bot.game.gameMode === mode) return
    // Use server console for instant, reliable gamemode change.
    // The old approach (triple chat command + message parsing) was fragile
    // and the most common source of flaky test timeouts.
    const gameModePromise = onceWithCleanup(bot._client, 'game_state_change', {
      timeout,
      checkCondition: (packet) => {
        // reason is 3 (number) on old versions, 'change_game_mode' (string) on new
        const isGameModeChange = packet.reason === 3 || packet.reason === 'change_game_mode'
        return isGameModeChange && Math.floor(packet.gameMode) === modeId
      }
    })
    wrap.writeServer(`gamemode ${mode} ${bot.username}\n`)
    await gameModePromise
  }

  const clearSuccess = () => onceWithCleanup(bot, 'message', {
    timeout: 10000,
    // A failed clear ("No items were found", when the inventory is already
    // empty) still confirms the server processed our packets in order.
    // The failure message arrives with the key nested in extra, not top-level.
    checkCondition: msg => [
      'commands.clear.success', // <= 1.12.2
      'commands.clear.success.single', // 1.13.2+
      'commands.clear.failure', // <= 1.12.2, empty inventory
      'clear.failed.single', // 1.13.2+, empty inventory
      'clear.failed.multiple' // 1.13.2+, empty inventory, multiple targets
    ].includes(msg.translate ?? msg.json?.extra?.[0]?.translate)
  })

  async function clearInventory () {
    // Fast path when no container window was opened since the last reset: there is
    // no deferred container close to wait for, so a single /clear plus waiting for
    // every occupied slot to clear (proving the next-tick inventory broadcast flushed)
    // is sufficient and avoids two extra command roundtrips.
    const hasItems = () => bot.inventory.slots.some(slot => slot != null) || bot.inventory.selectedItem != null
    if (!windowUsedSinceReset && hasItems() && !bot.inventory.selectedItem) {
      const clearDone = clearSuccess()
      bot.chat('/clear')
      const [msg] = await clearDone
      const key = msg.translate ?? msg.json?.extra?.[0]?.translate
      if (key === 'commands.clear.success' || key === 'commands.clear.success.single') {
        if (!hasItems()) return
        // Short: what is left can be a ghost item
        const cleared = await onceWithCleanup(bot.inventory, 'updateSlot', {
          timeout: 100,
          checkCondition: () => !hasItems()
        }).then(() => true, () => false)
        if (cleared) return
        await waitForServerTick()
        removeGhostItems()
        return
      }
    }
    // Clear first and await the server's confirmation. This guarantees all
    // previously sent packets (e.g. a close_window from the last test) have
    // been applied server-side — otherwise /give can land in a container
    // that the client already closed and the update gets silently dropped.
    const initialClear = clearSuccess()
    bot.chat('/clear')
    await initialClear
    // The server also defers some window closes to a later tick (a killed
    // villager, a crafting table destroyed by our /fill). A /give issued
    // before that tick runs lands in the still-open window and mineflayer
    // drops the update — retry, the close is done by the next attempt.
    // (bot.chat is required: server console /give doesn't send inventory
    // update packets on 1.21.9+.)
    let stoneSlot = null
    for (let attempt = 0; attempt < 3; attempt++) {
      bot.chat(`/give ${bot.username} stone 1`)
      const got = await onceWithCleanup(bot.inventory, 'updateSlot', {
        timeout: 3000,
        checkCondition: (slot, oldItem, newItem) => newItem?.name === 'stone'
      }).then(([slot]) => { stoneSlot = slot; return true }, () => false)
      if (got) break
      if (attempt === 2) throw new Error('stone never reached the inventory after 3 /give attempts')
    }
    const finalClear = clearSuccess()
    // Waiting for the stone slot we just received to clear proves the server's
    // next-tick inventory broadcast has flushed, avoiding extra /time query roundtrips.
    const stoneCleared = stoneSlot !== null
      ? onceWithCleanup(bot.inventory, `updateSlot:${stoneSlot}`, {
        timeout: 1000,
        checkCondition: (oldItem, newItem) => newItem == null
      }).then(() => true, () => false)
      : Promise.resolve(false)
    bot.chat('/clear')
    await finalClear
    if (!(await stoneCleared)) {
      await waitForServerTick()
    }
    removeGhostItems()
  }

  // The items that the client still has once the server has cleared the inventory and sent so. The
  // server has none and would never take them away from it (trade and useChests leave such items).
  function removeGhostItems () {
    for (const [slot, item] of bot.inventory.slots.entries()) {
      if (item) bot.inventory.updateSlot(slot, null)
    }
  }

  async function gameTime () {
    // Read the translation argument: 1.8's "Time is %d" is not rendered with the number
    const reply = onceWithCleanup(bot, 'message', { timeout: 5000, checkCondition: message => /^commands\.time\.query(\.gametime)?$/.test(message.translate ?? '') })
    bot.chat('/time query gametime')
    const [message] = await reply
    return Number(message.with[0].toString())
  }

  async function waitForServerTick () {
    await waitForGameTime(await gameTime() + 1)
  }

  async function waitForGameTime (time) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await gameTime() >= time) return
      await bot.waitForTicks(1)
    }
    throw new Error(`the server did not reach game time ${time}`)
  }

  // /tick, which changes how fast the server ticks, came with 1.20.3. Before it, these do nothing.
  const hasTickCommand = bot.registry.version['>=']('1.20.3')

  // Runs the next ticks as fast as the server can, and resolves once they have run and the bot has
  // received what they sent.
  async function sprintTicks (ticks) {
    if (!hasTickCommand) return
    const sprinted = onceWithCleanup(bot, 'messagestr', { timeout: 10000 + ticks * 50, checkCondition: message => message.includes('Sprint completed') })
    bot.chat(`/tick sprint ${ticks}`)
    await sprinted
  }

  // Vanilla runs 20 ticks per second. The caller restores that in a finally.
  let tickRate = 20
  async function setTickRate (rate) {
    if (!hasTickCommand) return
    const changed = onceWithCleanup(bot._client, 'set_ticking_state', { timeout, checkCondition: state => state.tick_rate === rate })
    tickRate = rate
    wrap.writeServer(`tick rate ${rate}\n`)
    await changed
  }

  // you need to be in creative mode for this to work
  async function setInventorySlot (targetSlot, item) {
    assert(item === null || item.name !== 'unknown', `item should not be unknown ${JSON.stringify(item)}`)
    // By default bot.creative takes the slot as set after 400 ms without the server's confirmation. A
    // busy server can be silent for longer, and refuses the slot if a test leaves creative meanwhile.
    return bot.creative.setInventorySlot(targetSlot, item, timeout)
  }

  async function teleport (position) {
    // Integer x/z land on the block centre. 'move' also fires for periodic
    // position packets with no movement, so the wait must match the landing
    // point exactly rather than a radius the bot may already be inside.
    const centre = (v) => Number.isInteger(v) ? v + 0.5 : v
    const landing = new Vec3(centre(position.x), position.y, centre(position.z))
    // Use server console for teleport — works even if bot is in a bad state
    if (bot.supportFeature('hasExecuteCommand')) {
      wrap.writeServer(`execute in overworld run teleport ${bot.username} ${landing.x} ${landing.y} ${landing.z}\n`)
    } else {
      wrap.writeServer(`tp ${bot.username} ${landing.x} ${landing.y} ${landing.z}\n`)
    }
    return onceWithCleanup(bot, 'move', {
      timeout,
      checkCondition: () => bot.entity.position.distanceTo(landing) < 0.1
    })
  }

  function sayEverywhere (message) {
    if (bot.test.dumpMarker) bot.test.dumpMarker(message)
    bot.chat(message)
    console.log(message)
  }

  async function fly (delta) {
    return bot.creative.flyTo(bot.entity.position.plus(delta))
  }

  async function tellAndListen (to, what, listen, replyTimeout = timeout) {
    const chatMessagePromise = onceWithCleanup(bot, 'chat', {
      timeout: replyTimeout,
      checkCondition: (username, message) => username === to && listen(message)
    })

    bot.chat(what)

    return chatMessagePromise
  }

  // The example currently running, if any. Aborting it drops every listener the
  // attempt armed on the shared bot.
  let runningExample = null
  bot.test.abortRunningExample = () => {
    runningExample?.abort(new Error('a previous attempt of this example is still running'))
    runningExample = null
  }

  // A 1.12.2–1.20.1 server on Netty's NIO transport can stop reading a new connection for good
  // when it switches it to play (docs/AUDIT.md, "Stalled example connections"). The example then
  // dies waiting for chunks the server never sends, and the server never applies its settings, so
  // the skin parts it broadcasts for that player stay unset. Only that failure is the server's, and
  // only it starts the example once more.
  async function runExample (file, username, run) {
    try {
      return await runExampleOnce(file, username, run)
    } catch (err) {
      if (!err.stalledConnection) throw err
      const message = `stalled example connection: ${file} never received its chunks and the server never applied its settings; starting it again`
      console.log(message)
      bot.test.dumpMarker(message)
      return runExampleOnce(file, username, run)
    }
  }

  function connectionsCanStall () {
    return bot.registry.isNewerOrEqualTo('1.12') && bot.registry.isOlderThan('1.20.2')
  }

  // Player metadata key of the skin parts (the client settings the server broadcasts) on the
  // versions where the connection can stall
  function skinPartsKey () {
    if (bot.registry.isNewerOrEqualTo('1.17')) return 17
    if (bot.registry.isNewerOrEqualTo('1.15')) return 16
    if (bot.registry.isNewerOrEqualTo('1.14')) return 15
    return 13
  }

  async function runExampleOnce (file, username, run) {
    let childEntity
    let childOutput = ''
    const abort = new AbortController()
    runningExample = abort

    const detectChildJoin = async () => {
      await onceWithCleanup(bot, 'message', {
        signal: abort.signal,
        checkCondition: ({ json }) => json.translate === 'multiplayer.player.joined' && json.with[0].insertion === username
      })
      const targetPos = bot.test.origin.offset(50, 0, 0)
      bot.chat(`/tp ${username} ${targetPos.x} ${targetPos.y} ${targetPos.z}`)
      // Wait for the child entity to arrive at the teleport target,
      // confirming the server has processed the TP
      while (!bot.players[username]?.entity ||
             bot.players[username].entity.position.distanceTo(targetPos) > 5) {
        abort.signal.throwIfAborted()
        await sleep(25)
      }
      childEntity = bot.players[username].entity
      bot.chat('loaded')
    }

    const runExampleOnReady = async () => {
      await onceWithCleanup(bot, 'chat', {
        signal: abort.signal,
        checkCondition: (from, message) => from === username && message === 'Ready!'
      })
      return run(username)
    }

    const example = startExample(file, ['127.0.0.1', `${bot.test.port}`, username], {
      version: bot.version,
      onStdout: (data) => console.log(`${data}`),
      onStderr: (data) => {
        childOutput += data
        console.error(`${data}`)
      }
    })

    // Neither wait above settles if the example dies (an uncaught
    // chunk-load timeout, say), so without this the attempt just hangs until
    // mocha's timeout.
    const childDied = example.exited.then((how) => {
      throw new Error(`${file} exited before the test finished (${how})`)
    })

    const closeExample = async (err) => {
      // Drop this attempt's listeners first, so a retry never inherits them.
      abort.abort(err ?? new Error(`${file} finished`))
      if (runningExample === abort) runningExample = null

      await example.stop()

      if (err) {
        throw err
      }
    }

    // Let mocha's test-level timeout (90s) be the backstop instead of
    // an inner withTimeout, which was causing premature failures on
    // slow CI runners.
    try {
      await Promise.race([Promise.all([detectChildJoin(), runExampleOnReady()]), childDied])
    } catch (err) {
      console.log(err)
      err.stalledConnection = connectionsCanStall() &&
        /Timeout waiting for \d+ chunks to load/.test(childOutput) && childEntity !== undefined && !childEntity.metadata?.[skinPartsKey()]
      return closeExample(err)
    }
    return closeExample()
  }

  // Digs the block at position and checks that the server broke it, not only the client's prediction.
  // bot.dig resolves on the prediction, right after sending the finish packet. 26.x queues digging
  // packets for its next tick but runs commands as they arrive, so a later /setblock could run first
  // and the late break would remove that block. From 1.19 the server acknowledges each digging
  // packet's sequence once handled; earlier servers handle commands and digging packets in order, so
  // a command round trip is enough. A block the server kept has been resent by then.
  // bot.dig times the dig on its own clock, but the server counts its ticks. A lagging server has run
  // fewer of them when the finish arrives, finds it too early and breaks the block once it has run the
  // rest. So a server that is behind gets until it has run the ticks of the dig time, and one that
  // kept up, but digs slower than the bot expects, gets no more time.
  async function digChecked (position, blockName) {
    const acknowledgements = digAcknowledgements()
    const block = bot.blockAt(position)
    await bot.lookAt(position.offset(0.5, 0.5, 0.5)) // as bot.dig does, which now starts at once
    const digTicks = bot.digTime(block) / 50
    const [, startedAt] = await Promise.all([bot.dig(block, 'ignore'), gameTime()])
    await acknowledgements?.handled()
    const endsAt = startedAt + digTicks
    // The bot learns of the break a tick later, and 26.x can be a tick late in handling the start
    if (await gameTime() < endsAt) await waitForGameTime(endsAt + 1)
    if (acknowledgements) {
      // A break the server found too fast is delayed without a block update, and the bot keeps its
      // prediction, so ask the server whether the block is still there.
      const feedback = onceWithCleanup(bot, 'messagestr', { timeout, checkCondition: message => /^Test (passed|failed)/.test(message) })
      bot.chat(`/execute unless block ${position.x} ${position.y} ${position.z} minecraft:${blockName}`)
      const [result] = await feedback
      assert.match(result, /^Test passed/, `the server still has ${blockName} after the dig`)
    }
    assert.notStrictEqual(bot.blockAt(position).name, blockName)
  }

  // Tracks the last block prediction sequence the bot sent and the highest one the server
  // acknowledged, so a wait can tell whether everything sent so far has been handled (1.19+).
  function digAcknowledgements () {
    const ack = bot.registry.protocol?.play?.toClient?.types?.packet_acknowledge_player_digging
    if (!ack?.[1]?.some(field => field.name === 'sequenceId')) return null
    if (bot.test.digAcknowledgements) return bot.test.digAcknowledgements

    const state = { sent: 0, acknowledged: 0 }
    const nextSequence = bot._nextSequence
    bot._nextSequence = () => (state.sent = nextSequence())
    bot._client.on('acknowledge_player_digging', ({ sequenceId }) => {
      state.acknowledged = Math.max(state.acknowledged, sequenceId)
    })
    state.handled = async () => {
      if (state.acknowledged >= state.sent) return
      const sent = state.sent
      await onceWithCleanup(bot._client, 'acknowledge_player_digging', { timeout, checkCondition: ({ sequenceId }) => sequenceId >= sent })
    }
    bot.test.digAcknowledgements = state
    return state
  }

  // The server's entity type for commands, and the names Mineflayer gives a dropped item (those
  // prismarine-entity's getDroppedItem accepts: 1.13 names the item object item_stack)
  const itemEntityType = bot.supportFeature('entityNameUpperCaseNoUnderscore') ? 'Item' : 'item'
  function isDroppedItem (entity) {
    return ['item', 'Item', 'item_stack'].includes(entity.name)
  }
  const awaitGone = entities => Promise.all(entities.map(entity => onceWithCleanup(bot, 'entityGone', { timeout, checkCondition: gone => gone.id === entity.id })))

  // A drop can only be picked up after a delay, which can land it in the hotbar after the reset
  // while the next test sets its slots
  async function removeDrops (position) {
    const drops = Object.values(bot.entities).filter(entity => isDroppedItem(entity) && entity.position.distanceTo(position) < 3)
    if (!drops.length) return
    const gone = awaitGone(drops)
    bot.chat(`/kill ${inPlot(itemEntityType)}`)
    await gone
  }

  // Removes every dropped item before a test. One left by an earlier test (a tossed stack, the bed
  // item a reset fill drops) is picked up once anything moves it within reach of the bot: a block
  // the test places on it pushes it out, and fishing's water carries it. Landing in the hotbar while
  // a creative slot set is in flight, it makes the server report that slot holding it. The kill also
  // reaches drops the client has not been sent yet, so the marker confirms that it ran; the drops
  // the client does show are awaited until it is told they are gone, so a test never finds one the
  // server no longer has.
  async function removeAllDrops () {
    bot.chat(`/kill ${inPlot(itemEntityType)}`)
    await awaitCommandsProcessed('drops-removed')
    await awaitGone(Object.values(bot.entities).filter(isDroppedItem))
  }

  function selfKill () {
    bot.chat(`/kill ${bot.username}`)
  }

  // /kill only starts the death animation (~1s before the server removes the entity
  // and frees its hitbox). Teleporting it up into the air first removes it from
  // the area immediately while /kill still cleans it up server-side.
  async function killEntity (entity) {
    if (!bot.entities[entity.id]) return // gone along with the entity that rode it
    const gone = onceWithCleanup(bot, 'entityGone', { timeout: 5000, checkCondition: (e) => e.id === entity.id })
    bot.chat(`/tp ${inPlot(entity.name)} ~ ${bot.test.origin.y + 100} ~`)
    bot.chat(`/kill ${inPlot(entity.name)}`)
    await gone
  }

  // Debug packet IO when tests are re-run with "Enable debug logging" - https://docs.github.com/en/actions/writing-workflows/choosing-what-your-workflow-does/store-information-in-variables#default-environment-variables
  if (process.env.RUNNER_DEBUG) {
    bot._client.on('packet', function (data, meta) {
      if (['chunk', 'time', 'light', 'alive'].some(e => meta.name.includes(e))) return
      console.log('->', meta.name, JSON.stringify(data)?.slice(0, 250))
    })
    const oldWrite = bot._client.write
    bot._client.write = function (name, data) {
      if (['alive', 'pong', 'ping'].some(e => name.includes(e))) return
      console.log('<-', name, JSON.stringify(data)?.slice(0, 250))
      oldWrite.apply(bot._client, arguments)
    }
      BigInt.prototype.toJSON ??= function () { // eslint-disable-line
      return this.toString()
    }
  }
}

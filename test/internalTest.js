/* eslint-env mocha */

const mineflayer = require('../')
const vec3 = require('vec3')
const mc = require('minecraft-protocol')
const assert = require('assert')
const { sleep } = require('../lib/promise_utils')
const nbt = require('prismarine-nbt')
const { once, onceWithCleanup } = require('../lib/promise_utils')
const events = require('events')
const { EventEmitter } = events

for (const supportedVersion of require('./common/versions').getTestVersions()) {
  const registry = require('prismarine-registry')(supportedVersion)
  // 26.3 has no serverbound swing: main-hand swings are sent as `punch`, and the server
  // swings for block and item interactions itself.
  const hasArmAnimation = registry.protocol.play.toServer.types.packet_arm_animation !== undefined
  const version = registry.version
  const Chunk = require('prismarine-chunk')(supportedVersion)
  const Item = require('prismarine-item')(registry)

  const hasSignedChat = registry.supportFeature('signedChat')
  function chatText (text) {
    // TODO: move this to prismarine-chat in a new ChatMessage(text).toNotch(asNbt) method
    return registry.supportFeature('chatPacketsUseNbtComponents')
      ? nbt.comp({ text: nbt.string(text) })
      : JSON.stringify({ text })
  }

  function generateChunkPacket (chunk) {
    const lights = chunk.dumpLight()
    return {
      x: 0,
      z: 0,
      groundUp: true,
      biomes: chunk.dumpBiomes !== undefined ? chunk.dumpBiomes() : undefined,
      heightmaps: {
        type: 'compound',
        name: '',
        value: {
          MOTION_BLOCKING: { type: 'longArray', value: new Array(36).fill([0, 0]) }
        }
      }, // send fake heightmap
      bitMap: chunk.getMask(),
      chunkData: chunk.dump(),
      blockEntities: [],
      trustEdges: false,
      skyLightMask: lights?.skyLightMask,
      blockLightMask: lights?.blockLightMask,
      emptySkyLightMask: lights?.emptySkyLightMask,
      emptyBlockLightMask: lights?.emptyBlockLightMask,
      skyLight: lights?.skyLight,
      blockLight: lights?.blockLight
    }
  }

  describe(`mineflayer_internal ${supportedVersion}v`, function () {
    this.timeout(10 * 1000)
    let bot
    let server
    let PORT
    // Shorten fixed wall-clock timers in the mock-server suite while keeping the exact
    // state-machine behavior; unit tests in auditRegressionTest.js pin the real defaults
    // (1500 ms respawn reply delay and 3000 ms player_loaded fallback) with mock timers.
    const RESPAWN_DELAY_MS = 140
    const RESPAWN_OUTLIVE_MS = 230
    const FALLBACK_MS = 220
    beforeEach(async function () {
      // Listen on a port the system picks: a port found free and released first can be taken by
      // another suite's bot or server before this one binds it, when many suites run at once.
      // Bind 127.0.0.1 explicitly (avoiding localhost IPv6->IPv4 fallback on Windows), disable
      // per-connection ProtoDef AJV schema validation, and enable TCP_NODELAY.
      server = mc.createServer({
        'online-mode': false,
        version: supportedVersion,
        port: 0,
        host: '127.0.0.1',
        validateChannelProtocol: false
      })
      server.on('connection', client => client.socket?.setNoDelay(true))
      // On pre-1.20.2 (no configuration phase), fast loopback handshakes can emit
      // playerJoin before Mocha enters the test body and registers server.on('playerJoin').
      let earlyJoinedClient = null
      server.once('playerJoin', client => {
        if (server.listenerCount('playerJoin') === 0) earlyJoinedClient = client
      })
      const origServerOn = server.on.bind(server)
      server.on = function (event, listener) {
        if (event === 'playerJoin' && earlyJoinedClient) {
          const client = earlyJoinedClient
          earlyJoinedClient = null
          setImmediate(() => listener(client))
          return server
        }
        return origServerOn(event, listener)
      }
      await once(server, 'listening')
      PORT = server.socketServer.address().port
      bot = mineflayer.createBot({
        username: 'player',
        version: supportedVersion,
        port: PORT,
        host: '127.0.0.1',
        respawnReplyDelayMs: RESPAWN_DELAY_MS,
        playerLoadedFallbackMs: FALLBACK_MS
      })
      bot.test = {}

      bot.test.buildChunk = () => {
        if (bot.supportFeature('tallWorld')) {
          return new Chunk({ minY: -64, worldHeight: 384 })
        } else {
          return new Chunk()
        }
      }

      bot.test.generateLoginPacket = () => {
        let loginPacket
        if (bot.supportFeature('usesLoginPacket')) {
          loginPacket = registry.loginPacket
          loginPacket.entityId = 0 // Default login packet in minecraft-data 1.16.5 is 1, so set it to 0
        } else {
          loginPacket = {
            entityId: 0,
            levelType: 'fogetaboutit',
            gameMode: 0,
            previousGameMode: 255,
            worldNames: ['minecraft:overworld'],
            dimension: 0,
            worldName: 'minecraft:overworld',
            hashedSeed: [0, 0],
            difficulty: 0,
            maxPlayers: 20,
            reducedDebugInfo: 1,
            enableRespawnScreen: true
          }
        }
        return loginPacket
      }

      bot.test.generateRespawnPacket = () => {
        const loginPacket = bot.test.generateLoginPacket()
        let respawnPacket
        if (bot.supportFeature('usesLoginPacket')) {
          loginPacket.worldName = 'minecraft:overworld'
          loginPacket.hashedSeed = [0, 0]
          respawnPacket = {
            // 1.19+ the `dimension` filed is a string in respawn packet and undefined in login packet, in previous versions it's same NBT data in login/respawn
            dimension: bot.supportFeature('dimensionDataInCodec') ? 'minecraft:overworld' : loginPacket.dimension,
            worldName: loginPacket.worldName,
            hashedSeed: loginPacket.hashedSeed,
            gamemode: 0,
            previousGamemode: 255,
            isDebug: false,
            isFlat: false,
            copyMetadata: true,
            death: {
              dimensionName: '',
              location: {
                x: 0,
                y: 0,
                z: 0
              }
            }
          }
          if (bot.supportFeature('spawnRespawnWorldDataField')) {
            respawnPacket = {
              worldState: respawnPacket
            }
            respawnPacket.worldState.name = loginPacket.worldName
            respawnPacket.worldState.dimension = loginPacket.dimension
          }
        } else {
          respawnPacket = {
            dimension: 0,
            hashedSeed: [0, 0],
            gamemode: 0,
            levelType: 'default'
          }
        }
        return respawnPacket
      }
    })
    afterEach(async () => {
      // A test can pass before the bot's connection attempt has settled (a synchronous test
      // does). Closing the server under that attempt made the bot log ECONNABORTED or
      // ECONNREFUSED for a passing test: let the attempt settle, then disconnect the bot
      // before closing the server. A failed attempt is still reported by the bot.
      const socket = bot._client.socket
      if (socket?.connecting) await events.once(socket, 'connect').catch(() => {})
      const ended = bot._client.ended ? undefined : once(bot, 'end')
      bot.end()
      server.close()
      await ended
    })
    it('chat', (done) => {
      bot.once('chat', (username, message) => {
        assert.strictEqual(username, 'gary')
        assert.strictEqual(message, 'hello')
        bot.chat('hi')
      })
      server.on('playerJoin', (client) => {
        client.write('login', bot.test.generateLoginPacket())
        const message = hasSignedChat
          ? JSON.stringify({ text: 'hello' })
          : JSON.stringify({
            translate: 'chat.type.text',
            with: [{
              text: 'gary'
            },
            'hello'
            ]
          })

        if (hasSignedChat) {
          const uuid = 'd3527a0b-bc03-45d5-a878-2aafdd8c8a43' // random
          const networkName = chatText('gary')

          if (registry.supportFeature('incrementedChatType')) {
            client.write('player_chat', {
              plainMessage: 'hello',
              filterType: 0,
              type: { chatType: 0 },
              networkName,
              previousMessages: [],
              senderUuid: uuid,
              timestamp: Date.now(),
              index: 0,
              salt: 1n
            })
          } else if (registry.supportFeature('useChatSessions')) {
            client.write('player_chat', {
              plainMessage: 'hello',
              filterType: 0,
              type: { chatType: 0 },
              networkName,
              previousMessages: [],
              senderUuid: uuid,
              timestamp: Date.now(),
              index: 0,
              salt: 2n
            })
          } else if (registry.supportFeature('chainedChatWithHashing')) {
            client.write('player_chat', {
              plainMessage: 'hello',
              filterType: 0,
              type: 0,
              networkName,
              previousMessages: [],
              senderUuid: uuid,
              timestamp: Date.now(),
              salt: 3n,
              signature: Buffer.alloc(0)
            })
          } else {
            client.write('player_chat', {
              signedChatContent: '',
              unsignedChatContent: message,
              type: 0,
              senderUuid: uuid,
              senderName: JSON.stringify({ text: 'gary' }),
              senderTeam: undefined,
              timestamp: Date.now(),
              salt: 4n,
              signature: Buffer.alloc(0)
            })
          }
        } else {
          client.write('chat', { message, position: 0, sender: '0' })
        }
        function onChat (packet) {
          const msg = packet.message || packet.unsignedChatContent || packet.signedChatContent
          assert.strictEqual(msg, 'hi')
          done()
        }
        client.on('chat_message', onChat)
        client.on('chat', onChat)
      })
    })
    it('chat before login throws a descriptive error', async () => {
      await once(bot, 'inject_allowed')
      const early = /before the client entered the play state; wait for/
      assert.throws(() => bot.chat('hi'), early)
      assert.throws(() => bot.whisper('gary', 'hi'), early)
    })
    it('chat after a kick during login throws a descriptive error', async () => {
      // Replaces the server's login handler so the client is rejected while still in the login state.
      server.on('connection', (client) => {
        client.removeAllListeners('login_start')
        client.once('login_start', () => client.end('kicked'))
      })
      const [reason] = await once(bot, 'end')
      const kicked = new RegExp(`disconnected before entering the play state \\(${reason}\\)`)
      assert.throws(() => bot.chat('hi'), kicked)
      assert.throws(() => bot.whisper('gary', 'hi'), kicked)
    })
    it('entity effects', (done) => {
      bot.once('entityEffect', (entity, effect) => {
        assert.strictEqual(entity.id, 8)
        assert.strictEqual(effect.id, 10)
        assert.strictEqual(effect.amplifier, 1)
        assert.strictEqual(effect.duration, 11)
        done()
      })
      // Versions prior to 1.11 have capital first letter
      const entities = bot.registry.entitiesByName
      const creeperId = entities.creeper ? entities.creeper.id : entities.Creeper.id
      server.on('playerJoin', (client) => {
        client.write(bot.registry.supportFeature('consolidatedEntitySpawnPacket') ? 'spawn_entity' : 'spawn_entity_living', {
          entityId: 8, // random
          entityUUID: '00112233-4455-6677-8899-aabbccddeeff',
          objectUUID: '00112233-4455-6677-8899-aabbccddeeff',
          type: creeperId,
          x: 10,
          y: 11,
          z: 12,
          yaw: 13,
          pitch: 14,
          headPitch: 14,
          velocity: { x: 15, y: 16, z: 17 },
          metadata: []
        })
        client.write('entity_effect', {
          entityId: 8,
          effectId: 10,
          amplifier: 1,
          duration: 11,
          hideParticles: false
        })
      })
    })
    describe('item use and entity status', () => {
      const Item = require('prismarine-item')(supportedVersion)
      const packetTimeout = 2000
      const statuses = { hurt: 2, death: 3, completion: 9, 'shield block': 29 }
      let client

      // Register before writing, then resume after all plugin packet handlers ran.
      async function sendPacket (name, packet) {
        const received = onceWithCleanup(bot._client, name, { timeout: packetTimeout })
        client.write(name, packet)
        await received
      }

      beforeEach(async () => {
        [client] = await onceWithCleanup(server, 'playerJoin', { timeout: packetTimeout })
        if (!bot.inventory) await onceWithCleanup(bot, 'inject_allowed', { timeout: packetTimeout })
        const loginPacket = { ...bot.test.generateLoginPacket(), gameMode: 0 }
        if (loginPacket.worldState) loginPacket.worldState = { ...loginPacket.worldState, gamemode: 'survival' }
        await sendPacket('login', loginPacket)
        await sendPacket('held_item_slot', { slot: 0 })
        await sendPacket('update_health', { health: 20, food: 19, foodSaturation: 0 })
        assert.strictEqual(bot.game.gameMode, 'survival')
        assert.strictEqual(bot.food, 19)
      })

      async function equipItem (name) {
        if (name === 'bow') {
          await sendPacket('set_slot', {
            windowId: 0,
            stateId: 1,
            slot: 9,
            item: Item.toNotch(new Item(registry.itemsByName.arrow.id, 1))
          })
        }
        await sendPacket('set_slot', {
          windowId: 0,
          stateId: 1,
          slot: bot.QUICK_BAR_START,
          item: Item.toNotch(new Item(registry.itemsByName[name].id, 1))
        })
        assert.strictEqual(bot.heldItem.name, name)
      }

      async function startUsing (activate = () => bot.activateItem()) {
        const legacy = bot.supportFeature('useItemWithBlockPlace')
        const used = onceWithCleanup(client, legacy ? 'block_place' : 'use_item', { timeout: packetTimeout })
        activate()
        const [packet] = await used
        if (legacy) {
          assert.strictEqual(Item.fromNotch(packet.heldItem).type, bot.heldItem.type)
          assert.strictEqual(packet.direction, -1)
        } else {
          // 26.1 decodes the numeric hand as a named enum.
          assert.ok([0, 'main_hand'].includes(packet.hand), 'expected main-hand item use')
        }
        assert.strictEqual(bot.usingHeldItem, true)
      }

      async function releaseItem () {
        const released = onceWithCleanup(client, 'block_dig', {
          timeout: packetTimeout,
          checkCondition: packet => packet.status === require('../lib/playerActionIds').getPlayerActionIds(bot).releaseUseItem
        })
        bot.deactivateItem()
        await released
        assert.strictEqual(bot.usingHeldItem, false)
      }

      async function sendStatus (entityId, status) {
        await sendPacket('entity_status', { entityId, entityStatus: statuses[status] })
        // consume() awaits another promise internally. Drain its continuations
        // before checking settlement, without guessing a network delay.
        await new Promise(resolve => setImmediate(resolve))
      }

      // Nearby entity notifications used to clear the bot's item-use flag;
      // own hurt and shield-block notifications must preserve it too.
      for (const status of Object.keys(statuses)) {
        it(`keeps using an item when another entity receives ${status}`, async () => {
          await equipItem('bow')
          await startUsing()
          await sendStatus(bot.entity.id + 1, status)
          assert.strictEqual(bot.usingHeldItem, true)
          await releaseItem()
        })
      }

      for (const status of ['hurt', 'shield block']) {
        it(`keeps using an item when the bot receives ${status}`, async function () {
          if (status === 'shield block' && !registry.itemsByName.shield) this.skip()
          await equipItem(status === 'shield block' ? 'shield' : 'bow')
          await startUsing()
          await sendStatus(bot.entity.id, status)
          assert.strictEqual(bot.usingHeldItem, true)
          await releaseItem()
        })
      }

      for (const status of ['death', 'completion']) {
        it(`clears item use when the bot receives ${status}`, async () => {
          await equipItem('bow')
          await startUsing()
          await sendStatus(bot.entity.id, status)
          assert.strictEqual(bot.usingHeldItem, false)
        })
      }

      it('finishes consuming only when the bot receives its completion status', async () => {
        await equipItem('bread')
        let consumed
        let settled = false
        try {
          await startUsing(() => {
            consumed = bot.consume()
            consumed.then(() => { settled = true }, () => { settled = true })
          })
          // Check the promise after each ignored packet: sending own completion
          // first would hide consumption that settled on a foreign notification.
          for (const { entity, status } of [
            { entity: 'other entity', status: 'completion' },
            { entity: 'other entity', status: 'death' },
            { entity: 'other entity', status: 'hurt' },
            { entity: 'other entity', status: 'shield block' },
            { entity: 'bot', status: 'hurt' },
            { entity: 'bot', status: 'shield block' }
          ]) {
            const entityId = entity === 'bot' ? bot.entity.id : bot.entity.id + 1
            await sendStatus(entityId, status)
            assert.strictEqual(settled, false, `consume settled after ${entity} received ${status}`)
            assert.strictEqual(bot.usingHeldItem, true)
          }
          await sendStatus(bot.entity.id, 'completion')
          await consumed
          assert.strictEqual(settled, true)
          assert.strictEqual(bot.usingHeldItem, false)
        } finally {
          // Finish any pending consumption even when an assertion fails.
          if (consumed && !settled) await sendStatus(bot.entity.id, 'completion')
          if (consumed) await consumed
        }
      })
    })

    it('blockAt', (done) => {
      const pos = vec3(1, 65, 1)
      const goldId = bot.registry.blocksByName.gold_block.id
      bot.on('chunkColumnLoad', (columnPoint) => {
        assert.strictEqual(columnPoint.x, 0)
        assert.strictEqual(columnPoint.z, 0)
        assert.strictEqual(bot.blockAt(pos).type, goldId)
        done()
      })
      server.on('playerJoin', (client) => {
        client.write('login', bot.test.generateLoginPacket())
        const chunk = bot.test.buildChunk()
        chunk.setBlockType(pos, goldId)
        client.write('map_chunk', generateChunkPacket(chunk))
      })
    })

    it('blockAtCursor raycasts from the eye, including along a pitch of 0', () => {
      // The plugin is driven directly against a world with a single block at eye level.
      const World = require('prismarine-world')(registry)
      const fakeBot = new EventEmitter()
      fakeBot.world = new World(null).sync
      fakeBot.world.setColumn(0, 0, registry.supportFeature('tallWorld') ? new Chunk({ minY: -64, worldHeight: 384 }) : new Chunk())
      fakeBot.world.setBlockStateId(vec3(1, 65, 4), registry.blocksByName.stone.defaultState)
      fakeBot.entity = { position: vec3(1.5, 64, 1.5), height: 1.8, eyeHeight: 1.62, yaw: Math.PI, pitch: 0 }
      require('../lib/plugins/ray_trace')(fakeBot)

      const block = fakeBot.blockAtCursor(5)
      assert.ok(block, 'a block straight ahead is found when looking level')
      assert.ok(block.intersect.distanceTo(vec3(1.5, 65.62, 4)) < 1e-6, `the ray leaves from the eye, not the top of the head: ${block.intersect}`)
    })

    describe('digTime', () => {
      it('should use eye-level water check instead of isInWater for dig speed', (done) => {
        const blockPos = vec3(1, 65, 1)
        const playerPos = vec3(1.5, 66, 1.5)
        // eyeHeight is 1.62, so eye level at y=67.62 -> block at y=67
        // A second position where eye level has water: player at y=70, eye at y=71.62 -> block y=71
        const playerPos2 = vec3(1.5, 70, 1.5)
        const eyeLevelBlockPos2 = vec3(1, 71, 1)
        const dirtId = bot.registry.blocksByName.dirt.id
        const waterId = bot.registry.blocksByName.water.id
        const blockPos2 = vec3(1, 69, 1)

        bot.on('chunkColumnLoad', () => {
          // Set bot entity properties
          bot.entity.eyeHeight = 1.62
          bot.entity.onGround = true
          bot.entity.isInWater = false
          bot.entity.effects = {}
          bot.game = bot.game || {}
          bot.game.gameMode = 'survival'

          // Test 1: No water at eye level -> normal dig speed
          bot.entity.position = playerPos
          const block1 = bot.blockAt(blockPos)
          const digTimeNoWater = bot.digTime(block1)

          // Test 2: Water at eye level -> slower dig speed
          bot.entity.position = playerPos2
          const block2 = bot.blockAt(blockPos2)
          const digTimeWithWater = bot.digTime(block2)

          // Digging in water should be slower (higher dig time)
          assert(digTimeWithWater > digTimeNoWater,
            `Dig time with water at eye level (${digTimeWithWater}) should be greater than without (${digTimeNoWater})`)

          // Test 3: isInWater=true but no water block at eye level should NOT slow digging
          // (this is the bug that was fixed - previously isInWater incorrectly affected dig speed)
          bot.entity.position = playerPos
          bot.entity.isInWater = true
          const digTimeFeetInWater = bot.digTime(block1)
          assert.strictEqual(digTimeFeetInWater, digTimeNoWater,
            'isInWater should not affect dig time when eye level is not in water')

          done()
        })
        server.on('playerJoin', (client) => {
          client.write('login', bot.test.generateLoginPacket())
          const chunk = bot.test.buildChunk()
          // Place dirt blocks to dig at two locations
          chunk.setBlockType(blockPos, dirtId)
          chunk.setBlockType(blockPos2, dirtId)
          // Place water only at the second eye-level position
          chunk.setBlockType(eyeLevelBlockPos2, waterId)
          client.write('map_chunk', generateChunkPacket(chunk))
        })
      })
    })

    describe('physics', () => {
      const pos = vec3(1, 65, 1)
      const goldId = 41
      it('no physics if there is no chunk', (done) => {
        let fail = 0
        const basePosition = {
          x: 1.5,
          y: 66,
          z: 1.5,
          dx: 0, // 1.21.3
          dy: 0, // 1.21.3
          dz: 0, // 1.21.3
          pitch: 0,
          yaw: 0,
          flags: bot.registry.version['>=']('1.21.3') ? {} : 0,
          teleportId: 0
        }
        server.on('playerJoin', async (client) => {
          await client.write('login', bot.test.generateLoginPacket())
          await client.write('position', basePosition)
          client.on('packet', (data, meta) => {
            const packetName = meta.name
            switch (packetName) {
              case 'position':
                fail++
                break
              case 'position_look':
                fail++
                break
              case 'look':
                fail++
                break
            }
            if (fail > 1) assert.fail('position packet sent')
          })
          await sleep(200)
          done()
        })
      })
      it('absolute position & relative position (velocity)', (done) => {
        // forcedMove fires when the teleport is answered at the start of a physics tick, so the state
        // it produces has to be read then; awaiting the event resumes after that tick's simulation.
        const onForcedMove = () => new Promise(resolve => {
          bot.once('forcedMove', () => resolve({ velocity: bot.entity.velocity.clone(), position: bot.entity.position.clone() }))
        })
        server.on('playerJoin', async (client) => {
          try {
            client.write('login', bot.test.generateLoginPacket())
            const chunk = bot.test.buildChunk()
            chunk.setBlockType(pos, goldId)
            const chunkLoaded = once(bot, 'chunkColumnLoad')
            client.write('map_chunk', generateChunkPacket(chunk))

            await chunkLoaded

            // 1.21.2+ teleports carry a velocity with its own relative flags (dx, dy, dz)
            const hasVelocity = bot.registry.version['>=']('1.21.3')
            const velocityFields = dy => hasVelocity ? { dx: 0, dy, dz: 0 } : {}
            const flags = (relative, velocity) => {
              if (!bot.supportFeature('positionPacketHasBitflags')) return relative ? 7 : 0
              const result = { x: relative, y: relative, z: relative, yaw: false, pitch: false }
              return hasVelocity ? { ...result, dx: velocity, dy: velocity, dz: velocity, yawDelta: false } : result
            }

            // --- Test 1: Absolute Position ---
            const absolutePositionPacket = {
              x: 1.5,
              y: 80,
              z: 1.5,
              ...velocityFields(0.25),
              pitch: 0,
              yaw: 0,
              teleportId: 1,
              flags: flags(false, false)
            }

            bot.entity.velocity.y = -1.0 // Give bot some velocity

            const p1 = onForcedMove()
            client.write('position', absolutePositionPacket)
            const afterAbsolute = await p1

            // Assertions for absolute teleport
            assert.strictEqual(afterAbsolute.velocity.y, hasVelocity ? 0.25 : 0, 'Velocity should be set absolutely by an absolute teleport')
            assert.deepStrictEqual(afterAbsolute.position, vec3(1.5, 80, 1.5), 'Position should be set absolutely')

            // --- Test 2: Relative Position ---
            const relativePositionPacket = {
              x: 1.0,
              y: -2.0,
              z: 0.5,
              ...velocityFields(0.5),
              pitch: 0,
              yaw: 0,
              teleportId: 2,
              flags: flags(true, true)
            }

            // Set a known velocity *before* the relative update
            bot.entity.velocity.y = -1.0
            const initialPosition = bot.entity.position.clone()
            const expectedPosition = initialPosition.plus(vec3(1.0, -2.0, 0.5))

            // A physics tick may run before the packet arrives, so read the velocity it applies to.
            let velocityBefore
            bot._client.prependOnceListener('position', () => { velocityBefore = bot.entity.velocity.y })
            const p2 = onForcedMove()
            client.write('position', relativePositionPacket)
            const afterRelative = await p2

            // Assertions for relative teleport
            assert.notStrictEqual(velocityBefore, 0)
            assert.strictEqual(afterRelative.velocity.y, velocityBefore + (hasVelocity ? 0.5 : 0), 'Velocity should be preserved (plus the packet velocity) after a relative teleport')
            assert.deepStrictEqual(afterRelative.position, expectedPosition, 'Position should be updated relatively')

            done()
          } catch (err) {
            done(err)
          }
        })
      })
      it('drops the tick backlog after an event-loop stall instead of draining it', (done) => {
        server.on('playerJoin', async (client) => {
          client.write('login', bot.test.generateLoginPacket())
          const chunk = bot.test.buildChunk()
          chunk.setBlockType(pos, goldId)
          await client.write('map_chunk', generateChunkPacket(chunk))
          await client.write('position', {
            x: 1.5,
            y: 66,
            z: 1.5,
            dx: 0,
            dy: 0,
            dz: 0,
            pitch: 0,
            yaw: 0,
            teleportId: 1,
            flags: bot.supportFeature('positionPacketHasBitflags') ? { x: false, y: false, z: false, yaw: false, pitch: false } : 0
          })
          try {
            await once(bot, 'physicsTick')
            await bot.waitForTicks(1)
            // No physics tick can run during the stall (9 ticks' worth).
            const stallUntil = Date.now() + 450
            while (Date.now() < stallUntil) { /* busy wait */ }
            let ticks = 0
            const count = () => ticks++
            bot.on('physicsTick', count)
            await sleep(250)
            bot.off('physicsTick', count)
            // 5 ticks at 20 tps plus one burst of at most maxCatchupTicks (4).
            assert.ok(ticks <= 11, `${ticks} physics ticks in the 250 ms after a 450 ms stall`)
            assert.ok(ticks >= 3, `only ${ticks} physics ticks in 250 ms`)
            done()
          } catch (err) {
            done(err)
          }
        })
      })
      it('answers only the latest teleport when a second one lands inside the respawn reply delay', (done) => {
        // After a death the reply to the next teleport waits 1.5 s. A teleport that arrives inside
        // that window replaces it: the deferred reply must not go out with the older coordinates.
        const teleport = (teleportId, x, y, z) => ({
          x,
          y,
          z,
          dx: 0,
          dy: 0,
          dz: 0,
          pitch: 0,
          yaw: 0,
          flags: bot.supportFeature('positionPacketHasBitflags') ? {} : 0,
          teleportId
        })
        server.on('playerJoin', async (client) => {
          try {
            client.write('login', bot.test.generateLoginPacket())
            const chunk = bot.test.buildChunk()
            chunk.setBlockType(pos, goldId)
            const chunkLoaded = once(bot, 'chunkColumnLoad')
            client.write('map_chunk', generateChunkPacket(chunk))
            await chunkLoaded
            const replies = []
            client.on('packet', (data, meta) => {
              if (meta.name === 'position_look') replies.push([data.x, data.y, data.z])
            })
            await client.write('position', teleport(0, 1.5, 80, 1.5))
            while (replies.length === 0) await once(client, 'packet')
            replies.length = 0

            bot.emit('death')
            await client.write('position', teleport(1, 3.5, 80, 3.5))
            await sleep(60)
            await client.write('position', teleport(2, 1.5, 66, 1.5))
            // Outlive the respawn reply delay.
            await sleep(registry.version['>=']('26.3') ? 100 : RESPAWN_OUTLIVE_MS)

            const expected = registry.version['>=']('26.3')
              ? [[3.5, 80, 3.5], [1.5, 66, 1.5]]
              : [[1.5, 66, 1.5]]
            assert.deepStrictEqual(replies, expected, `teleport replies: ${JSON.stringify(replies)}`)
            done()
          } catch (err) {
            done(err)
          }
        })
      })
      describe('two teleports handled before one tick inside the respawn reply delay', () => {
        const teleport = (teleportId, x, y, z) => ({
          x,
          y,
          z,
          dx: 0,
          dy: 0,
          dz: 0,
          pitch: 0,
          yaw: 0,
          flags: bot.supportFeature('positionPacketHasBitflags') ? {} : 0,
          teleportId
        })
        // Before 26.3 both replies run in the tick's flush: the first is deferred, the second
        // answers at once and must supersede it. 26.3 answers one teleport per tick, never deferred.
        const expected = () => registry.version['>=']('26.3')
          ? [[3.5, 80, 3.5], [1.5, 66, 1.5]]
          : [[1.5, 66, 1.5]]
        async function joinAndDie (client) {
          client.write('login', bot.test.generateLoginPacket())
          const chunk = bot.test.buildChunk()
          chunk.setBlockType(pos, goldId)
          const chunkLoaded = once(bot, 'chunkColumnLoad')
          client.write('map_chunk', generateChunkPacket(chunk))
          await chunkLoaded
          // Received by the server, the reply has been sent and its forcedMove emitted.
          const answered = once(client, 'position_look')
          await client.write('position', teleport(0, 1.5, 80, 1.5))
          await answered
          const replies = []
          client.on('packet', (data, meta) => {
            if (meta.name === 'position_look') replies.push([data.x, data.y, data.z])
          })
          bot.emit('death')
          return replies
        }
        function queueBothTeleports () {
          // Emitted together, both packets are handled before the next tick.
          bot._client.emit('position', teleport(1, 3.5, 80, 3.5))
          bot._client.emit('position', teleport(2, 1.5, 66, 1.5))
        }

        it('sends only the newest position, moves once per answered teleport and leaves no confirmation owed', (done) => {
          server.on('playerJoin', async (client) => {
            try {
              const replies = await joinAndDie(client)
              let forcedMoves = 0
              bot.on('forcedMove', () => { forcedMoves++ })
              queueBothTeleports()
              while (forcedMoves < expected().length) await once(bot, 'forcedMove')
              let confirmed = false
              bot._afterTeleportsConfirmed(() => { confirmed = true })
              assert.ok(confirmed, 'a superseded deferred reply still holds back actions waiting for teleport confirmations')
              // Outlive the respawn reply delay.
              await sleep(registry.version['>=']('26.3') ? 100 : RESPAWN_OUTLIVE_MS)
              assert.deepStrictEqual(replies, expected(), `teleport replies: ${JSON.stringify(replies)}`)
              assert.strictEqual(forcedMoves, expected().length, `${forcedMoves} forcedMove events`)
              done()
            } catch (err) {
              done(err)
            }
          })
        })

        it('sends nothing for either teleport once a new login arrives before their tick', (done) => {
          server.on('playerJoin', async (client) => {
            try {
              const replies = await joinAndDie(client)
              let forcedMoves = 0
              bot.on('forcedMove', () => { forcedMoves++ })
              const relogged = once(bot, 'login')
              queueBothTeleports()
              bot._client.emit('login', bot.test.generateLoginPacket())
              await relogged
              let confirmed = false
              bot._afterTeleportsConfirmed(() => { confirmed = true })
              assert.ok(confirmed, 'a login leaves teleport confirmations owed to the previous session')
              await sleep(registry.version['>=']('26.3') ? 100 : RESPAWN_OUTLIVE_MS)
              assert.deepStrictEqual(replies, [], `teleport replies: ${JSON.stringify(replies)}`)
              assert.strictEqual(forcedMoves, 0, `${forcedMoves} forcedMove events`)
              done()
            } catch (err) {
              done(err)
            }
          })
        })

        it('sends nothing for the deferred reply once a new login arrives inside its delay', (done) => {
          server.on('playerJoin', async (client) => {
            try {
              const replies = await joinAndDie(client)
              let forcedMoves = 0
              bot.on('forcedMove', () => { forcedMoves++ })
              if (registry.version['>=']('26.3')) {
                // Never deferred: answered on the next tick, before the login.
                const answered = once(client, 'position_look')
                bot._client.emit('position', teleport(1, 3.5, 80, 3.5))
                await answered
                forcedMoves = 0
                replies.length = 0
              } else {
                const confirmed = bot.supportFeature('teleportUsesOwnPacket') ? onceWithCleanup(client, 'teleport_confirm', { checkCondition: data => data.teleportId === 1 }) : sleep(70)
                bot._client.emit('position', teleport(1, 3.5, 80, 3.5))
                await confirmed // the tick that defers the reply
              }
              const relogged = once(bot, 'login')
              await client.write('login', bot.test.generateLoginPacket())
              await relogged
              let confirmed = false
              bot._afterTeleportsConfirmed(() => { confirmed = true })
              assert.ok(confirmed, 'a login leaves the deferred reply owed')
              await sleep(registry.version['>=']('26.3') ? 100 : RESPAWN_OUTLIVE_MS)
              assert.deepStrictEqual(replies, [], `teleport replies: ${JSON.stringify(replies)}`)
              assert.strictEqual(forcedMoves, 0, `${forcedMoves} forcedMove events`)
              done()
            } catch (err) {
              done(err)
            }
          })
        })

        it('sends nothing for the deferred reply once another respawn arrives inside its delay', (done) => {
          server.on('playerJoin', async (client) => {
            try {
              const replies = await joinAndDie(client)
              const respawned = once(bot, 'respawn')
              await client.write('respawn', bot.test.generateRespawnPacket())
              await respawned
              let forcedMoves = 0
              bot.on('forcedMove', () => { forcedMoves++ })
              if (registry.version['>=']('26.3')) {
                // Never deferred: answered on the next tick, before the second respawn.
                const answered = once(client, 'position_look')
                bot._client.emit('position', teleport(1, 3.5, 80, 3.5))
                await answered
                forcedMoves = 0
                replies.length = 0
              } else {
                const confirmed = bot.supportFeature('teleportUsesOwnPacket') ? onceWithCleanup(client, 'teleport_confirm', { checkCondition: data => data.teleportId === 1 }) : sleep(70)
                bot._client.emit('position', teleport(1, 3.5, 80, 3.5))
                await confirmed // the tick that defers the reply
              }
              // A dimension change: the deferred reply answers a teleport in the world just left.
              const respawnedAgain = once(bot, 'respawn')
              await client.write('respawn', bot.test.generateRespawnPacket())
              await respawnedAgain
              let confirmed = false
              bot._afterTeleportsConfirmed(() => { confirmed = true })
              assert.ok(confirmed, 'a respawn leaves the deferred reply owed')
              await sleep(registry.version['>=']('26.3') ? 100 : RESPAWN_OUTLIVE_MS)
              assert.deepStrictEqual(replies, [], `teleport replies: ${JSON.stringify(replies)}`)
              assert.strictEqual(forcedMoves, 0, `${forcedMoves} forcedMove events`)
              // The new world's position is answered at once and moves the bot.
              const answered = once(client, 'position_look')
              bot._client.emit('position', teleport(2, 5.5, 70, 5.5))
              await answered
              assert.deepStrictEqual(replies, [[5.5, 70, 5.5]], `teleport replies: ${JSON.stringify(replies)}`)
              assert.strictEqual(forcedMoves, 1, `${forcedMoves} forcedMove events`)
              done()
            } catch (err) {
              done(err)
            }
          })
        })
      })
      it('gravity + land on solid block + jump', (done) => {
        let y = 68
        let landed = false
        bot.on('move', () => {
          if (landed) return
          assert.ok(bot.entity.position.y <= y)
          assert.ok(bot.entity.position.y >= pos.y)
          y = bot.entity.position.y
          if (bot.entity.position.y <= pos.y + 1) {
            assert.strictEqual(bot.entity.position.y, pos.y + 1)
            assert.strictEqual(bot.entity.onGround, true)
            landed = true
            done()
          } else {
            assert.strictEqual(bot.entity.onGround, false)
          }
        })
        server.on('playerJoin', (client) => {
          client.write('login', bot.test.generateLoginPacket())
          const chunk = bot.test.buildChunk()

          chunk.setBlockType(pos, goldId)
          client.write('map_chunk', generateChunkPacket(chunk))
          client.write('position', {
            x: 1.5,
            y: 68,
            z: 1.5,
            dx: 0,
            dy: 0,
            dz: 0,
            pitch: 0,
            yaw: 0,
            flags: bot.supportFeature('positionPacketHasBitflags') ? { x: false, y: false, z: false, yaw: false, pitch: false } : 0,
            teleportId: 0
          })
        })
      })
      it('echoes the resolved position and wire rotation in teleport_confirm', function (done) {
        // Regression test for the 26.3+ accept_teleportation shape: the server
        // resolves the teleport and expects the confirm to echo the resolved
        // position and wire rotation back. Sending only the id leaves the other
        // fields undefined (NaN on the wire) and the server kicks the bot with
        // "Invalid move player packet received". Older protocols ignore the
        // extra fields, so the echo is safe to send everywhere.
        // 1.8.x has no teleport_confirm packet at all (teleports are answered with
        // the position packet), so there is nothing to pin there.
        if (!bot.supportFeature('teleportUsesOwnPacket')) {
          this.skip()
          return
        }
        server.on('playerJoin', async (client) => {
          try {
            client.write('login', bot.test.generateLoginPacket())
            const chunk = bot.test.buildChunk()
            chunk.setBlockType(pos, goldId)
            const chunkLoaded = once(bot, 'chunkColumnLoad')
            client.write('map_chunk', generateChunkPacket(chunk))
            await chunkLoaded
            const confirms = []
            client.on('packet', (data, meta) => {
              if (meta.name === 'teleport_confirm') confirms.push(data)
            })
            // Initial spawn teleport.
            await client.write('position', {
              x: 1.5,
              y: 80,
              z: 1.5,
              dx: 0,
              dy: 0,
              dz: 0,
              pitch: 0,
              yaw: 0,
              flags: bot.supportFeature('positionPacketHasBitflags') ? { x: false, y: false, z: false, yaw: false, pitch: false } : 0,
              teleportId: 0
            })
            while (confirms.length === 0) await once(client, 'packet')
            confirms.length = 0
            // The server resolves a new teleport with fresh coordinates + rotation.
            await client.write('position', {
              x: 10.25,
              y: 70.5,
              z: -3.75,
              dx: 0,
              dy: 0,
              dz: 0,
              pitch: 15,
              yaw: 90,
              flags: bot.supportFeature('positionPacketHasBitflags') ? { x: false, y: false, z: false, yaw: false, pitch: false } : 0,
              teleportId: 7
            })
            while (confirms.length === 0) await once(client, 'packet')
            const confirm = confirms[0]
            assert.strictEqual(confirm.teleportId, 7, 'teleportId is echoed')
            // The echoed position/rotation fields only exist once the 26.3+ schema
            // lands in minecraft-data (accept_teleportation widens there). Gate the
            // echo assertions on the schema so this test is green before and after
            // the data update, while still pinning the behavior the moment the
            // fields are serializable.
            const schema = bot.registry.protocol.play.toServer.types.packet_teleport_confirm
            const schemaNames = Array.isArray(schema) && Array.isArray(schema[1])
              ? schema[1].map(f => f && f.name)
              : []
            if (schemaNames.includes('x')) {
              assert.strictEqual(confirm.x, 10.25, 'x echoes the resolved position')
              assert.strictEqual(confirm.y, 70.5, 'y echoes the resolved position')
              assert.strictEqual(confirm.z, -3.75, 'z echoes the resolved position')
              assert.strictEqual(confirm.yRot, 90, 'yRot echoes the wire yaw')
              assert.strictEqual(confirm.xRot, 15, 'xRot echoes the wire pitch')
            } else {
              // Pre-26.3 data: only the id is on the wire; assert nothing else leaked.
              assert.deepStrictEqual(Object.keys(confirm).filter(k => k !== 'teleportId'), [],
                'no extra fields on pre-26.3 teleport_confirm')
            }
            done()
          } catch (err) {
            done(err)
          }
        })
      })
      it('answers a teleport airborne and then reports the standing flag it had while physics is disabled', async function () {
        const client = (await once(server, 'playerJoin'))[0]
        await client.write('login', bot.test.generateLoginPacket())
        const chunk = bot.test.buildChunk()
        chunk.setBlockType(pos, goldId)
        await client.write('map_chunk', generateChunkPacket(chunk))
        await once(bot, 'chunkColumnLoad')
        const onBlock = { x: pos.x + 0.5, y: pos.y + 1, z: pos.z + 0.5, dx: 0, dy: 0, dz: 0, pitch: 0, yaw: 0, teleportId: 1, flags: bot.supportFeature('positionPacketHasBitflags') ? {} : 0 }
        const landed = once(bot, 'forcedMove')
        await client.write('position', onBlock)
        await landed
        await bot.waitForTicks(5)
        assert.strictEqual(bot.entity.onGround, true, 'standing on the block')
        bot.physicsEnabled = false
        const moves = []
        const onPacket = (data, meta) => {
          if (!['position', 'position_look', 'look', 'flying'].includes(meta.name)) return
          moves.push({ name: meta.name, onGround: data.onGround ?? data.flags?.onGround })
        }
        client.on('packet', onPacket)
        const pinned = once(bot, 'forcedMove')
        await client.write('position', { ...onBlock, teleportId: 2 })
        await pinned
        await sleep(1500)
        client.off('packet', onPacket)
        // The reply to the teleport is the only packet that is not grounded.
        const airborne = moves.filter(m => m.onGround !== true)
        assert.deepStrictEqual(airborne, [{ name: 'position_look', onGround: false }], `the teleport reply alone is airborne: ${JSON.stringify(moves)}`)
        const reminders = moves.slice(moves.indexOf(airborne[0]) + 1)
        assert.ok(reminders.length > 0, 'the position reminder goes out with physics disabled')
      })
      it('no movement packets during a server transfer configuration phase', function (done) {
        // Regression test for https://github.com/PrismarineJS/mineflayer/issues/3776
        // While the client is in the configuration phase (Velocity/BungeeCord server
        // transfer), sending play-state movement packets gets the bot kicked.
        // Capture writes before serialization so an invalid play packet in the
        // configuration phase cannot be silently dropped by the serializer.
        if (!bot.supportFeature('hasConfigurationState')) {
          this.skip()
          return
        }
        const positionPacket = {
          x: 1.5,
          y: 80,
          z: 1.5,
          dx: 0,
          dy: 0,
          dz: 0,
          pitch: 0,
          yaw: 0,
          flags: bot.registry.version['>=']('1.21.3') ? {} : 0,
          teleportId: 0
        }
        const movementPackets = ['position', 'position_look', 'look', 'flying']
        let phase = 'play'
        let movementDuringConfig = 0
        server.on('playerJoin', async (client) => {
          const originalWrite = bot._client.write.bind(bot._client)
          bot._client.write = (name, params) => {
            if (phase === 'configuration' && movementPackets.includes(name)) {
              movementDuringConfig++
            }
            return originalWrite(name, params)
          }

          client.write('login', bot.test.generateLoginPacket())
          const chunk = bot.test.buildChunk()
          chunk.setBlockType(pos, goldId)
          const chunkLoaded = once(bot, 'chunkColumnLoad')
          client.write('map_chunk', generateChunkPacket(chunk))
          await chunkLoaded
          // The initial position enables physics and movement packets
          const p1 = once(bot, 'forcedMove')
          await client.write('position', positionPacket)
          await p1

          // Wait until the in-flight teleport response has been sent so it is
          // not miscounted, then have the proxy pull the client back into the
          // configuration phase.
          await bot.waitForTicks(1)
          client.once('configuration_acknowledged', () => { client.state = 'configuration' })
          await client.write('start_configuration', {})
          // Confirm the client state actually flipped before observing.
          if (bot._client.state !== 'configuration') {
            await once(bot._client, 'state')
          }
          phase = 'configuration'
          await sleep(200)
          phase = 'play'

          assert.strictEqual(movementDuringConfig, 0,
            `physics loop sent ${movementDuringConfig} movement packet(s) during configuration phase`)
          done()
        })
      })

      it('cancels the delayed respawn teleport reply when a transfer lands inside its delay', function (done) {
        // After a death the reply to the respawn teleport is deferred 1.5 s. A proxy transfer that
        // starts inside that window must not make the timer write a play packet in the
        // configuration state.
        if (!bot.supportFeature('hasConfigurationState')) {
          this.skip()
          return
        }
        const positionPacket = {
          x: 1.5,
          y: 80,
          z: 1.5,
          dx: 0,
          dy: 0,
          dz: 0,
          pitch: 0,
          yaw: 0,
          flags: bot.supportFeature('positionPacketHasBitflags') ? {} : 0,
          teleportId: 0
        }
        const movementPackets = ['position', 'position_look', 'look', 'flying']
        const sent = []
        let ticks = 0
        server.on('playerJoin', async (client) => {
          try {
            const originalWrite = bot._client.write.bind(bot._client)
            bot._client.write = (name, params) => {
              if (movementPackets.includes(name)) sent.push(`${name} in ${bot._client.state}`)
              if (name === 'tick_end') ticks++
              return originalWrite(name, params)
            }

            client.write('login', bot.test.generateLoginPacket())
            const chunk = bot.test.buildChunk()
            chunk.setBlockType(pos, goldId)
            const chunkLoaded = once(bot, 'chunkColumnLoad')
            client.write('map_chunk', generateChunkPacket(chunk))
            await chunkLoaded
            const p1 = once(bot, 'forcedMove')
            await client.write('position', positionPacket)
            await p1

            bot.emit('death')
            sent.length = 0
            if (registry.version['>=']('26.3')) {
              // 26.3 never defers: the first tick after the teleport arrives answers it, before
              // that tick's tick_end. The reply turns physics back on and the bot, in mid-air,
              // falls from the next tick on, so later position packets are ordinary movement.
              // Snapshot at the reply itself, not after a fixed wait that may span those ticks.
              bot._client.prependOnceListener('position', () => { ticks = 0 })
              const answered = new Promise((resolve) => {
                bot.once('forcedMove', () => resolve({ sent: [...sent], ticks }))
              })
              await client.write('position', { ...positionPacket, teleportId: 1 })
              const reply = await answered
              assert.deepStrictEqual(reply.sent, ['position_look in play'], 'modern respawn replies are immediate')
              assert.strictEqual(reply.ticks, 0, `the reply waited ${reply.ticks} tick(s) after the teleport arrived`)
            } else {
              // The bot writes teleport_confirm just before it defers the movement reply, so its
              // receipt shows the timer exists. A fixed wait can elapse before the tick runs, and
              // the transfer then drops the still-queued teleport without testing the cancel.
              const confirmed = onceWithCleanup(client, 'teleport_confirm', { checkCondition: data => data.teleportId === 1 })
              await client.write('position', { ...positionPacket, teleportId: 1 })
              await confirmed
              assert.deepStrictEqual(sent, [], 'the respawn teleport reply was not deferred')
            }
            client.once('configuration_acknowledged', () => { client.state = 'configuration' })
            // The server write does not mean the client has received the
            // transition yet. Normal play movement in transit is valid;
            // observe from receipt, before the client's handlers run.
            // The send helpers drop movement packets outside play, so a stale reply firing here
            // shows as the forcedMove it emits on turning physics back on.
            let forcedMoves = 0
            bot._client.prependOnceListener('start_configuration', () => {
              sent.length = 0
              bot.on('forcedMove', () => { forcedMoves++ })
            })
            await client.write('start_configuration', {})
            if (bot._client.state !== 'configuration') {
              await once(bot._client, 'state')
            }
            // Outlive the respawn reply delay.
            await sleep(registry.version['>=']('26.3') ? 100 : RESPAWN_OUTLIVE_MS)

            assert.deepStrictEqual(sent, [], `movement packets written after the transfer began: ${sent.join(', ')}`)
            assert.strictEqual(forcedMoves, 0, `${forcedMoves} forcedMove events after the transfer began`)
            done()
          } catch (err) {
            done(err)
          }
        })
      })
      it('accepts a configuration-phase resource pack with the real UUID bytes', function () {
        // The accept must carry the pack's real UUID bytes; a uuid-1345 object serializes to
        // 16 zero bytes.
        // The mock server never reaches the configuration phase, so the plugin is driven directly.
        if (!registry.supportFeature('resourcePackUsesUUID')) {
          this.skip()
          return
        }
        const packUuid = '8ef4746b-93b7-3c32-9dcb-b375016c114d'
        const expectedBytes = Buffer.from(packUuid.replace(/-/g, ''), 'hex')
        const serializer = mc.createSerializer({ state: 'configuration', isServer: false, version: supportedVersion })

        const client = new EventEmitter()
        client.state = 'configuration'
        const writes = []
        client.write = (name, params) => { writes.push({ name, params }) }
        const fakeBot = new EventEmitter()
        fakeBot._client = client
        fakeBot.supportFeature = registry.supportFeature.bind(registry)
        require('../lib/plugins/resource_pack')(fakeBot)

        client.emit('add_resource_pack', {
          uuid: packUuid,
          url: 'https://example.invalid/pack.zip',
          hash: '88b406352dc8a335b1050a4bf9577a878c812012',
          forced: false
        })

        const accept = writes.find((w) => w.name === 'resource_pack_receive')
        assert(accept, 'bot should answer the pack during the configuration phase')
        const buf = serializer.createPacketBuffer({ name: accept.name, params: accept.params })
        assert(buf.includes(expectedBytes),
          'resource_pack_receive must carry the pack UUID bytes, not a zero UUID')
      })
    })

    describe('tick_end', () => {
      const basePosition = () => ({
        x: 1.5,
        y: 66,
        z: 1.5,
        dx: 0,
        dy: 0,
        dz: 0,
        pitch: 0,
        yaw: 0,
        teleportId: 0,
        flags: bot.registry.version['>=']('1.21.3') ? {} : 0
      })
      it('ends every tick with tick_end on 1.21.2+', function (done) {
        if (!bot.supportFeature('sendsClientTickEndPacket')) return this.skip()
        server.on('playerJoin', (client) => {
          client.write('login', bot.test.generateLoginPacket())
          client.write('position', basePosition())
          let ticks = 0
          client.on('tick_end', () => { if (++ticks === 3) done() })
        })
      })
    })

    describe('resource pack', () => {
      const packUuid = '8ef4746b-93b7-3c32-9dcb-b375016c114d'

      // Answers the pack with `answer`, then swings the arm so the swing packet
      // marks the end of the resource_pack_receive packets the bot sent
      function answerPack (answer, cb) {
        server.on('playerJoin', (client) => {
          const results = []
          client.on('resource_pack_receive', (packet) => results.push(packet))
          client.on(hasArmAnimation ? 'arm_animation' : 'punch', () => cb(results))
          bot.once('resourcePack', () => {
            answer()
            bot.swingArm()
          })
          client.write('login', bot.test.generateLoginPacket())
          if (bot.supportFeature('resourcePackUsesUUID')) {
            client.write('add_resource_pack', { uuid: packUuid, url: 'http://example.com/pack.zip', hash: 'abc', forced: false })
          } else {
            client.write('resource_pack_send', { url: 'http://example.com/pack.zip', hash: 'abc', forced: false })
          }
        })
      }

      it('accepts with the vanilla status sequence', (done) => {
        answerPack(() => bot.acceptResourcePack(), (results) => {
          assert.deepStrictEqual(results.map(p => p.result), bot.supportFeature('resourcePackUsesUUID') ? [3, 4, 0] : [3, 0])
          for (const packet of results) {
            if (bot.supportFeature('resourcePackUsesUUID')) assert.strictEqual(packet.uuid, packUuid)
            if (bot.supportFeature('resourcePackUsesHash')) assert.strictEqual(packet.hash, 'abc')
          }
          done()
        })
      })

      it('denies with a single DECLINED', (done) => {
        answerPack(() => bot.denyResourcePack(), (results) => {
          assert.deepStrictEqual(results.map(p => p.result), [1])
          if (bot.supportFeature('resourcePackUsesUUID')) assert.strictEqual(results[0].uuid, packUuid)
          done()
        })
      })
    })

    describe('world', () => {
      const pos = vec3(1, 65, 1)
      const goldId = 41
      it('switchWorld respawn', (done) => {
        const loginPacket = bot.test.generateLoginPacket()
        const respawnPacket = bot.test.generateRespawnPacket()
        const chunk = bot.test.buildChunk()
        chunk.setBlockType(pos, goldId)
        const chunkPacket = generateChunkPacket(chunk)
        const positionPacket = {
          x: 1.5,
          y: 80,
          z: 1.5,
          dx: 0,
          dy: 0,
          dz: 0,
          pitch: 0,
          yaw: 0,
          flags: 0,
          teleportId: 0
        }
        server.on('playerJoin', async (client) => {
          bot.once('respawn', () => {
            assert.ok(bot.world.getColumn(0, 0) !== undefined)
            bot.once('respawn', () => {
              assert.ok(bot.world.getColumn(0, 0) === undefined)
              done()
            })
            if (bot.supportFeature('spawnRespawnWorldDataField')) {
              respawnPacket.worldState.name = 'minecraft:nether'
            } else {
              respawnPacket.worldName = 'minecraft:nether'
            }
            if (bot.supportFeature('spawnRespawnWorldDataField')) {
              respawnPacket.worldState.dimension = 1
            } else if (bot.supportFeature('usesLoginPacket')) {
              respawnPacket.dimension.name = 'e'
            } else {
              respawnPacket.dimension = 1
            }
            client.write('respawn', respawnPacket)
          })
          await client.write('login', loginPacket)
          await client.write('map_chunk', chunkPacket)
          await client.write('position', positionPacket)
          await client.write('update_health', {
            health: 20,
            food: 20,
            foodSaturation: 0
          })
          await bot.waitForTicks(1)
          await client.write('respawn', respawnPacket)
        })
      })
    })

    describe('game', () => {
      it('responds to ping / transaction packets', (done) => { // only on 1.17
        server.on('playerJoin', async (client) => {
          if (bot.supportFeature('transactionPacketExists')) {
            const transactionPacket = { windowId: 0, action: 42, accepted: false }
            client.once('transaction', (data, meta) => {
              assert.ok(meta.name === 'transaction')
              assert.ok(data.action === 42)
              assert.ok(data.accepted === true)
              done()
            })
            client.write('transaction', transactionPacket)
          } else {
            client.once('pong', (data) => {
              assert(data.id === 42)
              done()
            })
            client.write('ping', { id: 42 })
          }
        })
      })

      it('window titles are ChatMessages whatever shape the server sends', async () => {
        const Item = require('prismarine-item')(registry)
        // A component title plus the bare-string form third-party servers send.
        const titles = registry.supportFeature('chatPacketsUseNbtComponents')
          ? [nbt.comp({ text: nbt.string('Test Chest') }), nbt.string('Test Chest')]
          : [JSON.stringify({ text: 'Test Chest' }), 'Test Chest']
        const chest = registry.supportFeature('village&pillageInventoryWindows')
          ? { inventoryType: 2 }
          : { inventoryType: 'minecraft:chest', slotCount: 27 }
        const [client] = await once(server, 'playerJoin')
        client.write('login', bot.test.generateLoginPacket())
        for (const [i, windowTitle] of titles.entries()) {
          const windowId = i + 1
          client.write('open_window', { windowId, windowTitle, ...chest })
          client.write('window_items', { windowId, stateId: 0, items: [], carriedItem: Item.toNotch(null) })
          const [window] = await once(bot, 'windowOpen')
          assert.strictEqual(window.id, windowId)
          assert.strictEqual(window.title.constructor.name, 'ChatMessage')
          assert.strictEqual(window.title.toString(), 'Test Chest')
        }
      })

      it('pong is written at the next tick boundary, after the movement packet of the tick that received the ping', function (done) {
        if (bot.supportFeature('transactionPacketExists')) {
          this.skip()
          return
        }
        const movementPackets = ['position', 'position_look', 'look', 'flying']
        server.on('playerJoin', async (client) => {
          try {
            client.write('login', bot.test.generateLoginPacket())
            const chunk = bot.test.buildChunk()
            chunk.setBlockType(vec3(1, 65, 1), 41)
            client.write('map_chunk', generateChunkPacket(chunk))
            await once(bot, 'chunkColumnLoad')
            client.write('position', {
              x: 1.5,
              y: 80,
              z: 1.5,
              dx: 0,
              dy: 0,
              dz: 0,
              pitch: 0,
              yaw: 0,
              flags: bot.supportFeature('positionPacketHasBitflags') ? { x: false, y: false, z: false, yaw: false, pitch: false } : 0,
              teleportId: 0
            })
            await once(bot, 'forcedMove')

            // Falling takes a few ticks to leave the teleport height.
            await bot.waitForTicks(2)

            const seen = []
            client.on('packet', (data, meta) => seen.push({ name: meta.name, data }))

            // The ping is processed inside a tick: after the simulation, before
            // the movement packet carrying this tick's position.
            const { tickY, pingedAt } = await new Promise(resolve => {
              bot.once('physicsTick', () => {
                bot._client.emit('ping', { id: 123 })
                resolve({ tickY: bot.entity.position.y, pingedAt: Date.now() })
              })
            })
            assert.ok(tickY < 80, 'bot must be falling so every tick writes a movement packet')

            const [pong] = await onceWithCleanup(client, 'pong', { timeout: 200 })
            const pongedAt = Date.now()
            assert.strictEqual(pong.id, 123)
            assert.ok(pongedAt - pingedAt <= 200, `pong took ${pongedAt - pingedAt} ms`)

            await bot.waitForTicks(1)
            const pongs = seen.filter(p => p.name === 'pong')
            assert.strictEqual(pongs.length, 1, 'each ping is answered exactly once')
            const pongIndex = seen.indexOf(pongs[0])
            const before = seen.slice(0, pongIndex)
            // The pong is written at the tick boundary, after that tick's movement packet. On 1.21.2+ the tick also ends
            // with a tick_end packet, so tick_end (not the movement packet) is what immediately precedes the pong; only
            // tick_end may sit between the movement packet and the pong.
            const lastMovement = [...before].reverse().find(p => movementPackets.includes(p.name))
            assert.ok(lastMovement !== undefined, 'a movement packet precedes the pong')
            assert.strictEqual(lastMovement.data.y, tickY, 'the pong follows the movement packet of the tick that received the ping')
            const between = before.slice(before.lastIndexOf(lastMovement) + 1)
            assert.ok(between.every(p => p.name === 'tick_end'), `only tick_end may separate the movement packet from the pong, saw ${between.map(p => p.name).join(', ')}`)
            done()
          } catch (err) {
            done(err)
          }
        })
      })

      it('pong is written within one tick when physics is not ticking', function (done) {
        if (bot.supportFeature('transactionPacketExists')) {
          this.skip()
          return
        }
        server.on('playerJoin', async (client) => {
          try {
            client.write('login', bot.test.generateLoginPacket())
            await once(bot, 'login')
            const pongs = []
            client.on('pong', (data) => pongs.push(data))
            const pingedAt = Date.now()
            client.write('ping', { id: 123 })
            const [pong] = await onceWithCleanup(client, 'pong', { timeout: 200 })
            const pongedAt = Date.now()
            assert.strictEqual(pong.id, 123)
            assert.ok(pongedAt - pingedAt <= 200, `pong took ${pongedAt - pingedAt} ms`)
            await sleep(60)
            assert.strictEqual(pongs.length, 1, 'each ping is answered exactly once')
            done()
          } catch (err) {
            done(err)
          }
        })
      })

      it('closeWindow(null) resolves without sending close_window or emitting windowClose', (done) => {
        server.on('playerJoin', (client) => {
          const sent = []
          client.on('packet', (data, meta) => {
            if (meta.name === 'close_window' || meta.name === 'window_click') sent.push(meta.name)
          })
          let closes = 0
          bot.on('windowClose', () => closes++)
          const loggedIn = once(bot, 'login')
          client.write('login', bot.test.generateLoginPacket())
          loggedIn
            .then(() => {
              assert.strictEqual(bot.currentWindow, null)
              return bot.closeWindow(bot.currentWindow)
            })
            .then(() => sleep(40))
            .then(() => {
              assert.deepStrictEqual(sent, [])
              assert.strictEqual(closes, 0)
            })
            .then(done, done)
        })
      })

      it('closeWindow follows close_window with a no-op inventory click on pre-1.17 only', (done) => {
        server.on('playerJoin', (client) => {
          const clicks = []
          let closed = false
          client.on('packet', (data, meta) => {
            if (meta.name === 'close_window') closed = true
            if (meta.name !== 'window_click') return
            clicks.push(data)
            assert.ok(closed, 'the sync click must follow close_window')
            client.write('transaction', { windowId: data.windowId, action: data.action, accepted: true })
          })
          const loggedIn = once(bot, 'login')
          client.write('login', bot.test.generateLoginPacket())
          loggedIn
            .then(() => bot.closeWindow(bot.inventory))
            .then(() => sleep(40))
            .then(() => {
              if (bot.supportFeature('stateIdUsed')) {
                assert.strictEqual(clicks.length, 0)
              } else {
                assert.strictEqual(clicks.length, 1)
                assert.strictEqual(clicks[0].windowId, 0)
                assert.strictEqual(clicks[0].slot, -999)
                assert.strictEqual(clicks[0].mode, 0)
                assert.strictEqual(clicks[0].mouseButton, 0)
              }
            })
            .then(done, done)
        })
      })

      it('dimension type lookup uses worldType over worldName on 1.19-1.20.4', function (done) {
        // On proxy/modded servers the worldName (level name) may differ from
        // the dimension type. For versions with dimensionDataInCodec but
        // without segmentedRegistryCodecData (1.19-1.20.4), the bot should
        // prefer worldType (login) / dimension (respawn) for the codec lookup.
        if (!bot.supportFeature('dimensionDataInCodec') || bot.supportFeature('segmentedRegistryCodecData')) {
          this.skip()
          return
        }

        const loginPacket = bot.test.generateLoginPacket()
        // Simulate a proxy/modded server: worldName is a custom level name
        // but worldType is still the real dimension type
        loginPacket.worldName = 'modded:custom_world'
        loginPacket.worldType = 'minecraft:overworld'

        server.on('playerJoin', (client) => {
          client.write('login', loginPacket)
          bot.once('login', () => {
            assert.strictEqual(bot.game.dimension, 'overworld',
              'should use worldType for dimension, not worldName')
            assert.ok(bot.game.minY !== undefined,
              'minY should be set from codec lookup')
            assert.ok(bot.game.height !== undefined,
              'height should be set from codec lookup')
            done()
          })
        })
      })
    })

    describe('time', () => {
      // 26.1+ replaced the single day time in update_time with a list of world clock
      // updates, so the assertions below have to branch on the packet shape.
      const usesWorldClocks = registry.protocol.play.toClient.types.packet_update_time[1]
        .some(field => field.name === 'clockUpdates')
      const hasTickDayTime = registry.protocol.play.toClient.types.packet_update_time[1]
        .some(field => field.name === 'tickDayTime')

      // Round trip through the real protocol so that i64 fields arrive as protodef
      // reads them off the wire, which is what the plugin has to cope with.
      const timeSerializer = mc.createSerializer({ state: 'play', isServer: true, version: supportedVersion })
      const timeDeserializer = mc.createDeserializer({ state: 'play', isServer: false, version: supportedVersion })
      const readUpdateTime = (params) => timeDeserializer
        .parsePacketBuffer(timeSerializer.createPacketBuffer({ name: 'update_time', params }))
        .data.params

      // The mock server never reaches the configuration phase, so registry_data cannot
      // be delivered through it and the plugin is driven directly instead.
      // bot.registry is deliberately absent: the plugin resolves clock names from the
      // world_clock registry it captures itself and must not reach for dimension data.
      const driveTimePlugin = () => {
        const client = new EventEmitter()
        const fakeBot = new EventEmitter()
        fakeBot._client = client
        fakeBot.game = { dimension: 'overworld' }
        require('../lib/plugins/time')(fakeBot)
        return fakeBot
      }

      const WORLD_CLOCK_REGISTRY = {
        id: 'minecraft:world_clock',
        entries: [{ key: 'minecraft:overworld' }, { key: 'minecraft:the_end' }]
      }

      it('decodes an i64 whose low word has its high bit set', () => {
        // protodef reads i64 as a [high, low] pair of signed int32s. Merging them without
        // masking the low word lets its sign extension wipe the high word, so ages above
        // 2^31 used to come out negative.
        const fakeBot = driveTimePlugin()
        const params = { age: [28, -1097262572] } // 123456789012
        if (usesWorldClocks) {
          params.clockUpdates = [{ id: 0, totalTicks: 0, partialTick: 0, rate: 1 }]
        } else {
          params.time = [0, 0]
          if (hasTickDayTime) params.tickDayTime = true
        }
        const packet = readUpdateTime(params)
        // Sanity check the fixture itself against protodef's own decimal rendering
        assert.strictEqual(String(packet.age), '123456789012')

        fakeBot._client.emit('update_time', packet)
        assert.strictEqual(fakeBot.time.bigAge, 123456789012n)
        assert.strictEqual(fakeBot.time.age, 123456789012)
      })

      if (!usesWorldClocks) {
        it('derives the day time fields from the legacy packet', (done) => {
          server.on('playerJoin', (client) => {
            client.write('login', bot.test.generateLoginPacket())
            bot.once('login', () => {
              bot.once('time', () => {
                assert.strictEqual(bot.time.time, 49234)
                assert.strictEqual(bot.time.timeOfDay, 1234)
                assert.strictEqual(bot.time.day, 2)
                assert.strictEqual(bot.time.isDay, true)
                assert.strictEqual(bot.time.moonPhase, 2)
                assert.strictEqual(bot.time.doDaylightCycle, true)
                assert.strictEqual(typeof bot.time.bigTime, 'bigint')
                done()
              })
              const params = { age: [0, 49234], time: [0, 49234] }
              if (hasTickDayTime) params.tickDayTime = true
              client.write('update_time', params)
            })
          })
        })

        it('reads a negative legacy time as a stopped daylight cycle', () => {
          // Before tickDayTime existed the server flipped the sign of time to say that
          // the daylight cycle was off, and the absolute value is the actual time.
          const fakeBot = driveTimePlugin()
          const params = { age: [0, 18000], time: [-1, -18000] }
          if (hasTickDayTime) params.tickDayTime = false
          fakeBot._client.emit('update_time', readUpdateTime(params))
          assert.strictEqual(fakeBot.time.doDaylightCycle, false)
          assert.strictEqual(fakeBot.time.time, 18000)
          assert.strictEqual(fakeBot.time.timeOfDay, 18000)
          assert.strictEqual(fakeBot.time.isDay, false)
        })
      }

      if (usesWorldClocks) {
        const clockPacket = () => readUpdateTime({
          age: [0, 49234],
          clockUpdates: [
            { id: 0, totalTicks: 49234, partialTick: 0, rate: 1 },
            { id: 1, totalTicks: 6000, partialTick: 0, rate: 0 }
          ]
        })

        it('names clocks after the world_clock registry, not the dimension registry', () => {
          // clockUpdates[].id indexes minecraft:world_clock. Vanilla ships two world
          // clocks but four dimension types, so the two lists disagree from index 1 on:
          // id 1 is the_end as a clock and overworld_caves as a dimension type.
          const fakeBot = driveTimePlugin()
          fakeBot._client.emit('registry_data', WORLD_CLOCK_REGISTRY)
          fakeBot._client.emit('update_time', clockPacket())

          assert.deepStrictEqual(Object.keys(fakeBot.time.clocks).sort(), ['overworld', 'the_end'])
          assert.strictEqual(fakeBot.time.clocks.the_end.totalTicks, 6000)
          assert.strictEqual(fakeBot.time.clocks.the_end.rate, 0)
        })

        it('drives the day time fields from the overworld clock', () => {
          const fakeBot = driveTimePlugin()
          fakeBot._client.emit('registry_data', WORLD_CLOCK_REGISTRY)
          fakeBot._client.emit('update_time', clockPacket())

          assert.strictEqual(fakeBot.time.time, 49234)
          assert.strictEqual(fakeBot.time.timeOfDay, 1234)
          assert.strictEqual(fakeBot.time.day, 2)
          assert.strictEqual(fakeBot.time.isDay, true)
          assert.strictEqual(fakeBot.time.moonPhase, 2)
          assert.strictEqual(fakeBot.time.doDaylightCycle, true)
          assert.strictEqual(typeof fakeBot.time.bigTime, 'bigint')
        })

        it('keeps the day time fields filled outside the overworld', () => {
          // The nether has no clock of its own, so looking a clock up by the bot's
          // dimension found nothing and left every field at zero. The overworld clock
          // owns vanilla's day and moon timelines, so it drives these fields everywhere.
          for (const dimension of ['the_nether', 'the_end']) {
            const fakeBot = driveTimePlugin()
            fakeBot.game.dimension = dimension
            fakeBot._client.emit('registry_data', WORLD_CLOCK_REGISTRY)
            fakeBot._client.emit('update_time', clockPacket())

            assert.strictEqual(fakeBot.time.timeOfDay, 1234, `timeOfDay in ${dimension}`)
            assert.strictEqual(fakeBot.time.day, 2, `day in ${dimension}`)
            assert.strictEqual(fakeBot.time.doDaylightCycle, true, `doDaylightCycle in ${dimension}`)
          }
        })

        it('reads a paused clock as a stopped daylight cycle', () => {
          const fakeBot = driveTimePlugin()
          fakeBot._client.emit('registry_data', WORLD_CLOCK_REGISTRY)
          fakeBot._client.emit('update_time', readUpdateTime({
            age: [0, 18000],
            clockUpdates: [{ id: 0, totalTicks: 18000, partialTick: 0, rate: 0 }]
          }))

          assert.strictEqual(fakeBot.time.doDaylightCycle, false)
          assert.strictEqual(fakeBot.time.timeOfDay, 18000)
          assert.strictEqual(fakeBot.time.isDay, false)
        })

        it('keeps clocks the server did not resend', () => {
          const fakeBot = driveTimePlugin()
          fakeBot._client.emit('registry_data', WORLD_CLOCK_REGISTRY)
          fakeBot._client.emit('update_time', clockPacket())
          fakeBot._client.emit('update_time', readUpdateTime({
            age: [0, 49334],
            clockUpdates: [{ id: 0, totalTicks: 49334, partialTick: 0, rate: 1 }]
          }))

          assert.strictEqual(fakeBot.time.time, 49334)
          assert.strictEqual(fakeBot.time.clocks.the_end.totalTicks, 6000)
        })

        it('keeps the day time fields in step while extrapolating clocks', () => {
          // Clocks carry a rate and a partial tick so the client can keep them running
          // between packets; the derived fields have to follow or they contradict clocks.
          const fakeBot = driveTimePlugin()
          fakeBot._client.emit('registry_data', WORLD_CLOCK_REGISTRY)
          fakeBot._client.emit('update_time', clockPacket())

          let timeEvents = 0
          fakeBot.on('time', () => timeEvents++)
          for (let i = 0; i < 40; i++) fakeBot.emit('physicsTick')

          assert.strictEqual(fakeBot.time.clocks.overworld.totalTicks, 49274)
          assert.strictEqual(fakeBot.time.time, 49274)
          assert.strictEqual(fakeBot.time.timeOfDay, 1274)
          // A paused clock must not drift
          assert.strictEqual(fakeBot.time.clocks.the_end.totalTicks, 6000)
          // Extrapolation is not a packet, so it must not multiply the time event
          assert.strictEqual(timeEvents, 0)
        })

        it('does not mutate the received packet while extrapolating', () => {
          const fakeBot = driveTimePlugin()
          fakeBot._client.emit('registry_data', WORLD_CLOCK_REGISTRY)
          const packet = clockPacket()
          fakeBot._client.emit('update_time', packet)
          for (let i = 0; i < 40; i++) fakeBot.emit('physicsTick')

          assert.strictEqual(packet.clockUpdates[0].totalTicks, 49234)
        })
      }
    })

    describe('rain', () => {
      it('flips isRaining on rain level zero-crossings without start_raining', (done) => {
        // Vanilla 26.1 can bring rain in with only rain_level_change ramps,
        // never sending start_raining/stop_raining (observed on a quick
        // weather flip), so level crossings alone must drive isRaining.
        const mapped = JSON.stringify(registry.protocol.play.toClient.types.packet_game_state_change).includes('rain_level_change')
        const reason = mapped ? 'rain_level_change' : 7
        server.on('playerJoin', (client) => {
          client.write('login', bot.test.generateLoginPacket())
          // Plugins inject after a deferred inject_allowed, so bot state is
          // only readable once the bot has seen login.
          bot.once('login', () => {
            assert.strictEqual(bot.isRaining, false)
            bot.once('rain', () => {
              assert.strictEqual(bot.isRaining, true)
              bot.once('rain', () => {
                assert.strictEqual(bot.isRaining, false)
                assert.strictEqual(bot.rainState, 0)
                done()
              })
              client.write('game_state_change', { reason, gameMode: 0 })
            })
            client.write('game_state_change', { reason, gameMode: 0.01 })
            // A second wet level must not emit again: if it did, the inner
            // once would run with isRaining still true and fail the assert.
            client.write('game_state_change', { reason, gameMode: 0.5 })
          })
        })
      })
    })

    describe('block actions', () => {
      it('emits chestLidMove again once an open chest has been replaced', async () => {
        const pos = vec3(1, 65, 1)
        const chestId = bot.registry.blocksByName.chest.id
        const location = { x: pos.x, y: pos.y, z: pos.z }
        const [client] = await once(server, 'playerJoin')
        client.write('login', bot.test.generateLoginPacket())
        const chunk = bot.test.buildChunk()
        chunk.setBlockType(pos, chestId)
        client.write('map_chunk', generateChunkPacket(chunk))
        await once(bot, 'chunkColumnLoad')
        const chestStateId = bot.blockAt(pos).stateId

        const opened = onceWithCleanup(bot, 'chestLidMove', { timeout: 2000 })
        client.write('block_action', { location, byte1: 1, byte2: 1, blockId: chestId })
        await opened

        // Breaking the chest while it is open never yields a closing block
        // action, so the open count must not survive the block change.
        client.write('block_change', { location, type: 0 })
        client.write('block_change', { location, type: chestStateId })
        const reopened = onceWithCleanup(bot, 'chestLidMove', { timeout: 2000 })
        client.write('block_action', { location, byte1: 1, byte2: 1, blockId: chestId })
        const [block, isOpen] = await reopened
        assert.ok(block.position.equals(pos))
        assert.strictEqual(isOpen, 1)
      })
    })

    describe('abilities', () => {
      it('tracks what the server allows', (done) => {
        server.on('playerJoin', (client) => {
          bot.once('abilities', (abilities) => {
            assert.strictEqual(abilities.invulnerable, true)
            assert.strictEqual(abilities.flying, true)
            assert.strictEqual(abilities.mayFly, true)
            assert.strictEqual(abilities.instantBuild, false)
            assert.strictEqual(abilities.flyingSpeed, 0.05000000074505806)
            assert.strictEqual(abilities.walkingSpeed, 0.10000000149011612)
            assert.strictEqual(bot.abilities, abilities)
            // prismarine-physics reads the flight state off the entity
            assert.strictEqual(bot.entity.flying, true)
            done()
          })
          client.write('login', bot.test.generateLoginPacket())
          bot.once('login', () => {
            // Abilities' own defaults hold until the server sends the packet
            assert.deepStrictEqual(bot.abilities, {
              invulnerable: false,
              flying: false,
              mayFly: false,
              instantBuild: false,
              flyingSpeed: 0.05,
              walkingSpeed: 0.1
            })
            client.write('abilities', { flags: 7, flyingSpeed: 0.05, walkingSpeed: 0.1 })
          })
        })
      })
    })

    describe('entities', () => {
      it('entity id changes on login', (done) => {
        const loginPacket = bot.test.generateLoginPacket()
        server.on('playerJoin', (client) => {
          if (bot.supportFeature('usesLoginPacket')) {
            loginPacket.entityId = 0 // Default login packet in minecraft-data 1.16.5 is 1, so set it to 0
          }
          client.write('login', loginPacket)
          bot.once('login', () => {
            assert.ok(bot.entity.id === 0)
            loginPacket.entityId = 42
            bot.once('login', () => {
              assert.ok(bot.entity.id === 42)
              done()
            })
            client.write('login', loginPacket)
          })
        })
      })

      it('player displayName', (done) => {
        server.on('playerJoin', (client) => {
          bot.on('entitySpawn', (entity) => {
            const player = bot.players[entity.username]
            assert.strictEqual(entity.username, player.displayName.toString())
            if (registry.supportFeature('playerInfoActionIsBitfield')) {
              client.write('player_info', {
                action: { update_display_name: true },
                data: [{
                  uuid: '1-2-3-4',
                  displayName: chatText('wvffle')
                }]
              })
            } else {
              client.write('player_info', {
                action: 'update_display_name',
                data: [{
                  uuid: '1-2-3-4',
                  displayName: chatText('wvffle')
                }]
              })
            }
          })

          bot.once('playerUpdated', (player) => {
            assert.strictEqual('wvffle', player.displayName.toString())
            if (registry.supportFeature('playerInfoActionIsBitfield')) {
              client.write('player_info', {
                action: { update_display_name: true },
                data: [{
                  uuid: '1-2-3-4',
                  displayName: null
                }]
              })
            } else {
              client.write('player_info', {
                action: 'update_display_name',
                data: [{
                  uuid: '1-2-3-4',
                  displayName: null
                }]
              })
            }

            bot.once('playerUpdated', (player) => {
              assert.strictEqual(player.entity.username, player.displayName.toString())
              done()
            })
          })

          if (registry.supportFeature('playerInfoActionIsBitfield')) {
            client.write('player_info', {
              action: { add_player: true },
              data: [{
                uuid: '1-2-3-4',
                player: {
                  name: 'bot5',
                  properties: []
                },
                gamemode: 0,
                latency: 0
              }]
            })
          } else {
            client.write('player_info', {
              action: 'add_player',
              data: [{
                uuid: '1-2-3-4',
                name: 'bot5',
                properties: [],
                gamemode: 0,
                ping: 0
              }]
            })
          }

          if (bot.registry.supportFeature('unifiedPlayerAndEntitySpawnPacket')) {
            client.write('spawn_entity', {
              entityId: 56,
              objectUUID: '1-2-3-4',
              type: bot.registry.entitiesByName.player.internalId,
              x: 1,
              y: 2,
              z: 3,
              pitch: 0,
              yaw: 0,
              headPitch: 0,
              objectData: 1,
              velocity: { x: 0, y: 0, z: 0 }
            })
          } else {
            client.write('named_entity_spawn', {
              entityId: 56,
              playerUUID: '1-2-3-4',
              x: 1,
              y: 2,
              z: 3,
              yaw: 0,
              pitch: 0,
              currentItem: -1,
              metadata: []
            })
          }
        })
      })

      it('does not crash when skin texture is mojangson format', (done) => {
        // Mojangson-style texture data (not valid JSON, but valid mojangson)
        const mojangsonStr = '{textures:{SKIN:{url:"http://textures.minecraft.net/texture/abc123",metadata:{model:"slim"}}}}'
        const mojangsonBase64 = Buffer.from(mojangsonStr).toString('base64')

        server.on('playerJoin', (client) => {
          bot.on('entitySpawn', (entity) => {
            const player = bot.players[entity.username]
            assert.ok(player, 'player should exist')
            assert.ok(player.skinData, 'skinData should be parsed from mojangson')
            assert.strictEqual(player.skinData.url, 'http://textures.minecraft.net/texture/abc123')
            assert.strictEqual(player.skinData.model, 'slim')
            assert.strictEqual(player.skinData.capeUrl, undefined)
            done()
          })

          if (registry.supportFeature('playerInfoActionIsBitfield')) {
            client.write('player_info', {
              action: { add_player: true },
              data: [{
                uuid: '1-2-3-4',
                player: {
                  name: 'bot5',
                  properties: [{
                    name: 'textures',
                    value: mojangsonBase64,
                    signature: ''
                  }]
                },
                gamemode: 0,
                latency: 0
              }]
            })
          } else {
            client.write('player_info', {
              action: 'add_player',
              data: [{
                uuid: '1-2-3-4',
                name: 'bot5',
                properties: [{
                  name: 'textures',
                  value: mojangsonBase64,
                  signature: ''
                }],
                gamemode: 0,
                ping: 0
              }]
            })
          }

          if (bot.registry.supportFeature('unifiedPlayerAndEntitySpawnPacket')) {
            client.write('spawn_entity', {
              entityId: 56,
              objectUUID: '1-2-3-4',
              type: bot.registry.entitiesByName.player.internalId,
              x: 1,
              y: 2,
              z: 3,
              pitch: 0,
              yaw: 0,
              headPitch: 0,
              objectData: 1,
              velocity: { x: 0, y: 0, z: 0 },
              velocityX: 0,
              velocityY: 0,
              velocityZ: 0
            })
          } else {
            client.write('named_entity_spawn', {
              entityId: 56,
              playerUUID: '1-2-3-4',
              x: 1,
              y: 2,
              z: 3,
              yaw: 0,
              pitch: 0,
              currentItem: -1,
              metadata: []
            })
          }
        })
      })

      it('does not crash when skin texture is valid JSON', (done) => {
        const validJson = JSON.stringify({
          textures: {
            SKIN: {
              url: 'http://textures.minecraft.net/texture/def456',
              metadata: { model: 'default' }
            },
            CAPE: {
              url: 'http://textures.minecraft.net/texture/cape789'
            }
          }
        })
        const jsonBase64 = Buffer.from(validJson).toString('base64')

        server.on('playerJoin', (client) => {
          bot.on('entitySpawn', (entity) => {
            const player = bot.players[entity.username]
            assert.ok(player, 'player should exist')
            assert.ok(player.skinData, 'skinData should be parsed from JSON')
            assert.strictEqual(player.skinData.url, 'http://textures.minecraft.net/texture/def456')
            assert.strictEqual(player.skinData.model, 'default')
            assert.strictEqual(player.skinData.capeUrl, 'http://textures.minecraft.net/texture/cape789')
            done()
          })

          if (registry.supportFeature('playerInfoActionIsBitfield')) {
            client.write('player_info', {
              action: { add_player: true },
              data: [{
                uuid: '1-2-3-4',
                player: {
                  name: 'bot6',
                  properties: [{
                    name: 'textures',
                    value: jsonBase64,
                    signature: ''
                  }]
                },
                gamemode: 0,
                latency: 0
              }]
            })
          } else {
            client.write('player_info', {
              action: 'add_player',
              data: [{
                uuid: '1-2-3-4',
                name: 'bot6',
                properties: [{
                  name: 'textures',
                  value: jsonBase64,
                  signature: ''
                }],
                gamemode: 0,
                ping: 0
              }]
            })
          }

          if (bot.registry.supportFeature('unifiedPlayerAndEntitySpawnPacket')) {
            client.write('spawn_entity', {
              entityId: 57,
              objectUUID: '1-2-3-4',
              type: bot.registry.entitiesByName.player.internalId,
              x: 1,
              y: 2,
              z: 3,
              pitch: 0,
              yaw: 0,
              headPitch: 0,
              objectData: 1,
              velocity: { x: 0, y: 0, z: 0 },
              velocityX: 0,
              velocityY: 0,
              velocityZ: 0
            })
          } else {
            client.write('named_entity_spawn', {
              entityId: 57,
              playerUUID: '1-2-3-4',
              x: 1,
              y: 2,
              z: 3,
              yaw: 0,
              pitch: 0,
              currentItem: -1,
              metadata: []
            })
          }
        })
      })

      it('sets players[player].entity to null upon despawn', (done) => {
        let serverClient = null
        bot.once('entitySpawn', (entity) => {
          if (bot.version !== '1.17') {
            serverClient.write('entity_destroy', {
              entityIds: [8]
            })
          } else {
            serverClient.write('destroy_entity', {
              entityIds: 8
            })
          }
        })
        bot.once('entityGone', (entity) => {
          assert.strictEqual(bot.players[entity.username], undefined)
          done()
        })
        server.on('playerJoin', (client) => {
          serverClient = client

          if (registry.supportFeature('playerInfoActionIsBitfield')) {
            client.write('player_info', {
              action: { add_player: true },
              data: [{
                uuid: '1-2-3-4',
                player: { name: 'bot5', properties: [] },
                gamemode: 0,
                latency: 0
              }]
            })
          } else {
            client.write('player_info', {
              id: 56,
              state: 'play',
              action: 'add_player',
              length: 1,
              data: [{
                uuid: '1-2-3-4',
                name: 'bot5',
                propertiesLength: 0,
                properties: [],
                gamemode: 0,
                ping: 0,
                hasDisplayName: false
              }]
            })
          }

          if (bot.registry.supportFeature('unifiedPlayerAndEntitySpawnPacket')) {
            client.write('spawn_entity', {
              entityId: 56,
              objectUUID: '1-2-3-4',
              type: bot.registry.entitiesByName.player.internalId,
              x: 1,
              y: 2,
              z: 3,
              pitch: 0,
              yaw: 0,
              headPitch: 0,
              objectData: 1,
              velocity: { x: 0, y: 0, z: 0 }
            })
          } else {
            client.write('named_entity_spawn', {
              entityId: 56,
              playerUUID: '1-2-3-4',
              x: 1,
              y: 2,
              z: 3,
              yaw: 0,
              pitch: 0,
              currentItem: -1,
              metadata: []
            })
          }
        })
      })

      it('metadata', (done) => {
        server.on('playerJoin', (client) => {
          bot.on('entitySpawn', (entity) => {
            assert.strictEqual(entity.displayName, 'Creeper')

            const lastMeta = entity.metadata
            bot.on('entityUpdate', (entity) => {
              assert.ok('0' in entity.metadata)
              assert.strictEqual(entity.metadata[0], 1)
              assert.strictEqual(entity.metadata[1], lastMeta[1])
              done()
            })

            client.write('entity_metadata', {
              entityId: 8,
              metadata: [
                { key: 0, type: bot.registry.supportFeature('mcDataHasEntityMetadata') ? 'int' : 0, value: 1 }
              ]
            })
          })

          // Versions prior to 1.11 have capital first letter
          const entities = bot.registry.entitiesByName
          const creeperId = entities.creeper ? entities.creeper.id : entities.Creeper.id
          client.write(bot.registry.supportFeature('consolidatedEntitySpawnPacket') ? 'spawn_entity' : 'spawn_entity_living', {
            entityId: 8, // random
            entityUUID: '00112233-4455-6677-8899-aabbccddeeff',
            objectUUID: '00112233-4455-6677-8899-aabbccddeeff',
            type: creeperId,
            x: 10,
            y: 11,
            z: 12,
            yaw: 13,
            pitch: 14,
            headPitch: 14,
            velocity: { x: 15, y: 16, z: 17 },
            metadata: [
              { type: 0, key: bot.registry.supportFeature('mcDataHasEntityMetadata') ? 'byte' : 0, value: 0 },
              { type: 0, key: bot.registry.supportFeature('mcDataHasEntityMetadata') ? 'int' : 1, value: 1 }
            ]
          })
        })
      })

      it('only updates oxygen level from bot metadata', function (done) {
        if (!bot.registry.supportFeature('mcDataHasEntityMetadata')) this.skip()

        server.on('playerJoin', (client) => {
          client.write('login', bot.test.generateLoginPacket())
          bot.once('login', () => {
            bot.oxygenLevel = 20
            let breathEvents = 0
            bot.on('breath', () => { breathEvents++ })

            bot.once('entitySpawn', (entity) => {
              const airSupplyKey = bot.registry.entitiesByName[entity.name].metadataKeys.indexOf('air_supply')
              bot._client.once('entity_metadata', () => {
                try {
                  assert.strictEqual(bot.oxygenLevel, 20)
                  assert.strictEqual(breathEvents, 0)

                  bot.once('breath', () => {
                    try {
                      assert.strictEqual(bot.oxygenLevel, 10)
                      assert.strictEqual(breathEvents, 1)
                      done()
                    } catch (err) {
                      done(err)
                    }
                  })
                  client.write('entity_metadata', {
                    entityId: bot.entity.id,
                    metadata: [{ key: airSupplyKey, type: 'int', value: 150 }]
                  })
                } catch (err) {
                  done(err)
                }
              })
              client.write('entity_metadata', {
                entityId: entity.id,
                metadata: [{ key: airSupplyKey, type: 'int', value: 15 }]
              })
            })

            const cowId = bot.registry.entitiesByName.cow.id
            client.write(bot.registry.supportFeature('consolidatedEntitySpawnPacket') ? 'spawn_entity' : 'spawn_entity_living', {
              entityId: 8,
              entityUUID: '00112233-4455-6677-8899-aabbccddeeff',
              objectUUID: '00112233-4455-6677-8899-aabbccddeeff',
              type: cowId,
              x: 10,
              y: 11,
              z: 12,
              yaw: 13,
              pitch: 14,
              headPitch: 14,
              velocity: { x: 0, y: 0, z: 0 }
            })
          })
        })
      })

      it('reports 26.3 swing_animation main-hand swings as entitySwingArm', async function () {
        if (bot.registry.protocol.play.toClient.types.packet_swing_animation === undefined) {
          this.skip()
          return
        }
        const client = (await once(server, 'playerJoin'))[0]
        const spawned = once(bot, 'entitySpawn')
        client.write('spawn_entity', {
          entityId: 8,
          objectUUID: '00112233-4455-6677-8899-aabbccddeeff',
          type: bot.registry.entitiesByName.zombie.id,
          x: 10,
          y: 11,
          z: 12,
          yaw: 0,
          pitch: 0,
          headPitch: 0,
          velocity: { x: 0, y: 0, z: 0 },
          objectData: 0
        })
        const entity = (await spawned)[0]
        const swings = []
        bot.on('entitySwingArm', swung => swings.push(swung))
        const critical = once(bot, 'entityCriticalEffect')
        client.write('swing_animation', { entityId: 8, hand: 1, animationType: 1, duration: 6 })
        client.write('swing_animation', { entityId: 8, hand: 0, animationType: 1, duration: 6 })
        client.write('animation', { entityId: 8, animation: 1 })
        assert.strictEqual((await critical)[0], entity)
        assert.deepStrictEqual(swings, [entity])
      })

      it('applies the 1.21.2+ entity_teleport relative flags', async function () {
        if (!bot.supportFeature('entityTeleportHasRelativeFlags')) {
          this.skip()
          return
        }
        const client = (await once(server, 'playerJoin'))[0]
        const spawned = once(bot, 'entitySpawn')
        client.write('spawn_entity', {
          entityId: 8,
          objectUUID: '00112233-4455-6677-8899-aabbccddeeff',
          type: bot.registry.entitiesByName.creeper.id,
          x: 10,
          y: 11,
          z: 12,
          yaw: 0,
          pitch: 0,
          headPitch: 0,
          velocity: { x: 0, y: 0, z: 0 },
          objectData: 0
        })
        const entity = (await spawned)[0]
        const teleport = async (extra) => {
          const moved = once(bot, 'entityMoved')
          client.write('entity_teleport', { entityId: 8, x: 10, y: 11, z: 12, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0, flags: {}, onGround: false, ...extra })
          await moved
        }
        entity.velocity.set(0.25, 0.5, 0)
        await teleport({ x: 1, y: 2, z: 3, dx: 0.5, dz: 0.125, yaw: 90, pitch: 10 })
        assert.deepStrictEqual(entity.position, vec3(1, 2, 3), 'absolute position')
        assert.deepStrictEqual(entity.velocity, vec3(0.5, 0, 0.125), 'absolute velocity from the packet')
        assert.ok(Math.abs(entity.yaw - Math.PI / 2) < 1e-6 && Math.abs(entity.pitch + 10 * Math.PI / 180) < 1e-6, 'float rotation')
        await teleport({ x: 1, y: -1, dx: 0.5, dy: 0.5, yaw: 90, flags: { x: true, y: true, dx: true, dy: true, yaw: true } })
        assert.deepStrictEqual(entity.position, vec3(2, 1, 12), 'flagged axes add to the current position')
        assert.deepStrictEqual(entity.velocity, vec3(1, 0.5, 0), 'flagged axes add to the current velocity, the rest are absolute')
        assert.ok(Math.abs(entity.yaw) < 1e-6, 'flagged yaw adds to the current yaw')
        await teleport({ yaw: 0 })
        entity.velocity.set(1, 0, 0)
        await teleport({ yaw: 90, flags: { yawDelta: true, dx: true, dz: true } })
        assert.ok(Math.abs(entity.velocity.x) < 1e-6 && Math.abs(entity.velocity.z - 1) < 1e-6, `yawDelta turns the velocity with the rotation change: ${entity.velocity}`)
        await teleport({ pitch: 80 })
        await teleport({ pitch: 30, flags: { pitch: true } })
        assert.ok(Math.abs(entity.pitch + Math.PI / 2) < 1e-6, `relative pitch is clamped to 90 degrees: ${entity.pitch}`)
      })

      describe('26.4 entity packets', () => {
        let client
        let entity
        beforeEach(async function () {
          if (!registry.version['>=']('26.4')) {
            this.skip()
            return
          }
          client = (await once(server, 'playerJoin'))[0]
          const spawned = once(bot, 'entitySpawn')
          client.write('login', bot.test.generateLoginPacket())
          client.write('spawn_entity', {
            entityId: 8,
            objectUUID: '00112233-4455-6677-8899-aabbccddeeff',
            type: registry.entitiesByName.zombie.id,
            x: 10,
            y: 11,
            z: 12,
            yaw: 0,
            pitch: 0,
            headPitch: 0,
            velocity: { x: 0, y: 0, z: 0 },
            objectData: 0
          })
          entity = (await spawned)[0]
        })

        it('adds the add_entity_motion impulse to the current velocity', async () => {
          const impulse = { x: 0.5, y: 1.25, z: -0.75 }
          const assertVelocity = (velocity, expected) => assert.ok(velocity.distanceTo(expected) < 1e-3, `${velocity} is not ${expected}`)
          bot.entity.velocity.set(0.25, -0.5, 1)
          entity.velocity.set(-1, 0, 0.5)
          const received = onceWithCleanup(bot._client, 'add_entity_motion', { checkCondition: packet => packet.entityId === bot.entity.id })
          client.write('add_entity_motion', { entityId: 99, impulse })
          client.write('add_entity_motion', { entityId: 8, impulse })
          client.write('add_entity_motion', { entityId: bot.entity.id, impulse })
          await received
          assertVelocity(bot.entity.velocity, vec3(0.75, 0.75, 0.25))
          assertVelocity(entity.velocity, vec3(-0.5, 1.25, -0.25))
          assert.strictEqual(bot.entities[99], undefined, 'an unknown entity is ignored, not created')
        })

        it('takes the head yaw from sync_entity_position', async () => {
          const sync = async (packet) => {
            const moved = once(bot, 'entityMoved')
            client.write('sync_entity_position', { entityId: 8, yaw: 90, pitch: 0, onGround: true, ...packet })
            await moved
          }
          await sync({ positionType: 'linear', x: 1, y: 2, z: 3, headYaw: 45 })
          assert.deepStrictEqual(entity.position, vec3(1, 2, 3))
          assert.ok(Math.abs(entity.yaw - Math.PI / 2) < 1e-6, `${entity.yaw}`)
          assert.ok(Math.abs(entity.headYaw - Math.PI * 3 / 4) < 1e-6, `${entity.headYaw}`)
          await sync({ positionType: 'stepped', steps: [{ x: 4, y: 5, z: 6, tickOffset: 2 }], startImmediately: true, headYaw: 180 })
          assert.deepStrictEqual(entity.position, vec3(4, 5, 6))
          assert.ok(Math.abs(entity.headYaw) < 1e-6, `${entity.headYaw}`)
        })
      })

      it('\'itemDrop\' event', function (done) {
        const itemData = {
          itemId: 149,
          itemCount: 5
        }

        server.on('playerJoin', (client) => {
          bot.on('itemDrop', (entity) => {
            const slotPosition = metadataPacket.metadata[0].key

            if (bot.supportFeature('itemsAreAlsoBlocks')) {
              assert.strictEqual(entity.metadata[slotPosition].blockId, itemData.itemId)
            } else if (bot.supportFeature('itemsAreNotBlocks')) {
              assert.strictEqual(entity.metadata[slotPosition].itemId, itemData.itemId)
            }
            assert.strictEqual(entity.metadata[slotPosition].itemCount, itemData.itemCount)

            done()
          })

          let entityType
          if (['1.8', '1.9', '1.10', '1.11', '1.12'].includes(bot.majorVersion)) {
            entityType = 2
          } else {
            entityType = bot.registry.entitiesArray.find(e => e.name.toLowerCase() === 'item' || e.name.toLowerCase() === 'item_stack').id
          }
          client.write('spawn_entity', {
            entityId: 16,
            objectUUID: '00112233-4455-6677-8899-aabbccddeeff',
            type: Number(entityType),
            x: 0,
            y: 0,
            z: 0,
            pitch: 0,
            yaw: 0,
            headPitch: 0,
            objectData: 1,
            velocity: { x: 0, y: 0, z: 0 }
          })

          const metadataPacket = {
            entityId: 16,
            metadata: [
              { key: 7, type: 6, value: { itemCount: itemData.itemCount } }
            ]
          }
          // Versions prior to 1.13 use 5 as type field value of metadata for storing a slot. 1.13 and so on, use 6
          // Also the structure of a slot changes from 1.12 to 1.13
          if (bot.supportFeature('itemsAreAlsoBlocks')) {
            metadataPacket.metadata[0].key = 6
            metadataPacket.metadata[0].type = 5
            metadataPacket.metadata[0].value.blockId = itemData.itemId
            metadataPacket.metadata[0].value.itemDamage = 0
          } else if (bot.supportFeature('itemsAreNotBlocks')) {
            if (bot.majorVersion === '1.13') metadataPacket.metadata[0].key = 6
            metadataPacket.metadata[0].value.itemId = itemData.itemId
            metadataPacket.metadata[0].value.present = true
          }

          if (bot.supportFeature('entityMetadataHasLong')) {
            metadataPacket.metadata[0].type = 7
          }

          if (bot.registry.supportFeature('mcDataHasEntityMetadata')) {
            metadataPacket.metadata[0].type = 'item_stack'
          }
          metadataPacket.metadata[0].value.addedComponentCount = 0
          metadataPacket.metadata[0].value.removedComponentCount = 0
          metadataPacket.metadata[0].value.components = []
          metadataPacket.metadata[0].value.removeComponents = []

          client.write('entity_metadata', metadataPacket)
        })
      })
    })

    it('bed', (done) => {
      const blocks = bot.registry.blocksByName
      const entities = bot.registry.entitiesByName

      const playerPos = vec3(10, 0, 0)
      const zombiePos = vec3(0, 0, 0)
      const beds = [
        { head: vec3(10, 0, 3), foot: vec3(10, 0, 2), facing: 2, throws: false },
        { head: vec3(9, 0, 4), foot: vec3(10, 0, 4), facing: 3, throws: true, error: new Error('the bed is too far') },
        { head: vec3(8, 0, 0), foot: vec3(8, 0, 1), facing: 0, throws: true, error: new Error('there are monsters nearby') },
        { head: vec3(12, 0, 0), foot: vec3(11, 0, 0), facing: 1, throws: false }
      ]

      const zombieId = entities.zombie ? entities.zombie.id : entities.Zombie.id
      let bedBlock
      if (bot.supportFeature('oneBlockForSeveralVariations', version.majorVersion)) {
        bedBlock = blocks.bed
      } else if (bot.supportFeature('blockSchemeIsFlat', version.majorVersion)) {
        bedBlock = blocks.red_bed
      }
      const bedId = bedBlock.id

      bot.once('chunkColumnLoad', (columnPoint) => {
        for (const bed in beds) {
          const bedBock = bot.blockAt(beds[bed].foot)
          const bedBockMetadata = bot.parseBedMetadata(bedBock)
          assert.strictEqual(bedBockMetadata.facing, beds[bed].facing, 'The facing property seems to be wrong')
          assert.strictEqual(bedBockMetadata.part, false, 'The part property seems to be wrong') // Is the foot

          if (beds[bed].throws) {
            bot.sleep(bedBock).catch(err => assert.strictEqual(err, beds[bed].error))
          } else {
            bot.sleep(bedBock).catch(err => assert.ifError(err))
          }
        }

        done()
      })

      server.once('playerJoin', (client) => {
        const loginPacket = bot.test.generateLoginPacket()
        client.write('login', loginPacket)
        // Set timeOfDay after login is processed so bot.time is initialized
        bot.once('login', () => { bot.time.timeOfDay = 18000 })

        const chunk = bot.test.buildChunk()

        for (const bed in beds) {
          chunk.setBlockType(beds[bed].head, bedId)
          chunk.setBlockType(beds[bed].foot, bedId)
        }

        if (bot.supportFeature('blockStateId', version.majorVersion)) {
          chunk.setBlockStateId(beds[0].foot, 3 + bedBlock.minStateId) // { facing: north, occupied: false, part: foot }
          chunk.setBlockStateId(beds[0].head, 2 + bedBlock.minStateId) // { facing:north, occupied: false, part: head }

          chunk.setBlockStateId(beds[1].foot, 15 + bedBlock.minStateId) // { facing: east, occupied:false, part:foot }
          chunk.setBlockStateId(beds[1].head, 14 + bedBlock.minStateId) // { facing: east, occupied: false, part: head }

          chunk.setBlockStateId(beds[2].foot, 7 + bedBlock.minStateId) // { facing: south, occupied: false, part: foot }
          chunk.setBlockStateId(beds[2].head, 6 + bedBlock.minStateId) // { facing: south, occupied: false, part: head }

          chunk.setBlockStateId(beds[3].foot, 11 + bedBlock.minStateId) // { facing: west, occupied: false, part: foot }
          chunk.setBlockStateId(beds[3].head, 10 + bedBlock.minStateId) // { facing: west, occupied: false, part: head }
        } else if (bot.supportFeature('blockMetadata', version.majorVersion)) {
          chunk.setBlockData(beds[0].foot, 2) // { facing: north, occupied: false, part: foot }
          chunk.setBlockData(beds[0].head, 10) // { facing:north, occupied: false, part: head }

          chunk.setBlockData(beds[1].foot, 3) // { facing: east, occupied:false, part:foot }
          chunk.setBlockData(beds[1].head, 11) // { facing: east, occupied: false, part: head }

          chunk.setBlockData(beds[2].foot, 0) // { facing: south, occupied: false, part: foot }
          chunk.setBlockData(beds[2].head, 8) // { facing: south, occupied: false, part: head }

          chunk.setBlockData(beds[3].foot, 1) // { facing: west, occupied: false, part: foot }
          chunk.setBlockData(beds[3].head, 9) // { facing: west, occupied: false, part: head }
        }

        client.write('position', {
          x: playerPos.x,
          y: playerPos.y,
          z: playerPos.z,
          dx: 0,
          dy: 0,
          dz: 0,
          yaw: 0,
          pitch: 0,
          flags: 0,
          teleportId: 1
        })

        client.write(bot.registry.supportFeature('consolidatedEntitySpawnPacket') ? 'spawn_entity' : 'spawn_entity_living', {
          entityId: 8,
          entityUUID: '00112233-4455-6677-8899-aabbccddeeff',
          objectUUID: '00112233-4455-6677-8899-aabbccddeeff',
          type: zombieId,
          x: zombiePos.x,
          y: zombiePos.y,
          z: zombiePos.z,
          yaw: 0,
          pitch: 0,
          headPitch: 0,
          velocity: { x: 0, y: 0, z: 0 },
          metadata: []
        })

        client.write('map_chunk', generateChunkPacket(chunk))
      })
    })

    describe('client brand', () => {
      it('announces its brand during the configuration state on 1.20.2+', function (done) {
        if (!bot.supportFeature('hasConfigurationState')) return this.skip()
        let brandState = null
        server.on('login', (client) => {
          client.on('custom_payload', (packet) => {
            if (packet.channel === 'minecraft:brand' && brandState === null) brandState = client.state
          })
        })
        server.on('playerJoin', (client) => {
          assert.strictEqual(brandState, 'configuration')
          done()
        })
      })
    })

    describe('activateBlock', () => {
      it('defaults the cursor to the centre of the clicked face and swings after use_item_on', (done) => {
        server.on('playerJoin', async (client) => {
          const loggedIn = once(bot, 'login')
          await client.write('login', bot.test.generateLoginPacket())
          await loggedIn
          bot.lookAt = async () => {}
          const writes = []
          bot._client.write = (name, params) => { writes.push({ name, params }) }
          const block = { position: vec3(1, 65, 1) }
          await bot.activateBlock(block)
          await bot.activateBlock(block, vec3(-1, 0, 0))
          try {
            const scale = bot.supportFeature('blockPlaceHasHandAndFloatCursor') || bot.supportFeature('blockPlaceHasInsideBlock') ? 1 : 16
            assert.deepStrictEqual(writes.map(w => w.name), hasArmAnimation
              ? ['block_place', 'arm_animation', 'block_place', 'arm_animation']
              : ['block_place', 'block_place'])
            const cursor = ({ params }) => [params.cursorX / scale, params.cursorY / scale, params.cursorZ / scale, params.direction]
            const places = writes.filter(w => w.name === 'block_place')
            assert.deepStrictEqual(cursor(places[0]), [0.5, 1, 0.5, 1])
            assert.deepStrictEqual(cursor(places[1]), [0, 0.5, 0.5, 4])
            done()
          } catch (err) {
            done(err)
          }
        })
      })
    })

    describe('activateItem', () => {
      it('does nothing with an empty hand', (done) => {
        server.on('playerJoin', async (client) => {
          const loggedIn = once(bot, 'login')
          await client.write('login', bot.test.generateLoginPacket())
          await loggedIn
          const writes = []
          bot._client.write = (name, params) => { writes.push(name) }
          bot.quickBarSlot = 0
          bot.activateItem()
          bot.activateItem(true)
          try {
            assert.deepStrictEqual(writes, [])
            assert.strictEqual(bot.usingHeldItem, false)
            bot.inventory.updateSlot(bot.QUICK_BAR_START, new Item(registry.itemsByName.stone.id, 1))
            bot.activateItem()
            assert.deepStrictEqual(writes, [bot.supportFeature('useItemWithOwnPacket') ? 'use_item' : 'block_place'])
            assert.strictEqual(bot.usingHeldItem, true)
            done()
          } catch (err) {
            done(err)
          }
        })
      })

      // 1.21.3+ name a cooldown's group, which is the item's id unless its use_cooldown component
      // names another; before, they name the item
      it('stops using the held item when it goes on cooldown, not another item', (done) => {
        const cooldownFields = require('minecraft-data')(supportedVersion).protocol.play.toClient.types.packet_set_cooldown?.[1].map(f => f.name)
        if (!cooldownFields) return done() // 1.8 has no item cooldowns
        const byGroup = cooldownFields.includes('cooldownGroup')
        const cooldown = (name, group) => byGroup
          ? { cooldownGroup: group ?? `minecraft:${name}`, cooldownTicks: 20 }
          : { itemID: registry.itemsByName[name].id, cooldownTicks: 20 }
        server.on('playerJoin', async (client) => {
          const loggedIn = once(bot, 'login')
          await client.write('login', bot.test.generateLoginPacket())
          await loggedIn
          bot._client.write = () => {}
          bot.quickBarSlot = 0
          const held = new Item(registry.itemsByName.ender_pearl.id, 4)
          bot.inventory.updateSlot(bot.QUICK_BAR_START, held)
          const usingAfter = async (packet) => {
            bot.activateItem()
            const received = once(bot._client, 'set_cooldown')
            client.write('set_cooldown', packet)
            await received
            return bot.usingHeldItem
          }
          try {
            assert.strictEqual(await usingAfter(cooldown('snowball')), true)
            assert.strictEqual(await usingAfter(cooldown('ender_pearl')), false)
            if (byGroup) {
              // An item whose use_cooldown component names a group goes on cooldown with that group
              held.componentMap.set('use_cooldown', { type: 'use_cooldown', data: { seconds: 1, cooldownGroup: 'minecraft:pearls' } })
              assert.strictEqual(await usingAfter(cooldown('ender_pearl')), true)
              assert.strictEqual(await usingAfter(cooldown('ender_pearl', 'minecraft:pearls')), false)
            }
            done()
          } catch (err) {
            done(err)
          }
        })
      })
    })

    describe('heldItemChanged', () => {
      it('emits heldItemChanged when the held slot is updated via set_slot', (done) => {
        const Item = require('prismarine-item')(supportedVersion)
        const QUICK_BAR_SLOT = 0
        const HOTBAR_START = 36
        const stoneId = registry.itemsByName.stone.id
        const stoneItem = new Item(stoneId, 1)
        const notchItem = Item.toNotch(stoneItem)

        server.on('playerJoin', async (client) => {
          const applied = once(bot._client, 'held_item_slot')
          client.write('login', bot.test.generateLoginPacket())
          client.write('held_item_slot', { slot: QUICK_BAR_SLOT })
          await applied

          bot.once('heldItemChanged', (newItem) => {
            assert.ok(newItem, 'heldItemChanged should provide the new item')
            assert.strictEqual(newItem.type, stoneId)
            done()
          })
          client.write('set_slot', {
            windowId: 0,
            slot: HOTBAR_START + QUICK_BAR_SLOT,
            item: notchItem
          })
        })
      })

      it('emits heldItemChanged via updateSlot on the inventory', (done) => {
        const Item = require('prismarine-item')(supportedVersion)
        const QUICK_BAR_SLOT = 0
        const stoneId = registry.itemsByName.stone.id
        const stoneItem = new Item(stoneId, 1)

        server.on('playerJoin', async (client) => {
          const applied = once(bot._client, 'held_item_slot')
          client.write('login', bot.test.generateLoginPacket())
          client.write('held_item_slot', { slot: QUICK_BAR_SLOT })
          await applied

          bot.once('heldItemChanged', (newItem) => {
            assert.ok(newItem, 'heldItemChanged should provide the new item')
            assert.strictEqual(newItem.type, stoneId)
            done()
          })
          // Directly call updateSlot on the inventory to simulate
          // the set_player_inventory code path
          bot.inventory.updateSlot(
            QUICK_BAR_SLOT + bot.inventory.hotbarStart,
            stoneItem
          )
        })
      })
    })

    describe('held_item_slot', () => {
      function collectHeldItemSlots (client) {
        const sent = []
        client.on('packet', (data, meta) => {
          if (meta.name === 'held_item_slot') sent.push(data.slotId)
        })
        return sent
      }

      it('applies a server-sent slot equal to the carried one without echoing it', (done) => {
        server.on('playerJoin', async (client) => {
          try {
            const sent = collectHeldItemSlots(client)
            const applied = once(bot._client, 'held_item_slot')
            client.write('login', bot.test.generateLoginPacket())
            client.write('held_item_slot', { slot: 0 })
            await applied
            await sleep(50)
            assert.strictEqual(bot.quickBarSlot, 0)
            assert.deepStrictEqual(sent, [])
            const echoed = once(client, 'held_item_slot')
            bot.setQuickBarSlot(3)
            await echoed
            assert.deepStrictEqual(sent, [3])
            done()
          } catch (err) {
            done(err)
          }
        })
      })

      it('sends a server-sent slot that differs from the carried one, once per login', (done) => {
        server.on('playerJoin', async (client) => {
          try {
            const sent = collectHeldItemSlots(client)
            const changes = []
            bot.on('heldItemChanged', () => changes.push(bot.quickBarSlot))
            let echoed = once(client, 'held_item_slot')
            client.write('login', bot.test.generateLoginPacket())
            client.write('held_item_slot', { slot: 3 })
            await echoed
            assert.strictEqual(bot.quickBarSlot, 3)
            assert.deepStrictEqual(sent, [3])
            assert.deepStrictEqual(changes, [3])
            const dupApplied = once(bot._client, 'held_item_slot')
            client.write('held_item_slot', { slot: 3 })
            await dupApplied
            bot.setQuickBarSlot(3)
            await sleep(50)
            assert.deepStrictEqual(sent, [3])
            assert.deepStrictEqual(changes, [3])
            echoed = once(client, 'held_item_slot')
            client.write('login', bot.test.generateLoginPacket())
            client.write('held_item_slot', { slot: 3 })
            await echoed
            assert.deepStrictEqual(sent, [3, 3])
            assert.deepStrictEqual(changes, [3])
            echoed = once(client, 'held_item_slot')
            client.write('held_item_slot', { slot: 0 })
            await echoed
            assert.strictEqual(bot.quickBarSlot, 0)
            assert.deepStrictEqual(sent, [3, 3, 0])
            assert.deepStrictEqual(changes, [3, 0])
            done()
          } catch (err) {
            done(err)
          }
        })
      })
    })

    describe('swingArm', () => {
      it('sends the swing packet this version has', (done) => {
        server.on('playerJoin', async (client) => {
          const loggedIn = once(bot, 'login')
          await client.write('login', bot.test.generateLoginPacket())
          await loggedIn
          const writes = []
          bot._client.write = (name, params) => { writes.push([name, params]) }
          bot.swingArm()
          bot.swingArm('left')
          bot.swingArm('right', false)
          bot.attack({ id: 5 })
          try {
            if (hasArmAnimation) {
              assert.deepStrictEqual(writes.slice(0, 3), [['arm_animation', { hand: 0 }], ['arm_animation', { hand: 1 }], ['arm_animation', {}]])
            } else {
              // No off-hand swing packet exists; the attack is followed by its swing as in vanilla.
              assert.deepStrictEqual(writes, [['punch', {}], ['punch', {}], ['attack', { entityId: 5 }], ['punch', {}]])
            }
            done()
          } catch (err) {
            done(err)
          }
        })
      })
    })

    describe('generic place', () => {
      it('swings the arm after use_item_on', (done) => {
        server.on('playerJoin', async (client) => {
          const loggedIn = once(bot, 'login')
          await client.write('login', bot.test.generateLoginPacket())
          await loggedIn
          const writes = []
          bot._client.write = (name, params) => { writes.push(name) }
          bot.quickBarSlot = 0
          bot.inventory.updateSlot(bot.QUICK_BAR_START, new Item(registry.itemsByName.stone.id, 1))
          await bot._genericPlace({ position: vec3(1, 65, 1) }, vec3(0, 1, 0), { forceLook: 'ignore', swingArm: 'right' })
          try {
            assert.deepStrictEqual(writes, hasArmAnimation ? ['block_place', 'arm_animation'] : ['block_place'])
            done()
          } catch (err) {
            done(err)
          }
        })
      })
    })

    describe('windows', () => {
      const Item = require('prismarine-item')(supportedVersion)
      const pWindows = require('prismarine-windows')(supportedVersion)
      // legacy 'minecraft:chest' has a dynamic size resolved from the packet's
      // slotCount (container slots only); the modern equivalent is fixed
      const chestData = pWindows.windows['minecraft:generic_9x3'] ?? { type: 'minecraft:chest', slots: 63 }
      const merchantData = pWindows.windows['minecraft:merchant'] ?? pWindows.windows['minecraft:villager']
      const emptyItems = (n) => Array.from({ length: n }, () => Item.toNotch(null))
      const openWindowPacket = (windowId, winData) => ({
        windowId,
        inventoryType: winData.type,
        windowTitle: chatText(''),
        slotCount: winData.slots - 36,
        entityId: 0
      })
      const windowItemsPacket = (windowId, items) => ({
        windowId,
        stateId: 1,
        items,
        carriedItem: Item.toNotch(null)
      })

      it('opens a window whose early window_items reuses the id of a closed window', (done) => {
        const emeraldId = registry.itemsByName.emerald.id

        server.on('playerJoin', (client) => {
          client.write('login', bot.test.generateLoginPacket())

          bot.once('windowOpen', () => {
            bot.closeWindow(bot.currentWindow)
          })
          client.on('close_window', () => {
            bot.once('windowOpen', (window) => {
              assert.strictEqual(window.type, merchantData.key)
              assert.strictEqual(window.slots[0]?.type, emeraldId)
              done()
            })
            // a villager window sends its contents before open_window, and
            // reuses the chest's id when a respawn reset the server's window
            // id counter in between
            const items = emptyItems(merchantData.slots)
            items[0] = Item.toNotch(new Item(emeraldId, 3))
            client.write('window_items', windowItemsPacket(1, items))
            client.write('open_window', openWindowPacket(1, merchantData))
          })

          client.write('open_window', openWindowPacket(1, chestData))
          client.write('window_items', windowItemsPacket(1, emptyItems(chestData.slots)))
        })
      })

      it('applies the player-inventory region of a trailing sync for a closed window', (done) => {
        const stoneId = registry.itemsByName.stone.id
        // chest slot 30 is in the window's player-inventory region and maps
        // back to inventory slot 12
        const chestSlot = 30
        const invSlot = 12

        server.on('playerJoin', (client) => {
          client.write('login', bot.test.generateLoginPacket())

          bot.once('windowOpen', () => {
            bot.closeWindow(bot.currentWindow)
          })
          client.on('close_window', () => {
            bot.inventory.once(`updateSlot:${invSlot}`, (oldItem, newItem) => {
              assert.strictEqual(newItem?.type, stoneId)
              done()
            })
            const items = emptyItems(chestData.slots)
            items[chestSlot] = Item.toNotch(new Item(stoneId, 5))
            client.write('window_items', windowItemsPacket(1, items))
          })

          client.write('open_window', openWindowPacket(1, chestData))
          client.write('window_items', windowItemsPacket(1, emptyItems(chestData.slots)))
        })
      })

      it('drops the open window on a re-login without telling the server', (done) => {
        // Vanilla sends no close_window for the window open before a re-login
        server.on('playerJoin', (client) => {
          client.write('login', bot.test.generateLoginPacket())
          client.on('close_window', () => {
            done(new Error('close_window was sent to the new server'))
          })

          bot.once('windowOpen', (window) => {
            bot.once('windowClose', (closed) => {
              assert.strictEqual(closed, window)
              assert.strictEqual(bot.currentWindow, null)
              setTimeout(done, 100)
            })
            client.write('login', bot.test.generateLoginPacket())
          })

          client.write('open_window', openWindowPacket(1, chestData))
          client.write('window_items', windowItemsPacket(1, emptyItems(chestData.slots)))
        })
      })

      it('closes the open window on respawn like vanilla', (done) => {
        // Vanilla sends close_window for the open window before handling a respawn
        server.on('playerJoin', (client) => {
          client.write('login', bot.test.generateLoginPacket())

          bot.once('windowOpen', (window) => {
            let closed = null
            bot.once('windowClose', (w) => { closed = w })
            client.once('close_window', (packet) => {
              assert.strictEqual(packet.windowId, window.id)
              assert.strictEqual(closed, window)
              assert.strictEqual(bot.currentWindow, null)
              done()
            })
            client.write('respawn', bot.test.generateRespawnPacket())
          })

          client.write('open_window', openWindowPacket(1, chestData))
          client.write('window_items', windowItemsPacket(1, emptyItems(chestData.slots)))
        })
      })

      it('clicks carry the stateId of the window they click, not the last one synced', function (done) {
        if (!bot.supportFeature('stateIdUsed')) {
          this.skip()
          return
        }
        const clicks = []
        server.on('playerJoin', (client) => {
          client.write('login', bot.test.generateLoginPacket())
          client.on('window_click', (packet) => {
            clicks.push(packet)
            if (clicks.length < 2) return
            try {
              assert.deepStrictEqual(clicks.map(c => [c.windowId, c.stateId]), [[1, 5], [0, 9]])
              done()
            } catch (err) {
              done(err)
            }
          })

          bot.once('windowOpen', async () => {
            // a player-inventory sync while the container is open
            client.write('set_slot', { windowId: 0, stateId: 9, slot: 36, item: Item.toNotch(null) })
            await sleep(50)
            await bot.clickWindow(0, 0, 0)
            bot.closeWindow(bot.currentWindow)
            await sleep(50)
            await bot.clickWindow(36, 0, 0)
          })

          client.write('open_window', openWindowPacket(1, chestData))
          client.write('window_items', { ...windowItemsPacket(1, emptyItems(chestData.slots)), stateId: 5 })
        })
      })
    })

    describe('scoreboard', () => {
      it('enumerates only the display slots that hold an objective', async () => {
        server.on('playerJoin', (client) => client.write('login', bot.test.generateLoginPacket()))
        await once(bot, 'login')
        bot._client.emit('scoreboard_objective', { name: 'test1', action: 0, displayText: JSON.stringify({ text: 'Test 1' }) })
        bot._client.emit('scoreboard_display_objective', { name: 'test1', position: 1 })
        assert.strictEqual(bot.scoreboard.sidebar, bot.scoreboards.test1)
        assert.strictEqual(bot.scoreboard.list, undefined)
        assert.deepStrictEqual(Object.keys(bot.scoreboard), ['1'])
        assert.ok(Object.values(bot.scoreboard).every(sb => sb !== undefined))
        assert.doesNotThrow(() => { for (const sb of Object.values(bot.scoreboard)) assert.strictEqual(sb.title, 'Test 1') })
        bot._client.emit('scoreboard_objective', { name: 'test1', action: 1 })
        assert.deepStrictEqual(Object.keys(bot.scoreboard), [])
        assert.strictEqual(bot.scoreboard.sidebar, undefined)
      })

      // 1.20.3 dropped the action field from the score packet and moved removal to reset_score.
      const objectiveFields = registry.protocol?.play?.toClient?.types?.packet_scoreboard_objective?.[1] ?? []
      const scoreHasAction = (registry.protocol?.play?.toClient?.types?.packet_scoreboard_score?.[1] ?? [])
        .some(field => field.name === 'action')
      // 1.8 to 1.12 name the objective's render type; later versions send its index.
      const objectiveType = objectiveFields.find(f => f.name === 'type')?.type?.[1]?.fields?.[0] === 'string' ? 'integer' : 0

      const addObjective = (client, name, title) => client.write('scoreboard_objective', {
        name, action: 0, displayText: chatText(title), type: objectiveType
      })
      const setScore = (client, objective, entity, value, display) => client.write('scoreboard_score', scoreHasAction
        ? { itemName: entity, action: 0, scoreName: objective, value }
        : { itemName: entity, scoreName: objective, value, display_name: display })

      // Every packet the server sends on join lands in one batch, so the events they raise are all
      // emitted before the first await returns; each test collects them instead of awaiting in turn.
      function collect (...events) {
        const seen = []
        for (const name of events) bot.on(name, (...args) => seen.push([name, ...args]))
        return seen
      }
      // Resolves once the bot has joined and the packets written for it have been handled.
      function onJoin (write) {
        return new Promise(resolve => {
          server.on('playerJoin', (client) => {
            write(client)
            sleep(100).then(resolve)
          })
        })
      }

      it('reads the objective title, whatever shape the version sends it in', async () => {
        const seen = collect('scoreboardCreated', 'scoreboardPosition')
        await onJoin((client) => {
          addObjective(client, 'kills', 'Total Kills')
          client.write('scoreboard_display_objective', { position: 1, name: 'kills' })
        })
        const created = seen.find(e => e[0] === 'scoreboardCreated')
        assert.ok(created, 'no scoreboardCreated')
        assert.strictEqual(created[1].title.toString(), 'Total Kills')
        assert.ok(seen.some(e => e[0] === 'scoreboardPosition'), 'no scoreboardPosition')
        assert.strictEqual(bot.scoreboard.sidebar, bot.scoreboards.kills)
      })

      it('records a score and drops it again', async () => {
        const seen = collect('scoreUpdated', 'scoreRemoved')
        let client
        await onJoin((c) => {
          client = c
          addObjective(c, 'kills', 'Total Kills')
          setScore(c, 'kills', 'wvffle', 7)
        })
        const updated = seen.find(e => e[0] === 'scoreUpdated')
        assert.ok(updated, 'no scoreUpdated')
        const [, scoreboard, added] = updated
        assert.strictEqual(added.value, 7)
        assert.strictEqual(scoreboard.itemsMap.wvffle, added)
        assert.strictEqual(added.displayName.toString(), 'wvffle')

        if (scoreHasAction) client.write('scoreboard_score', { itemName: 'wvffle', action: 1, scoreName: 'kills' })
        else client.write('reset_score', { entity_name: 'wvffle', objective_name: 'kills' })
        await sleep(100)
        const removal = seen.find(e => e[0] === 'scoreRemoved')
        assert.ok(removal, 'no scoreRemoved')
        assert.strictEqual(removal[2].value, 7)
        assert.strictEqual(bot.scoreboards.kills.itemsMap.wvffle, undefined)
      })

      if (!scoreHasAction) {
        it('draws a score with the display name the server sends for it', async () => {
          const seen = collect('scoreUpdated')
          await onJoin((client) => {
            addObjective(client, 'kills', 'Total Kills')
            setScore(client, 'kills', 'wvffle', 3, chatText('Wvffle the Great'))
          })
          assert.ok(seen.length, 'no scoreUpdated')
          assert.strictEqual(seen[0][2].displayName.toString(), 'Wvffle the Great')
        })

        it('drops a score from every objective when reset_score names none', async () => {
          let client
          await onJoin((c) => {
            client = c
            addObjective(c, 'kills', 'Total Kills')
            addObjective(c, 'deaths', 'Total Deaths')
            setScore(c, 'kills', 'wvffle', 7)
            setScore(c, 'deaths', 'wvffle', 2)
          })
          assert.strictEqual(bot.scoreboards.kills.itemsMap.wvffle.value, 7)
          assert.strictEqual(bot.scoreboards.deaths.itemsMap.wvffle.value, 2)
          client.write('reset_score', { entity_name: 'wvffle', objective_name: undefined })
          await sleep(100)
          assert.strictEqual(bot.scoreboards.kills.itemsMap.wvffle, undefined)
          assert.strictEqual(bot.scoreboards.deaths.itemsMap.wvffle, undefined)
        })
      }

      it('leaves every objective alone when a removal names an unknown one', async () => {
        const seen = collect('scoreRemoved')
        let client
        await onJoin((c) => {
          client = c
          addObjective(c, 'kills', 'Total Kills')
          addObjective(c, 'deaths', 'Total Deaths')
          setScore(c, 'kills', 'wvffle', 7)
          setScore(c, 'deaths', 'wvffle', 2)
        })
        if (scoreHasAction) client.write('scoreboard_score', { itemName: 'wvffle', action: 1, scoreName: 'missing' })
        else client.write('reset_score', { entity_name: 'wvffle', objective_name: 'missing' })
        await sleep(100)
        assert.strictEqual(seen.length, 0)
        assert.strictEqual(bot.scoreboards.kills.itemsMap.wvffle.value, 7)
        assert.strictEqual(bot.scoreboards.deaths.itemsMap.wvffle.value, 2)
      })
    })

    const basePosition = () => ({
      x: 1.5,
      y: 66,
      z: 1.5,
      dx: 0,
      dy: 0,
      dz: 0,
      pitch: 0,
      yaw: 0,
      teleportId: 0,
      flags: bot.registry.version['>=']('1.21.3') ? {} : 0
    })
    describe('player_loaded', () => {
      it('announces spawn after player_loaded, once the chunk under the player is loaded on 1.21.4+', function (done) {
        if (!bot.supportFeature('sendsPlayerLoadedPacket')) return this.skip()
        server.on('playerJoin', (client) => {
          client.write('login', bot.test.generateLoginPacket())
          client.write('position', basePosition())
          client.write('set_slot', { windowId: 0, stateId: 1, slot: bot.QUICK_BAR_START, item: Item.toNotch(new Item(registry.itemsByName.stone.id, 1)) })
          let chunkSent = false
          let loaded = false
          let failure = null
          client.on('player_loaded', () => {
            if (!chunkSent) failure = failure ?? new Error('player_loaded sent before any chunk arrived')
            loaded = true
          })
          // 1.21.4+ servers ignore item use until player_loaded, so a spawn listener must be able to use items
          bot.once('spawn', () => bot.activateItem())
          client.once('use_item', () => done(failure ?? (loaded ? undefined : new Error('use_item sent before player_loaded'))))
          client.write('update_health', { health: 20, food: 20, foodSaturation: 5 })
          setTimeout(() => {
            chunkSent = true
            client.write('map_chunk', generateChunkPacket(bot.test.buildChunk()))
          }, 60)
        })
      })
      it('sends player_loaded and spawns only once when respawning before the terrain arrives on 1.21.4+', function (done) {
        if (!bot.supportFeature('sendsPlayerLoadedPacket')) return this.skip()
        server.on('playerJoin', (client) => {
          const loginPacket = bot.test.generateLoginPacket()
          client.write('login', loginPacket)
          client.write('position', basePosition())
          let count = 0
          let spawns = 0
          client.on('player_loaded', () => { count++ })
          bot.on('spawn', () => { spawns++ })
          client.write('update_health', { health: 20, food: 20, foodSaturation: 5 }) // first spawn, waiting for terrain
          setTimeout(() => {
            // No chunk has arrived yet: respawn and spawn again while the first terrain wait is still pending. Only the
            // latest wait may answer - the old code left both listeners and sent player_loaded twice.
            assert.strictEqual(spawns, 0, 'spawn announced before player_loaded')
            loginPacket.worldName = 'minecraft:overworld'; loginPacket.hashedSeed = [0, 0]; loginPacket.entityId = 0
            let respawn = {
              dimension: bot.supportFeature('dimensionDataInCodec') ? 'minecraft:overworld' : loginPacket.dimension,
              worldName: loginPacket.worldName,
              hashedSeed: loginPacket.hashedSeed,
              gamemode: 0,
              previousGamemode: 255,
              isDebug: false,
              isFlat: false,
              copyMetadata: true,
              death: { dimensionName: '', location: { x: 0, y: 0, z: 0 } }
            }
            if (bot.supportFeature('spawnRespawnWorldDataField')) { respawn.name = loginPacket.worldName; respawn.dimension = loginPacket.dimension; respawn = { worldState: respawn } }
            client.write('respawn', respawn)
            client.write('position', basePosition())
            client.write('update_health', { health: 20, food: 20, foodSaturation: 5 }) // triggers the second spawn
            setTimeout(() => {
              client.write('map_chunk', generateChunkPacket(bot.test.buildChunk()))
              setTimeout(() => {
                assert.strictEqual(count, 1, `player_loaded sent ${count} time(s) after a respawn-before-terrain`)
                assert.strictEqual(spawns, 1, `spawn emitted ${spawns} time(s) after a respawn-before-terrain`)
                done()
              }, 120)
            }, 60)
          }, 60)
        })
      })
    })

    describe('spawn after the teleport confirmation', () => {
      // Servers refuse block interactions until the client confirms their latest teleport: 1.9+
      // with teleport_confirm, 1.8 with the position packet answering it. The bot confirms on the
      // next tick, so spawn must wait for that even when nothing else is left to load.
      const answer = () => bot.supportFeature('teleportUsesOwnPacket') ? 'teleport_confirm' : 'position_look'
      const confirmed = (teleportId) => bot.supportFeature('teleportUsesOwnPacket') ? `teleport_confirm ${teleportId}` : 'position_look'
      const loaded = () => bot.supportFeature('sendsPlayerLoadedPacket') ? ['player_loaded'] : []
      const healthy = { health: 20, food: 20, foodSaturation: 5 }
      // The bot spawns facing this chest, so activating the face under its crosshair needs no turn
      // and the click is written as soon as a spawn listener asks for it.
      // Positions in another chunk column are offset by whole columns along x.
      const chestPosition = vec3(1, 67, 0)
      const facingChest = (teleportId = 0, chunkX = 0) => ({ ...basePosition(), x: basePosition().x + 16 * chunkX, yaw: 180, teleportId })
      function chestChunk (chunkX = 0) {
        const chunk = bot.test.buildChunk()
        chunk.setBlockStateId(chestPosition, registry.blocksByName.chest.defaultState)
        return { ...generateChunkPacket(chunk), x: chunkX }
      }
      function record (client) {
        const seen = []
        client.on('packet', (data, meta) => {
          if (meta.name === answer()) seen.push(confirmed(data.teleportId))
          else if (['player_loaded', 'block_place'].includes(meta.name)) seen.push(meta.name)
        })
        return seen
      }
      function expectOnBlockPlace (client, seen, expected, done) {
        client.once('block_place', () => {
          try {
            assert.deepStrictEqual(seen, expected)
            done()
          } catch (err) { done(err) }
        })
      }
      function activateChestOnSpawn (done, chunkX = 0) {
        bot.once('spawn', () => bot.activateBlock(bot.blockAt(chestPosition.offset(16 * chunkX, 0, 0)), vec3(0, 0, 1), vec3(0.5, 0.62, 1)).catch(done))
      }
      // Handled right after the bot's own update_health handler started the spawn wait, so the
      // teleport is queued before the tick that confirms the earlier ones.
      function teleportWhenSpawnStarts (position) {
        bot._client.once('update_health', () => bot._client.emit('position', position))
      }
      const confirmation = (client, teleportId) => onceWithCleanup(client, 'teleport_confirm', { checkCondition: data => data.teleportId === teleportId })

      it('confirms the initial teleport before a spawn listener activates a block, with the terrain already loaded', function (done) {
        server.on('playerJoin', (client) => {
          expectOnBlockPlace(client, record(client), [confirmed(0), ...loaded(), 'block_place'], done)
          activateChestOnSpawn(done)
          client.write('login', bot.test.generateLoginPacket())
          client.write('position', facingChest())
          client.write('map_chunk', chestChunk())
          client.write('update_health', healthy)
        })
      })

      it('waits for every queued teleport to be confirmed', function (done) {
        server.on('playerJoin', (client) => {
          expectOnBlockPlace(client, record(client), [confirmed(0), confirmed(1), ...loaded(), 'block_place'], done)
          activateChestOnSpawn(done)
          client.write('login', bot.test.generateLoginPacket())
          client.write('position', facingChest(0))
          client.write('position', facingChest(1))
          client.write('map_chunk', chestChunk())
          client.write('update_health', healthy)
        })
      })

      it('does not wait again for a teleport confirmed before the terrain arrived', function (done) {
        server.on('playerJoin', async (client) => {
          try {
            client.write('login', bot.test.generateLoginPacket())
            const answered = once(client, answer())
            client.write('position', facingChest())
            await answered
            let spawned = false
            bot.once('spawn', () => { spawned = true })
            // Readiness completes while the bot handles the chunk (1.21.4+) or the health update
            // (earlier). This listener runs after the bot's own, in the same packet handling.
            bot._client.once('map_chunk', () => {
              try {
                assert.ok(spawned, 'spawn waited for another tick although the teleport was confirmed')
                done()
              } catch (err) { done(err) }
            })
            client.write('update_health', healthy)
            client.write('map_chunk', chestChunk())
          } catch (err) { done(err) }
        })
      })

      it('waits for the teleport that follows a respawn, not one the respawn superseded', function (done) {
        server.on('playerJoin', async (client) => {
          try {
            // The reply to teleport 1 is still queued when the respawn arrives, so it is dropped
            expectOnBlockPlace(client, record(client), [confirmed(0), ...loaded(), confirmed(2), ...loaded(), 'block_place'], done)
            client.write('login', bot.test.generateLoginPacket())
            client.write('position', facingChest(0))
            client.write('map_chunk', chestChunk())
            const spawned = once(bot, 'spawn')
            client.write('update_health', healthy)
            await spawned
            activateChestOnSpawn(done)
            await bot.waitForTicks(1)
            client.write('position', facingChest(1))
            client.write('respawn', bot.test.generateRespawnPacket())
            client.write('position', facingChest(2))
            client.write('update_health', healthy)
          } catch (err) { done(err) }
        })
      })

      it('waits for the confirmation a death defers before announcing the respawn', function (done) {
        // Before 26.3 the position reply to the teleport after a death is deferred 1.5 s. 1.9+
        // confirm it with teleport_confirm at once; 1.8 has to wait for the deferred reply.
        server.on('playerJoin', async (client) => {
          try {
            expectOnBlockPlace(client, record(client), [confirmed(0), ...loaded(), confirmed(1), ...loaded(), 'block_place'], done)
            client.write('login', bot.test.generateLoginPacket())
            client.write('position', facingChest(0))
            client.write('map_chunk', chestChunk())
            const spawned = once(bot, 'spawn')
            client.write('update_health', healthy)
            await spawned
            const respawnRequested = once(client, 'client_command')
            client.write('update_health', { ...healthy, health: 0 })
            await respawnRequested
            activateChestOnSpawn(done)
            const respawn = bot.test.generateRespawnPacket()
            if (respawn.worldState) respawn.worldState.copyMetadata = false
            else respawn.copyMetadata = false
            client.write('respawn', respawn)
            client.write('position', facingChest(1))
            // Like a server after a respawn: 1.16-1.20.4 clients drop the world on a respawn that keeps no data
            client.write('map_chunk', chestChunk())
            client.write('update_health', healthy)
          } catch (err) { done(err) }
        })
      })

      it('never announces a spawn after the client left play before confirming its teleport', function (done) {
        if (!bot.supportFeature('hasConfigurationState')) return this.skip()
        server.on('playerJoin', async (client) => {
          try {
            const seen = record(client)
            let spawns = 0
            bot.on('spawn', () => { spawns++ })
            client.write('login', bot.test.generateLoginPacket())
            client.write('position', facingChest())
            client.write('map_chunk', chestChunk())
            client.write('update_health', healthy)
            // The transfer to configuration arrives before the tick that would confirm the teleport
            client.once('configuration_acknowledged', () => { client.state = 'configuration' })
            client.write('start_configuration', {})
            if (bot._client.state !== 'configuration') await once(bot._client, 'state')
            await sleep(100)
            assert.strictEqual(spawns, 0)
            assert.deepStrictEqual(seen, [])
            done()
          } catch (err) { done(err) }
        })
      })

      it('waits only for the newest of two post-death teleports handled before one tick', function (done) {
        // Before 26.3 the first reply is deferred and the second, answered in the same flush,
        // supersedes it: 1.8 must not wait for the deferred reply and no version may send it.
        server.on('playerJoin', async (client) => {
          try {
            const seen = record(client)
            const replyHeights = []
            client.on('position_look', (data) => replyHeights.push(data.y))
            client.write('login', bot.test.generateLoginPacket())
            client.write('position', facingChest(0))
            client.write('map_chunk', chestChunk())
            const spawned = once(bot, 'spawn')
            client.write('update_health', healthy)
            await spawned
            const respawnRequested = once(client, 'client_command')
            client.write('update_health', { ...healthy, health: 0 })
            await respawnRequested
            const placed = once(client, 'block_place')
            activateChestOnSpawn(done)
            const respawn = bot.test.generateRespawnPacket()
            if (respawn.worldState) respawn.worldState.copyMetadata = false
            else respawn.copyMetadata = false
            const respawned = once(bot, 'respawn')
            client.write('respawn', respawn)
            await respawned
            bot._client.emit('position', { ...facingChest(1), y: 80 })
            bot._client.emit('position', facingChest(2))
            client.write('map_chunk', chestChunk())
            client.write('update_health', healthy)
            await placed
            const expected = bot.supportFeature('teleportUsesOwnPacket')
              ? [confirmed(0), ...loaded(), confirmed(1), confirmed(2), ...loaded(), 'block_place']
              : [confirmed(0), confirmed(2), 'block_place']
            assert.deepStrictEqual(seen, expected)
            // Outlive the respawn reply delay. 26.3 answers each teleport on its own tick, never deferred.
            await sleep(registry.version['>=']('26.3') ? 100 : RESPAWN_OUTLIVE_MS)
            assert.deepStrictEqual(replyHeights, registry.version['>=']('26.3') ? [66, 80, 66] : [66, 66], 'position_look heights')
            done()
          } catch (err) { done(err) }
        })
      })

      describe('teleports that move the player into another chunk column on 1.21.4+', () => {
        it('waits for the column under the latest confirmed teleport', function (done) {
          if (!bot.supportFeature('sendsPlayerLoadedPacket')) return this.skip()
          server.on('playerJoin', async (client) => {
            try {
              expectOnBlockPlace(client, record(client), [confirmed(0), confirmed(1), confirmed(2), 'player_loaded', 'block_place'], done)
              let spawned = false
              bot.once('spawn', () => { spawned = true })
              activateChestOnSpawn(done, 200)
              // The bot spawns over a loaded column, then a teleport queued before its
              // confirmation moves it into a column that has not arrived.
              teleportWhenSpawnStarts(facingChest(1, 100))
              const firstConfirmed = confirmation(client, 1)
              client.write('login', bot.test.generateLoginPacket())
              client.write('position', facingChest(0))
              client.write('map_chunk', chestChunk())
              client.write('update_health', healthy)
              await firstConfirmed
              assert.ok(!spawned, 'spawn announced over a column that has not loaded')
              // That column arrives after another teleport moved the bot on to a third one.
              bot._client.prependOnceListener('map_chunk', () => bot._client.emit('position', facingChest(2, 200)))
              const secondConfirmed = confirmation(client, 2)
              client.write('map_chunk', chestChunk(100))
              await secondConfirmed
              assert.ok(!spawned, 'spawn announced over a column that has not loaded')
              client.write('map_chunk', chestChunk(200))
            } catch (err) { done(err) }
          })
        })

        it('announces as the latest column loads when every teleport was confirmed before the terrain arrived', function (done) {
          if (!bot.supportFeature('sendsPlayerLoadedPacket')) return this.skip()
          server.on('playerJoin', async (client) => {
            try {
              client.write('login', bot.test.generateLoginPacket())
              const bothConfirmed = confirmation(client, 1)
              client.write('position', facingChest(0))
              client.write('position', facingChest(1, 100))
              await bothConfirmed
              let spawned = false
              bot.once('spawn', () => { spawned = true })
              // These run after the bot's own map_chunk handler, in the same packet handling.
              const checks = [
                () => assert.ok(!spawned, 'spawn announced over the column of a superseded teleport'),
                () => assert.ok(spawned, 'spawn waited for another tick although every teleport was confirmed')
              ]
              const onChunk = () => {
                try {
                  checks.shift()()
                  if (checks.length > 0) return
                } catch (err) {
                  bot._client.off('map_chunk', onChunk)
                  return done(err)
                }
                bot._client.off('map_chunk', onChunk)
                done()
              }
              bot._client.on('map_chunk', onChunk)
              client.write('update_health', healthy)
              client.write('map_chunk', chestChunk())
              client.write('map_chunk', chestChunk(100))
            } catch (err) { done(err) }
          })
        })

        it('falls back at the deadline set when the wait began if the latest column never arrives', function (done) {
          if (!bot.supportFeature('sendsPlayerLoadedPacket')) return this.skip()
          server.on('playerJoin', async (client) => {
            try {
              const seen = record(client)
              let started = null
              let waited = null
              bot._client.once('update_health', () => { started = Date.now() })
              bot.once('spawn', () => { waited = Date.now() - started })
              teleportWhenSpawnStarts(facingChest(1, 100))
              const spawned = once(bot, 'spawn')
              const loadedSent = once(client, 'player_loaded')
              client.write('login', bot.test.generateLoginPacket())
              client.write('position', facingChest(0))
              client.write('map_chunk', chestChunk())
              client.write('update_health', healthy)
              await sleep(Math.floor(FALLBACK_MS / 2))
              // A teleport into another missing column does not restart the fallback deadline.
              client.write('position', facingChest(2, 200))
              await spawned
              await loadedSent
              assert.ok(waited >= FALLBACK_MS - 60 && waited < FALLBACK_MS * 2, `spawn announced ${waited} ms after the wait began; the fallback is ${FALLBACK_MS} ms`)
              assert.strictEqual(bot.blockAt(bot.entity.position), null)
              const expected = [confirmed(0), confirmed(1), confirmed(2), 'player_loaded']
              assert.deepStrictEqual(seen, expected)
              let spawns = 0
              bot.on('spawn', () => { spawns++ })
              const columnLoaded = once(bot, 'chunkColumnLoad')
              client.write('map_chunk', chestChunk(200))
              await columnLoaded
              await sleep(40)
              assert.strictEqual(spawns, 0, 'the column arriving after the fallback announced spawn again')
              assert.deepStrictEqual(seen, expected)
              done()
            } catch (err) { done(err) }
          })
        })

        it('drops the wait for a column a later teleport moved into once the bot respawns', function (done) {
          if (!bot.supportFeature('sendsPlayerLoadedPacket')) return this.skip()
          server.on('playerJoin', async (client) => {
            try {
              const seen = record(client)
              let spawns = 0
              bot.on('spawn', () => { spawns++ })
              teleportWhenSpawnStarts(facingChest(1, 100))
              const firstConfirmed = confirmation(client, 1)
              client.write('login', bot.test.generateLoginPacket())
              client.write('position', facingChest(0))
              client.write('map_chunk', chestChunk())
              client.write('update_health', healthy)
              await firstConfirmed
              assert.strictEqual(spawns, 0, 'spawn announced over a column that has not loaded')
              const respawned = once(bot, 'spawn')
              client.write('respawn', bot.test.generateRespawnPacket())
              client.write('position', facingChest(2))
              client.write('map_chunk', chestChunk())
              client.write('update_health', healthy)
              await respawned
              // The column the abandoned wait needed arrives after the respawn.
              const columnLoaded = once(bot, 'chunkColumnLoad')
              client.write('map_chunk', chestChunk(100))
              await columnLoaded
              await sleep(40)
              assert.strictEqual(spawns, 1)
              assert.deepStrictEqual(seen, [confirmed(0), confirmed(1), confirmed(2), 'player_loaded'])
              done()
            } catch (err) { done(err) }
          })
        })
      })
    })

    describe('tablist', () => {
      it('handles newlines in header and footer', (done) => {
        const HEADER = 'asd\ndsa'
        const FOOTER = '\nas\nas\nas\n'
        bot._client.on('playerlist_header', (packet) => {
          setImmediate(() => {
            assert.strictEqual(bot.tablist.header.toString(), HEADER)
            assert.strictEqual(bot.tablist.footer.toString(), FOOTER)
            done()
          })
        })
        // TODO: figure out how the "extra" should be encoded in NBT so this branch can be removed
        if (registry.supportFeature('chatPacketsUseNbtComponents')) {
          server.on('playerJoin', (client) => {
            client.write('playerlist_header', {
              header: chatText(HEADER),
              footer: chatText(FOOTER)
            })
          })
        } else {
          server.on('playerJoin', (client) => {
            client.write('playerlist_header', {
              header: JSON.stringify({ text: '', extra: [{ text: HEADER, color: 'yellow' }] }),
              footer: JSON.stringify({ text: '', extra: [{ text: FOOTER, color: 'yellow' }] })
            })
          })
        }
      })
    })

    describe('scoreboard reset on login', () => {
      function teamAddPacket (teamName, players) {
        const text = registry.supportFeature('teamUsesChatComponents') ? chatText : (s) => s
        const mappedMode = registry.version['>=']('1.21.6')
        const enumRules = registry.version['>=']('1.21.5') && registry.version['<']('1.21.6')
        return {
          team: teamName,
          mode: mappedMode ? 'add' : 0,
          name: text(teamName),
          prefix: text(''),
          suffix: text(''),
          friendlyFire: 1,
          flags: { friendly_fire: true, see_friendly_invisible: false },
          nameTagVisibility: enumRules ? 0 : 'always',
          collisionRule: enumRules ? 0 : 'always',
          color: 0,
          formatting: 0,
          players
        }
      }

      function objectiveAddPacket (name) {
        const typeField = registry.protocol.play.toClient.types.packet_scoreboard_objective[1].find(f => f.name === 'type')
        return {
          name,
          action: 0,
          displayText: chatText(name),
          type: typeField.type[1].fields[0] === 'string' ? 'integer' : 0
        }
      }

      function respawnPacket (loginPacket) {
        if (!bot.supportFeature('usesLoginPacket')) {
          return { dimension: 0, hashedSeed: [0, 0], gamemode: 0, levelType: 'default' }
        }
        // The respawn packet names the world the login packet declared.
        loginPacket.worldName = 'minecraft:overworld'
        loginPacket.hashedSeed = [0, 0]
        loginPacket.entityId = 0
        const packet = {
          dimension: bot.supportFeature('dimensionDataInCodec') ? 'minecraft:overworld' : loginPacket.dimension,
          worldName: loginPacket.worldName,
          hashedSeed: loginPacket.hashedSeed,
          gamemode: 0,
          previousGamemode: 255,
          isDebug: false,
          isFlat: false,
          copyMetadata: true,
          death: { dimensionName: '', location: { x: 0, y: 0, z: 0 } }
        }
        if (!bot.supportFeature('spawnRespawnWorldDataField')) return packet
        packet.name = loginPacket.worldName
        packet.dimension = loginPacket.dimension
        return { worldState: packet }
      }

      it('clears teams and objectives on login but not on respawn', async () => {
        const teamPacketName = bot.supportFeature('teamUsesScoreboard') ? 'scoreboard_team' : 'teams'
        const [client] = await once(server, 'playerJoin')
        const loginPacket = bot.test.generateLoginPacket()
        const teams = bot.teams
        const teamMap = bot.teamMap
        const scoreboards = bot.scoreboards
        const positions = bot.scoreboard

        await client.write('login', loginPacket)
        client.write(teamPacketName, teamAddPacket('red', ['alice']))
        await once(bot, 'teamCreated')
        client.write('scoreboard_objective', objectiveAddPacket('kills'))
        client.write('scoreboard_display_objective', { position: 1, name: 'kills' })
        await once(bot, 'scoreboardPosition')
        assert.deepStrictEqual(bot.teams.red.members, ['alice'])
        assert.strictEqual(bot.teamMap.alice, bot.teams.red)
        assert.strictEqual(bot.scoreboards.kills.name, 'kills')
        assert.strictEqual(bot.scoreboard.sidebar, bot.scoreboards.kills)
        assert.strictEqual(bot.scoreboard[1], bot.scoreboards.kills)

        let removedEvents = 0
        bot.on('teamRemoved', () => removedEvents++)
        bot.on('scoreboardDeleted', () => removedEvents++)
        client.write('login', loginPacket)
        await once(bot, 'login')
        assert.strictEqual(bot.teams, teams)
        assert.strictEqual(bot.teamMap, teamMap)
        assert.strictEqual(bot.scoreboards, scoreboards)
        assert.strictEqual(bot.scoreboard, positions)
        assert.deepStrictEqual(Object.keys(bot.teams), [])
        assert.deepStrictEqual(Object.keys(bot.teamMap), [])
        assert.deepStrictEqual(Object.keys(bot.scoreboards), [])
        assert.strictEqual(bot.scoreboard[1], undefined)
        assert.strictEqual(bot.scoreboard.sidebar, undefined)
        assert.strictEqual(bot.scoreboard.list, undefined)
        assert.strictEqual(bot.scoreboard.belowName, undefined)
        assert.strictEqual(removedEvents, 0)

        client.write(teamPacketName, teamAddPacket('red', ['bob']))
        await once(bot, 'teamCreated')
        assert.deepStrictEqual(bot.teams.red.members, ['bob'])
        assert.strictEqual(bot.teamMap.alice, undefined)

        client.write('respawn', respawnPacket(loginPacket))
        await once(bot, 'respawn')
        assert.deepStrictEqual(bot.teams.red.members, ['bob'])
        assert.strictEqual(bot.teamMap.bob, bot.teams.red)
      })
    })

    describe('block prediction sequence', () => {
      it('shares one pre-incremented counter across use_item and use_item_on, 0 on release', function (done) {
        const useItemFields = registry.protocol?.play?.toServer?.types?.packet_use_item?.[1]
        if (!useItemFields?.some(f => f.name === 'sequence')) {
          this.skip()
          return
        }
        server.on('playerJoin', async (client) => {
          const loggedIn = once(bot, 'login')
          await client.write('login', bot.test.generateLoginPacket())
          await loggedIn
          const writes = []
          bot._client.write = (name, params) => { writes.push([name, params.sequence]) }
          bot.quickBarSlot = 0
          bot.inventory.updateSlot(bot.QUICK_BAR_START, new Item(registry.itemsByName.stone.id, 1))

          bot.activateItem()
          bot.deactivateItem()
          await bot._genericPlace({ position: vec3(1, 65, 1) }, vec3(0, 1, 0), { forceLook: 'ignore' })
          bot.activateItem()

          try {
            assert.deepStrictEqual(writes, [
              ['use_item', 1],
              ['block_dig', 0],
              ['block_place', 2],
              ['use_item', 3]
            ])
            done()
          } catch (err) {
            done(err)
          }
        })
      })

      it('gives both packets of a boat placement their own value, interleaved with use_item', function (done) {
        const useItemFields = registry.protocol?.play?.toServer?.types?.packet_use_item?.[1]
        if (!useItemFields?.some(f => f.name === 'sequence')) {
          this.skip()
          return
        }
        server.on('playerJoin', async (client) => {
          const loggedIn = once(bot, 'login')
          await client.write('login', bot.test.generateLoginPacket())
          await loggedIn
          // serialize every packet with the real protocol, so a missing field throws here
          const serializer = mc.createSerializer({ state: 'play', isServer: false, version: bot.version })
          const writes = []
          bot._client.write = (name, params) => {
            serializer.createPacketBuffer({ name, params })
            writes.push([name, params.sequence])
          }
          bot.lookAt = async () => {}
          bot.quickBarSlot = 0
          const boat = registry.itemsByName.oak_boat ?? registry.itemsByName.boat
          bot.inventory.updateSlot(bot.QUICK_BAR_START, new Item(boat.id, 1))

          try {
            bot.activateItem()
            bot.deactivateItem()
            const placed = bot.placeEntity({ position: vec3(1, 64, 1) }, vec3(0, 1, 0))
            await sleep(0)
            bot.emit('entitySpawn', { name: 'zombie', position: vec3(1.5, 65, 1.5) })
            // 1.21.2 split boats into one entity type per item
            const boatEntity = registry.entitiesByName[boat.name] ? boat.name : bot.supportFeature('entityNameUpperCaseNoUnderscore') ? 'Boat' : 'boat'
            bot.emit('entitySpawn', { name: boatEntity, position: vec3(1.5, 65, 1.5) })
            await placed
            bot.activateItem()

            assert.deepStrictEqual(writes.filter(([name]) => name !== 'arm_animation'), [
              ['use_item', 1],
              ['block_dig', 0],
              ['block_place', 2],
              ['use_item', 3],
              ['use_item', 4]
            ])
            done()
          } catch (err) {
            done(err)
          }
        })
      })
    })

    describe('activateBlock rotation', () => {
      it('faces the point on the clicked face that the packet reports', async () => {
        const blockPos = vec3(1, 65, 1)
        const stoneId = registry.blocksByName.stone.id
        const chunk = bot.test.buildChunk()
        for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) chunk.setBlockType(vec3(x, 64, z), stoneId)
        chunk.setBlockType(blockPos, stoneId)
        let sent = null
        let blockPlaceReceived
        await new Promise(resolve => {
          server.on('playerJoin', async (client) => {
            const moved = once(bot, 'forcedMove')
            client.write('login', bot.test.generateLoginPacket())
            client.write('map_chunk', generateChunkPacket(chunk))
            client.write('position', {
              x: 1.5,
              y: 65,
              z: 4.5,
              dx: 0,
              dy: 0,
              dz: 0,
              yaw: 0,
              pitch: 0,
              flags: bot.registry.version['>=']('1.21.3') ? {} : 0,
              teleportId: 0
            })
            blockPlaceReceived = once(client, 'block_place').then(([data]) => { sent = data })
            await moved
            resolve()
          })
        })

        // Turn quickly; this test asserts the target aim point, not turn rate.
        bot.physics.yawSpeed = bot.physics.pitchSpeed = 1e3
        // the south face, the one an eye at z = 4.5 can see
        await bot.activateBlock(bot.blockAt(blockPos), vec3(0, 0, 1))
        await blockPlaceReceived
        assert.ok(sent, 'no block_place packet')

        const eye = bot.entity.position.offset(0, bot.entity.eyeHeight, 0)
        const aim = (point) => {
          const d = point.minus(eye)
          return { yaw: Math.atan2(-d.x, -d.z), pitch: Math.atan2(d.y, Math.sqrt(d.x * d.x + d.z * d.z)) }
        }
        const hit = aim(blockPos.offset(0.5, 0.5, 1))
        const middle = aim(blockPos.offset(0.5, 0.5, 0.5))
        assert.ok(Math.abs(hit.pitch - middle.pitch) > 0.05, 'the two aims must be far enough apart to tell apart')
        assert.ok(Math.abs(bot.entity.pitch - hit.pitch) < 0.02,
          `pitch ${bot.entity.pitch} should face the reported hit at ${hit.pitch}, the block's middle is ${middle.pitch}`)
        assert.ok(Math.abs(bot.entity.yaw - hit.yaw) < 0.02, `yaw ${bot.entity.yaw} should face the reported hit at ${hit.yaw}`)
      })
    })

    describe('activateItem rotation', () => {
      it('should send the bot rotation in the use_item packet', function (done) {
        // The rotation field in use_item was added in 1.21.1
        const useItemFields = registry.protocol?.play?.toServer?.types?.packet_use_item?.[1]
        const hasRotation = useItemFields && useItemFields.some(f => f.name === 'rotation')
        if (!hasRotation) {
          this.skip()
          return
        }
        const { toNotchianYaw, toNotchianPitch } = require('../lib/conversions')
        const testYaw = 1.5
        const testPitch = -0.3
        server.on('playerJoin', async (client) => {
          const moved = once(bot, 'forcedMove')
          await client.write('login', bot.test.generateLoginPacket())
          await client.write('position', {
            x: 0,
            y: 66,
            z: 0,
            dx: 0,
            dy: 0,
            dz: 0,
            yaw: 0,
            pitch: 0,
            flags: bot.registry.version['>=']('1.21.3') ? {} : 0,
            teleportId: 0
          })

          client.on('packet', (data, meta) => {
            if (meta.name === 'use_item') {
              const expectedYaw = toNotchianYaw(testYaw)
              const expectedPitch = toNotchianPitch(testPitch)
              assert.ok(data.rotation, 'use_item packet should have rotation field')
              assert.ok(Math.abs(data.rotation.x - expectedYaw) < 0.001,
                `Expected yaw ${expectedYaw}, got ${data.rotation.x}`)
              assert.ok(Math.abs(data.rotation.y - expectedPitch) < 0.001,
                `Expected pitch ${expectedPitch}, got ${data.rotation.y}`)
              done()
            }
          })

          await moved
          bot.entity.yaw = testYaw
          bot.entity.pitch = testPitch
          bot.quickBarSlot = 0
          bot.inventory.updateSlot(bot.QUICK_BAR_START, new Item(registry.itemsByName.stone.id, 1))
          bot.activateItem()
        })
      })
    })

    describe('teleports', () => {
      it('answers a teleport at the next tick instead of from inside the packet handler', (done) => {
        server.on('playerJoin', async (client) => {
          try {
            client.write('login', bot.test.generateLoginPacket())
            const chunk = bot.test.buildChunk()
            chunk.setBlockType(vec3(1, 65, 1), registry.blocksByName.stone.id)
            client.write('map_chunk', generateChunkPacket(chunk))
            await once(bot, 'chunkColumnLoad')
            const teleport = {
              x: 1.5,
              y: 80,
              z: 1.5,
              dx: 0,
              dy: 0,
              dz: 0,
              pitch: 0,
              yaw: 0,
              flags: bot.supportFeature('positionPacketHasBitflags') ? { x: false, y: false, z: false, yaw: false, pitch: false } : 0,
              teleportId: 0
            }
            client.write('position', teleport)
            await once(bot, 'forcedMove')

            const writes = []
            const write = bot._client.write.bind(bot._client)
            bot._client.write = (name, params) => { writes.push(name); return write(name, params) }
            try {
              await new Promise(resolve => bot.once('physicsTick', resolve))
              writes.length = 0
              bot._client.emit('position', { ...teleport, y: 90, teleportId: 1 })
              assert.deepStrictEqual(writes, [], 'the teleport must not be answered from inside the packet handler')
              await once(bot, 'forcedMove')
              assert.ok(writes.includes('position_look'), 'the teleport is answered on the next tick')
            } finally {
              bot._client.write = write
            }
            done()
          } catch (err) {
            done(err)
          }
        })
      })

      it('answers pings and teleports in the order the packets arrived', function (done) {
        if (bot.supportFeature('transactionPacketExists')) {
          this.skip()
          return
        }
        server.on('playerJoin', async (client) => {
          try {
            client.write('login', bot.test.generateLoginPacket())
            const chunk = bot.test.buildChunk()
            chunk.setBlockType(vec3(1, 65, 1), registry.blocksByName.stone.id)
            client.write('map_chunk', generateChunkPacket(chunk))
            await once(bot, 'chunkColumnLoad')
            const teleport = {
              x: 1.5,
              y: 80,
              z: 1.5,
              dx: 0,
              dy: 0,
              dz: 0,
              pitch: 0,
              yaw: 0,
              flags: bot.supportFeature('positionPacketHasBitflags') ? { x: false, y: false, z: false, yaw: false, pitch: false } : 0,
              teleportId: 0
            }
            client.write('position', teleport)
            await once(bot, 'forcedMove')

            const writes = []
            const write = bot._client.write.bind(bot._client)
            bot._client.write = (name, params) => { writes.push({ name, params }); return write(name, params) }
            try {
              await new Promise(resolve => bot.once('physicsTick', resolve))
              writes.length = 0
              // Between two ticks the server's ping, teleport and second ping arrive in that order.
              bot._client.emit('ping', { id: 1 })
              bot._client.emit('position', { ...teleport, y: 90, teleportId: 1 })
              bot._client.emit('ping', { id: 2 })
              assert.deepStrictEqual(writes, [], 'nothing is answered from inside the packet handlers')
              await once(bot, 'forcedMove')
              const replies = writes
                .filter(w => ['pong', 'teleport_confirm', 'position_look'].includes(w.name))
                .map(w => (w.name === 'pong' ? `pong ${w.params.id}` : w.name))
              assert.deepStrictEqual(replies, ['pong 1', 'teleport_confirm', 'position_look', 'pong 2'])
            } finally {
              bot._client.write = write
            }
            done()
          } catch (err) {
            done(err)
          }
        })
      })

      it('answers every teleport queued for a tick, in arrival order', (done) => {
        server.on('playerJoin', async (client) => {
          try {
            client.write('login', bot.test.generateLoginPacket())
            const chunk = bot.test.buildChunk()
            chunk.setBlockType(vec3(1, 65, 1), registry.blocksByName.stone.id)
            client.write('map_chunk', generateChunkPacket(chunk))
            await once(bot, 'chunkColumnLoad')
            const teleport = {
              x: 1.5,
              y: 80,
              z: 1.5,
              dx: 0,
              dy: 0,
              dz: 0,
              pitch: 0,
              yaw: 0,
              flags: bot.supportFeature('positionPacketHasBitflags') ? { x: false, y: false, z: false, yaw: false, pitch: false } : 0,
              teleportId: 0
            }
            client.write('position', teleport)
            await once(bot, 'forcedMove')

            const replies = []
            const write = bot._client.write.bind(bot._client)
            bot._client.write = (name, params) => {
              if (name === 'position_look') replies.push(params.y)
              return write(name, params)
            }
            try {
              await new Promise(resolve => bot.once('physicsTick', resolve))
              replies.length = 0
              bot._client.emit('position', { ...teleport, y: 90, teleportId: 1 })
              bot._client.emit('position', { ...teleport, y: 100, teleportId: 2 })
              // A late timer runs catch-up ticks in one callback, so snapshot in the tick itself.
              const firstTick = await new Promise(resolve => bot.once('physicsTick', () => resolve([...replies])))
              if (registry.version['>=']('26.3')) {
                assert.deepStrictEqual(firstTick, [90], 'only one movement reply is allowed per tick')
                await once(bot, 'physicsTick')
              }
              assert.deepStrictEqual(replies, [90, 100], 'each queued teleport gets its own reply in order')
            } finally {
              bot._client.write = write
            }
            done()
          } catch (err) {
            done(err)
          }
        })
      })

      it('a rotation arriving after a queued teleport is not overwritten by it', (done) => {
        server.on('playerJoin', async (client) => {
          try {
            client.write('login', bot.test.generateLoginPacket())
            const chunk = bot.test.buildChunk()
            chunk.setBlockType(vec3(1, 65, 1), registry.blocksByName.stone.id)
            client.write('map_chunk', generateChunkPacket(chunk))
            await once(bot, 'chunkColumnLoad')
            const teleport = {
              x: 1.5,
              y: 80,
              z: 1.5,
              dx: 0,
              dy: 0,
              dz: 0,
              pitch: 0,
              yaw: 0,
              flags: bot.supportFeature('positionPacketHasBitflags') ? { x: false, y: false, z: false, yaw: false, pitch: false } : 0,
              teleportId: 0
            }
            client.write('position', teleport)
            await once(bot, 'forcedMove')

            const replies = []
            let answered = false
            const write = bot._client.write.bind(bot._client)
            bot._client.write = (name, params) => {
              // The same tick's movement packet, turning toward the later rotation, follows the reply
              if (name === 'position_look' && !answered) replies.push(params.yaw)
              return write(name, params)
            }
            try {
              await new Promise(resolve => bot.once('physicsTick', resolve))
              replies.length = 0
              bot.once('forcedMove', () => { answered = true })
              bot._client.emit('position', { ...teleport, yaw: 30, teleportId: 1 })
              bot._client.emit('player_rotation', { yaw: 90, pitch: 0 })
              await once(bot, 'forcedMove')
              assert.deepStrictEqual(replies, [30], 'the teleport is answered with its own rotation')
              assert.strictEqual(bot.entity.yaw, require('../lib/conversions').fromNotchianYaw(90), 'the later rotation wins')
            } finally {
              bot._client.write = write
            }
            done()
          } catch (err) {
            done(err)
          }
        })
      })

      it('drops a teleport queued before a respawn but still answers pings', function (done) {
        server.on('playerJoin', async (client) => {
          try {
            client.write('login', bot.test.generateLoginPacket())
            const chunk = bot.test.buildChunk()
            chunk.setBlockType(vec3(1, 65, 1), registry.blocksByName.stone.id)
            client.write('map_chunk', generateChunkPacket(chunk))
            await once(bot, 'chunkColumnLoad')
            const teleport = {
              x: 1.5,
              y: 80,
              z: 1.5,
              dx: 0,
              dy: 0,
              dz: 0,
              pitch: 0,
              yaw: 0,
              flags: bot.supportFeature('positionPacketHasBitflags') ? { x: false, y: false, z: false, yaw: false, pitch: false } : 0,
              teleportId: 0
            }
            client.write('position', teleport)
            await once(bot, 'forcedMove')

            const writes = []
            const write = bot._client.write.bind(bot._client)
            bot._client.write = (name, params) => { writes.push(name); return write(name, params) }
            let forcedMoves = 0
            const onForcedMove = () => { forcedMoves++ }
            bot.on('forcedMove', onForcedMove)
            try {
              await new Promise(resolve => bot.once('physicsTick', resolve))
              writes.length = 0
              const pings = !bot.supportFeature('transactionPacketExists')
              if (pings) bot._client.emit('ping', { id: 1 })
              bot._client.emit('position', { ...teleport, y: 90, teleportId: 1 })
              bot.emit('respawn')
              await sleep(150)
              assert.ok(!writes.includes('teleport_confirm'), 'the old teleport is not confirmed')
              assert.ok(!writes.includes('position_look'), 'the old teleport is not answered')
              assert.strictEqual(forcedMoves, 0, 'physics is not re-enabled by the old teleport')
              if (pings) assert.ok(writes.includes('pong'), 'the ping is still answered')
            } finally {
              bot._client.write = write
              bot.off('forcedMove', onForcedMove)
            }
            done()
          } catch (err) {
            done(err)
          }
        })
      })

      it('drops queued replies when the client leaves the play state', (done) => {
        server.on('playerJoin', async (client) => {
          try {
            client.write('login', bot.test.generateLoginPacket())
            const chunk = bot.test.buildChunk()
            chunk.setBlockType(vec3(1, 65, 1), registry.blocksByName.stone.id)
            client.write('map_chunk', generateChunkPacket(chunk))
            await once(bot, 'chunkColumnLoad')
            const teleport = {
              x: 1.5,
              y: 80,
              z: 1.5,
              dx: 0,
              dy: 0,
              dz: 0,
              pitch: 0,
              yaw: 0,
              flags: bot.supportFeature('positionPacketHasBitflags') ? { x: false, y: false, z: false, yaw: false, pitch: false } : 0,
              teleportId: 0
            }
            client.write('position', teleport)
            await once(bot, 'forcedMove')

            const writes = []
            const write = bot._client.write.bind(bot._client)
            bot._client.write = (name, params) => { writes.push(name); return write(name, params) }
            try {
              await new Promise(resolve => bot.once('physicsTick', resolve))
              writes.length = 0
              bot._client.emit('position', { ...teleport, y: 90, teleportId: 1 })
              // Only the transition is simulated; the connection itself stays in play.
              bot._client.emit('state', 'configuration', 'play')
              await sleep(150)
              assert.ok(!writes.includes('position_look'), 'the teleport from the previous play session is not answered')
            } finally {
              bot._client.write = write
            }
            done()
          } catch (err) {
            done(err)
          }
        })
      })
    })

    describe('onceWithCleanup', () => {
      it('rejects instead of throwing out of emit when checkCondition throws', async () => {
        // A condition that throws used to unwind whatever was emitting. For a
        // client event that is the socket read path, which then stops delivering
        // packets entirely and the bot dies on the next keepalive.
        const emitter = new EventEmitter()
        const boom = new Error('condition blew up')
        const promise = onceWithCleanup(emitter, 'thing', {
          checkCondition: () => { throw boom }
        })
        assert.doesNotThrow(() => emitter.emit('thing'))
        await assert.rejects(promise, err => err === boom)
        assert.strictEqual(emitter.listenerCount('thing'), 0)
      })

      it('rejects and removes the listener when the signal is aborted', async () => {
        const emitter = new EventEmitter()
        const abort = new AbortController()
        const reason = new Error('no longer interested')
        const promise = onceWithCleanup(emitter, 'thing', { signal: abort.signal })
        abort.abort(reason)
        await assert.rejects(promise, err => err === reason)
        assert.strictEqual(emitter.listenerCount('thing'), 0)
      })
    })
  })
}

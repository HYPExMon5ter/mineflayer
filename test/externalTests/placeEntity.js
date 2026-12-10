const assert = require('assert')
const { Vec3 } = require('vec3')
const { onceWithCleanup } = require('../../lib/promise_utils')

module.exports = (version) => {
  async function runTest (bot, testFunction) {
    await testFunction(bot)
  }

  function entityGone (bot, entity) {
    return onceWithCleanup(bot, 'entityGone', { timeout: 20000, checkCondition: gone => gone.id === entity.id })
  }

  const tests = []

  function addTest (name, f) {
    tests[name] = bot => runTest(bot, f)
  }

  addTest('place crystal', async (bot) => {
    if (!bot.registry.itemsByName.end_crystal) return // unsupported
    const base = bot.entity.position.floored().offset(0, 0, 1)
    await bot.test.setBlock({ ...base, blockName: 'obsidian' })
    await bot.test.awaitItemReceived(`/give ${bot.username} end_crystal`)
    const crystal = await bot.placeEntity(bot.blockAt(base), new Vec3(0, 1, 0))
    assert(crystal !== null)
    let name = 'EnderCrystal'
    if (bot.supportFeature('enderCrystalNameEndsInErNoCaps')) {
      name = 'ender_crystal'
    } else if (bot.supportFeature('entityNameLowerCaseNoUnderscore')) {
      name = 'endercrystal'
    } else if (bot.supportFeature('enderCrystalNameNoCapsWithUnderscore')) {
      name = 'end_crystal'
    }
    const entity = bot.nearestEntity(o => o.name === name)
    assert(entity?.name === name)
    bot.attack(entity)
    await entityGone(bot, entity)
    // The explosion can have moved the bot
    await bot.test.setBlock({ ...base, blockName: 'air' })
  })

  addTest('place boat', async (bot) => {
    const origin = bot.entity.position.floored()
    const pool = [origin.offset(-1, -1, -1), origin.offset(1, -1, -3)].map(corner => corner.toArray().join(' ')).join(' ')
    const filled = onceWithCleanup(bot.world, `blockUpdate:${origin.offset(0, -1, -2)}`, { timeout: 20000, checkCondition: (oldBlock, newBlock) => newBlock?.name === 'water' })
    bot.chat(`/fill ${pool} water`)
    await filled
    await bot.test.awaitItemReceived(`/give ${bot.username} ${bot.registry.itemsByName.oak_boat ? 'oak_boat' : 'boat'}`)
    const boat = await bot.placeEntity(bot.blockAt(bot.entity.position.offset(0, -1, -2)), new Vec3(0, -1, 0))
    assert(boat !== null)
    // 1.21.2 split boats into one entity type per item
    const name = bot.registry.entitiesByName.oak_boat ? 'oak_boat' : bot.supportFeature('entityNameUpperCaseNoUnderscore') ? 'Boat' : 'boat'
    const entity = bot.nearestEntity(o => o.name === name)
    assert(entity?.name === name)
    // Empty the pool in one command: emptied one block at a time, the remaining water could flow
    // back into a block in the tick it was emptied, so the client never saw it as air
    const emptied = onceWithCleanup(bot.world, `blockUpdate:${origin.offset(1, -1, -3)}`, { timeout: 20000, checkCondition: (oldBlock, newBlock) => newBlock?.name === 'air' })
    bot.chat(`/fill ${pool} air`)
    await emptied
    bot.attack(entity)
    await entityGone(bot, entity)
  })

  addTest('place summon egg', async (bot) => {
    let command
    if (bot.registry.isOlderThan('1.9')) {
      command = `/give ${bot.username} spawn_egg 1 54` // 1.8
    } else if (bot.registry.isOlderThan('1.11')) {
      command = `/give ${bot.username} spawn_egg 1 0 {EntityTag:{id:Zombie}}` // 1.9 / 1.10
    } else if (bot.registry.isOlderThan('1.12')) {
      command = `/give ${bot.username} spawn_egg 1 0 {EntityTag:{id:minecraft:zombie}}` // 1.11
    } else if (bot.registry.isOlderThan('1.13')) {
      command = `/give ${bot.username} spawn_egg 1 0 {EntityTag:{id:zombie}}` // 1.12
    } else {
      command = `/give ${bot.username} zombie_spawn_egg 1` // >1.12
    }
    await bot.test.awaitItemReceived(command)
    const zombie = await bot.placeEntity(bot.blockAt(bot.entity.position.offset(0, 0, 1)), new Vec3(0, 1, 0))
    assert(zombie !== null)
    const name = bot.supportFeature('entityNameUpperCaseNoUnderscore') ? 'Zombie' : 'zombie'
    const entity = bot.nearestEntity(o => o.name === name)
    assert(entity?.name === name)
    // A baby zombie can hatch riding a chicken, which would stay in the next test's placement spot
    const vehicle = entity.vehicle
    await bot.test.killEntity(entity)
    if (vehicle) await bot.test.killEntity(vehicle)
  })

  addTest('place armor stand', async (bot) => {
    await bot.test.awaitItemReceived(`/give ${bot.username} armor_stand`)
    const armorStand = await bot.placeEntity(bot.blockAt(bot.entity.position.offset(0, 0, 1)), new Vec3(0, 1, 0))
    assert(armorStand !== null)
    let name
    if (bot.supportFeature('entityNameUpperCaseNoUnderscore')) {
      name = 'ArmorStand'
    } else if (bot.supportFeature('entityNameLowerCaseNoUnderscore')) {
      name = 'armorstand'
    } else {
      name = 'armor_stand'
    }
    const entity = bot.nearestEntity(o => o.name === name)
    assert(entity?.name === name)
    bot.attack(entity)
    await entityGone(bot, entity)
  })

  return tests
}

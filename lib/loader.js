const { EventEmitter } = require('events')
const pluginLoader = require('./plugin_loader')
const pluginPaths = {
  abilities: './plugins/abilities',
  bed: './plugins/bed',
  title: './plugins/title',
  block_actions: './plugins/block_actions',
  blocks: './plugins/blocks',
  book: './plugins/book',
  boss_bar: './plugins/boss_bar',
  breath: './plugins/breath',
  chat: './plugins/chat',
  chest: './plugins/chest',
  command_block: './plugins/command_block',
  craft: './plugins/craft',
  creative: './plugins/creative',
  digging: './plugins/digging',
  enchantment_table: './plugins/enchantment_table',
  entities: './plugins/entities',
  experience: './plugins/experience',
  explosion: './plugins/explosion',
  fishing: './plugins/fishing',
  furnace: './plugins/furnace',
  game: './plugins/game',
  health: './plugins/health',
  inventory: './plugins/inventory',
  kick: './plugins/kick',
  physics: './plugins/physics',
  place_block: './plugins/place_block',
  rain: './plugins/rain',
  ray_trace: './plugins/ray_trace',
  resource_pack: './plugins/resource_pack',
  scoreboard: './plugins/scoreboard',
  team: './plugins/team',
  settings: './plugins/settings',
  simple_inventory: './plugins/simple_inventory',
  sound: './plugins/sound',
  spawn_point: './plugins/spawn_point',
  tablist: './plugins/tablist',
  time: './plugins/time',
  villager: './plugins/villager',
  anvil: './plugins/anvil',
  place_entity: './plugins/place_entity',
  generic_place: './plugins/generic_place',
  particle: './plugins/particle',
  sequence: './plugins/sequence'
}
const loadedPlugins = {}
function loadInternalPlugin (key) {
  return (loadedPlugins[key] ??= require(pluginPaths[key]))
}

const { testedVersions, latestSupportedVersion, oldestSupportedVersion } = require('./version')
let latestSupportedProtocolVersion
function getLatestSupportedProtocolVersion () {
  if (latestSupportedProtocolVersion !== undefined) return latestSupportedProtocolVersion
  const minecraftData = require('minecraft-data')
  latestSupportedProtocolVersion = minecraftData.versionsByMinecraftVersion.pc[latestSupportedVersion]?.version
  if (!latestSupportedProtocolVersion) throw new Error(`Version '${latestSupportedVersion}' not supported by minecraft-data - is it up to date?`)
  return latestSupportedProtocolVersion
}

module.exports = {
  createBot,
  Location: require('./location'),
  Painting: require('./painting'),
  ScoreBoard: require('./scoreboard'),
  BossBar: require('./bossbar'),
  Particle: require('./particle'),
  latestSupportedVersion,
  oldestSupportedVersion,
  testedVersions,
  supportFeature: (feature, version) => require('minecraft-data')(version).supportFeature(feature)
}

function createBot (options = {}) {
  options.username = options.username ?? 'Player'
  options.version = options.version ?? false
  options.plugins = options.plugins ?? {}
  options.hideErrors = options.hideErrors ?? false
  options.logErrors = options.logErrors ?? true
  options.loadInternalPlugins = options.loadInternalPlugins ?? true
  options.client = options.client ?? null
  options.brand = options.brand ?? 'vanilla'
  options.respawn = options.respawn ?? true
  const bot = new EventEmitter()
  bot._client = options.client
  bot.end = (reason) => bot._client.end(reason)
  bot._warn = function (...message) {
    if (options.hideErrors) return
    console.warn('[mineflayer]', ...message)
  }
  if (options.logErrors) {
    bot.on('error', err => {
      if (!options.hideErrors) {
        console.log(err)
      }
    })
  }

  pluginLoader(bot, options)
  const internalPlugins = Object.keys(pluginPaths)
    .filter(key => {
      if (typeof options.plugins[key] === 'function') return false
      if (options.plugins[key] === false) return false
      return options.plugins[key] || options.loadInternalPlugins
    }).map(loadInternalPlugin)
  const externalPlugins = Object.keys(options.plugins)
    .filter(key => {
      return typeof options.plugins[key] === 'function'
    }).map(key => options.plugins[key])
  bot.loadPlugins([...internalPlugins, ...externalPlugins])

  options.validateChannelProtocol = false
  bot._client = bot._client ?? require('minecraft-protocol').createClient(options)
  // Match vanilla Minecraft's TCP_NODELAY so small packets never stall on Nagle/Delayed-ACK.
  if (bot._client.socket?.setNoDelay) bot._client.socket.setNoDelay(true)
  bot._client.on('connect', () => {
    if (bot._client.socket?.setNoDelay) bot._client.socket.setNoDelay(true)
    bot.emit('connect')
  })
  bot._client.on('error', (err) => {
    bot.emit('error', err)
  })
  bot._client.on('end', (reason) => {
    bot.emit('end', reason)
  })
  if (!bot._client.wait_connect) next()
  else bot._client.once('connect_allowed', next)
  function next () {
    const serverPingVersion = bot._client.version
    bot.registry = require('prismarine-registry')(serverPingVersion)
    if (!bot.registry?.version) throw new Error(`Server version '${serverPingVersion}' is not supported, no data for version`)

    const versionData = bot.registry.version
    if (versionData['>'](latestSupportedVersion) && (versionData.version !== getLatestSupportedProtocolVersion())) {
      throw new Error(`Server version '${serverPingVersion}' is not supported. Latest supported version is '${latestSupportedVersion}'.`)
    } else if (versionData['<'](oldestSupportedVersion)) {
      throw new Error(`Server version '${serverPingVersion}' is not supported. Oldest supported version is '${oldestSupportedVersion}'.`)
    }

    bot.protocolVersion = versionData.version
    bot.majorVersion = versionData.majorVersion
    bot.version = versionData.minecraftVersion
    options.version = versionData.minecraftVersion
    bot.supportFeature = bot.registry.supportFeature
    // After createBot returns, so callers can still listen for inject_allowed,
    // but before any socket callback: a packet read before the plugins
    // inject has no listener and is lost.
    process.nextTick(() => bot.emit('inject_allowed'))
  }
  return bot
}

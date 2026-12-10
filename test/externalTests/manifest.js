// How each external test can be scheduled when several bots share one server, each in its own plot.
// - lane: 'parallel' tests only touch their own bot and plot, so any of them can run at once;
//   'global' tests touch server-wide state (or a plot they do not own) and run one at a time
// - group: one bot runs the tests of a group, one after another
// - mutatesBlocks: changes blocks in the plot, or needs the plot as it is without changes
// - mutatesEntities: spawns mobs, projectiles, dropped items or experience orbs
// - weight: duration in tenths of a second, measured on 26.4
// - reason: why the test is global
const tests = {
  activateItem: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: true, weight: 3 },
  anvil: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: false, weight: 24 },
  bed: { lane: 'global', mutatesBlocks: true, mutatesEntities: true, weight: 2, reason: 'sets the world time' },
  book: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: false, weight: 3 },
  bossBar: { lane: 'global', mutatesBlocks: false, mutatesEntities: false, weight: 1, reason: 'creates a server-wide boss bar' },
  breath: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: false, weight: 1 },
  chat: { lane: 'global', mutatesBlocks: false, mutatesEntities: false, weight: 1, reason: 'asserts on chat, which all bots share' },
  commandBlock: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: false, weight: 1 },
  complete: { lane: 'global', mutatesBlocks: false, mutatesEntities: false, weight: 1, reason: 'asserts on server-wide command completions' },
  consume: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: false, weight: 26 },
  crafting: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: false, weight: 7 },
  creative: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: false, weight: 6 },
  digAndBuild: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: true, weight: 20 },
  // Only runs with RUN_EXCLUDED_TESTS=1; takes about 45 minutes
  digEverything: { lane: 'global', mutatesBlocks: true, mutatesEntities: true, weight: 27000, reason: 'relies on the tick rate to check dig times' },
  digWaterSpeed: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: false, weight: 5 },
  dimensionData: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: false, weight: 1 },
  dimensionName: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: false, weight: 1 },
  displayName: { lane: 'global', mutatesBlocks: false, mutatesEntities: false, weight: 1, reason: 'asserts on the player list, which teams change' },
  droppedItem: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: true, weight: 1 },
  elytra: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: true, weight: 43 },
  enchanting: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: false, weight: 13 },
  // The examples obey everyone's chat, so no two may be joined at once
  exampleBee: { lane: 'parallel', group: 'examples', mutatesBlocks: false, mutatesEntities: false, weight: 43 },
  exampleBlockFinder: { lane: 'parallel', group: 'examples', mutatesBlocks: false, mutatesEntities: false, weight: 9 },
  exampleDigger: { lane: 'parallel', group: 'examples', mutatesBlocks: true, mutatesEntities: true, weight: 17 },
  exampleInventory: { lane: 'parallel', group: 'examples', mutatesBlocks: true, mutatesEntities: true, weight: 20 },
  experience: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: false, weight: 1 },
  fishing: { lane: 'global', mutatesBlocks: true, mutatesEntities: true, weight: 49, reason: 'sets the weather and the tick rate' },
  furnace: { lane: 'global', mutatesBlocks: true, mutatesEntities: false, weight: 8, reason: 'sprints through ticks' },
  gamemode: { lane: 'global', mutatesBlocks: false, mutatesEntities: true, weight: 2, reason: 'dies and respawns at the world spawn, outside its plot' },
  heldItem: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: true, weight: 2 },
  heldItemChanged: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: false, weight: 3 },
  itemCooldown: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: true, weight: 1 },
  jukeboxChest: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: false, weight: 3 },
  nether: { lane: 'global', mutatesBlocks: true, mutatesEntities: false, weight: 32, reason: 'travels to fixed Nether coordinates and returns near the world spawn' },
  particles: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: false, weight: 1 },
  placeBlock: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: true, weight: 8 },
  placeEntity: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: true, weight: 7 },
  playerInventory: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: false, weight: 3 },
  potionItem: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: false, weight: 1 },
  rain: { lane: 'global', mutatesBlocks: false, mutatesEntities: false, weight: 10, reason: 'sets the weather and sprints through ticks' },
  rayTrace: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: false, weight: 1 },
  resetState: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: true, weight: 4 },
  scoreboard: { lane: 'global', mutatesBlocks: false, mutatesEntities: false, weight: 1, reason: 'creates server-wide objectives once its disabled body runs again' },
  sign: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: false, weight: 1 },
  signItem: { lane: 'parallel', mutatesBlocks: false, mutatesEntities: false, weight: 4 },
  sound: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: false, weight: 4 },
  spawnEvent: { lane: 'global', mutatesBlocks: true, mutatesEntities: true, weight: 12, reason: 'joins a second bot and respawns at the world spawn, outside its plot' },
  team: { lane: 'global', mutatesBlocks: false, mutatesEntities: false, weight: 1, reason: 'creates a server-wide team' },
  time: { lane: 'global', mutatesBlocks: false, mutatesEntities: false, weight: 1, reason: 'sets the world time and daylight cycle' },
  title: { lane: 'global', mutatesBlocks: false, mutatesEntities: false, weight: 1, reason: 'asserts on titles, which any broadcast would overwrite' },
  toolSpeeds: { lane: 'global', mutatesBlocks: true, mutatesEntities: true, weight: 40, reason: 'relies on the tick rate to check dig times' },
  trade: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: true, weight: 20 },
  useChests: { lane: 'parallel', mutatesBlocks: true, mutatesEntities: false, weight: 15 }
}

// A test without an entry is assumed to interfere with every other one
const defaults = { lane: 'global', mutatesBlocks: true, mutatesEntities: true, weight: 5, reason: 'not in the manifest' }

function getTestMeta (name) {
  return Object.hasOwn(tests, name) ? tests[name] : { ...defaults }
}

// externalTest.js loads every file of this folder as a test module; this one has no tests
module.exports = () => ({})
module.exports.tests = tests
module.exports.getTestMeta = getTestMeta

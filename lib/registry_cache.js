// Shares per-registry Prismarine constructors across all plugins of a bot so each
// createBot() builds Item/ChatMessage/Block/Chunk/etc. once per registry instance
// and never loads unused modules (e.g. prismarine-recipe) until first use.
const cache = new WeakMap()

function entry (registry) {
  let map = cache.get(registry)
  if (!map) {
    map = {}
    cache.set(registry, map)
  }
  return map
}

function cached (key, loader) {
  return (registry) => {
    const map = entry(registry)
    if (map[key] === undefined) {
      map[key] = loader(registry)
    }
    return map[key]
  }
}

module.exports = {
  getBlock: cached('Block', r => require('prismarine-block')(r)),
  getChatMessage: cached('ChatMessage', r => require('prismarine-chat')(r)),
  getChunk: cached('Chunk', r => require('prismarine-chunk')(r)),
  getEntity: cached('Entity', r => require('prismarine-entity')(r)),
  getItem: cached('Item', r => require('prismarine-item')(r)),
  getRecipe: cached('Recipe', r => require('prismarine-recipe')(r).Recipe),
  getWindows: cached('Windows', r => require('prismarine-windows')(r)),
  getWorld: cached('World', r => require('prismarine-world')(r))
}

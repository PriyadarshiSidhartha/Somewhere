const assert = require('assert');
const { SpatialChunkCache, chunkCoordinate } = require('../src/spatialChunkCache');
const { cellChunksForBounds, chunkCellBounds, CHUNK_CELLS, CELL_SIZE } = require('../src/objectWorldState');

assert.strictEqual(chunkCoordinate(31, 32), 0);
assert.strictEqual(chunkCoordinate(32, 32), 1);
assert.strictEqual(chunkCoordinate(-1, 32), -1);
assert.strictEqual(chunkCoordinate(-32, 32), -1);
assert.strictEqual(chunkCoordinate(-33, 32), -2);

const worldBounds = (minCell, maxCell) => ({
    minX: minCell * CELL_SIZE, maxX: maxCell * CELL_SIZE,
    minY: 0, maxY: 0, minZ: 0, maxZ: 0,
});
assert.deepStrictEqual(cellChunksForBounds('w', worldBounds(-1, 0)).map(([, x]) => x), [-1, 0]);
assert.deepStrictEqual(cellChunksForBounds('w', worldBounds(-CHUNK_CELLS, -1)).map(([, x]) => x), [-1]);
assert.deepStrictEqual(cellChunksForBounds('w', worldBounds(-CHUNK_CELLS - 1, -CHUNK_CELLS)).map(([, x]) => x), [-2, -1]);
assert.deepStrictEqual(chunkCellBounds(-1, 0, 0), { minX: -32, maxX: -1, minY: 0, maxY: 31, minZ: 0, maxZ: 31 });
const spanning = cellChunksForBounds('w', { minX: 15.5, maxX: 16, minY: 0, maxY: 0, minZ: 0, maxZ: 0 });
assert.deepStrictEqual(spanning.map(([, x]) => x), [0, 1], 'boundary-spanning geometry must be discoverable in both chunks');

let time = 0;
const cache = new SpatialChunkCache({ chunkCells: 8, maxChunks: 2, now: () => ++time });
const first = cache.set('world', 0, 0, 0, { objects: new Map([['a', { id: 'a' }]]) });
cache.set('world', 1, 0, 0, { objects: new Map() });
assert.strictEqual(cache.get('world', 0, 0, 0), first);
cache.set('world', 2, 0, 0, { objects: new Map() });
assert.strictEqual(cache.chunks.has('world:1,0,0'), false, 'least recently used clean chunk should be evicted');
assert.strictEqual(cache.snapshot().cachedChunkCount, 2);

const protectedChunk = cache.set('world', 3, 0, 0, { objects: new Map(), dirty: true, pins: 1 });
cache.set('world', 4, 0, 0, { objects: new Map() });
assert(cache.chunks.has(protectedChunk.key), 'dirty/pinned chunk must not be evicted');

console.log('Spatial chunk cache tests passed.');

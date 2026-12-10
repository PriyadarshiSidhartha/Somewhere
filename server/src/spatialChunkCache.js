// Bounded in-memory residency for persistent world-object chunks.
// Database rows remain authoritative; eviction only drops cached copies.
const DEFAULT_CHUNK_CELLS = 32;
const DEFAULT_MAX_CHUNKS = 256;

function chunkCoordinate(cell, chunkCells) {
    return Math.floor(cell / chunkCells);
}

function chunkKey(worldId, x, y, z) {
    return `${worldId}:${x},${y},${z}`;
}

class SpatialChunkCache {
    constructor({ chunkCells = DEFAULT_CHUNK_CELLS, maxChunks = DEFAULT_MAX_CHUNKS, now = Date.now } = {}) {
        if (!Number.isInteger(chunkCells) || chunkCells < 1) throw new TypeError('chunkCells must be a positive integer');
        if (!Number.isInteger(maxChunks) || maxChunks < 1) throw new TypeError('maxChunks must be a positive integer');
        this.chunkCells = chunkCells;
        this.maxChunks = maxChunks;
        this.now = now;
        this.chunks = new Map();
        this.metrics = { hits: 0, misses: 0, evictions: 0, loads: 0, loadMs: 0 };
    }

    coordinatesForCell(x, y, z) {
        return [x, y, z].map((value) => chunkCoordinate(value, this.chunkCells));
    }

    get(worldId, x, y, z) {
        const entry = this.chunks.get(chunkKey(worldId, x, y, z));
        if (!entry) { this.metrics.misses++; return null; }
        this.metrics.hits++;
        entry.lastUsed = this.now();
        this.chunks.delete(entry.key);
        this.chunks.set(entry.key, entry);
        return entry;
    }

    set(worldId, x, y, z, entry) {
        const key = chunkKey(worldId, x, y, z);
        this.chunks.delete(key);
        const cached = {
            ...entry,
            key,
            worldId,
            x,
            y,
            z,
            lastUsed: this.now(),
            dirty: Boolean(entry.dirty),
            pins: entry.pins || 0,
            collisionIndex: null,
        };
        this.chunks.set(key, cached);
        this.evictOverflow();
        return cached;
    }

    setPinnedKeys(pinnedKeys, maxPins = Math.floor(this.maxChunks * 0.6)) {
        const nextSet = pinnedKeys instanceof Set ? pinnedKeys : new Set(pinnedKeys || []);
        let count = 0;
        for (const chunk of this.chunks.values()) {
            if (nextSet.has(chunk.key) && count < maxPins) {
                chunk.pins = 1;
                count++;
            } else {
                chunk.pins = 0;
            }
        }
        return count;
    }

    clearWorld(worldId) {
        for (const [key, chunk] of this.chunks) {
            if (chunk.worldId === worldId && !chunk.dirty) {
                this.chunks.delete(key);
            }
        }
    }

    evictOverflow() {
        while (this.chunks.size > this.maxChunks) {
            const [key, entry] = this.chunks.entries().next().value;
            if (entry.dirty || entry.pins > 0) {
                // A dirty or in-use chunk cannot be discarded. Rotate it to
                // the back and stop if every resident chunk is protected.
                this.chunks.delete(key);
                this.chunks.set(key, entry);
                if ([...this.chunks.values()].every((item) => item.dirty || item.pins > 0)) break;
                continue;
            }
            this.chunks.delete(key);
            this.metrics.evictions++;
        }
    }

    snapshot() {
        return {
            cachedChunkCount: this.chunks.size,
            cachedObjectCount: [...this.chunks.values()].reduce((sum, chunk) => sum + (chunk.objects?.size || 0), 0),
            ...this.metrics,
        };
    }
}

module.exports = { SpatialChunkCache, DEFAULT_CHUNK_CELLS, DEFAULT_MAX_CHUNKS, chunkCoordinate, chunkKey };

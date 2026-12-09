const PACK_BIAS = 65536;
const PACK_STRIDE = 131072; // 2^17; max packed = 131072^3 = 2^51 < MAX_SAFE_INTEGER (2^53)

export function cellKeyForCoords(cx, cy, cz) {
    const bx = cx + PACK_BIAS;
    const by = cy + PACK_BIAS;
    const bz = cz + PACK_BIAS;
    if (
        bx >= 0 && bx < PACK_STRIDE &&
        by >= 0 && by < PACK_STRIDE &&
        bz >= 0 && bz < PACK_STRIDE
    ) {
        return (bx * PACK_STRIDE + by) * PACK_STRIDE + bz;
    }
    return `${cx},${cy},${cz}`;
}

export class ClientSpatialIndex {
    /**
     * Uniform 3D spatial hash storing arbitrary-sized axis-aligned object bounds.
     * Supports negative coordinates, multi-cell spans, dynamic updates, and
     * allocation-free deduplicated range queries via monotonic query stamps.
     */
    constructor({ cellSize = 4 } = {}) {
        if (!Number.isFinite(cellSize) || cellSize <= 0) {
            throw new TypeError('cellSize must be a positive finite number');
        }
        this.cellSize = cellSize;
        this.invCellSize = 1 / cellSize;
        this.buckets = new Map();
        this.entries = new Map();
        this.queryStamp = 1;
    }

    get size() {
        return this.entries.size;
    }

    get bucketCount() {
        return this.buckets.size;
    }

    _cellBoundsForAabb(bounds) {
        const inv = this.invCellSize;
        return {
            minCx: Math.floor(bounds.minX * inv),
            maxCx: Math.floor(bounds.maxX * inv),
            minCy: Math.floor(bounds.minY * inv),
            maxCy: Math.floor(bounds.maxY * inv),
            minCz: Math.floor(bounds.minZ * inv),
            maxCz: Math.floor(bounds.maxZ * inv),
        };
    }

    _removeFromBuckets(entry) {
        const keys = entry.cellKeys;
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            const bucket = this.buckets.get(key);
            if (!bucket) continue;
            const idx = bucket.indexOf(entry);
            if (idx !== -1) {
                const last = bucket.length - 1;
                if (idx !== last) bucket[idx] = bucket[last];
                bucket.pop();
                if (bucket.length === 0) {
                    this.buckets.delete(key);
                }
            }
        }
        keys.length = 0;
    }

    _addToBuckets(entry, cellSpan) {
        const keys = entry.cellKeys;
        for (let cx = cellSpan.minCx; cx <= cellSpan.maxCx; cx++) {
            for (let cy = cellSpan.minCy; cy <= cellSpan.maxCy; cy++) {
                for (let cz = cellSpan.minCz; cz <= cellSpan.maxCz; cz++) {
                    const key = cellKeyForCoords(cx, cy, cz);
                    keys.push(key);
                    let bucket = this.buckets.get(key);
                    if (!bucket) {
                        bucket = [];
                        this.buckets.set(key, bucket);
                    }
                    bucket.push(entry);
                }
            }
        }
        entry.minCx = cellSpan.minCx;
        entry.maxCx = cellSpan.maxCx;
        entry.minCy = cellSpan.minCy;
        entry.maxCy = cellSpan.maxCy;
        entry.minCz = cellSpan.minCz;
        entry.maxCz = cellSpan.maxCz;
    }

    upsert(id, bounds, payload) {
        if (id == null || !bounds) return null;
        const { minX, maxX, minY, maxY, minZ, maxZ } = bounds;
        if (
            !Number.isFinite(minX) || !Number.isFinite(maxX) ||
            !Number.isFinite(minY) || !Number.isFinite(maxY) ||
            !Number.isFinite(minZ) || !Number.isFinite(maxZ) ||
            maxX < minX || maxY < minY || maxZ < minZ
        ) {
            return null;
        }
        const cellSpan = this._cellBoundsForAabb(bounds);
        let entry = this.entries.get(id);
        if (entry) {
            entry.minX = minX;
            entry.maxX = maxX;
            entry.minY = minY;
            entry.maxY = maxY;
            entry.minZ = minZ;
            entry.maxZ = maxZ;
            if (payload !== undefined) entry.payload = payload;
            const sameSpan =
                entry.minCx === cellSpan.minCx && entry.maxCx === cellSpan.maxCx &&
                entry.minCy === cellSpan.minCy && entry.maxCy === cellSpan.maxCy &&
                entry.minCz === cellSpan.minCz && entry.maxCz === cellSpan.maxCz;
            if (!sameSpan) {
                this._removeFromBuckets(entry);
                this._addToBuckets(entry, cellSpan);
            }
            return entry;
        }

        entry = {
            id,
            minX, maxX, minY, maxY, minZ, maxZ,
            minCx: 0, maxCx: -1,
            minCy: 0, maxCy: -1,
            minCz: 0, maxCz: -1,
            cellKeys: [],
            payload,
            queryStamp: 0,
        };
        this.entries.set(id, entry);
        this._addToBuckets(entry, cellSpan);
        return entry;
    }

    get(id) {
        return this.entries.get(id) || null;
    }

    remove(id) {
        const entry = this.entries.get(id);
        if (!entry) return false;
        this._removeFromBuckets(entry);
        this.entries.delete(id);
        return true;
    }

    clear() {
        this.buckets.clear();
        this.entries.clear();
        this.queryStamp = 1;
    }

    _nextQueryStamp() {
        this.queryStamp = (this.queryStamp + 1) | 0;
        if (this.queryStamp === 0) {
            for (const entry of this.entries.values()) {
                entry.queryStamp = 0;
            }
            this.queryStamp = 1;
        }
        return this.queryStamp;
    }

    queryBounds(bounds, outEntries = [], stats = null) {
        outEntries.length = 0;
        if (!bounds || this.entries.size === 0) {
            if (stats) {
                stats.bucketsVisited = 0;
                stats.entriesTested = 0;
            }
            return outEntries;
        }

        const inv = this.invCellSize;
        const minCx = Math.floor(bounds.minX * inv);
        const maxCx = Math.floor(bounds.maxX * inv);
        const minCy = Math.floor(bounds.minY * inv);
        const maxCy = Math.floor(bounds.maxY * inv);
        const minCz = Math.floor(bounds.minZ * inv);
        const maxCz = Math.floor(bounds.maxZ * inv);

        const qMinX = bounds.minX;
        const qMaxX = bounds.maxX;
        const qMinY = bounds.minY;
        const qMaxY = bounds.maxY;
        const qMinZ = bounds.minZ;
        const qMaxZ = bounds.maxZ;

        const stamp = this._nextQueryStamp();
        let bucketsVisited = 0;
        let entriesTested = 0;

        for (let cx = minCx; cx <= maxCx; cx++) {
            for (let cy = minCy; cy <= maxCy; cy++) {
                for (let cz = minCz; cz <= maxCz; cz++) {
                    const bucket = this.buckets.get(cellKeyForCoords(cx, cy, cz));
                    if (!bucket) continue;
                    bucketsVisited++;
                    for (let i = 0; i < bucket.length; i++) {
                        const entry = bucket[i];
                        if (entry.queryStamp === stamp) continue;
                        entry.queryStamp = stamp;
                        entriesTested++;
                        if (
                            qMaxX >= entry.minX && qMinX <= entry.maxX &&
                            qMaxY >= entry.minY && qMinY <= entry.maxY &&
                            qMaxZ >= entry.minZ && qMinZ <= entry.maxZ
                        ) {
                            outEntries.push(entry);
                        }
                    }
                }
            }
        }

        if (stats) {
            stats.bucketsVisited = bucketsVisited;
            stats.entriesTested = entriesTested;
        }
        return outEntries;
    }
}

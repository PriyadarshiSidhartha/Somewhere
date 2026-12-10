// Persistent world objects with bounded, on-demand spatial chunk residency.
// MongoDB remains authoritative; cached chunks are read-through/write-through.
const crypto = require('crypto');
const prisma = require('./db');
const objectCatalog = require('./objectCatalog');
const { SpatialChunkCache } = require('./spatialChunkCache');

const CELL_SIZE = objectCatalog.GRID_CELL_SIZE;
const CHUNK_CELLS = Number(process.env.WORLD_OBJECT_CHUNK_CELLS) || 32;
const CACHE_CHUNKS = Number(process.env.WORLD_OBJECT_CACHE_CHUNKS) || 256;
const MAX_QUERY_CHUNKS = Number(process.env.WORLD_OBJECT_MAX_QUERY_CHUNKS) || 768;
const COLLISION_DISCOVERY_PADDING_CELLS = Number(process.env.WORLD_COLLISION_DISCOVERY_PADDING_CELLS) || 8;
const COLLISION_SUBCELL_SIZE = 4; // 4-unit spatial sub-buckets inside each 16x16x16m chunk
const CELL_CACHE = new SpatialChunkCache({ chunkCells: CHUNK_CELLS, maxChunks: CACHE_CHUNKS });
const ANCHOR_TYPE = 'world_anchor';
const ANCHOR_GRID_Y = 0;
const anchorVisual = objectCatalog.getObject(ANCHOR_TYPE).visual;
const ANCHOR_TOP_Y = anchorVisual.center[1] + anchorVisual.size[1] / 2;
const pendingCells = new Set();
const chunkLoads = new Map();
const visualStreamLoads = new Map();
const chunkLoadFailures = new Map();
const doorStates = new Map();
const doorTransitions = new Map();
const doorOperationQueues = new Map();
const activeDoorTransitionWorlds = new Map(); // worldId -> latest transition end timestamp
const DOOR_SWING_MS = 417;
const worldMutationVersions = new Map();
const recentTemporaryBarriers = new Map();
const BARRIER_METRIC_TTL_MS = 1000;
const EMPTY_COLLIDER_LIST = Object.freeze([]);
const EMPTY_SUBCELL_MAP = new Map();
const collisionSourceByWorldId = new Map();
const streamingMetrics = {
    dbQueryCount: 0,
    dbQueryTotalMs: 0,
    dbQueryLastMs: 0,
    persistenceCount: 0,
    persistenceTotalMs: 0,
    persistenceLastMs: 0,
    collisionCacheHits: 0,
    collisionCacheMisses: 0,
};
let _externalMetrics = null;
function setMetricsCollector(collector) {
    _externalMetrics = collector || null;
}

const recordDbQuery = (startedAt, category = 'chunkLoad') => {
    const elapsed = Math.max(0, performance.now() - startedAt);
    streamingMetrics.dbQueryCount++;
    streamingMetrics.dbQueryTotalMs += elapsed;
    streamingMetrics.dbQueryLastMs = elapsed;
    _externalMetrics?.recordDbOp(category, elapsed);
};
const recordPersistence = (startedAt, category = 'persistence') => {
    const elapsed = Math.max(0, performance.now() - startedAt);
    streamingMetrics.persistenceCount++;
    streamingMetrics.persistenceTotalMs += elapsed;
    streamingMetrics.persistenceLastMs = elapsed;
    _externalMetrics?.recordDbOp(category, elapsed);
};
const doorStateKey = (worldId, id) => `${worldId}:${id}`;
const cellKey = (x, y, z) => `${x},${y},${z}`;
function bumpWorldVersion(worldId) {
    worldMutationVersions.set(worldId, (worldMutationVersions.get(worldId) || 0) + 1);
    const cache = CELL_CACHE.chunks;
    for (const chunk of cache.values()) {
        if (chunk.worldId === worldId && chunk.collisionIndex && chunk.collisionIndex.version !== worldMutationVersions.get(worldId)) {
            // Selective per-chunk invalidation handles targeted edits cleanly;
            // no extra global work required here unless a chunk was mutated.
            break;
        }
    }
}

function getWorldVersion(worldId) {
    return worldMutationVersions.get(worldId) || 0;
}

function isValidGridPosition(x, y, z) {
    return Number.isSafeInteger(x) && Number.isSafeInteger(y) && Number.isSafeInteger(z);
}

function objectRecord(row) {
    if (!row) return null;
    const definition = objectCatalog.getObject(row.type);
    return {
        id: row.id, worldId: row.worldId, type: row.type,
        gridX: row.gridX, gridY: row.gridY, gridZ: row.gridZ,
        rotation: objectCatalog.normalizeRotation(row.rotation ?? 0) ?? 0,
        ...(definition?.interaction?.behavior === 'door'
            ? { doorOpen: Boolean(row.doorOpen ?? doorStates.get(doorStateKey(row.worldId, row.id))) }
            : {}),
    };
}

function cellChunksForBounds(worldId, bounds, padding = 0) {
    const min = [bounds.minX, bounds.minY, bounds.minZ].map((v) => Math.floor(v / CELL_SIZE) - padding);
    const max = [bounds.maxX, bounds.maxY, bounds.maxZ].map((v) => Math.floor(v / CELL_SIZE) + padding);
    const chunkMin = min.map((v) => Math.floor(v / CHUNK_CELLS));
    const chunkMax = max.map((v) => Math.floor(v / CHUNK_CELLS));
    const chunkCount = chunkMax.reduce((count, value, axis) => count * (value - chunkMin[axis] + 1), 1);
    if (chunkCount > MAX_QUERY_CHUNKS) throw new RangeError(`Spatial query spans ${chunkCount} chunks; maximum is ${MAX_QUERY_CHUNKS}.`);
    const coordinates = [];
    for (let x = chunkMin[0]; x <= chunkMax[0]; x++)
        for (let y = chunkMin[1]; y <= chunkMax[1]; y++)
            for (let z = chunkMin[2]; z <= chunkMax[2]; z++) coordinates.push([worldId, x, y, z]);
    return coordinates;
}

function chunkCellBounds(x, y, z) {
    const minX = x * CHUNK_CELLS, minY = y * CHUNK_CELLS, minZ = z * CHUNK_CELLS;
    return { minX, maxX: minX + CHUNK_CELLS - 1, minY, maxY: minY + CHUNK_CELLS - 1, minZ, maxZ: minZ + CHUNK_CELLS - 1 };
}

async function loadChunk(worldId, x, y, z) {
    const cached = CELL_CACHE.get(worldId, x, y, z);
    if (cached) return cached;
    const key = `${worldId}:${x},${y},${z}`;
    const failure = chunkLoadFailures.get(key);
    if (failure && failure.retryAt > Date.now()) {
        throw new Error(`World chunk ${key} is temporarily unavailable; retry in ${failure.retryAt - Date.now()} ms.`);
    }
    if (chunkLoads.has(key)) return chunkLoads.get(key);
    const load = (async () => {
        const started = performance.now();
        const b = chunkCellBounds(x, y, z);
        // Retry if a write commits during the read, so an older in-flight
        // snapshot cannot replace a newer cache update.
        for (;;) {
            const version = worldMutationVersions.get(worldId) || 0;
            // Compound WorldObjectCell index bounds the query to this chunk.
            // Spanning objects are discoverable in each occupied chunk.
            const queryStarted = performance.now();
            const cells = await prisma.worldObjectCell.findMany({
                where: { worldId, x: { gte: b.minX, lte: b.maxX }, y: { gte: b.minY, lte: b.maxY }, z: { gte: b.minZ, lte: b.maxZ } },
                select: { x: true, y: true, z: true, objectId: true },
            });
            const ids = [...new Set(cells.map((cell) => cell.objectId))];
            const rows = ids.length ? await prisma.worldObject.findMany({ where: { worldId, id: { in: ids } } }) : [];
            recordDbQuery(queryStarted, 'visualStream');
            if (version !== (worldMutationVersions.get(worldId) || 0)) continue;
            // Clean stale catalog entries and orphaned occupancy rows lazily,
            // within the chunk being requested. Startup never scans a world.
            const rowsById = new Map(rows.map((row) => [row.id, row]));
            const invalidIds = rows.filter((row) => !objectCatalog.getObject(row.type) ||
                !isValidGridPosition(row.gridX, row.gridY, row.gridZ)).map((row) => row.id);
            const orphanIds = ids.filter((id) => !rowsById.has(id));
            if (invalidIds.length || orphanIds.length) {
                await prisma.$transaction(async (tx) => {
                    const discardIds = [...invalidIds, ...orphanIds];
                    if (discardIds.length) await tx.worldObjectCell.deleteMany({ where: { worldId, objectId: { in: discardIds } } });
                    if (invalidIds.length) await tx.worldObject.deleteMany({ where: { worldId, id: { in: invalidIds } } });
                });
                bumpWorldVersion(worldId);
                continue;
            }
            const objects = new Map(rows.map((row) => [row.id, objectRecord(row)]));
            const occupied = new Map(cells.map((cell) => [cellKey(cell.x, cell.y, cell.z), cell.objectId]));
            const chunk = CELL_CACHE.set(worldId, x, y, z, { objects, occupied, cellCount: cells.length });
            CELL_CACHE.metrics.loads++;
            CELL_CACHE.metrics.loadMs += performance.now() - started;
            chunkLoadFailures.delete(key);
            recentTemporaryBarriers.delete(key);
            return chunk;
        }
    })().catch((error) => {
        const previous = chunkLoadFailures.get(key);
        const retryDelay = Math.min(5000, previous ? previous.retryDelay * 2 : 250);
        chunkLoadFailures.set(key, { retryDelay, retryAt: Date.now() + retryDelay });
        throw error;
    }).finally(() => chunkLoads.delete(key));
    chunkLoads.set(key, load);
    return load;
}

async function ensureChunksForBounds(worldId, bounds, padding = 0) {
    const coords = cellChunksForBounds(worldId, bounds, padding);
    if (coords.length > MAX_QUERY_CHUNKS) throw new RangeError(`Spatial query spans ${coords.length} chunks; maximum is ${MAX_QUERY_CHUNKS}.`);
    const failures = [];
    for (let start = 0; start < coords.length; start += 8) {
        const results = await Promise.allSettled(coords.slice(start, start + 8).map(([id, x, y, z]) => loadChunk(id, x, y, z)));
        for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
    }
    if (failures.length) throw new AggregateError(failures, `Could not load ${failures.length} of ${coords.length} world chunks.`);
    return coords;
}

// World initialization is intentionally metadata-only. No world-object scan.
async function initializeWorld(worldId) {
    if (!worldId) throw new Error('A world ID is required.');
    return { worldId: String(worldId), initialized: true, objectDataLoaded: false };
}

function newObjectIdHex() {
    return crypto.randomBytes(12).toString('hex');
}

function getAbsoluteRotatedCells(type, gridX, gridY, gridZ, rotation = 0) {
    const definition = objectCatalog.getObject(type);
    if (!definition) return null;
    return objectCatalog.getRotatedOccupiedCells(definition, rotation)
        .map(([x, y, z]) => [gridX + x, gridY + y, gridZ + z]);
}

async function ensureWorldAnchor(worldRecord) {
    const id = String(worldRecord?.id || '');
    if (!id) throw new Error('A world record is required to create its anchor.');
    const gridX = Math.round((worldRecord.centerX || 0) / CELL_SIZE);
    const gridZ = Math.round((worldRecord.centerZ || 0) / CELL_SIZE);
    const existing = await prisma.worldObject.findFirst({ where: { worldId: id, type: ANCHOR_TYPE } });
    if (existing) {
        if (existing.gridX !== gridX || existing.gridY !== ANCHOR_GRID_Y || existing.gridZ !== gridZ) {
            const oldCells = getAbsoluteRotatedCells(ANCHOR_TYPE, existing.gridX, existing.gridY, existing.gridZ, existing.rotation ?? 0);
            const cells = getAbsoluteRotatedCells(ANCHOR_TYPE, gridX, ANCHOR_GRID_Y, gridZ, 0);
            const conflict = await findOccupiedCells(id, cells, existing.id);
            if (conflict.length) throw new Error(`The new anchor position overlaps an object in world ${id}.`);
            await prisma.$transaction(async (tx) => {
                await tx.worldObjectCell.deleteMany({ where: { worldId: id, objectId: existing.id } });
                await tx.worldObject.update({ where: { id: existing.id }, data: { gridX, gridY: ANCHOR_GRID_Y, gridZ } });
                await tx.worldObjectCell.createMany({ data: cells.map(([x, y, z]) => ({ worldId: id, objectId: existing.id, x, y, z })) });
            });
            bumpWorldVersion(id);
            updateCachedCells(id, oldCells, null, existing);
            updateCachedCells(id, cells, existing.id, objectRecord({ ...existing, gridX, gridY: ANCHOR_GRID_Y, gridZ }));
        }
        return objectRecord({ ...existing, gridX, gridY: ANCHOR_GRID_Y, gridZ });
    }
    const anchor = await placeObject(id, ANCHOR_TYPE, gridX, ANCHOR_GRID_Y, gridZ);
    if (!anchor) throw new Error(`Couldn't place the permanent anchor for world ${id}.`);
    return anchor;
}

async function findOccupiedCells(worldId, cells, ignoreObjectId = null) {
    if (!cells.length) return [];
    // Query in bounded batches so bulk commands never build oversized OR arrays,
    // while the unique [worldId, x, y, z] index enforces exact arbitration.
    const rows = [];
    const CHUNK_SIZE = 200;
    for (let start = 0; start < cells.length; start += CHUNK_SIZE) {
        const slice = cells.slice(start, start + CHUNK_SIZE);
        const where = { worldId, ...(ignoreObjectId ? { objectId: { not: ignoreObjectId } } : {}), OR: slice.map(([x, y, z]) => ({ x, y, z })) };
        const found = await prisma.worldObjectCell.findMany({
            where,
            select: { x: true, y: true, z: true, objectId: true },
        });
        rows.push(...found);
    }
    if (!rows.length) return rows;

    // The catalog can change while a dimension is dormant. Clean only stale
    // records touching this placement's cells, so removed assets never block
    // placement without requiring a full-world catalog sweep.
    const ids = [...new Set(rows.map((row) => row.objectId))];
    const objects = await prisma.worldObject.findMany({ where: { worldId, id: { in: ids } } });
    const objectById = new Map(objects.filter((row) => objectCatalog.getObject(row.type) &&
        isValidGridPosition(row.gridX, row.gridY, row.gridZ)).map((row) => [row.id, row]));
    const staleIds = ids.filter((id) => !objectById.has(id));
    if (staleIds.length) {
        await prisma.$transaction(async (tx) => {
            await tx.worldObjectCell.deleteMany({ where: { worldId, objectId: { in: staleIds } } });
            await tx.worldObject.deleteMany({ where: { worldId, id: { in: staleIds } } });
        });
        for (const staleId of staleIds) clearObjectFromCachedChunks(worldId, staleId);
        bumpWorldVersion(worldId);
    }
    return rows
        .filter((row) => objectById.has(row.objectId))
        .map((row) => ({ ...row, object: objectRecord(objectById.get(row.objectId)) }));
}

function updateCachedCells(worldId, cells, objectId, object = null) {
    for (const [x, y, z] of cells) {
        const [cx, cy, cz] = CELL_CACHE.coordinatesForCell(x, y, z);
        const chunk = CELL_CACHE.get(worldId, cx, cy, cz);
        if (!chunk) continue;
        const key = cellKey(x, y, z);
        if (objectId) chunk.occupied.set(key, objectId); else chunk.occupied.delete(key);
        if (object) chunk.objects.set(object.id, object);
        if (!objectId && chunk.objects.has(object?.id)) chunk.objects.delete(object.id);
        chunk.collisionIndex = null;
    }
}

function clearObjectFromCachedChunks(worldId, objectId, knownCells = null) {
    if (!worldId || !objectId) return;
    if (Array.isArray(knownCells) && knownCells.length) {
        updateCachedCells(worldId, knownCells, null, { id: objectId });
    }
    for (const chunk of CELL_CACHE.chunks.values()) {
        if (chunk.worldId !== worldId) continue;
        let modified = chunk.objects.delete(objectId);
        for (const [key, occId] of chunk.occupied) {
            if (occId === objectId) {
                chunk.occupied.delete(key);
                modified = true;
            }
        }
        if (modified) chunk.collisionIndex = null;
    }
}

async function getObjectsInBounds(worldId, bounds, padding = 0) {
    const unique = new Map();
    const coords = cellChunksForBounds(worldId, bounds, padding);
    if (coords.length > MAX_QUERY_CHUNKS) throw new RangeError(`Spatial query spans ${coords.length} chunks; maximum is ${MAX_QUERY_CHUNKS}.`);
    for (let start = 0; start < coords.length; start += 8) {
        const batch = await Promise.all(coords.slice(start, start + 8).map(([id, x, y, z]) => loadChunk(id, x, y, z)));
        for (const chunk of batch) for (const [id, object] of chunk.objects) unique.set(id, object);
    }
    return [...unique.values()];
}

// Visual-only streaming read: reuses already-warmed chunks in CELL_CACHE, and on
// a cold far region runs a bounded indexed DB range query with version-retry
// consistency so concurrent placements/removals cannot split cell and object reads.
async function getVisualObjectsInBounds(worldId, bounds, padding = 0) {
    const coords = cellChunksForBounds(worldId, bounds, padding);
    if (coords.length > MAX_QUERY_CHUNKS) throw new RangeError(`Spatial query spans ${coords.length} chunks; maximum is ${MAX_QUERY_CHUNKS}.`);
    const allCached = coords.every(([id, cx, cy, cz]) => CELL_CACHE.chunks.has(`${id}:${cx},${cy},${cz}`));
    if (allCached) {
        const unique = new Map();
        for (const [id, cx, cy, cz] of coords) {
            const chunk = CELL_CACHE.get(id, cx, cy, cz);
            if (chunk) for (const [objId, object] of chunk.objects) unique.set(objId, object);
        }
        return [...unique.values()];
    }
    const minX = Math.floor(bounds.minX / CELL_SIZE) - padding;
    const maxX = Math.floor(bounds.maxX / CELL_SIZE) + padding;
    const minY = Math.floor(bounds.minY / CELL_SIZE) - padding;
    const maxY = Math.floor(bounds.maxY / CELL_SIZE) + padding;
    const minZ = Math.floor(bounds.minZ / CELL_SIZE) - padding;
    const maxZ = Math.floor(bounds.maxZ / CELL_SIZE) + padding;
    const dedupeKey = `${worldId}:${minX},${maxX},${minY},${maxY},${minZ},${maxZ}:v${worldMutationVersions.get(worldId) || 0}`;
    if (visualStreamLoads.has(dedupeKey)) {
        return visualStreamLoads.get(dedupeKey);
    }
    const promise = (async () => {
        for (;;) {
            const version = worldMutationVersions.get(worldId) || 0;
            const queryStarted = performance.now();
            const cells = await prisma.worldObjectCell.findMany({
                where: {
                    worldId,
                    x: { gte: minX, lte: maxX },
                    y: { gte: minY, lte: maxY },
                    z: { gte: minZ, lte: maxZ },
                },
                select: { objectId: true },
            });
            const ids = [...new Set(cells.map((cell) => cell.objectId))];
            const rows = ids.length ? await prisma.worldObject.findMany({ where: { worldId, id: { in: ids } } }) : [];
            recordDbQuery(queryStarted, 'visualStream');
            if (version !== (worldMutationVersions.get(worldId) || 0)) continue;
            return rows
                .filter((row) => objectCatalog.getObject(row.type) && isValidGridPosition(row.gridX, row.gridY, row.gridZ))
                .map((row) => objectRecord(row));
        }
    })().finally(() => visualStreamLoads.delete(dedupeKey));
    visualStreamLoads.set(dedupeKey, promise);
    return promise;
}

async function getAllObjects(worldId, center = { x: 0, y: 0, z: 0 }, radius = 50) {
    // Backwards-compatible name with bounded semantics: callers receive only
    // the spawn/center region; streaming requests use getObjectsInBounds.
    const r = radius;
    return getObjectsInBounds(worldId, { minX: center.x - r, maxX: center.x + r,
        minY: center.y - Math.min(r, 30), maxY: center.y + Math.min(r, 30),
        minZ: center.z - r, maxZ: center.z + r });
}

async function getObjectAtCell(worldId, x, y, z) {
    const [cx, cy, cz] = CELL_CACHE.coordinatesForCell(x, y, z);
    const chunk = await loadChunk(worldId, cx, cy, cz);
    const id = chunk.occupied.get(cellKey(x, y, z));
    if (id) return chunk.objects.get(id) || objectRecord(await prisma.worldObject.findUnique({ where: { id } }));
    const row = await prisma.worldObjectCell.findUnique({ where: { worldId_x_y_z: { worldId, x, y, z } } });
    if (!row) return null;
    const object = objectRecord(await prisma.worldObject.findUnique({ where: { id: row.objectId } }));
    if (object) { chunk.occupied.set(cellKey(x, y, z), object.id); chunk.objects.set(object.id, object); }
    return object;
}

async function getObject(worldId, objectId) {
    return objectRecord(await prisma.worldObject.findFirst({ where: { id: objectId, worldId } }));
}

function preparePlacementCandidate(worldId, type, gridX, gridY, gridZ, rotation = 0) {
    const definition = objectCatalog.getObject(type);
    const normRot = objectCatalog.normalizeRotation(rotation);
    if (!definition || normRot === null || !isValidGridPosition(gridX, gridY, gridZ)) {
        return { valid: false, reason: 'Invalid object placement.' };
    }
    const cells = getAbsoluteRotatedCells(type, gridX, gridY, gridZ, normRot);
    if (!cells || cells.some(([x, y, z]) => !isValidGridPosition(x, y, z))) {
        return { valid: false, reason: 'Placement coordinates must be whole grid positions.' };
    }
    return { valid: true, definition, rotation: normRot, cells };
}

async function placeObjectDetailed(worldId, type, gridX, gridY, gridZ, rotation = 0) {
    const prep = preparePlacementCandidate(worldId, type, gridX, gridY, gridZ, rotation);
    if (!prep.valid) return { placed: null, reason: prep.reason, conflict: null };
    const { cells } = prep;
    rotation = prep.rotation;
    const reservations = cells.map(([x, y, z]) => `${worldId}:${x},${y},${z}`);
    if (reservations.some((key) => pendingCells.has(key))) {
        return { placed: null, reason: 'That spot is currently being updated.', conflict: { reason: 'pending' } };
    }
    reservations.forEach((key) => pendingCells.add(key));
    try {
        const persistStarted = performance.now();
        const occupied = await findOccupiedCells(worldId, cells);
        if (occupied.length) {
            const first = occupied[0];
            return {
                placed: null,
                reason: 'That object overlaps something else.',
                conflict: {
                    cell: [first.x, first.y, first.z],
                    blockingObjectId: first.objectId,
                    blockingObject: first.object || null,
                },
            };
        }
        const row = await prisma.$transaction(async (tx) => {
            const created = await tx.worldObject.create({ data: { worldId, type, gridX, gridY, gridZ, rotation, doorOpen: false } });
            await tx.worldObjectCell.createMany({ data: cells.map(([x, y, z]) => ({ worldId, objectId: created.id, x, y, z })) });
            return created;
        });
        recordPersistence(persistStarted, 'place');
        bumpWorldVersion(worldId);
        const object = objectRecord(row);
        updateCachedCells(worldId, cells, object.id, object);
        return { placed: object, reason: null, conflict: null };
    } catch (error) {
        if (error.code === 'P2002' || error.code === '11000') {
            return { placed: null, reason: 'That object overlaps something else.', conflict: { reason: 'unique_constraint' } };
        }
        throw error;
    } finally { reservations.forEach((key) => pendingCells.delete(key)); }
}

async function placeObject(worldId, type, gridX, gridY, gridZ, rotation = 0) {
    const result = await placeObjectDetailed(worldId, type, gridX, gridY, gridZ, rotation);
    return result.placed;
}

/**
 * Authoritative batched object placement with shared validation, per-cell
 * concurrency reservation, chunked transactions, and clean partial-failure isolation.
 */
async function placeObjectsBatch(worldId, items = [], {
    atomic = false,
    chunkSize = 50,
    validateItem = null,
    shouldAbort = null,
} = {}) {
    const placed = [];
    const rejected = [];
    if (!worldId || !Array.isArray(items) || items.length === 0) {
        return { placed, rejected, aborted: false };
    }

    const reservedInBatch = new Set();
    const candidates = [];
    const globalReservations = [];

    for (let index = 0; index < items.length; index++) {
        const item = items[index] || {};
        const prep = preparePlacementCandidate(worldId, item.type, item.x, item.y, item.z, item.rotation ?? 0);
        if (!prep.valid) {
            rejected.push({ index, requestId: item.requestId ?? null, item, reason: prep.reason });
            continue;
        }
        if (typeof validateItem === 'function') {
            const customReason = validateItem(item, prep);
            if (customReason) {
                rejected.push({ index, requestId: item.requestId ?? null, item, reason: customReason });
                continue;
            }
        }
        const cellKeys = prep.cells.map(([x, y, z]) => `${worldId}:${x},${y},${z}`);
        if (cellKeys.some((k) => pendingCells.has(k) || reservedInBatch.has(k))) {
            rejected.push({
                index,
                requestId: item.requestId ?? null,
                item,
                reason: 'That spot overlaps another pending placement.',
            });
            continue;
        }
        cellKeys.forEach((k) => reservedInBatch.add(k));
        candidates.push({ index, item, prep, cellKeys });
    }

    if (atomic && rejected.length > 0) {
        return { placed: [], rejected, aborted: true };
    }

    for (const c of candidates) {
        for (const k of c.cellKeys) {
            pendingCells.add(k);
            globalReservations.push(k);
        }
    }

    try {
        if (typeof shouldAbort === 'function' && shouldAbort()) {
            for (const c of candidates) {
                rejected.push({ index: c.index, requestId: c.item.requestId ?? null, item: c.item, reason: 'Operation cancelled.' });
            }
            return { placed, rejected, aborted: true };
        }

        const allCells = candidates.flatMap((c) => c.prep.cells);
        const occupiedRows = await findOccupiedCells(worldId, allCells);
        const occupiedByCellKey = new Map(occupiedRows.map((row) => [cellKey(row.x, row.y, row.z), row]));

        const readyToPersist = [];
        for (const c of candidates) {
            let hit = null;
            for (const [x, y, z] of c.prep.cells) {
                const found = occupiedByCellKey.get(cellKey(x, y, z));
                if (found) {
                    hit = found;
                    break;
                }
            }
            if (hit) {
                rejected.push({
                    index: c.index,
                    requestId: c.item.requestId ?? null,
                    item: c.item,
                    reason: 'That object overlaps something else.',
                    conflict: {
                        cell: [hit.x, hit.y, hit.z],
                        blockingObjectId: hit.objectId,
                        blockingObject: hit.object || null,
                    },
                });
            } else {
                readyToPersist.push(c);
            }
        }

        if (atomic && rejected.length > 0) {
            return { placed: [], rejected, aborted: true };
        }

        const effectiveChunkSize = Math.max(1, Math.min(100, chunkSize));
        let aborted = false;
        for (let start = 0; start < readyToPersist.length; start += effectiveChunkSize) {
            if (typeof shouldAbort === 'function' && shouldAbort()) {
                aborted = true;
                for (let j = start; j < readyToPersist.length; j++) {
                    const c = readyToPersist[j];
                    rejected.push({ index: c.index, requestId: c.item.requestId ?? null, item: c.item, reason: 'Operation cancelled.' });
                }
                break;
            }
            const chunk = readyToPersist.slice(start, start + effectiveChunkSize);
            const persistStarted = performance.now();
            try {
                const createdRows = await prisma.$transaction(async (tx) => {
                    if (typeof tx.worldObject?.createMany === 'function') {
                        const objectDocs = chunk.map((c) => ({
                            id: newObjectIdHex(),
                            worldId,
                            type: c.item.type,
                            gridX: c.item.x,
                            gridY: c.item.y,
                            gridZ: c.item.z,
                            rotation: c.prep.rotation,
                            doorOpen: false,
                        }));
                        const cellDocs = [];
                        for (let i = 0; i < chunk.length; i++) {
                            const objectId = objectDocs[i].id;
                            for (const [x, y, z] of chunk[i].prep.cells) {
                                cellDocs.push({ worldId, objectId, x, y, z });
                            }
                        }
                        await tx.worldObject.createMany({ data: objectDocs });
                        if (cellDocs.length) await tx.worldObjectCell.createMany({ data: cellDocs });
                        return objectDocs;
                    }
                    const fallbackRows = [];
                    for (const c of chunk) {
                        const created = await tx.worldObject.create({
                            data: {
                                worldId,
                                type: c.item.type,
                                gridX: c.item.x,
                                gridY: c.item.y,
                                gridZ: c.item.z,
                                rotation: c.prep.rotation,
                                doorOpen: false,
                            },
                        });
                        await tx.worldObjectCell.createMany({
                            data: c.prep.cells.map(([x, y, z]) => ({ worldId, objectId: created.id, x, y, z })),
                        });
                        fallbackRows.push(created);
                    }
                    return fallbackRows;
                });
                recordPersistence(persistStarted, 'placeBatch');
                bumpWorldVersion(worldId);
                for (let i = 0; i < chunk.length; i++) {
                    const object = objectRecord(createdRows[i]);
                    updateCachedCells(worldId, chunk[i].prep.cells, object.id, object);
                    placed.push({ ...object, requestId: chunk[i].item.requestId ?? null, index: chunk[i].index });
                }
                if (start + effectiveChunkSize < readyToPersist.length) {
                    await new Promise((r) => setImmediate(r));
                }
            } catch (error) {
                if (error.code !== 'P2002' && error.code !== '11000') throw error;
                if (atomic) throw error;
                // Sub-transaction rolled back cleanly; fall back per item to isolate concurrent conflicts.
                for (const c of chunk) {
                    if (typeof shouldAbort === 'function' && shouldAbort()) {
                        aborted = true;
                        rejected.push({ index: c.index, requestId: c.item.requestId ?? null, item: c.item, reason: 'Operation cancelled.' });
                        continue;
                    }
                    const single = await prisma.$transaction(async (tx) => {
                        const existing = await tx.worldObjectCell.findMany({
                            where: { worldId, OR: c.prep.cells.map(([x, y, z]) => ({ x, y, z })) },
                            select: { x: true, y: true, z: true, objectId: true },
                        });
                        if (existing.length) return { conflict: existing[0] };
                        const created = await tx.worldObject.create({
                            data: {
                                worldId,
                                type: c.item.type,
                                gridX: c.item.x,
                                gridY: c.item.y,
                                gridZ: c.item.z,
                                rotation: c.prep.rotation,
                                doorOpen: false,
                            },
                        });
                        await tx.worldObjectCell.createMany({
                            data: c.prep.cells.map(([x, y, z]) => ({ worldId, objectId: created.id, x, y, z })),
                        });
                        return { created };
                    }).catch((err) => ((err.code === 'P2002' || err.code === '11000') ? { conflict: { reason: 'unique_constraint' } } : Promise.reject(err)));
                    if (single.created) {
                        bumpWorldVersion(worldId);
                        const object = objectRecord(single.created);
                        updateCachedCells(worldId, c.prep.cells, object.id, object);
                        placed.push({ ...object, requestId: c.item.requestId ?? null, index: c.index });
                    } else {
                        rejected.push({
                            index: c.index,
                            requestId: c.item.requestId ?? null,
                            item: c.item,
                            reason: 'That object overlaps something else.',
                            conflict: single.conflict || null,
                        });
                    }
                }
            }
        }
        return { placed, rejected, aborted };
    } finally {
        for (const k of globalReservations) pendingCells.delete(k);
    }
}

async function removeObject(worldId, objectId) {
    const object = await getObject(worldId, objectId);
    if (!object || object.type === ANCHOR_TYPE) return null;
    const persistStarted = performance.now();
    const cells = getAbsoluteRotatedCells(object.type, object.gridX, object.gridY, object.gridZ, object.rotation) || [];
    await prisma.$transaction(async (tx) => {
        await tx.worldObjectCell.deleteMany({ where: { worldId, objectId } });
        await tx.worldObject.deleteMany({ where: { worldId, id: objectId } });
    });
    recordPersistence(persistStarted, 'remove');
    bumpWorldVersion(worldId);
    doorStates.delete(doorStateKey(worldId, objectId));
    doorTransitions.delete(doorStateKey(worldId, objectId));
    clearObjectFromCachedChunks(worldId, objectId, cells);
    return object;
}

async function removeObjectsBatch(worldId, objectIds = [], { shouldAbort = null, chunkSize = 100 } = {}) {
    const removed = [];
    const skipped = [];
    if (!worldId || !Array.isArray(objectIds) || !objectIds.length) return { removed, skipped };
    const uniqueIds = [...new Set(objectIds.filter((id) => typeof id === 'string' && id.length > 0))];
    if (!uniqueIds.length) return { removed, skipped };

    const rows = await prisma.worldObject.findMany({ where: { worldId, id: { in: uniqueIds } } });
    const rowById = new Map(rows.map((r) => [r.id, objectRecord(r)]));
    const removable = [];
    for (const id of uniqueIds) {
        const obj = rowById.get(id);
        if (!obj || obj.type === ANCHOR_TYPE) {
            skipped.push({ objectId: id, reason: obj ? "The world anchor can't be removed." : 'No object found there.' });
        } else {
            removable.push(obj);
        }
    }

    const effectiveChunk = Math.max(1, Math.min(200, chunkSize));
    for (let start = 0; start < removable.length; start += effectiveChunk) {
        if (typeof shouldAbort === 'function' && shouldAbort()) {
            for (let j = start; j < removable.length; j++) {
                skipped.push({ objectId: removable[j].id, reason: 'Operation cancelled.' });
            }
            break;
        }
        const chunk = removable.slice(start, start + effectiveChunk);
        const ids = chunk.map((o) => o.id);
        const persistStarted = performance.now();
        await prisma.$transaction(async (tx) => {
            await tx.worldObjectCell.deleteMany({ where: { worldId, objectId: { in: ids } } });
            await tx.worldObject.deleteMany({ where: { worldId, id: { in: ids } } });
        });
        recordPersistence(persistStarted, 'removeBatch');
        bumpWorldVersion(worldId);
        for (const obj of chunk) {
            const cells = getAbsoluteRotatedCells(obj.type, obj.gridX, obj.gridY, obj.gridZ, obj.rotation) || [];
            doorStates.delete(doorStateKey(worldId, obj.id));
            doorTransitions.delete(doorStateKey(worldId, obj.id));
            clearObjectFromCachedChunks(worldId, obj.id, cells);
            removed.push(obj);
        }
        if (start + effectiveChunk < removable.length) {
            await new Promise((r) => setImmediate(r));
        }
    }
    return { removed, skipped };
}

function getDoorOpenAmount(worldId, object, now = Date.now()) {
    const key = doorStateKey(worldId, object.id);
    const transition = doorTransitions.get(key);
    if (!transition) return object.doorOpen ? 1 : 0;
    const elapsed = Math.max(0, now - transition.startedAt);
    const target = transition.targetOpen ? 1 : 0;
    if (elapsed >= transition.durationMs) {
        doorTransitions.delete(key);
        return target;
    }
    const startEdge = Math.min(42, transition.durationMs * 0.1);
    const u = Math.max(0, Math.min(1, (elapsed - startEdge) / Math.max(1, transition.durationMs - startEdge)));
    const eased = u * u * (3 - 2 * u);
    return transition.fromAmount + (target - transition.fromAmount) * eased;
}

async function toggleDoor(worldId, objectId) {
    const key = doorStateKey(worldId, objectId);
    const previous = doorOperationQueues.get(key) || Promise.resolve();
    let release;
    const currentOperation = new Promise((resolve) => { release = resolve; });
    doorOperationQueues.set(key, currentOperation);
    await previous;
    try {
        const current = await prisma.worldObject.findFirst({ where: { id: objectId, worldId } });
        if (!current || objectCatalog.getObject(current.type)?.interaction?.behavior !== 'door') return null;
        const now = Date.now();
        const fromAmount = getDoorOpenAmount(worldId, current, now);
        const isOpen = !Boolean(current.doorOpen);
        const persistStarted = performance.now();
        const updated = await prisma.worldObject.update({ where: { id: objectId }, data: { doorOpen: isOpen } });
        recordPersistence(persistStarted, 'doorToggle');
        bumpWorldVersion(worldId);
        doorStates.set(key, isOpen);
        doorTransitions.set(key, {
            targetOpen: isOpen,
            fromAmount,
            startedAt: now,
            durationMs: DOOR_SWING_MS,
        });
        activeDoorTransitionWorlds.set(worldId, Math.max(activeDoorTransitionWorlds.get(worldId) || 0, now + DOOR_SWING_MS));
        for (const chunk of CELL_CACHE.chunks.values()) {
            if (chunk.worldId === worldId && chunk.objects.has(objectId)) {
                chunk.objects.set(objectId, objectRecord(updated));
                chunk.collisionIndex = null;
            }
        }
        return { isOpen, fromAmount, durationMs: DOOR_SWING_MS };
    } finally {
        release();
        if (doorOperationQueues.get(key) === currentOperation) doorOperationQueues.delete(key);
    }
}

function makeCollider(object, part, doorOpenAmount = null) {
    const rotation = objectCatalog.normalizeRotation(object.rotation ?? 0) ?? 0;
    const origin = [object.gridX * CELL_SIZE, object.gridY * CELL_SIZE, object.gridZ * CELL_SIZE];
    if (part.shape === 'hingedBox') {
        const flipped = rotation >= 4;
        const openAmount = doorOpenAmount === null ? (object.doorOpen ? 1 : 0) : doorOpenAmount;
        const yaw = -(rotation % 4) * Math.PI / 2 + part.openAngle * openAmount * (flipped ? -1 : 1);
        const [hx, hy, hz] = objectCatalog.rotateHorizontalOffset(part.hinge, rotation);
        const [ox, oy, oz] = part.centerOffset;
        const mx = flipped ? -ox : ox;
        const x = origin[0] + hx + Math.cos(yaw) * mx + Math.sin(yaw) * oz;
        const y = origin[1] + hy + oy;
        const z = origin[2] + hz - Math.sin(yaw) * mx + Math.cos(yaw) * oz;
        const [sx, sy, sz] = part.halfExtents;
        const ex = Math.abs(Math.cos(yaw)) * sx + Math.abs(Math.sin(yaw)) * sz;
        const ez = Math.abs(Math.sin(yaw)) * sx + Math.abs(Math.cos(yaw)) * sz;
        return {
            shape: 'orientedBox', x, y, z, yaw, halfExtents: part.halfExtents,
            objectType: object.type, objectId: object.id,
            isDoorPanel: true, isDoorOpen: Boolean(object.doorOpen), doorOpenAmount: openAmount,
            minX:x-ex,maxX:x+ex,minY:y-sy,maxY:y+sy,minZ:z-ez,maxZ:z+ez,
        };
    }
    const [cx, cy, cz] = objectCatalog.rotateHorizontalOffset(part.center, rotation);
    const [x,y,z] = [origin[0]+cx,origin[1]+cy,origin[2]+cz];
    if (part.shape === 'box') {
        const [a,b,c] = rotation % 2 ? [part.halfExtents[2],part.halfExtents[1],part.halfExtents[0]] : part.halfExtents;
        return { shape:'box',minX:x-a,maxX:x+a,minY:y-b,maxY:y+b,minZ:z-c,maxZ:z+c };
    }
    if (part.shape === 'sphere') {
        const r=part.radius; return { shape:'sphere',x,y,z,radius:r,minX:x-r,maxX:x+r,minY:y-r,maxY:y+r,minZ:z-r,maxZ:z+r };
    }
    if (part.shape === 'cylinder') {
        const r=part.radius; return { shape:'cylinder',x,z,radius:r,minX:x-r,maxX:x+r,minY:origin[1]+part.minY,maxY:origin[1]+part.maxY,minZ:z-r,maxZ:z+r };
    }
    return null;
}

function subcellKey(sx, sy, sz) {
    return `${sx},${sy},${sz}`;
}

function buildObjectChunkCollisionRecord(object) {
    const def = objectCatalog.getObject(object.type);
    const parts = def?.colliders || [];
    if (!parts.length) return null;

    const isDoor = def?.interaction?.behavior === 'door';
    const staticColliders = [];
    const doorParts = [];
    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    let minZ = Infinity, maxZ = -Infinity;

    for (const part of parts) {
        if (part.shape === 'hingedBox') {
            doorParts.push(part);
            const c0 = makeCollider(object, part, 0);
            const c1 = makeCollider(object, part, 1);
            const cHalf = makeCollider(object, part, 0.5);
            for (const c of [c0, c1, cHalf]) {
                if (!c) continue;
                if (c.minX < minX) minX = c.minX;
                if (c.maxX > maxX) maxX = c.maxX;
                if (c.minY < minY) minY = c.minY;
                if (c.maxY > maxY) maxY = c.maxY;
                if (c.minZ < minZ) minZ = c.minZ;
                if (c.maxZ > maxZ) maxZ = c.maxZ;
            }
        } else {
            const c = makeCollider(object, part, null);
            if (!c) continue;
            staticColliders.push(c);
            if (c.minX < minX) minX = c.minX;
            if (c.maxX > maxX) maxX = c.maxX;
            if (c.minY < minY) minY = c.minY;
            if (c.maxY > maxY) maxY = c.maxY;
            if (c.minZ < minZ) minZ = c.minZ;
            if (c.maxZ > maxZ) maxZ = c.maxZ;
        }
    }
    if (!Number.isFinite(minX)) return null;

    const settledDoorColliders = doorParts.length > 0
        ? doorParts.map((part) => makeCollider(object, part, object.doorOpen ? 1 : 0)).filter(Boolean)
        : EMPTY_COLLIDER_LIST;

    return {
        id: object.id,
        object,
        isDoor,
        minX, maxX, minY, maxY, minZ, maxZ,
        staticColliders,
        doorParts,
        settledDoorColliders,
        settledDoorOpen: Boolean(object.doorOpen),
    };
}

function getChunkCollisionIndex(worldId, chunk) {
    if (chunk.collisionIndex) return chunk.collisionIndex;
    if (!chunk.objects || chunk.objects.size === 0) {
        chunk.collisionIndex = { empty: true, buckets: EMPTY_SUBCELL_MAP, recordCount: 0, version: getWorldVersion(worldId) };
        return chunk.collisionIndex;
    }

    const buckets = new Map();
    let recordCount = 0;
    for (const object of chunk.objects.values()) {
        const rec = buildObjectChunkCollisionRecord(object);
        if (!rec) continue;
        recordCount++;
        const minSx = Math.floor(rec.minX / COLLISION_SUBCELL_SIZE);
        const maxSx = Math.floor(rec.maxX / COLLISION_SUBCELL_SIZE);
        const minSy = Math.floor(rec.minY / COLLISION_SUBCELL_SIZE);
        const maxSy = Math.floor(rec.maxY / COLLISION_SUBCELL_SIZE);
        const minSz = Math.floor(rec.minZ / COLLISION_SUBCELL_SIZE);
        const maxSz = Math.floor(rec.maxZ / COLLISION_SUBCELL_SIZE);
        for (let sx = minSx; sx <= maxSx; sx++) {
            for (let sy = minSy; sy <= maxSy; sy++) {
                for (let sz = minSz; sz <= maxSz; sz++) {
                    const key = subcellKey(sx, sy, sz);
                    let list = buckets.get(key);
                    if (!list) {
                        list = [];
                        buckets.set(key, list);
                    }
                    list.push(rec);
                }
            }
        }
    }

    chunk.collisionIndex = {
        empty: recordCount === 0,
        buckets,
        recordCount,
        version: getWorldVersion(worldId),
    };
    return chunk.collisionIndex;
}

function hasActiveDoorTransitions(worldId, now = Date.now()) {
    const until = activeDoorTransitionWorlds.get(worldId);
    if (!until) return false;
    if (now > until) {
        activeDoorTransitionWorlds.delete(worldId);
        return false;
    }
    return true;
}

function getCollisionSource(worldId) {
    if (collisionSourceByWorldId.has(worldId)) {
        return collisionSourceByWorldId.get(worldId);
    }

    const source = {
        lastQueryHadBarrier: false,
        getWorldVersion() {
            return getWorldVersion(worldId);
        },
        canSleepAt(position, sleepState) {
            if (!sleepState) return false;
            if (sleepState.x !== position.x || sleepState.y !== position.y || sleepState.z !== position.z) return false;
            if (sleepState.worldVersion !== getWorldVersion(worldId)) return false;
            if (sleepState.hadBarrier || source.lastQueryHadBarrier) return false;
            if (hasActiveDoorTransitions(worldId)) return false;
            return true;
        },
        getColliders(bounds, outMeta = null) {
            const colliders = [];
            const seenIds = new Set();
            const now = Date.now();
            let hadBarrier = false;

            const minSx = Math.floor(bounds.minX / COLLISION_SUBCELL_SIZE);
            const maxSx = Math.floor(bounds.maxX / COLLISION_SUBCELL_SIZE);
            const minSy = Math.floor(bounds.minY / COLLISION_SUBCELL_SIZE);
            const maxSy = Math.floor(bounds.maxY / COLLISION_SUBCELL_SIZE);
            const minSz = Math.floor(bounds.minZ / COLLISION_SUBCELL_SIZE);
            const maxSz = Math.floor(bounds.maxZ / COLLISION_SUBCELL_SIZE);

            // Search neighboring chunks within catalog maximum collider overhang.
            for (const [id, x, y, z] of cellChunksForBounds(worldId, bounds, COLLISION_DISCOVERY_PADDING_CELLS)) {
                const key = `${id}:${x},${y},${z}`;
                const chunk = CELL_CACHE.get(id, x, y, z);
                if (!chunk) {
                    streamingMetrics.collisionCacheMisses++;
                    recentTemporaryBarriers.set(key, now);
                    hadBarrier = true;
                    const minX = x * CHUNK_CELLS * CELL_SIZE;
                    const minY = y * CHUNK_CELLS * CELL_SIZE;
                    const minZ = z * CHUNK_CELLS * CELL_SIZE;
                    colliders.push({
                        shape: 'box', streamBarrier: true,
                        minX, maxX: minX + CHUNK_CELLS * CELL_SIZE,
                        minY, maxY: minY + CHUNK_CELLS * CELL_SIZE,
                        minZ, maxZ: minZ + CHUNK_CELLS * CELL_SIZE,
                    });
                    continue;
                }
                streamingMetrics.collisionCacheHits++;
                recentTemporaryBarriers.delete(key);

                const index = getChunkCollisionIndex(worldId, chunk);
                if (index.empty) continue;

                for (let sx = minSx; sx <= maxSx; sx++) {
                    for (let sy = minSy; sy <= maxSy; sy++) {
                        for (let sz = minSz; sz <= maxSz; sz++) {
                            const list = index.buckets.get(subcellKey(sx, sy, sz));
                            if (!list) continue;
                            for (let i = 0; i < list.length; i++) {
                                const rec = list[i];
                                if (seenIds.has(rec.id)) continue;
                                seenIds.add(rec.id);
                                if (bounds.maxX < rec.minX || bounds.minX > rec.maxX ||
                                    bounds.maxY < rec.minY || bounds.minY > rec.maxY ||
                                    bounds.maxZ < rec.minZ || bounds.minZ > rec.maxZ) {
                                    continue;
                                }
                                for (let j = 0; j < rec.staticColliders.length; j++) {
                                    const c = rec.staticColliders[j];
                                    if (bounds.maxX >= c.minX && bounds.minX <= c.maxX &&
                                        bounds.maxY >= c.minY && bounds.minY <= c.maxY &&
                                        bounds.maxZ >= c.minZ && bounds.minZ <= c.maxZ) {
                                        colliders.push(c);
                                    }
                                }
                                if (rec.doorParts.length) {
                                    const doorKey = doorStateKey(worldId, rec.id);
                                    const transition = doorTransitions.get(doorKey);
                                    if (transition) {
                                        const doorOpenAmount = getDoorOpenAmount(worldId, rec.object, now);
                                        for (let j = 0; j < rec.doorParts.length; j++) {
                                            const c = makeCollider(rec.object, rec.doorParts[j], doorOpenAmount);
                                            if (c && bounds.maxX >= c.minX && bounds.minX <= c.maxX &&
                                                bounds.maxY >= c.minY && bounds.minY <= c.maxY &&
                                                bounds.maxZ >= c.minZ && bounds.minZ <= c.maxZ) {
                                                colliders.push(c);
                                            }
                                        }
                                    } else {
                                        const currentOpen = Boolean(rec.object.doorOpen);
                                        if (currentOpen !== rec.settledDoorOpen) {
                                            rec.settledDoorColliders = rec.doorParts
                                                .map((part) => makeCollider(rec.object, part, currentOpen ? 1 : 0))
                                                .filter(Boolean);
                                            rec.settledDoorOpen = currentOpen;
                                        }
                                        for (let j = 0; j < rec.settledDoorColliders.length; j++) {
                                            const c = rec.settledDoorColliders[j];
                                            if (bounds.maxX >= c.minX && bounds.minX <= c.maxX &&
                                                bounds.maxY >= c.minY && bounds.minY <= c.maxY &&
                                                bounds.maxZ >= c.minZ && bounds.minZ <= c.maxZ) {
                                                colliders.push(c);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            source.lastQueryHadBarrier = hadBarrier;
            if (outMeta) outMeta.hadBarrier = hadBarrier;
            _externalMetrics?.recordPhysicsQuery(colliders.length);
            return colliders;
        },
    };
    collisionSourceByWorldId.set(worldId, source);
    return source;
}

function pruneTransientState(activeWorldIds = null, now = Date.now()) {
    for (const [key, seenAt] of recentTemporaryBarriers) {
        if (now - seenAt > BARRIER_METRIC_TTL_MS * 10) recentTemporaryBarriers.delete(key);
    }
    for (const [key, entry] of chunkLoadFailures) {
        if (now > entry.retryAt + 60_000) chunkLoadFailures.delete(key);
    }
    for (const [key, transition] of doorTransitions) {
        if (now > transition.startedAt + transition.durationMs + 5000) {
            doorTransitions.delete(key);
        }
    }
    for (const [worldId, until] of activeDoorTransitionWorlds) {
        if (now > until + 5000) activeDoorTransitionWorlds.delete(worldId);
    }
    if (activeWorldIds) {
        for (const worldId of collisionSourceByWorldId.keys()) {
            if (!activeWorldIds.has(worldId)) collisionSourceByWorldId.delete(worldId);
        }
    }
}

function setActiveChunkPins(pinnedKeys, maxPins) {
    return CELL_CACHE.setPinnedKeys(pinnedKeys, maxPins);
}

function clearWorldTransientState(worldId) {
    if (!worldId) return;
    collisionSourceByWorldId.delete(worldId);
    CELL_CACHE.clearWorld(worldId);
    activeDoorTransitionWorlds.delete(worldId);
    for (const key of doorTransitions.keys()) {
        if (key.startsWith(`${worldId}:`)) doorTransitions.delete(key);
    }
    for (const key of recentTemporaryBarriers.keys()) {
        if (key.startsWith(`${worldId}:`)) recentTemporaryBarriers.delete(key);
    }
}

function getMetrics() {
    const now = Date.now();
    for (const [key, seenAt] of recentTemporaryBarriers) {
        if (now - seenAt > BARRIER_METRIC_TTL_MS) recentTemporaryBarriers.delete(key);
    }
    const cacheSnapshot = CELL_CACHE.snapshot();
    const totalCacheRequests = cacheSnapshot.hits + cacheSnapshot.misses;
    const mem = process.memoryUsage();
    return {
        ...cacheSnapshot,
        chunkCells: CHUNK_CELLS,
        maxChunks: CACHE_CHUNKS,
        maxQueryChunks: MAX_QUERY_CHUNKS,
        collisionPaddingCells: COLLISION_DISCOVERY_PADDING_CELLS,
        hitRate: totalCacheRequests > 0 ? cacheSnapshot.hits / totalCacheRequests : 1,
        avgLoadMs: cacheSnapshot.loads > 0 ? cacheSnapshot.loadMs / cacheSnapshot.loads : 0,
        dbQueryCount: streamingMetrics.dbQueryCount,
        avgDbQueryMs: streamingMetrics.dbQueryCount > 0 ? streamingMetrics.dbQueryTotalMs / streamingMetrics.dbQueryCount : 0,
        lastDbQueryMs: streamingMetrics.dbQueryLastMs,
        persistenceCount: streamingMetrics.persistenceCount,
        avgPersistenceMs: streamingMetrics.persistenceCount > 0 ? streamingMetrics.persistenceTotalMs / streamingMetrics.persistenceCount : 0,
        lastPersistenceMs: streamingMetrics.persistenceLastMs,
        collisionCacheHits: streamingMetrics.collisionCacheHits,
        collisionCacheMisses: streamingMetrics.collisionCacheMisses,
        temporaryBarrierCount: recentTemporaryBarriers.size,
        failedChunkCount: [...chunkLoadFailures.values()].filter((entry) => entry.retryAt > now).length,
        memoryUsage: {
            rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
            heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
            heapTotalMb: Math.round((mem.heapTotal / (1024 * 1024)) * 10) / 10,
        },
    };
}

module.exports = {
    CELL_SIZE, CHUNK_CELLS, COLLISION_DISCOVERY_PADDING_CELLS, ANCHOR_TYPE, ANCHOR_GRID_Y, ANCHOR_TOP_Y,
    isValidGridPosition, initializeWorld, ensureWorldAnchor, getAllObjects, getObjectsInBounds, getVisualObjectsInBounds,
    ensureChunksForBounds, getObjectAtCell, getObject, placeObject, placeObjectDetailed, placeObjectsBatch,
    removeObject, removeObjectsBatch, toggleDoor, makeCollider, getAbsoluteRotatedCells, clearObjectFromCachedChunks,
    getChunkCache: () => CELL_CACHE,
    getWorldVersion,
    setActiveChunkPins,
    pruneTransientState,
    clearWorldTransientState,
    setMetricsCollector,
    getCollisionSource, getMetrics, cellChunksForBounds, chunkCellBounds,
};

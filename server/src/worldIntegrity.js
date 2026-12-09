// Read-only world-state consistency diagnostics and dry-run repair helpers (Phase 5.2F/5.2G).
const prisma = require('./db');
const objectCatalog = require('./objectCatalog');
const objectWorld = require('./objectWorldState');

const cellKey = (x, y, z) => `${x},${y},${z}`;

function expectedCellsForObject(object) {
    if (!object) return [];
    const def = objectCatalog.getObject(object.type);
    if (!def) return [];
    return objectCatalog.getRotatedOccupiedCells(def, object.rotation ?? 0)
        .map(([dx, dy, dz]) => [object.gridX + dx, object.gridY + dy, object.gridZ + dz]);
}

async function inspectWorldTarget(worldId, { objectId = null, x = null, y = null, z = null } = {}) {
    if (!worldId) return null;
    const hasCellCoords = Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(z);
    const cache = objectWorld.getChunkCache();

    let dbCellRow = null;
    if (hasCellCoords) {
        dbCellRow = await prisma.worldObjectCell.findUnique({
            where: { worldId_x_y_z: { worldId, x, y, z } },
        });
    }

    const resolvedObjectId = objectId || dbCellRow?.objectId || null;
    const dbObject = resolvedObjectId
        ? await prisma.worldObject.findFirst({ where: { id: resolvedObjectId, worldId } })
        : null;
    const dbCells = resolvedObjectId
        ? await prisma.worldObjectCell.findMany({ where: { worldId, objectId: resolvedObjectId } })
        : [];

    const expectedCells = dbObject ? expectedCellsForObject(dbObject) : [];
    const expectedKeys = new Set(expectedCells.map(([cx, cy, cz]) => cellKey(cx, cy, cz)));
    const actualKeys = new Set(dbCells.map((c) => cellKey(c.x, c.y, c.z)));

    const missingDbCells = [...expectedKeys].filter((k) => !actualKeys.has(k));
    const unexpectedDbCells = [...actualKeys].filter((k) => !expectedKeys.has(k));

    const cacheStatus = {};
    if (hasCellCoords) {
        const [cx, cy, cz] = cache.coordinatesForCell(x, y, z);
        const chunk = cache.chunks.get(`${worldId}:${cx},${cy},${cz}`) || null;
        cacheStatus.queriedCellChunkLoaded = Boolean(chunk);
        cacheStatus.queriedCellCachedObjectId = chunk ? (chunk.occupied.get(cellKey(x, y, z)) || null) : null;
        cacheStatus.queriedCellCachedHasObject = Boolean(chunk && resolvedObjectId && chunk.objects.has(resolvedObjectId));
    }
    if (resolvedObjectId) {
        let cachedChunksHoldingObject = 0;
        let cachedOccupiedCellCount = 0;
        for (const chunk of cache.chunks.values()) {
            if (chunk.worldId !== worldId) continue;
            if (chunk.objects.has(resolvedObjectId)) cachedChunksHoldingObject++;
            for (const occId of chunk.occupied.values()) {
                if (occId === resolvedObjectId) cachedOccupiedCellCount++;
            }
        }
        cacheStatus.cachedChunksHoldingObject = cachedChunksHoldingObject;
        cacheStatus.cachedOccupiedCellCount = cachedOccupiedCellCount;
    }

    return {
        worldId,
        query: { objectId: resolvedObjectId, cell: hasCellCoords ? [x, y, z] : null },
        dbObject: dbObject ? {
            id: dbObject.id,
            type: dbObject.type,
            gridX: dbObject.gridX,
            gridY: dbObject.gridY,
            gridZ: dbObject.gridZ,
            rotation: dbObject.rotation,
            doorOpen: Boolean(dbObject.doorOpen),
            createdAt: dbObject.createdAt,
        } : null,
        isOrphanCell: Boolean(dbCellRow && !dbObject),
        expectedCellCount: expectedCells.length,
        actualDbCellCount: dbCells.length,
        missingDbCells,
        unexpectedDbCells,
        cache: cacheStatus,
    };
}

async function auditWorldIntegrity(worldId, { checkCache = true } = {}) {
    if (!worldId) throw new Error('worldId is required');
    const [objects, cells] = await Promise.all([
        prisma.worldObject.findMany({ where: { worldId } }),
        prisma.worldObjectCell.findMany({ where: { worldId } }),
    ]);

    const objById = new Map(objects.map((o) => [o.id, o]));
    const cellsByObjectId = new Map();
    const seenCell = new Map();
    const orphanCells = [];
    const duplicateCells = [];

    for (const c of cells) {
        const key = cellKey(c.x, c.y, c.z);
        if (seenCell.has(key)) {
            duplicateCells.push({ key, objectIds: [seenCell.get(key), c.objectId] });
        } else {
            seenCell.set(key, c.objectId);
        }
        if (!objById.has(c.objectId)) {
            orphanCells.push({ id: c.id, objectId: c.objectId, x: c.x, y: c.y, z: c.z });
        } else {
            let list = cellsByObjectId.get(c.objectId);
            if (!list) {
                list = [];
                cellsByObjectId.set(c.objectId, list);
            }
            list.push(c);
        }
    }

    const invalidObjects = [];
    const missingCellsObjects = [];
    const cellMismatches = [];

    for (const o of objects) {
        const def = objectCatalog.getObject(o.type);
        const validCoords = objectWorld.isValidGridPosition(o.gridX, o.gridY, o.gridZ);
        if (!def || !validCoords) {
            invalidObjects.push({ id: o.id, type: o.type, gridX: o.gridX, gridY: o.gridY, gridZ: o.gridZ, rotation: o.rotation });
            continue;
        }
        const expected = expectedCellsForObject(o).map(([cx, cy, cz]) => cellKey(cx, cy, cz));
        const actual = (cellsByObjectId.get(o.id) || []).map((c) => cellKey(c.x, c.y, c.z));
        if (actual.length === 0) {
            missingCellsObjects.push({ id: o.id, type: o.type, gridX: o.gridX, gridY: o.gridY, gridZ: o.gridZ, rotation: o.rotation });
        }
        const expSet = new Set(expected);
        const actSet = new Set(actual);
        const missing = expected.filter((k) => !actSet.has(k));
        const unexpected = actual.filter((k) => !expSet.has(k));
        if (missing.length || unexpected.length) {
            cellMismatches.push({
                id: o.id,
                type: o.type,
                grid: [o.gridX, o.gridY, o.gridZ],
                rotation: o.rotation,
                expectedCount: expSet.size,
                actualCount: actSet.size,
                missing,
                unexpected,
            });
        }
    }

    const cacheDivergences = [];
    if (checkCache) {
        const cache = objectWorld.getChunkCache();
        for (const chunk of cache.chunks.values()) {
            if (chunk.worldId !== worldId) continue;
            const bounds = objectWorld.chunkCellBounds(chunk.x, chunk.y, chunk.z);
            const expectedChunkCells = new Map();
            const expectedChunkObjectIds = new Set();
            for (const c of cells) {
                if (c.x >= bounds.minX && c.x <= bounds.maxX &&
                    c.y >= bounds.minY && c.y <= bounds.maxY &&
                    c.z >= bounds.minZ && c.z <= bounds.maxZ) {
                    expectedChunkCells.set(cellKey(c.x, c.y, c.z), c.objectId);
                    if (objById.has(c.objectId)) expectedChunkObjectIds.add(c.objectId);
                }
            }
            for (const [k, occId] of chunk.occupied) {
                if (expectedChunkCells.get(k) !== occId) {
                    cacheDivergences.push({ chunkKey: chunk.key, kind: 'occupied_mismatch', cell: k, cachedObjectId: occId, dbObjectId: expectedChunkCells.get(k) || null });
                }
            }
            for (const [k, dbId] of expectedChunkCells) {
                if (chunk.occupied.get(k) !== dbId) {
                    cacheDivergences.push({ chunkKey: chunk.key, kind: 'missing_cached_cell', cell: k, dbObjectId: dbId });
                }
            }
            for (const objId of expectedChunkObjectIds) {
                if (!chunk.objects.has(objId)) {
                    cacheDivergences.push({ chunkKey: chunk.key, kind: 'missing_cached_object', objectId: objId });
                }
            }
            for (const objId of chunk.objects.keys()) {
                if (!expectedChunkObjectIds.has(objId)) {
                    cacheDivergences.push({ chunkKey: chunk.key, kind: 'stale_cached_object', objectId: objId });
                }
            }
        }
    }

    return {
        worldId,
        totalObjects: objects.length,
        totalCells: cells.length,
        orphanCells,
        duplicateCells,
        invalidObjects,
        missingCellsObjects,
        cellMismatches,
        cacheDivergences,
        healthy: orphanCells.length === 0 &&
            duplicateCells.length === 0 &&
            invalidObjects.length === 0 &&
            missingCellsObjects.length === 0 &&
            cellMismatches.length === 0 &&
            cacheDivergences.length === 0,
    };
}

async function repairWorldIntegrity(worldId, {
    dryRun = true,
    fixOrphanCells = true,
    fixCellMismatches = true,
    deleteInvalidObjects = false,
} = {}) {
    const audit = await auditWorldIntegrity(worldId, { checkCache: true });
    const plan = {
        dryRun: Boolean(dryRun),
        worldId,
        orphanCellIdsToDelete: fixOrphanCells ? audit.orphanCells.map((c) => c.id) : [],
        invalidObjectIdsToDelete: deleteInvalidObjects ? audit.invalidObjects.map((o) => o.id) : [],
        cellRealignments: [],
        skippedConflicts: [],
    };

    if (fixCellMismatches && audit.cellMismatches.length > 0) {
        const objs = await prisma.worldObject.findMany({
            where: { worldId, id: { in: audit.cellMismatches.map((m) => m.id) } },
        });
        const allWorldCells = await prisma.worldObjectCell.findMany({
            where: { worldId },
            select: { x: true, y: true, z: true, objectId: true },
        });
        const ownerByCell = new Map(allWorldCells.map((c) => [cellKey(c.x, c.y, c.z), c.objectId]));

        for (const obj of objs) {
            const expected = expectedCellsForObject(obj);
            const conflict = expected.find(([cx, cy, cz]) => {
                const owner = ownerByCell.get(cellKey(cx, cy, cz));
                return owner && owner !== obj.id;
            });
            if (conflict) {
                plan.skippedConflicts.push({ objectId: obj.id, type: obj.type, conflictingCell: conflict, ownerId: ownerByCell.get(cellKey(...conflict)) });
                continue;
            }
            plan.cellRealignments.push({ objectId: obj.id, type: obj.type, cells: expected });
            for (const [cx, cy, cz] of expected) ownerByCell.set(cellKey(cx, cy, cz), obj.id);
        }
    }

    if (!dryRun) {
        await prisma.$transaction(async (tx) => {
            if (plan.orphanCellIdsToDelete.length) {
                await tx.worldObjectCell.deleteMany({
                    where: { worldId, id: { in: plan.orphanCellIdsToDelete } },
                });
            }
            if (plan.invalidObjectIdsToDelete.length) {
                await tx.worldObjectCell.deleteMany({
                    where: { worldId, objectId: { in: plan.invalidObjectIdsToDelete } },
                });
                await tx.worldObject.deleteMany({
                    where: { worldId, id: { in: plan.invalidObjectIdsToDelete } },
                });
            }
            for (const item of plan.cellRealignments) {
                await tx.worldObjectCell.deleteMany({ where: { worldId, objectId: item.objectId } });
                if (item.cells.length) {
                    await tx.worldObjectCell.createMany({
                        data: item.cells.map(([x, y, z]) => ({ worldId, objectId: item.objectId, x, y, z })),
                    });
                }
            }
        });
        // Drop any cached chunks for this world so subsequent queries reload canonical state.
        const cache = objectWorld.getChunkCache();
        for (const [key, chunk] of cache.chunks) {
            if (chunk.worldId === worldId) cache.chunks.delete(key);
        }
    }

    return { audit, plan };
}

module.exports = {
    expectedCellsForObject,
    inspectWorldTarget,
    auditWorldIntegrity,
    repairWorldIntegrity,
};

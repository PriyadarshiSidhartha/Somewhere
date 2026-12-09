const assert = require('assert');
const fs = require('fs');
const path = require('path');

const prisma = require('../src/db');
const objectCatalog = require('../src/objectCatalog');
const objectWorld = require('../src/objectWorldState');
const worldIntegrity = require('../src/worldIntegrity');

function createInMemoryStore() {
    const objects = new Map();
    const cells = [];
    let nextId = 1;

    const findCellIndex = (worldId, x, y, z) =>
        cells.findIndex((c) => c.worldId === worldId && c.x === x && c.y === y && c.z === z);

    const api = {
        worldObject: {
            findMany: async ({ where = {} } = {}) => {
                return [...objects.values()].filter((o) => {
                    if (where.worldId && o.worldId !== where.worldId) return false;
                    if (where.id?.in && !where.id.in.includes(o.id)) return false;
                    return true;
                });
            },
            findFirst: async ({ where = {} } = {}) => {
                return [...objects.values()].find((o) => {
                    if (where.id && o.id !== where.id) return false;
                    if (where.worldId && o.worldId !== where.worldId) return false;
                    return true;
                }) || null;
            },
            create: async ({ data }) => {
                const row = { id: `obj-${nextId++}`, createdAt: new Date(), ...data };
                objects.set(row.id, row);
                return { ...row };
            },
            createMany: async ({ data = [] }) => {
                for (const item of data) {
                    const row = { id: `obj-${nextId++}`, createdAt: new Date(), ...item };
                    objects.set(row.id, row);
                }
                return { count: data.length };
            },
            delete: async ({ where }) => {
                const existing = objects.get(where.id);
                if (!existing) throw new Error('Not found');
                objects.delete(where.id);
                return existing;
            },
            deleteMany: async ({ where = {} } = {}) => {
                let count = 0;
                for (const [id, o] of objects) {
                    if (where.id?.in && !where.id.in.includes(id)) continue;
                    if (where.worldId && o.worldId !== where.worldId) continue;
                    objects.delete(id);
                    count++;
                }
                return { count };
            },
            update: async ({ where, data }) => {
                const existing = objects.get(where.id);
                Object.assign(existing, data);
                return { ...existing };
            },
        },
        worldObjectCell: {
            findMany: async ({ where = {} } = {}) => {
                return cells.filter((c) => {
                    if (where.worldId && c.worldId !== where.worldId) return false;
                    if (where.objectId && c.objectId !== where.objectId) return false;
                    if (where.x && (c.x < where.x.gte || c.x > where.x.lte)) return false;
                    if (where.y && (c.y < where.y.gte || c.y > where.y.lte)) return false;
                    if (where.z && (c.z < where.z.gte || c.z > where.z.lte)) return false;
                    if (where.OR) {
                        const matched = where.OR.some((clause) => c.x === clause.x && c.y === clause.y && c.z === clause.z);
                        if (!matched) return false;
                    }
                    return true;
                });
            },
            findUnique: async ({ where }) => {
                const k = where.worldId_x_y_z;
                if (!k) return null;
                return cells.find((c) => c.worldId === k.worldId && c.x === k.x && c.y === k.y && c.z === k.z) || null;
            },
            createMany: async ({ data = [] }) => {
                const staged = [];
                for (const row of data) {
                    const dupExisting = findCellIndex(row.worldId, row.x, row.y, row.z) >= 0;
                    const dupStaged = staged.some((s) => s.worldId === row.worldId && s.x === row.x && s.y === row.y && s.z === row.z);
                    if (dupExisting || dupStaged) {
                        const err = new Error('Unique constraint failed');
                        err.code = 'P2002';
                        throw err;
                    }
                    staged.push({ id: `cell-${nextId++}`, ...row });
                }
                cells.push(...staged);
                return { count: staged.length };
            },
            deleteMany: async ({ where = {} } = {}) => {
                let count = 0;
                for (let i = cells.length - 1; i >= 0; i--) {
                    const c = cells[i];
                    if (where.worldId && c.worldId !== where.worldId) continue;
                    if (where.objectId?.in && !where.objectId.in.includes(c.objectId)) continue;
                    if (typeof where.objectId === 'string' && c.objectId !== where.objectId) continue;
                    if (where.id?.in && !where.id.in.includes(c.id)) continue;
                    cells.splice(i, 1);
                    count++;
                }
                return { count };
            },
        },
        _objects: objects,
        _cells: cells,
    };

    const $transaction = async (fn) => {
        const snapshotObjects = new Map([...objects.entries()].map(([k, v]) => [k, { ...v }]));
        const snapshotCells = cells.map((c) => ({ ...c }));
        try {
            return await fn(api);
        } catch (err) {
            objects.clear();
            for (const [k, v] of snapshotObjects) objects.set(k, v);
            cells.length = 0;
            cells.push(...snapshotCells);
            throw err;
        }
    };

    return { api, $transaction };
}

async function runBatchAndIntegrityTests() {
    const oldPrisma = {
        worldObjectFindMany: prisma.worldObject.findMany,
        worldObjectFindFirst: prisma.worldObject.findFirst,
        worldObjectCreate: prisma.worldObject.create,
        worldObjectCreateMany: prisma.worldObject.createMany,
        worldObjectDelete: prisma.worldObject.delete,
        worldObjectDeleteMany: prisma.worldObject.deleteMany,
        worldObjectUpdate: prisma.worldObject.update,
        cellFindMany: prisma.worldObjectCell.findMany,
        cellFindUnique: prisma.worldObjectCell.findUnique,
        cellCreateMany: prisma.worldObjectCell.createMany,
        cellDeleteMany: prisma.worldObjectCell.deleteMany,
        transaction: prisma.$transaction,
    };

    const { api, $transaction } = createInMemoryStore();
    Object.assign(prisma.worldObject, api.worldObject);
    Object.assign(prisma.worldObjectCell, api.worldObjectCell);
    prisma.$transaction = $transaction;

    try {
        const worldSingle = 'phase52-world-single';
        const worldBatch = 'phase52-world-batch';
        await objectWorld.initializeWorld(worldSingle);
        await objectWorld.initializeWorld(worldBatch);

        // 1. Batch placement equivalence across negative coords, chunk edges (x=31..32),
        // multi-cell assets, rotations (0..7), and animated red-door objects.
        const specs = [
            { type: 'short-wall', x: -20, y: 1, z: -8, rotation: 0, requestId: 'r-1' },
            { type: 'short-wall', x: -10, y: 1, z: -8, rotation: 3, requestId: 'r-2' },
            { type: 'wooden-platform', x: 31, y: 1, z: 0, rotation: 0, requestId: 'r-3' },
            { type: 'wooden-platform', x: 36, y: 1, z: 0, rotation: 5, requestId: 'r-4' },
            { type: 'red-door', x: 12, y: 1, z: 14, rotation: 2, requestId: 'r-5' },
            { type: 'red-door', x: 18, y: 1, z: 14, rotation: 6, requestId: 'r-6' },
            { type: 'sofa', x: 20, y: 2, z: -15, rotation: 7, requestId: 'r-7' },
        ];

        for (const s of specs) {
            const p = await objectWorld.placeObject(worldSingle, s.type, s.x, s.y, s.z, s.rotation);
            assert(p, `single placeObject succeeded for ${s.type}`);
        }
        const batchRes = await objectWorld.placeObjectsBatch(worldBatch, specs, { chunkSize: 3 });
        assert.strictEqual(batchRes.placed.length, specs.length, 'batch placed count must match');
        assert.strictEqual(batchRes.rejected.length, 0, 'clean batch must have 0 rejections');
        assert.strictEqual(batchRes.aborted, false);

        const singleAudit = await worldIntegrity.auditWorldIntegrity(worldSingle);
        const batchAudit = await worldIntegrity.auditWorldIntegrity(worldBatch);
        assert.strictEqual(singleAudit.healthy, true, 'single-placed world must be healthy');
        assert.strictEqual(batchAudit.healthy, true, 'batch-placed world must be healthy');
        assert.strictEqual(batchAudit.totalCells, singleAudit.totalCells, 'batch total cells must equal single total cells');

        // Verify bounds collision queries across chunk boundary and negative coords match.
        const queryBounds = { minX: -20, maxX: 60, minY: -5, maxY: 15, minZ: -20, maxZ: 30 };
        const singleColliders = await objectWorld.getCollisionSource(worldSingle).getColliders(queryBounds);
        const batchColliders = await objectWorld.getCollisionSource(worldBatch).getColliders(queryBounds);
        assert.strictEqual(batchColliders.length, singleColliders.length, 'collision collider count must match between single and batch');

        // 2. Partial-conflict isolation & zero orphan cells on overlap / self-overlap.
        const partialRes = await objectWorld.placeObjectsBatch(worldBatch, [
            { type: 'short-wall', x: 40, y: 1, z: 40, rotation: 0, requestId: 'ok-1' },
            { type: 'short-wall', x: -20, y: 1, z: -8, rotation: 0, requestId: 'dup-existing' },
            { type: 'short-wall', x: 40, y: 1, z: 40, rotation: 0, requestId: 'dup-self' },
            { type: 'short-wall', x: 45, y: 1, z: 40, rotation: 0, requestId: 'ok-2' },
        ]);
        assert.strictEqual(partialRes.placed.length, 2, 'non-conflicting items must commit');
        assert.strictEqual(partialRes.rejected.length, 2, 'only conflicting items must reject');
        assert(partialRes.rejected[0].conflict?.blockingObjectId || partialRes.rejected[1].conflict?.blockingObjectId,
            'existing overlap rejection must include conflict details');

        const postPartialAudit = await worldIntegrity.auditWorldIntegrity(worldBatch);
        assert.strictEqual(postPartialAudit.healthy, true, 'partial batch conflicts must leave zero orphan cells');

        // 3. Simulated shouldAbort (disconnect / travel during batch).
        const abortRes = await objectWorld.placeObjectsBatch(worldBatch, [
            { type: 'short-wall', x: 60, y: 1, z: 60, rotation: 0, requestId: 'abort-1' },
        ], { shouldAbort: () => true });
        assert.strictEqual(abortRes.aborted, true);
        assert.strictEqual(abortRes.placed.length, 0);
        assert.strictEqual(abortRes.rejected.length, 1);

        // 4. Batched removal & anchor protection.
        const anchor = await objectWorld.placeObject(worldBatch, 'world_anchor', 0, 0, 0, 0);
        assert(anchor);
        const ok1 = partialRes.placed[0];
        const ok2 = partialRes.placed[1];
        const remRes = await objectWorld.removeObjectsBatch(worldBatch, [
            ok1.id,
            anchor.id,
            ok2.id,
        ]);
        assert.strictEqual(remRes.removed.length, 2, 'batch removal removes valid objects');
        assert.strictEqual(remRes.skipped.length, 1, 'anchor removal must be skipped');
        assert.strictEqual((await worldIntegrity.auditWorldIntegrity(worldBatch)).healthy, true);

        // 5. Integrity audit & dry-run vs apply repair on injected orphan cell & cell mismatch.
        const doorTarget = batchRes.placed.find((o) => o.type === 'red-door');
        api._cells.push({ id: 'orphan-cell-1', worldId: worldBatch, objectId: 'nonexistent-obj', x: 99, y: 1, z: 99 });
        api._cells.push({ id: 'extra-door-cell', worldId: worldBatch, objectId: doorTarget.id, x: 98, y: 5, z: 98 });

        const dirtyAudit = await worldIntegrity.auditWorldIntegrity(worldBatch);
        assert.strictEqual(dirtyAudit.healthy, false);
        assert.strictEqual(dirtyAudit.orphanCells.length, 1);
        assert.strictEqual(dirtyAudit.cellMismatches.length, 1);

        const inspectedOrphan = await worldIntegrity.inspectWorldTarget(worldBatch, { x: 99, y: 1, z: 99 });
        assert.strictEqual(inspectedOrphan.isOrphanCell, true);

        const dryRepair = await worldIntegrity.repairWorldIntegrity(worldBatch, { dryRun: true });
        assert.strictEqual(dryRepair.plan.dryRun, true);
        assert.strictEqual(dryRepair.plan.orphanCellIdsToDelete.length, 1);
        assert.strictEqual(dryRepair.plan.cellRealignments.length, 1);
        assert.strictEqual((await worldIntegrity.auditWorldIntegrity(worldBatch)).healthy, false);

        const appliedRepair = await worldIntegrity.repairWorldIntegrity(worldBatch, { dryRun: false });
        assert.strictEqual(appliedRepair.plan.dryRun, false);
        assert.strictEqual(appliedRepair.plan.orphanCellIdsToDelete.length, 1);
        assert.strictEqual(appliedRepair.plan.cellRealignments.length, 1);
        const cleanAfterRepair = await worldIntegrity.auditWorldIntegrity(worldBatch);
        assert.strictEqual(cleanAfterRepair.healthy, true, 'applied repair restores full integrity');

        console.log('✓ Phase 5.2 batched lifecycle, conflict isolation, and integrity audit/repair tests passed.');
    } finally {
        prisma.worldObject.findMany = oldPrisma.worldObjectFindMany;
        prisma.worldObject.findFirst = oldPrisma.worldObjectFindFirst;
        prisma.worldObject.create = oldPrisma.worldObjectCreate;
        prisma.worldObject.createMany = oldPrisma.worldObjectCreateMany;
        prisma.worldObject.delete = oldPrisma.worldObjectDelete;
        prisma.worldObject.deleteMany = oldPrisma.worldObjectDeleteMany;
        prisma.worldObject.update = oldPrisma.worldObjectUpdate;
        prisma.worldObjectCell.findMany = oldPrisma.cellFindMany;
        prisma.worldObjectCell.findUnique = oldPrisma.cellFindUnique;
        prisma.worldObjectCell.createMany = oldPrisma.cellCreateMany;
        prisma.worldObjectCell.deleteMany = oldPrisma.cellDeleteMany;
        prisma.$transaction = oldPrisma.transaction;
    }
}

async function runStreamingAndClientInvariantTests() {
    const { WorldStreamingManager } = await import('../public/worldStreaming.mjs');

    // 1. Stale world/epoch responses and reconnect loaded-region reconciliation.
    const manager = new WorldStreamingManager({ regionSize: 16, verticalSliceHeight: 32, loadDistance: 24, unloadDistance: 40 });
    manager.setWorld('world-A');
    const emittedA = [];
    manager.tick({
        focus: { x: 0, y: 0, z: 0 },
        now: 1000,
        force: true,
        emit: (req) => emittedA.push(req),
    });
    assert(emittedA.length > 0);
    const reqA0 = emittedA[0];
    const epochA = manager.epoch;

    // Accept initial snapshot with two objects.
    const res1 = manager.acceptResponse({
        requestId: reqA0.requestId,
        worldId: 'world-A',
        epoch: epochA,
        objects: [
            { id: 'obj-keep', type: 'short-wall', gridX: 0, gridY: 0, gridZ: 0 },
            { id: 'obj-deleted-remotely', type: 'short-wall', gridX: 1, gridY: 0, gridZ: 0 },
        ],
    });
    assert.strictEqual(res1.objectsToAdd.length, 2);

    // Travel to world-B and ensure delayed world-A snapshot is ignored.
    manager.setWorld('world-B');
    const staleReject = manager.acceptResponse({
        requestId: reqA0.requestId,
        worldId: 'world-A',
        epoch: epochA,
        objects: [{ id: 'stale-ghost', type: 'short-wall', gridX: 0, gridY: 0, gridZ: 0 }],
    });
    assert.strictEqual(staleReject, null, 'stale response from previous world/epoch must be ignored');

    // Travel back / test reconnect reconciliation on loaded region.
    manager.setWorld('world-C');
    const emittedC1 = [];
    manager.tick({ focus: { x: 2, y: 0, z: 2 }, now: 2000, force: true, emit: (req) => emittedC1.push(req) });
    const reqC1 = emittedC1.find((r) => r.minX <= 0 && r.maxX >= 16 && r.minZ <= 0 && r.maxZ >= 16);
    assert(reqC1);
    manager.acceptResponse({
        requestId: reqC1.requestId,
        worldId: 'world-C',
        epoch: manager.epoch,
        objects: [
            { id: 'c-keep', type: 'short-wall', gridX: 0, gridY: 0, gridZ: 0 },
            { id: 'c-gone', type: 'short-wall', gridX: 1, gridY: 0, gridZ: 0 },
        ],
    });
    manager.reconnect({ reconcileLoaded: true });
    const emittedCReconcile = [];
    manager.tick({ focus: { x: 2, y: 0, z: 2 }, now: 3000, force: true, emit: (req) => emittedCReconcile.push(req) });
    const reqC2 = emittedCReconcile.find((r) => r.minX === reqC1.minX && r.minZ === reqC1.minZ && r.minY === reqC1.minY);
    assert(reqC2, 'reconnect must re-request already loaded region to reconcile edits');

    const resReconcile = manager.acceptResponse({
        requestId: reqC2.requestId,
        worldId: 'world-C',
        epoch: manager.epoch,
        objects: [
            { id: 'c-keep', type: 'short-wall', gridX: 0, gridY: 0, gridZ: 0 },
            { id: 'c-added-remotely', type: 'short-wall', gridX: 2, gridY: 0, gridZ: 0 },
        ],
    });
    assert.deepStrictEqual(resReconcile.objectsToAdd.map((o) => o.id), ['c-added-remotely']);
    assert.deepStrictEqual(resReconcile.objectsToRemove, ['c-gone']);

    // Verify targeted resync marking.
    const marked = manager.markRegionsForResync({ minX: 0, maxX: 2, minY: -2, maxY: 2, minZ: 0, maxZ: 2 });
    assert(marked.length >= 1, 'markRegionsForResync must target intersecting loaded region');

    // 2. Client index.html Phase 5.2 protocol & lifecycle invariant checks.
    const indexHtml = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
    for (const token of [
        'objectCellKeysById',
        'isPayloadForCurrentWorld',
        'object:place_batch',
        'object:placed_batch',
        'object:place_batch_result',
        'object:remove_batch',
        'object:removed_batch',
        'object:remove_batch_result',
        'window.inspectWorldState',
        'window.resyncWorldRegion',
    ]) {
        assert(indexHtml.includes(token), `index.html missing Phase 5.2 token: ${token}`);
    }

    console.log('✓ Phase 5.2 streaming reconnect reconciliation, stale epoch rejection, and client invariant tests passed.');
}

async function main() {
    await runBatchAndIntegrityTests();
    await runStreamingAndClientInvariantTests();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

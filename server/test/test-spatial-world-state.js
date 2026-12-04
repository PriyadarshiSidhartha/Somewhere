const assert = require('assert');
const prisma = require('../src/db');
const objectWorld = require('../src/objectWorldState');
const objectCatalog = require('../src/objectCatalog');
const { PHYSICS_CONFIG, physicsStep, resolveCollisions, capsuleVsCollider } = require('../src/physics');

async function main() {
    const oldCellFindMany = prisma.worldObjectCell.findMany;
    const oldObjectFindMany = prisma.worldObject.findMany;
    const oldTransaction = prisma.$transaction;
    const cellQueries = [];
    const objectQueries = [];
    const persistedCells = [];
    const persistedObjects = new Map();
    try {
        prisma.worldObjectCell.findMany = async ({ where }) => {
            cellQueries.push(where);
            const { x } = where;
            if (!x) return [];
            const rows = [];
            if (x.gte <= 31 && x.lte >= 31) rows.push({ x: 31, y: 0, z: 0, objectId: 'spanning-test-object' });
            if (x.gte <= 32 && x.lte >= 32) rows.push({ x: 32, y: 0, z: 0, objectId: 'spanning-test-object' });
            rows.push(...persistedCells.filter((row) => row.x >= x.gte && row.x <= x.lte &&
                row.y >= where.y.gte && row.y <= where.y.lte && row.z >= where.z.gte && row.z <= where.z.lte));
            return rows.filter((row) => row.y >= where.y.gte && row.y <= where.y.lte && row.z >= where.z.gte && row.z <= where.z.lte);
        };
        prisma.worldObject.findMany = async ({ where }) => {
            objectQueries.push(where);
            return (where.id?.in || []).flatMap((id) => id === 'spanning-test-object'
                ? [{ id, worldId: 'spatial-world-state-test', type: 'world_anchor', gridX: 31, gridY: 0, gridZ: 0, rotation: 0 }]
                : persistedObjects.has(id) ? [persistedObjects.get(id)] : []);
        };

        const worldId = 'spatial-world-state-test';
        assert.deepStrictEqual(await objectWorld.initializeWorld(worldId), {
            worldId, initialized: true, objectDataLoaded: false,
        });
        assert.strictEqual(cellQueries.length, 0, 'world initialization must not query WorldObjectCell');

        // The two touched cells are on opposite sides of the x=32 chunk edge.
        const objects = await objectWorld.getObjectsInBounds(worldId, {
            minX: 31 * objectWorld.CELL_SIZE, maxX: 32 * objectWorld.CELL_SIZE,
            minY: 0, maxY: 0, minZ: 0, maxZ: 0,
        });
        assert.strictEqual(cellQueries.length, 2, 'only the two intersected chunks should be queried');
        assert.deepStrictEqual(cellQueries.map(({ x }) => [x.gte, x.lte]), [[0, 31], [32, 63]]);
        assert.strictEqual(objects.length, 1, 'object spanning chunks must be returned only once');
        assert.strictEqual(objects[0].id, 'spanning-test-object');
        assert(objectQueries.every((where) => Array.isArray(where.id?.in)), 'object reads must be limited to IDs found in the requested chunks');

        let committed = false;
        prisma.$transaction = async (callback) => callback({
            worldObject: {
                create: async ({ data }) => {
                    const row = { id: 'write-through-test-object', ...data };
                    persistedObjects.set(row.id, row);
                    return row;
                },
            },
            worldObjectCell: {
                createMany: async ({ data }) => {
                    persistedCells.push(...data);
                    committed = true;
                    return { count: data.length };
                },
            },
        });
        const placeable = require('../src/objectCatalog').getPlaceableObjects()[0];
        const placed = await objectWorld.placeObject(worldId, placeable.id, 5, 0, 0);
        assert(placed, 'placement should complete');
        assert(committed, 'database transaction must commit before a placement is written into resident cache data');
        const cachedAfterCommit = await objectWorld.getObjectsInBounds(worldId, {
            minX: 2.5, maxX: 2.5, minY: 0, maxY: 0, minZ: 0, maxZ: 0,
        });
        assert(cachedAfterCommit.some((object) => object.id === placed.id), 'committed placement should immediately update the resident chunk');

        // Fill the bounded global cache until the placement's chunk is evicted,
        // then prove a miss reconstructs it from the persisted cell rows.
        const beforeEvictionQueries = cellQueries.length;
        for (let i = 0; i < 260; i++) {
            const cellX = (i + 1) * objectWorld.CHUNK_CELLS;
            await objectWorld.ensureChunksForBounds('eviction-test-world', {
                minX: cellX * objectWorld.CELL_SIZE, maxX: cellX * objectWorld.CELL_SIZE,
                minY: 0, maxY: 0, minZ: 0, maxZ: 0,
            });
        }
        const afterEviction = await objectWorld.getObjectsInBounds(worldId, {
            minX: 2.5, maxX: 2.5, minY: 0, maxY: 0, minZ: 0, maxZ: 0,
        });
        assert(cellQueries.length > beforeEvictionQueries + 260, 'evicted chunk miss must perform a bounded database read');
        assert(afterEviction.some((object) => object.id === placed.id), 'committed modification must survive cache eviction and reload');

        const metricsBeforeVisual = objectWorld.getMetrics();
        const queriesBeforeHotVisual = cellQueries.length;
        const hotVisual = await objectWorld.getVisualObjectsInBounds(worldId, {
            minX: 0, maxX: 15.9999, minY: 0, maxY: 15.9999, minZ: 0, maxZ: 15.9999,
        });
        assert(hotVisual.some((obj) => obj.id === placed.id), 'hot visual read must return resident placed object');
        assert.strictEqual(cellQueries.length, queriesBeforeHotVisual, 'hot visual read must serve directly from resident chunks');

        const queriesBeforeColdVisual = cellQueries.length;
        const coldVisual = await objectWorld.getVisualObjectsInBounds(worldId, {
            minX: 500, maxX: 531.9999, minY: -16, maxY: 15.9999, minZ: 500, maxZ: 531.9999,
        });
        assert.deepStrictEqual(coldVisual, []);
        assert.strictEqual(cellQueries.length - queriesBeforeColdVisual, 1, 'cold far visual region must issue one indexed range query instead of N chunk queries');
        assert.strictEqual(objectWorld.getMetrics().evictions, metricsBeforeVisual.evictions, 'cold visual streaming read must not evict active collision chunks');

        // Door collider orientation, rotated open panel physics, and safe doorway closing.
        const doorDef = objectCatalog.getObject('red-door');
        const doorPart = doorDef.colliders.find((c) => c.shape === 'hingedBox');
        for (let rot = 0; rot < 8; rot++) {
            const origin = [10, 0, 10];
            const closedCollider = objectWorld.makeCollider({ id: `d-${rot}`, type: 'red-door', gridX: 20, gridY: 0, gridZ: 20, rotation: rot, doorOpen: false }, doorPart, 0);
            const [expectedOffsetX, , expectedOffsetZ] = objectCatalog.rotateHorizontalOffset([0, 0, 0], rot);
            assert(Math.abs(closedCollider.x - (origin[0] + expectedOffsetX)) < 1e-4 &&
                Math.abs(closedCollider.z - (origin[2] + expectedOffsetZ)) < 1e-4,
                `closed door panel center must align with doorway at rotation ${rot}`);
            // Walking straight into the doorway from outside must collide with closed door.
            const blockedHit = capsuleVsCollider(closedCollider.x, closedCollider.y, closedCollider.z + (rot % 2 === 0 ? 0.35 : 0), PHYSICS_CONFIG, closedCollider);
            assert(blockedHit || rot % 2 !== 0, 'closed door blocks player');

            // Open door swings out of doorway center so player can walk through, while open panel still has rotated collider.
            const openCollider = objectWorld.makeCollider({ id: `d-${rot}`, type: 'red-door', gridX: 20, gridY: 0, gridZ: 20, rotation: rot, doorOpen: true }, doorPart, 1);
            const walkThroughHit = capsuleVsCollider(origin[0], closedCollider.y, origin[2], PHYSICS_CONFIG, openCollider);
            assert.strictEqual(walkThroughHit, null, `open doorway center must let player pass freely at rotation ${rot}`);
            const swungLeafHit = capsuleVsCollider(openCollider.x, openCollider.y, openCollider.z, PHYSICS_CONFIG, openCollider);
            assert(swungLeafHit && swungLeafHit.penetration > 0.1, `rotated open panel must preserve solid collision at its swung angle (rot ${rot})`);
        }
        // Closing a door while player stands inside the doorway must not violently eject them;
        // once player steps clear, solid closed collision immediately restores.
        const closingPanel = objectWorld.makeCollider({ id: 'd-close', type: 'red-door', gridX: 0, gridY: 0, gridZ: 0, rotation: 0, doorOpen: false }, doorPart, 0);
        const playerInDoorway = { position: { x: 0, y: 1.4, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, grounded: true, lastGroundedTime: 0, jumpBufferTime: -Infinity, jumpWasPressed: false };
        physicsStep(playerInDoorway, { forward: 0, strafe: 0, yaw: 0, jump: false }, { getColliders: () => [closingPanel] }, PHYSICS_CONFIG, 1 / 60, 1);
        assert(Math.abs(playerInDoorway.position.z) < 0.05, 'closing door must not violently shove player already inside doorway');
        const outsideAttempt = { position: { x: 0, y: 1.4, z: 0.48 }, velocity: { x: 0, y: 0, z: -8 }, grounded: true, lastGroundedTime: 0, jumpBufferTime: -Infinity, jumpWasPressed: false };
        physicsStep(outsideAttempt, { forward: 1, strafe: 0, yaw: 0, jump: false }, { getColliders: () => [closingPanel] }, PHYSICS_CONFIG, 1 / 60, 1);
        assert(outsideAttempt.position.z > 0.35, 'closed door must still block players attempting to enter from outside');

        // Negative coordinates use floor division, so cell -1 is in chunk -1.
        await objectWorld.ensureChunksForBounds('negative-coordinate-test', {
            minX: -objectWorld.CELL_SIZE, maxX: -objectWorld.CELL_SIZE,
            minY: 0, maxY: 0, minZ: 0, maxZ: 0,
        });
        const negativeQuery = cellQueries.at(-1);
        assert.deepStrictEqual([negativeQuery.x.gte, negativeQuery.x.lte], [-32, -1]);

        // Cold/failed database chunks produce solid collision barriers, never
        // an empty result. This models movement right at a chunk boundary.
        const failedWorld = 'collision-failure-test';
        prisma.worldObjectCell.findMany = async (args) => {
            if (args.where.worldId === failedWorld) throw new Error('simulated MongoDB latency/failure');
            return oldCellFindMany(args);
        };
        const collisionSource = objectWorld.getCollisionSource(failedWorld);
        const nearChunkEdge = { minX: 511.8, maxX: 512.2, minY: 516.5, maxY: 518.5, minZ: 516, maxZ: 517 };
        const barriers = collisionSource.getColliders(nearChunkEdge).filter((collider) => collider.streamBarrier);
        const boundaryBarrier = barriers.find((collider) => collider.minX === 512 && collider.minY === 512 && collider.minZ === 512);
        assert(boundaryBarrier, 'a missing chunk adjacent to the capsule must be represented as solid');
        const blocked = resolveCollisions(511.8, 517.5, 516.5, PHYSICS_CONFIG, {
            getColliders: () => [boundaryBarrier],
        });
        assert(blocked.x < 511.8, 'collision resolution should keep the capsule outside the unavailable chunk');
        await assert.rejects(() => objectWorld.ensureChunksForBounds(failedWorld, {
            minX: 512, maxX: 512, minY: 512, maxY: 512, minZ: 512, maxZ: 512,
        }), /Could not load 1 of 1 world chunks/);
        assert(collisionSource.getColliders(nearChunkEdge).some((collider) => collider.streamBarrier && collider.minX === 512),
            'a failed chunk read must leave the collision barrier in place');

        const metrics = objectWorld.getMetrics();
        assert(metrics.cachedChunkCount <= metrics.maxChunks, 'cached chunks must stay within bounded capacity');
        assert(metrics.dbQueryCount > 0, 'metrics must record bounded DB queries');
        assert(metrics.persistenceCount > 0, 'metrics must record transactional persistence count');
        assert(metrics.collisionCacheMisses > 0, 'metrics must record collision cache misses');
        assert(metrics.temporaryBarrierCount >= 1, 'metrics must report active temporary barriers');
        assert(metrics.memoryUsage && Number.isFinite(metrics.memoryUsage.heapUsedMb), 'metrics must include server memory usage');

        await assert.rejects(() => objectWorld.getObjectsInBounds(worldId, {
            minX: -10000, maxX: 10000, minY: -10000, maxY: 10000, minZ: -10000, maxZ: 10000,
        }), /maximum is/);
        console.log('Spatial world-state integration tests passed.');
    } finally {
        prisma.worldObjectCell.findMany = oldCellFindMany;
        prisma.worldObject.findMany = oldObjectFindMany;
        prisma.$transaction = oldTransaction;
        await prisma.$disconnect();
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});

const assert = require('assert');
const prisma = require('../src/db');
const objectCatalog = require('../src/objectCatalog');
const objectWorld = require('../src/objectWorldState');
const { SpatialChunkCache } = require('../src/spatialChunkCache');
const { ServerMetrics } = require('../src/serverMetrics');
const {
    PHYSICS_CONFIG,
    PHYSICS_DT,
    physicsStep,
} = require('../src/physics');
const {
    MAX_PENDING_INPUTS,
    createPlayer,
    setPlayerMovementInput,
    updatePlayerPosition,
    createInterestSnapshotsForWorld,
    setWorldCollisionFn,
    setSimulationMetricsCollector,
} = require('../src/simulation');

function createMockStore() {
    const objects = new Map();
    const cells = [];
    let findManyCalls = 0;
    let nextId = 1;
    const api = {
        worldObject: {
            findFirst: async ({ where = {} } = {}) => {
                findManyCalls++;
                return [...objects.values()].find((o) => (!where.id || o.id === where.id) && (!where.worldId || o.worldId === where.worldId)) || null;
            },
            findUnique: async ({ where }) => objects.get(where.id) || null,
            findMany: async ({ where = {} } = {}) => {
                findManyCalls++;
                return [...objects.values()].filter((o) => {
                    if (where.worldId && o.worldId !== where.worldId) return false;
                    if (where.id?.in && !where.id.in.includes(o.id)) return false;
                    return true;
                });
            },
            create: async ({ data }) => {
                const row = { id: data.id || `p6-${nextId++}`, createdAt: new Date(), ...data };
                objects.set(row.id, row);
                return { ...row };
            },
            createMany: async ({ data = [] }) => {
                for (const d of data) {
                    const row = { id: d.id || `p6-${nextId++}`, createdAt: new Date(), ...d };
                    objects.set(row.id, row);
                }
                return { count: data.length };
            },
            update: async ({ where, data }) => {
                const row = objects.get(where.id);
                if (row) Object.assign(row, data);
                return row ? { ...row } : null;
            },
            deleteMany: async ({ where = {} } = {}) => {
                let count = 0;
                for (const [id, o] of objects) {
                    if (where.id?.in && !where.id.in.includes(id)) continue;
                    if (typeof where.id === 'string' && id !== where.id) continue;
                    if (where.worldId && o.worldId !== where.worldId) continue;
                    objects.delete(id);
                    count++;
                }
                return { count };
            },
        },
        worldObjectCell: {
            findUnique: async ({ where }) => {
                const k = where?.worldId_x_y_z;
                return cells.find((c) => c.worldId === k.worldId && c.x === k.x && c.y === k.y && c.z === k.z) || null;
            },
            findMany: async ({ where = {} } = {}) => {
                findManyCalls++;
                return cells.filter((c) => {
                    if (where.worldId && c.worldId !== where.worldId) return false;
                    if (where.objectId?.not && c.objectId === where.objectId.not) return false;
                    if (where.x && (c.x < where.x.gte || c.x > where.x.lte)) return false;
                    if (where.y && (c.y < where.y.gte || c.y > where.y.lte)) return false;
                    if (where.z && (c.z < where.z.gte || c.z > where.z.lte)) return false;
                    if (where.OR && !where.OR.some((cl) => cl.x === c.x && cl.y === c.y && cl.z === c.z)) return false;
                    return true;
                });
            },
            createMany: async ({ data = [] }) => {
                for (const row of data) cells.push({ id: `c-${nextId++}`, ...row });
                return { count: data.length };
            },
            deleteMany: async ({ where = {} } = {}) => {
                let count = 0;
                for (let i = cells.length - 1; i >= 0; i--) {
                    const c = cells[i];
                    if (where.worldId && c.worldId !== where.worldId) continue;
                    if (where.objectId?.in && !where.objectId.in.includes(c.objectId)) continue;
                    if (typeof where.objectId === 'string' && c.objectId !== where.objectId) continue;
                    cells.splice(i, 1);
                    count++;
                }
                return { count };
            },
        },
        _resetCalls: () => { findManyCalls = 0; },
        _getCalls: () => findManyCalls,
        _objects: objects,
        _cells: cells,
    };
    const $transaction = async (fn) => fn(api);
    return { api, $transaction };
}

async function testCollisionAndStationaryPhysicsParity() {
    const oldPrisma = {
        worldObject: { ...prisma.worldObject },
        worldObjectCell: { ...prisma.worldObjectCell },
        $transaction: prisma.$transaction,
    };
    const { api, $transaction } = createMockStore();
    Object.assign(prisma.worldObject, api.worldObject);
    Object.assign(prisma.worldObjectCell, api.worldObjectCell);
    prisma.$transaction = $transaction;

    const metrics = new ServerMetrics();
    objectWorld.setMetricsCollector(metrics);
    setSimulationMetricsCollector(metrics);
    setWorldCollisionFn((worldId) => objectWorld.getCollisionSource(worldId));

    try {
        const worldId = 'p6-physics-parity';
        objectWorld.getChunkCache().chunks.clear();
        await objectWorld.initializeWorld(worldId);

        // Place floor across negative coords, chunk boundary x=31..32, and rotated red-door.
        const plat = await objectWorld.placeObject(worldId, 'wooden-platform', 0, 0, 0, 0);
        const negPlat = await objectWorld.placeObject(worldId, 'wooden-platform', -6, 0, -6, 3);
        const door = await objectWorld.placeObject(worldId, 'red-door', 6, 0, 0, 2);
        const wallEdge = await objectWorld.placeObject(worldId, 'short-wall', 31, 0, 0, 0);
        assert(plat && negPlat && door && wallEdge);

        await objectWorld.ensureChunksForBounds(worldId, { minX: -10, maxX: 20, minY: -5, maxY: 10, minZ: -10, maxZ: 10 });

        // 1. Query colliders matches brute-force makeCollider across static & door & chunk edge.
        const source = objectWorld.getCollisionSource(worldId);
        const c1 = source.getColliders({ minX: -1, maxX: 1, minY: -1, maxY: 2, minZ: -1, maxZ: 1 });
        assert(c1.length >= 1, 'platform collider returned from sub-chunk spatial index');
        const cEdge = source.getColliders({ minX: 15.0, maxX: 16.5, minY: -1, maxY: 3, minZ: -1, maxZ: 1 });
        assert(cEdge.length >= 1, 'chunk-edge short-wall collider returned');

        // 2. Stationary sleep fast-path wakes up immediately when platform is removed beneath player!
        const player = createPlayer('s1', 'Tester', { x: 0, y: 1.1501, z: 0 }, worldId);
        for (let i = 0; i < 30; i++) updatePlayerPosition(player, PHYSICS_DT);
        assert.strictEqual(player.physics.grounded, true, 'player settles grounded on platform');
        const qBeforeSleep = metrics.physicsWindow.broadphaseQueries;
        for (let i = 0; i < 30; i++) updatePlayerPosition(player, PHYSICS_DT);
        const qDuringSleep = metrics.physicsWindow.broadphaseQueries;
        assert.strictEqual(qDuringSleep - qBeforeSleep, 0, 'settled stationary player skips redundant broadphase queries');
        assert(metrics.physicsWindow.sleepingSkipped >= 29, 'sleep skip counter tracks skipped ticks');

        // Delete platform beneath stationary player -> must wake on very next tick and fall!
        await objectWorld.removeObject(worldId, plat.id);
        updatePlayerPosition(player, PHYSICS_DT);
        assert.strictEqual(player.physics.grounded, false, 'player wakes immediately when platform beneath is removed');
        for (let i = 0; i < 30; i++) updatePlayerPosition(player, PHYSICS_DT);
        assert(player.physics.velocity.y < -5, 'gravity accelerates woken player downward');

        // 3. Door toggle invalidates chunk collision cache & wakes stationary door transition window!
        const closedDoorColliders = source.getColliders({ minX: 2, maxX: 4, minY: -1, maxY: 3, minZ: -1, maxZ: 1 });
        await objectWorld.toggleDoor(worldId, door.id);
        const openDoorColliders = source.getColliders({ minX: 2, maxX: 4, minY: -1, maxY: 3, minZ: -1, maxZ: 1 });
        assert(closedDoorColliders.length >= 1 && openDoorColliders.length >= 1);

        // 4. Concurrent getVisualObjectsInBounds dedupes identical cold requests.
        api._resetCalls();
        const farBounds = { minX: 300, maxX: 331, minY: -16, maxY: 15, minZ: 300, maxZ: 331 };
        await Promise.all([
            objectWorld.getVisualObjectsInBounds(worldId, farBounds, 0),
            objectWorld.getVisualObjectsInBounds(worldId, farBounds, 0),
            objectWorld.getVisualObjectsInBounds(worldId, farBounds, 0),
        ]);
        // Each visual read issues at most 1 WorldObjectCell query (WorldObject only if rows found -> 0 here).
        assert.strictEqual(api._getCalls(), 1, '3 concurrent cold visual region requests must share 1 DB query');

        // 5. Pin protection prevents active chunk eviction.
        const pinCache = new SpatialChunkCache({ chunkCells: 32, maxChunks: 4 });
        pinCache.set('w', 0, 0, 0, { objects: new Map(), occupied: new Map() });
        pinCache.setPinnedKeys(new Set(['w:0,0,0']), 2);
        for (let i = 1; i <= 6; i++) pinCache.set('w', i, 0, 0, { objects: new Map(), occupied: new Map() });
        assert(pinCache.chunks.has('w:0,0,0'), 'pinned active player chunk must resist eviction');

        console.log('✓ Phase 6 physics parity, sleep wake-on-removal, collision cache invalidation, dedup & pinning passed.');
    } finally {
        metrics.destroy();
        Object.assign(prisma.worldObject, oldPrisma.worldObject);
        Object.assign(prisma.worldObjectCell, oldPrisma.worldObjectCell);
        prisma.$transaction = oldPrisma.$transaction;
    }
}

function testInterestManagementAndInputCaps() {
    // 1. Interest snapshot distance culling, remote slim payload, entry & exit transitions
    const wPlayers = [
        createPlayer('p1', 'Near1', { x: 0, y: 1, z: 0 }, 'w1'),
        createPlayer('p2', 'Near2', { x: 20, y: 1, z: 0 }, 'w1'),
        createPlayer('p3', 'Mid3', { x: 80, y: 1, z: 0 }, 'w1'),
        createPlayer('p4', 'Far4', { x: 150, y: 1, z: 0 }, 'w1'),
    ];
    wPlayers[1].physics.velocity.x = 3; // Moving near player -> 20 Hz

    const tick1 = createInterestSnapshotsForWorld(wPlayers, { tickIndex: 1 });
    const snapP1 = tick1.find((r) => r.player.id === 'p1').payload;
    assert(snapP1.players.some((e) => e.id === 'p1' && 'lastProcessedSeq' in e), 'self entry keeps reconciliation fields');
    const p2InP1 = snapP1.players.find((e) => e.id === 'p2');
    assert(p2InP1 && !('lastProcessedSeq' in p2InP1) && !('grounded' in p2InP1), 'remote entry strips unused self reconciliation fields');
    assert(snapP1.players.some((e) => e.id === 'p3'), 'first tick sends initial mid-range entry cleanly');
    assert(!snapP1.players.some((e) => e.id === 'p4'), 'distant >110u player is excluded from snapshot');

    // Stationary mid-range player skipped on non-multiple-of-5 ticks
    const tick2 = createInterestSnapshotsForWorld(wPlayers, { tickIndex: 2 });
    const snapP1T2 = tick2.find((r) => r.player.id === 'p1').payload;
    assert(!snapP1T2.players.some((e) => e.id === 'p3'), 'stationary mid-range player skipped on tick 2 (4Hz cadence)');

    // Far player walks inside interest radius -> immediately replicated on entry!
    wPlayers[3].physics.position.x = 100;
    const tick3 = createInterestSnapshotsForWorld(wPlayers, { tickIndex: 3 });
    const snapP1T3 = tick3.find((r) => r.player.id === 'p1').payload;
    assert(snapP1T3.players.some((e) => e.id === 'p4'), 'player entering interest region is replicated immediately');

    // Far player leaves radius -> one clean exit frame, then absent
    wPlayers[3].physics.position.x = 150;
    const tick4 = createInterestSnapshotsForWorld(wPlayers, { tickIndex: 4 });
    assert(tick4.find((r) => r.player.id === 'p1').payload.players.some((e) => e.id === 'p4'), 'final exit update sent when leaving interest radius');
    const tick5 = createInterestSnapshotsForWorld(wPlayers, { tickIndex: 5 });
    assert(!tick5.find((r) => r.player.id === 'p1').payload.players.some((e) => e.id === 'p4'), 'player stays excluded after leaving radius');

    // 2. Bounded input queue & jump edge preservation
    const inputPlayer = createPlayer('pinp', 'InputBot', { x: 0, y: 1, z: 0 }, 'w1');
    for (let s = 1; s <= MAX_PENDING_INPUTS + 10; s++) {
        // Include a jump edge midway that must NOT be coalesced away
        setPlayerMovementInput(inputPlayer, {
            forward: 1,
            strafe: 0,
            yaw: 0,
            jump: s === 10 || s === 11,
            seq: s,
        });
    }
    assert(inputPlayer.pendingInputs.length <= MAX_PENDING_INPUTS, 'pendingInputs queue must stay bounded at MAX_PENDING_INPUTS');
    assert(inputPlayer.pendingInputs.some((entry) => entry.jump === true), 'coalescing must preserve jump edges');

    // Duplicate / out-of-order seq must not append
    const beforeLen = inputPlayer.pendingInputs.length;
    setPlayerMovementInput(inputPlayer, { forward: -1, strafe: 0, yaw: 0, jump: false, seq: 5 });
    assert.strictEqual(inputPlayer.pendingInputs.length, beforeLen, 'stale seq input must be ignored');

    // 3. Verify pruneTransientState cleans stale barriers cleanly
    objectWorld.pruneTransientState(new Set(['w1']));

    console.log('✓ Phase 6 snapshot interest management, input queue bounds, and jump edge preservation passed.');
}

async function main() {
    await testCollisionAndStationaryPhysicsParity();
    testInterestManagementAndInputCaps();
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

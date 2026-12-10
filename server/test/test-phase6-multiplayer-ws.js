// Isolated multi-client Socket.IO integration tests covering Phase 6M + permission invalidation + rate limiting.
const assert = require('assert');
const {
    startIsolatedTestServer,
    SyntheticSocketClient,
} = require('../scripts/load-test-harness');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(fn, timeoutMs = 4000, stepMs = 40) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const res = await fn();
        if (res) return res;
        await sleep(stepMs);
    }
    throw new Error('Timeout waiting for condition');
}

async function main() {
    const env = await startIsolatedTestServer({ userCount: 3, extraWorldCount: 1, quiet: true });
    let alice = null;
    let aliceClone = null;
    let bob = null;

    try {
        alice = new SyntheticSocketClient(env.port, { userId: env.users[0].id });
        bob = new SyntheticSocketClient(env.port, { userId: env.users[1].id });

        let bobJoinedSawAlice = false;
        let aliceSawBobJoined = false;
        let bobSawLeft = false;
        const aliceChats = [];
        const bobChats = [];
        const bobDoorEvents = [];
        const aliceSnaps = [];
        const bobSnaps = [];
        const alicePlacedBatch = [];
        const bobPlacedBatch = [];

        alice.on('player_joined', () => { aliceSawBobJoined = true; });
        bob.on('players_state', (d) => { if ((d?.players || []).length >= 1) bobJoinedSawAlice = true; });
        bob.on('player_left', () => { bobSawLeft = true; });
        alice.on('chat:message', (m) => aliceChats.push(m));
        bob.on('chat:message', (m) => bobChats.push(m));
        bob.on('object:door-state', (d) => bobDoorEvents.push(d));
        alice.on('movement_snapshot', (s) => aliceSnaps.push(s));
        bob.on('movement_snapshot', (s) => bobSnaps.push(s));
        alice.on('object:placed_batch', (b) => alicePlacedBatch.push(b));
        bob.on('object:placed_batch', (b) => bobPlacedBatch.push(b));

        await alice.connect();
        await bob.connect();
        await waitUntil(() => bobJoinedSawAlice && aliceSawBobJoined);

        // 1. Movement & remote snapshots + chat
        alice.emit('movement_input', { forward: 1, strafe: 0, yaw: 0, jump: false, seq: 1 });
        alice.emit('chat:message', { message: 'hello from alice' });
        await waitUntil(() => bobChats.some((m) => m.message === 'hello from alice') && bobSnaps.length >= 2);

        // 2. Concurrent batch building + immediate collision + door sync across clients
        const batchPromise = new Promise((resolve) => alice.on('object:place_batch_result', resolve));
        alice.emit('object:place_batch', {
            worldId: env.defaultWorld.id,
            batchId: 'mc-1',
            atomic: false,
            items: [
                { x: 10, y: 1, z: 10, type: 'wooden-platform', rotation: 0, requestId: 'a-1' },
                { x: 0, y: 1, z: -2, type: 'red-door', rotation: 0, requestId: 'a-door' },
            ],
        });
        const batchRes = await batchPromise;
        assert.strictEqual(batchRes.placed.length, 2, 'batch must persist both objects');
        await waitUntil(() => bobPlacedBatch.some((b) => b.batchId === 'mc-1'));

        // Overlapping conflict between Bob and Alice's just-placed platform
        const overlapReject = new Promise((resolve) => {
            bob.on('request_rejected', (r) => {
                if (r.requestId === 'bob-dup') resolve(r);
            });
        });
        bob.emit('object:place', { worldId: env.defaultWorld.id, x: 10, y: 1, z: 10, type: 'wooden-platform', rotation: 0, requestId: 'bob-dup' });
        const conflictMsg = await overlapReject;
        assert(conflictMsg.conflict?.blockingObjectId || /overlaps/i.test(conflictMsg.reason));

        // Door interact synchronization (Alice opens door at (0,1,-2) directly in front -> Bob receives door-state)
        const doorObj = batchRes.placed.find((o) => o.type === 'red-door');
        alice.emit('object:interact', { objectId: doorObj.id, worldId: env.defaultWorld.id, requestId: 'door-1' });
        await waitUntil(() => bobDoorEvents.some((d) => d.objectId === doorObj.id && d.isOpen === true));

        // 3. Permission cache invalidation (friendsCanEdit on ExtraWorld0 owned by user 0)
        const extraWorld = env.extraWorlds[0];
        await env.prisma.world.update({
            where: { id: extraWorld.id },
            data: { everyoneCanEdit: false, friendsCanEdit: true },
        });
        const cacheExtra = env.server.worldsById.get(extraWorld.id);
        cacheExtra.everyoneCanEdit = false;
        cacheExtra.friendsCanEdit = true;

        assert.strictEqual(await env.server.canEditWorldBase(cacheExtra, env.users[1].id), false, 'non-friend cannot edit (cached false)');
        const addFriendRes = await fetch(`http://127.0.0.1:${env.port}/api/friends/add`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-test-user-id': env.users[0].id },
            body: JSON.stringify({ targetUserId: env.users[1].id }),
        });
        assert.strictEqual(addFriendRes.status, 201, 'HTTP /api/friends/add invalidates negative permission cache');
        assert.strictEqual(await env.server.canEditWorldBase(cacheExtra, env.users[1].id), true, 'friend immediately gains permission after /api/friends/add');

        const rmFriendRes = await fetch(`http://127.0.0.1:${env.port}/api/friends/${env.users[1].id}`, {
            method: 'DELETE',
            headers: { 'x-test-user-id': env.users[0].id },
        });
        assert.strictEqual(rmFriendRes.status, 200, 'HTTP DELETE /api/friends/:id invalidates positive permission cache');
        assert.strictEqual(await env.server.canEditWorldBase(cacheExtra, env.users[1].id), false, 'revoked friend loses build permission immediately');
        // Travel Bob to ExtraWorld0 and verify world isolation!
        bob.emit('world:travel', { name: extraWorld.name });
        await waitUntil(() => bob.eventsIn > 5 && env.server.players.get(bob.sid)?.worldId === extraWorld.id);
        bobSnaps.length = 0;
        alice.emit('chat:message', { message: 'world-a-secret' });
        await sleep(160);
        assert(!bobChats.some((m) => m.message === 'world-a-secret'), 'Bob in ExtraWorld0 must not receive DefaultWorld chat');
        assert(bobSnaps.every((s) => s.players.every((p) => p.id !== alice.sid)), 'Bob in ExtraWorld0 must not receive Alice movement snapshots');

        // 4. Session replacement + reconnect + cleanup
        let aliceReplaced = false;
        alice.on('session:replaced', () => { aliceReplaced = true; });
        aliceClone = new SyntheticSocketClient(env.port, { userId: env.users[0].id });
        await aliceClone.connect();
        await waitUntil(() => aliceReplaced);

        // 5. Cleanup disconnect removes player cleanly from server
        const aliceCloneSid = aliceClone.sid;
        aliceClone.close();
        bob.close();
        await waitUntil(() => !env.server.players.has(aliceCloneSid) && env.server.players.size === 0);

        // 6. Rate-limit metric check without errors
        assert.strictEqual(typeof env.server.serverMetrics.getSnapshot().network.rateLimited, 'number');
    } finally {
        alice?.close();
        aliceClone?.close();
        bob?.close();
        await env.cleanup();
    }
    console.log('✓ Phase 6M isolated multi-client Socket.IO integration tests passed cleanly.');
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

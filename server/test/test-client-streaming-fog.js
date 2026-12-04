const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');

async function main() {
    const mod = await import(pathToFileURL(path.join(__dirname, '../public/worldStreaming.mjs')).href);
    const {
        WorldStreamingManager,
        nearestPointOnBounds,
        distanceToBounds,
        computeFogFactor,
        computeObjectFade,
    } = mod;

    // 1. Fog factor curve checks (0-25 normal, 25-40 gradual, 40+ 100%)
    assert.strictEqual(computeFogFactor(0, 25, 40), 0);
    assert.strictEqual(computeFogFactor(25, 25, 40), 0);
    const midFog = computeFogFactor(32.5, 25, 40);
    assert(midFog > 0.49 && midFog < 0.51, `Expected ~0.5 fog at 32.5u, got ${midFog}`);
    assert.strictEqual(computeFogFactor(40, 25, 40), 1);
    assert.strictEqual(computeFogFactor(55, 25, 40), 1);

    // 2. Object fade curve checks (<=40: 1.0, 45: ~0.5, >=50: 0.0)
    assert.strictEqual(computeObjectFade(0, 40, 50), 1);
    assert.strictEqual(computeObjectFade(40, 40, 50), 1);
    const midFade = computeObjectFade(45, 40, 50);
    assert(midFade > 0.49 && midFade < 0.51, `Expected ~0.5 fade at 45u, got ${midFade}`);
    assert.strictEqual(computeObjectFade(50, 40, 50), 0);
    assert.strictEqual(computeObjectFade(80, 40, 50), 0);

    // 3. Large-object bounds-based distance (must use nearest point, not origin)
    const largeBuildingBounds = { minX: 42, maxX: 88, minY: 0, maxY: 16, minZ: -10, maxZ: 10 };
    const camPos = { x: 0, y: 2, z: 0 };
    const nearest = nearestPointOnBounds(camPos, largeBuildingBounds);
    assert.deepStrictEqual(nearest, { x: 42, y: 2, z: 0 });
    const nearestDist = distanceToBounds(camPos, largeBuildingBounds);
    assert.strictEqual(nearestDist, 42, 'Distance must reflect nearest wall (42u), not origin (65u)');
    const largeBuildingFade = computeObjectFade(nearestDist, 40, 50);
    assert(largeBuildingFade > 0.85, 'Building with wall at 42u must remain mostly visible even if origin is >50u');

    // 4. Regional streaming lifecycle, deduplication, velocity priority, vertical slices & negative coords
    const stream = new WorldStreamingManager({
        regionSize: 32,
        verticalSliceHeight: 64,
        loadDistance: 72,
        unloadDistance: 96,
        evaluationMs: 300,
        maxConcurrentRequests: 4,
    });
    stream.setWorld('world-a');
    const emitted = [];
    const res1 = stream.tick({
        focus: { x: 0, y: 2, z: 0 },
        velocity: { x: 8, y: 0, z: 0 },
        now: 1000,
        emit: (req) => emitted.push(req),
    });
    assert.strictEqual(res1.requested.length, 4, 'Must respect maxConcurrentRequests = 4');
    assert(stream.pending.size === 4);

    // Repeating tick before evaluationMs does not spam requests
    const resTooSoon = stream.tick({
        focus: { x: 0, y: 2, z: 0 },
        now: 1050,
        emit: (req) => emitted.push(req),
    });
    assert.strictEqual(resTooSoon.requested.length, 0);

    // Highest priority region should be near origin / in velocity direction (+X)
    const firstReq = res1.requested[0];
    assert(firstReq.minX <= 32 && firstReq.maxX >= 0, 'Spawn region must be prioritized');

    // Boundary-spanning object returned in two adjacent region responses must only instantiate once
    const sharedObj = { id: 'obj-span-1', type: 'sofa', gridX: 64, gridY: 0, gridZ: 0, rotation: 0 };
    const req0 = res1.requested[0];
    const req1 = res1.requested[1];
    const r0Accept = stream.acceptResponse({ requestId: req0.requestId, worldId: 'world-a', objects: [sharedObj] }, 1020);
    const r1Accept = stream.acceptResponse({ requestId: req1.requestId, worldId: 'world-a', objects: [sharedObj] }, 1030);
    assert.strictEqual(r0Accept.objectsToAdd.length, 1);
    assert.strictEqual(r1Accept.objectsToAdd.length, 0, 'Spanning object in second region must not duplicate add');

    // Duplicate or stale world responses are rejected cleanly
    assert.strictEqual(stream.acceptResponse({ requestId: req0.requestId, worldId: 'world-a', objects: [] }), null);
    assert.strictEqual(stream.acceptResponse({ requestId: res1.requested[2].requestId, worldId: 'other-world', objects: [] }), null);

    // Mutation protection: deleted object in pending response must not resurrect
    const req2 = res1.requested[2];
    const req3 = res1.requested[3];
    stream.noteMutation('deleted-midflight');
    const r2Accept = stream.acceptResponse({
        requestId: req2.requestId,
        worldId: 'world-a',
        objects: [{ id: 'deleted-midflight', type: 'sofa' }, { id: 'fresh-obj', type: 'sofa' }],
    }, 1040);
    assert.deepStrictEqual(r2Accept.objectsToAdd.map((o) => o.id), ['fresh-obj']);

    // Error handling with exponential retry backoff
    const errRes = stream.acceptError({ requestId: req3.requestId, worldId: 'world-a', message: 'timeout' }, 1050);
    assert(errRes && errRes.message === 'timeout');
    assert.strictEqual(stream.pending.size, 0);

    // 5. Large-object retention & hysteresis on unload
    stream.trackObject('giant-hall', { minX: 45, maxX: 145, minY: 0, maxY: 16, minZ: 0, maxZ: 20 }, { force: true });
    // Even if focus moves to x = -15 (distance to region > 96u? Let's test explicit far move where giant-hall is still within 50u if bounds overlap, vs >50u)
    const tickKeep = stream.tick({
        focus: { x: -120, y: 2, z: 0 },
        now: 5000,
        force: true,
        canUnloadObject: (id) => id !== 'giant-hall',
        emit: () => {},
    });
    assert(!tickKeep.removedObjectIds.includes('giant-hall'), 'Large object protected by canUnloadObject must not unload');

    const tickUnload = stream.tick({
        focus: { x: -200, y: 2, z: 0 },
        now: 6000,
        force: true,
        canUnloadObject: () => true,
        emit: () => {},
    });
    assert(tickUnload.removedObjectIds.includes('obj-span-1') || !stream.knownObjects.has('obj-span-1'));
    assert(tickUnload.removedObjectIds.includes('giant-hall'), 'Object unloads once outside bounds culling range');

    // 6. Client collision safety for unloaded neighboring regions (negative coordinates too)
    stream.reset();
    stream.setWorld('world-b');
    stream.tick({ focus: { x: 0, y: 2, z: 0 }, now: 7000, force: true, emit: () => {} });
    const spawnReq = [...stream.pending.values()].find((r) => r.regionKey === 'world-b:0,0:0');
    assert(spawnReq, 'Region containing origin (0,2,0) must be requested');
    stream.acceptResponse({ requestId: spawnReq.requestId, worldId: 'world-b', objects: [] }, 7020);
    assert.strictEqual(stream.isRegionLoadedForPoint({ x: 5, y: 2, z: 5 }), true);
    assert.strictEqual(stream.isRegionLoadedForPoint({ x: -1, y: 2, z: 5 }), false);
    assert.strictEqual(stream.areRegionsReadyForRadius({ x: 0, y: 2, z: 0 }, 16, 6), false,
        'Playable readiness must not resolve when only 1 corner region of the neighborhood is loaded');

    // Crossing from loaded x=0.1 toward unloaded negative region x=-0.5 must yield a streamBarrier
    const boundaryBarriers = stream.getUnloadedRegionBarriers(
        { minX: -0.5, maxX: 0.5, minY: 1, maxY: 2.8, minZ: 4.5, maxZ: 5.5 },
        { x: 0.2, y: 1.9, z: 5.0 }
    );
    assert(boundaryBarriers.some((b) => b.streamBarrier && b.maxX === 0 && b.minX === -32),
        'Must emit temporary barrier for adjacent unloaded negative-X region');

    // Load remaining adjacent playable regions around origin
    for (let guard = 0; guard < 10 && !stream.areRegionsReadyForRadius({ x: 0, y: 2, z: 0 }, 16, 6); guard++) {
        stream.tick({ focus: { x: 0, y: 2, z: 0 }, now: 7050 + guard * 10, force: true, emit: () => {} });
        for (const req of [...stream.pending.values()]) {
            stream.acceptResponse({ requestId: req.requestId, worldId: 'world-b', objects: [] }, 7060 + guard * 10);
        }
    }
    assert.strictEqual(stream.areRegionsReadyForRadius({ x: 0, y: 2, z: 0 }, 16, 6), true,
        'Playable readiness becomes true once all regions in playable radius load');

    // 7. Reconnect & world switch reset
    stream.reconnect();
    assert.strictEqual(stream.pending.size, 0);
    const travel = stream.setWorld('world-c');
    assert.strictEqual(travel.changed, true);
    assert.strictEqual(stream.regions.size, 0);

    console.log('Client streaming, fog, bounds fading, and region barrier tests passed.');
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

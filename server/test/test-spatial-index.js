'use strict';

const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');

function aabbOverlap(a, b) {
    return (
        a.maxX >= b.minX && a.minX <= b.maxX &&
        a.maxY >= b.minY && a.minY <= b.maxY &&
        a.maxZ >= b.minZ && a.minZ <= b.maxZ
    );
}

async function runTests() {
    const { ClientSpatialIndex } = await import(
        pathToFileURL(path.resolve(__dirname, '../public/clientSpatialIndex.mjs')).href
    );

    const index = new ClientSpatialIndex({ cellSize: 4 });

    // 1. Empty query
    assert.deepStrictEqual(index.queryBounds({ minX: -5, maxX: 5, minY: -5, maxY: 5, minZ: -5, maxZ: 5 }), []);

    // 2. Negative coordinates, exact boundaries, multi-cell & large objects, vertical stacking
    const items = [
        { id: 'neg-single', minX: -7.5, maxX: -6.5, minY: -3.5, maxY: -2.5, minZ: -11.5, maxZ: -10.5 },
        { id: 'boundary-touch', minX: 4.0, maxX: 4.5, minY: 0.0, maxY: 0.5, minZ: 0.0, maxZ: 0.5 },
        { id: 'multi-cell', minX: -1.5, maxX: 5.5, minY: -0.5, maxY: 3.5, minZ: -2.5, maxZ: 5.5 },
        { id: 'large-platform', minX: -12, maxX: 14, minY: -0.25, maxY: 0.25, minZ: -10, maxZ: 12 },
        { id: 'stack-low', minX: 1, maxX: 2, minY: 0.25, maxY: 1.25, minZ: 1, maxZ: 2 },
        { id: 'stack-high', minX: 1, maxX: 2, minY: 8.5, maxY: 9.5, minZ: 1, maxZ: 2 },
    ];
    for (const item of items) index.upsert(item.id, item, item);
    assert.strictEqual(index.size, items.length);

    // Duplicate prevention across large / multi-cell objects
    {
        const out = index.queryBounds({ minX: -2, maxX: 6, minY: -1, maxY: 4, minZ: -3, maxZ: 6 });
        const ids = out.map((e) => e.id);
        assert.strictEqual(new Set(ids).size, ids.length, 'Multi-cell objects must never duplicate in query results');
        assert(ids.includes('multi-cell'));
        assert(ids.includes('large-platform'));
        assert(ids.includes('boundary-touch'));
        assert(ids.includes('stack-low'));
        assert(!ids.includes('stack-high'), 'Vertical slice isolation must exclude vertically separated objects');
        assert(!ids.includes('neg-single'));
    }

    // 3. Transform / update & removal cleans buckets cleanly (no memory leaks)
    index.upsert('multi-cell', { minX: 20, maxX: 22, minY: 0, maxY: 2, minZ: 20, maxZ: 22 }, { moved: true });
    assert.strictEqual(index.get('multi-cell').payload.moved, true);
    assert(!index.queryBounds({ minX: 0, maxX: 2, minY: 0, maxY: 2, minZ: 0, maxZ: 2 }).some((e) => e.id === 'multi-cell'));
    assert(index.queryBounds({ minX: 19, maxX: 23, minY: 0, maxY: 2, minZ: 19, maxZ: 23 }).some((e) => e.id === 'multi-cell'));

    for (const item of items) assert.strictEqual(index.remove(item.id), true);
    assert.strictEqual(index.size, 0);
    assert.strictEqual(index.bucketCount, 0, 'All spatial buckets must be pruned after removing all objects');

    // 4. World travel clear()
    index.upsert('temp', { minX: -10, maxX: -9, minY: 0, maxY: 1, minZ: -10, maxZ: -9 }, {});
    index.clear();
    assert.strictEqual(index.size, 0);
    assert.strictEqual(index.bucketCount, 0);

    // 5. Dense randomized parity test vs brute-force reference (2,500 objects across rotated/multi-cell/negative bounds)
    let seed = 1337;
    const rand = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 4294967296;
    };
    const denseObjects = [];
    for (let i = 0; i < 2500; i++) {
        const cx = (rand() - 0.5) * 90; // -45..+45 (dense core matching Somewhere)
        const cy = (rand() - 0.3) * 24;
        const cz = (rand() - 0.5) * 90;
        const rot90 = i % 2 === 1;
        const rawW = i % 19 === 0 ? 4.5 : (0.5 + rand() * 1.5);
        const rawD = i % 19 === 0 ? 3.5 : (0.5 + rand() * 1.5);
        const hx = (rot90 ? rawD : rawW) * 0.5;
        const hz = (rot90 ? rawW : rawD) * 0.5;
        const hy = (0.5 + rand() * 2.0) * 0.5;
        const obj = {
            id: `obj-${i}`,
            minX: cx - hx, maxX: cx + hx,
            minY: cy - hy, maxY: cy + hy,
            minZ: cz - hz, maxZ: cz + hz,
        };
        denseObjects.push(obj);
        index.upsert(obj.id, obj, obj);
    }

    const out = [];
    const stats = { bucketsVisited: 0, entriesTested: 0 };
    let totalExamined = 0;
    for (let q = 0; q < 500; q++) {
        const qx = (rand() - 0.5) * 100;
        const qy = (rand() - 0.3) * 26;
        const qz = (rand() - 0.5) * 100;
        const isCam = q % 4 === 0;
        const rXZ = isCam ? 2.2 : 0.35;
        const rY = isCam ? 1.2 : 0.9;
        const bounds = {
            minX: qx - rXZ, maxX: qx + rXZ,
            minY: qy - rY, maxY: qy + rY,
            minZ: qz - rXZ, maxZ: qz + rXZ,
        };
        index.queryBounds(bounds, out, stats);
        totalExamined += stats.entriesTested;

        const actualIds = out.map((e) => e.id).sort();
        const expectedIds = denseObjects.filter((o) => aabbOverlap(bounds, o)).map((o) => o.id).sort();
        assert.deepStrictEqual(actualIds, expectedIds, `Query ${q} mismatch against brute force`);
    }
    assert(totalExamined / 500 < 50, `Expected spatial query average examined << 2500, got ${totalExamined / 500}`);

    // 6. Cell-size benchmark across 2u, 4u, 8u, 16u on same 2,500-object dense dataset
    const benchResults = [];
    for (const cellSize of [2, 4, 8, 16]) {
        const testIdx = new ClientSpatialIndex({ cellSize });
        for (const obj of denseObjects) testIdx.upsert(obj.id, obj, obj);
        const qOut = [];
        const qStats = { bucketsVisited: 0, entriesTested: 0 };
        let examinedSum = 0;
        const t0 = performance.now();
        for (let q = 0; q < 2000; q++) {
            const x = ((q * 37) % 80) - 40;
            const y = ((q * 13) % 16) - 4;
            const z = ((q * 53) % 80) - 40;
            const spanXZ = q % 3 === 0 ? 2.2 : 0.35;
            const spanY = q % 3 === 0 ? 1.1 : 0.9;
            testIdx.queryBounds(
                { minX: x - spanXZ, maxX: x + spanXZ, minY: y - spanY, maxY: y + spanY, minZ: z - spanXZ, maxZ: z + spanXZ },
                qOut,
                qStats
            );
            examinedSum += qStats.entriesTested;
        }
        const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
        benchResults.push({
            cellSize,
            buckets: testIdx.bucketCount,
            avgExamined: Math.round((examinedSum / 2000) * 100) / 100,
            elapsed2000QueriesMs: elapsedMs,
        });
    }

    console.log('✓ ClientSpatialIndex negative coords, boundaries, multi-cell, rotation, stacking, pruning, and 500 brute-force parity tests passed.');
    console.log('Spatial cell-size benchmark (2,500 objects, 2,000 mixed capsule/camera queries):', JSON.stringify(benchResults));

    // 7. Multi-step physicsStep parity test (SpatialIndex + ColliderCache vs Brute-Force)
    // Covers negative coords, stacked objects, rotated geometry, jumping/landing, and toggling door openAmount
    {
        const Physics = require('../src/physics');
        const objectCatalog = require('../src/objectCatalog');
        const {
            makeClientCollider,
            buildObjectCollisionRecord,
            appendRecordCollidersInBounds,
        } = await import(
            pathToFileURL(path.resolve(__dirname, '../public/clientColliderCache.mjs')).href
        );

        const CELL_SIZE = 0.5;
        const woodDef = objectCatalog.getObject('wood_planks') || objectCatalog.OBJECT_CATALOG[0];
        const redDoorDef = objectCatalog.getObject('red_door')
            || objectCatalog.OBJECT_CATALOG.find((d) => d.interaction?.behavior === 'door');
        assert(woodDef && redDoorDef, 'Expected catalog definitions for parity test');

        const worldObjects = [];
        let oid = 1;
        // Negative + positive floor platform (-8..+8 in XZ)
        for (let gx = -16; gx <= 16; gx++) {
            for (let gz = -16; gz <= 16; gz++) {
                if (gx === 0 && gz === -4) continue; // doorway gap
                worldObjects.push({
                    id: `floor-${oid++}`,
                    type: woodDef.id,
                    gridX: gx,
                    gridY: 0,
                    gridZ: gz,
                    rotation: (gx + gz) & 3,
                });
            }
        }
        // Stacked wall + doorway with door in middle
        for (let gy = 1; gy <= 5; gy++) {
            for (let gx = -4; gx <= 4; gx++) {
                if (gx >= -1 && gx <= 1 && gy <= 4) continue; // doorway opening
                worldObjects.push({
                    id: `wall-${oid++}`,
                    type: woodDef.id,
                    gridX: gx,
                    gridY: gy,
                    gridZ: -4,
                    rotation: gy % 4,
                });
            }
        }
        const doorObj = {
            id: 'door-parity-1',
            type: redDoorDef.id,
            gridX: 0,
            gridY: 1,
            gridZ: -4,
            rotation: 1,
            doorOpen: false,
        };
        worldObjects.push(doorObj);

        const spatialIdx = new ClientSpatialIndex({ cellSize: 4 });
        for (const obj of worldObjects) {
            const def = objectCatalog.getObject(obj.type);
            const rec = buildObjectCollisionRecord(obj, def, CELL_SIZE);
            if (rec) spatialIdx.upsert(obj.id, rec.envelope, rec);
        }

        let simDoorOpenAmount = 0;
        const queryScratch = [];
        const statsScratch = { bucketsVisited: 0, entriesTested: 0 };

        const bruteForceSource = {
            getColliders(bounds, out = []) {
                out.length = 0;
                for (const obj of worldObjects) {
                    const def = objectCatalog.getObject(obj.type);
                    const origin = [obj.gridX * CELL_SIZE, obj.gridY * CELL_SIZE, obj.gridZ * CELL_SIZE];
                    for (const part of (def.colliders || [])) {
                        const c = makeClientCollider(part, origin, obj.rotation || 0, obj, simDoorOpenAmount);
                        if (!c) continue;
                        if (bounds.maxX >= c.minX && bounds.minX <= c.maxX &&
                            bounds.maxY >= c.minY && bounds.minY <= c.maxY &&
                            bounds.maxZ >= c.minZ && bounds.minZ <= c.maxZ) {
                            out.push(c);
                        }
                    }
                }
                return out;
            },
        };

        const spatialCachedSource = {
            getColliders(bounds, out = []) {
                out.length = 0;
                const entries = spatialIdx.queryBounds(bounds, queryScratch, statsScratch);
                for (let i = 0; i < entries.length; i++) {
                    appendRecordCollidersInBounds(entries[i].payload, bounds, out, () => simDoorOpenAmount);
                }
                return out;
            },
        };

        const startPos = { x: -2.2, y: 2.0, z: 2.5 };
        const stateBrute = Physics.createPhysicsState(startPos);
        const stateSpatial = Physics.createPhysicsState(startPos);
        const cfg = Physics.PHYSICS_CONFIG;
        const dt = 1 / 60;

        for (let tick = 0; tick < 240; tick++) {
            const simTime = tick * dt;
            // Animate door opening halfway through
            if (tick >= 90 && tick <= 130) {
                doorObj.doorOpen = true;
                simDoorOpenAmount = (tick - 90) / 40;
            }
            const input = {
                forward: tick < 180 ? 1 : -1,
                strafe: Math.sin(tick * 0.08) > 0.3 ? 1 : (Math.sin(tick * 0.08) < -0.3 ? -1 : 0),
                yaw: Math.sin(tick * 0.03) * 0.6,
                jump: tick === 25 || tick === 140 || tick === 190,
            };
            Physics.physicsStep(stateBrute, input, bruteForceSource, cfg, dt, simTime);
            Physics.physicsStep(stateSpatial, input, spatialCachedSource, cfg, dt, simTime);

            assert.strictEqual(stateSpatial.position.x, stateBrute.position.x, `Tick ${tick} pos.x mismatch`);
            assert.strictEqual(stateSpatial.position.y, stateBrute.position.y, `Tick ${tick} pos.y mismatch`);
            assert.strictEqual(stateSpatial.position.z, stateBrute.position.z, `Tick ${tick} pos.z mismatch`);
            assert.strictEqual(stateSpatial.velocity.x, stateBrute.velocity.x, `Tick ${tick} vel.x mismatch`);
            assert.strictEqual(stateSpatial.velocity.y, stateBrute.velocity.y, `Tick ${tick} vel.y mismatch`);
            assert.strictEqual(stateSpatial.velocity.z, stateBrute.velocity.z, `Tick ${tick} vel.z mismatch`);
            assert.strictEqual(stateSpatial.grounded, stateBrute.grounded, `Tick ${tick} grounded mismatch`);
        }
        console.log('✓ 240-tick physicsStep parity (negative coords, stacks, rotations, animating hinged door) passed identically.');
    }
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});

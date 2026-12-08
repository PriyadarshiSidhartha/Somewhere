'use strict';

const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');

async function runTests() {
    const { raycastOccupiedGrid } = await import(
        pathToFileURL(path.resolve(__dirname, '../public/gridRaycast.mjs')).href
    );

    const CELL = 0.5;
    const keyOf = (x, y, z) => `${x},${y},${z}`;

    const cells = new Map();
    const put = (x, y, z, id) => cells.set(keyOf(x, y, z), id);

    // 1. Positive, zero, negative coordinates & chunk boundaries (31 -> 32, -1 -> 0)
    put(0, 0, 0, 'origin_block');
    put(-5, -2, -7, 'neg_block');
    put(31, 4, 0, 'chunk_edge_a');
    put(32, 4, 0, 'chunk_edge_b');
    // Multi-cell object spanning negative/zero boundary
    put(-1, 2, 1, 'multi_obj');
    put(0, 2, 1, 'multi_obj');
    put(0, 3, 1, 'multi_obj');

    const normalize = (v) => {
        const len = Math.hypot(v.x, v.y, v.z);
        return { x: v.x / len, y: v.y / len, z: v.z / len };
    };

    // Hit origin block from +Y down
    {
        const hit = raycastOccupiedGrid({
            origin: { x: 0.05, y: 2.0, z: -0.05 },
            direction: { x: 0, y: -1, z: 0 },
            maxDistance: 15,
            cellSize: CELL,
            getCellObjectId: (x, y, z) => cells.get(keyOf(x, y, z)) ?? null,
        });
        assert(hit, 'Expected hit on origin block from +Y');
        assert.strictEqual(hit.objectId, 'origin_block');
        assert.strictEqual(hit.cellX, 0);
        assert.strictEqual(hit.cellY, 0);
        assert.strictEqual(hit.cellZ, 0);
        assert.deepStrictEqual(hit.normal, { x: 0, y: 1, z: 0 });
        assert(Math.abs(hit.distance - 1.75) < 1e-6, `Expected distance 1.75, got ${hit.distance}`);
        assert(Math.abs(hit.point.y - 0.25) < 1e-6);
    }

    // Hit negative block diagonally across negative region
    {
        const origin = { x: -4.0, y: 0.5, z: -2.0 };
        const targetCenter = { x: -5 * CELL, y: -2 * CELL, z: -7 * CELL }; // (-2.5, -1.0, -3.5)
        const dir = normalize({
            x: targetCenter.x - origin.x,
            y: targetCenter.y - origin.y,
            z: targetCenter.z - origin.z,
        });
        const hit = raycastOccupiedGrid({
            origin,
            direction: dir,
            maxDistance: 20,
            cellSize: CELL,
            getCellObjectId: (x, y, z) => cells.get(keyOf(x, y, z)) ?? null,
        });
        assert(hit, 'Expected diagonal hit on negative coordinates block');
        assert.strictEqual(hit.objectId, 'neg_block');
        assert.strictEqual(hit.cellX, -5);
        assert.strictEqual(hit.cellY, -2);
        assert.strictEqual(hit.cellZ, -7);
        assert(Math.abs(hit.cellCenter.x - (-2.5)) < 1e-6);
        assert(Math.abs(hit.cellCenter.y - (-1.0)) < 1e-6);
        assert(Math.abs(hit.cellCenter.z - (-3.5)) < 1e-6);
    }

    // Chunk boundary: ray from +X hits chunk_edge_b (32,4,0) first, not 31
    {
        const hit = raycastOccupiedGrid({
            origin: { x: 20.0, y: 2.0, z: 0.0 },
            direction: { x: -1, y: 0, z: 0 },
            maxDistance: 20,
            cellSize: CELL,
            getCellObjectId: (x, y, z) => cells.get(keyOf(x, y, z)) ?? null,
        });
        assert(hit, 'Expected hit across chunk boundary');
        assert.strictEqual(hit.objectId, 'chunk_edge_b');
        assert.strictEqual(hit.cellX, 32);
        assert.deepStrictEqual(hit.normal, { x: 1, y: 0, z: 0 });
        assert(Math.abs(hit.point.x - 16.25) < 1e-6);
    }

    // Multi-cell object: hitting cell (-1, 2, 1) returns that exact cell and (-X) face normal
    {
        const hit = raycastOccupiedGrid({
            origin: { x: -3.0, y: 1.0, z: 0.5 },
            direction: { x: 1, y: 0, z: 0 },
            maxDistance: 10,
            cellSize: CELL,
            getCellObjectId: (x, y, z) => cells.get(keyOf(x, y, z)) ?? null,
        });
        assert(hit, 'Expected hit on multi-cell object');
        assert.strictEqual(hit.objectId, 'multi_obj');
        assert.deepStrictEqual([hit.cellX, hit.cellY, hit.cellZ], [-1, 2, 1]);
        assert.deepStrictEqual(hit.normal, { x: -1, y: 0, z: 0 });
    }

    // Max distance cutoff respects boundary
    {
        const miss = raycastOccupiedGrid({
            origin: { x: 0, y: 5, z: 0 },
            direction: { x: 0, y: -1, z: 0 },
            maxDistance: 4.5,
            cellSize: CELL,
            getCellObjectId: (x, y, z) => cells.get(keyOf(x, y, z)) ?? null,
        });
        assert.strictEqual(miss, null, 'Should miss when cell face is beyond maxDistance');
    }

    // acceptHit predicate skips ignored objects (e.g., anchor or beyond reach)
    {
        put(0, 1, 0, 'world_anchor');
        const hit = raycastOccupiedGrid({
            origin: { x: 0, y: 3, z: 0 },
            direction: { x: 0, y: -1, z: 0 },
            maxDistance: 10,
            cellSize: CELL,
            getCellObjectId: (x, y, z) => cells.get(keyOf(x, y, z)) ?? null,
            acceptHit: (id) => id !== 'world_anchor',
        });
        assert(hit, 'Should pass through skipped anchor cell to hit origin_block underneath');
        assert.strictEqual(hit.objectId, 'origin_block');
    }

    // Exact brute-force AABB sweep parity check across randomized rays
    {
        const boxList = [];
        for (const [key, id] of cells.entries()) {
            const [gx, gy, gz] = key.split(',').map(Number);
            boxList.push({
                id,
                gx,
                gy,
                gz,
                min: [gx * CELL - CELL / 2, gy * CELL - CELL / 2, gz * CELL - CELL / 2],
                max: [gx * CELL + CELL / 2, gy * CELL + CELL / 2, gz * CELL + CELL / 2],
            });
        }
        const intersectBox = (o, d, b) => {
            let tmin = -Infinity;
            let tmax = Infinity;
            let hitAxis = -1;
            let hitSign = 0;
            const oArr = [o.x, o.y, o.z];
            const dArr = [d.x, d.y, d.z];
            for (let a = 0; a < 3; a++) {
                if (Math.abs(dArr[a]) < 1e-12) {
                    if (oArr[a] < b.min[a] || oArr[a] > b.max[a]) return null;
                } else {
                    let t1 = (b.min[a] - oArr[a]) / dArr[a];
                    let t2 = (b.max[a] - oArr[a]) / dArr[a];
                    let s1 = -1;
                    let s2 = 1;
                    if (t1 > t2) {
                        [t1, t2] = [t2, t1];
                        [s1, s2] = [s2, s1];
                    }
                    if (t1 > tmin) {
                        tmin = t1;
                        hitAxis = a;
                        hitSign = s1;
                    }
                    tmax = Math.min(tmax, t2);
                    if (tmin > tmax) return null;
                }
            }
            if (tmax < 0 || tmin < 0) return null;
            const normal = [0, 0, 0];
            normal[hitAxis] = hitSign;
            return { t: tmin, normal };
        };

        for (let i = 0; i < 60; i++) {
            const angle = (i / 60) * Math.PI * 2;
            const origin = { x: Math.cos(angle) * 4, y: 1.7 + (i % 5) * 0.13, z: Math.sin(angle) * 4 };
            const target = { x: (i % 3 === 0 ? -2.5 : 0.0), y: -0.9 + (i % 4) * 0.7, z: (i % 2 === 0 ? -3.5 : 0.5) };
            const dir = normalize({ x: target.x - origin.x, y: target.y - origin.y, z: target.z - origin.z });

            const dda = raycastOccupiedGrid({
                origin,
                direction: dir,
                maxDistance: 25,
                cellSize: CELL,
                getCellObjectId: (x, y, z) => cells.get(keyOf(x, y, z)) ?? null,
            });

            let best = null;
            for (const b of boxList) {
                const res = intersectBox(origin, dir, b);
                if (res && res.t <= 25 && (!best || res.t < best.t)) {
                    best = { ...res, b };
                }
            }

            if (!best) {
                assert.strictEqual(dda, null, `Ray ${i} missed AABB but hit DDA`);
            } else {
                assert(dda, `Ray ${i} hit AABB (${best.b.id}) but missed DDA`);
                assert.strictEqual(dda.objectId, best.b.id);
                assert.deepStrictEqual([dda.cellX, dda.cellY, dda.cellZ], [best.b.gx, best.b.gy, best.b.gz]);
                assert(Math.abs(dda.distance - best.t) < 1e-6);
                assert.deepStrictEqual([dda.normal.x, dda.normal.y, dda.normal.z], best.normal);
            }
        }
    }

    console.log('✓ 3D DDA grid raycast parity, negative coords, multi-cell, and chunk-boundary tests passed.');
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});

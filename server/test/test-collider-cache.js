'use strict';

const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');
const objectCatalog = require('../src/objectCatalog');

async function runTests() {
    const {
        makeClientCollider,
        buildObjectCollisionRecord,
        appendRecordCollidersInBounds,
    } = await import(
        pathToFileURL(path.resolve(__dirname, '../public/clientColliderCache.mjs')).href
    );
    const { ClientSpatialIndex } = await import(
        pathToFileURL(path.resolve(__dirname, '../public/clientSpatialIndex.mjs')).href
    );

    const CELL_SIZE = 0.5;
    const redDoorDef = objectCatalog.getObject('red_door') || objectCatalog.OBJECT_CATALOG.find((d) => d.interaction?.behavior === 'door');
    const woodDef = objectCatalog.getObject('wood_planks') || objectCatalog.OBJECT_CATALOG[0];
    assert(redDoorDef && woodDef, 'Expected catalog definitions for door and static block');

    // 1. Static object caching: exact shape/bounds parity + zero reallocations across repeated queries + frozen safety
    {
        const obj = { id: 'wood-1', type: woodDef.id, gridX: -4, gridY: 2, gridZ: 6, rotation: 3 };
        const rec = buildObjectCollisionRecord(obj, woodDef, CELL_SIZE);
        assert(rec && rec.staticColliders.length > 0);
        for (const c of rec.staticColliders) Object.freeze(c);

        const qBounds = { minX: -5, maxX: 5, minY: -2, maxY: 6, minZ: -2, maxZ: 8 };
        const out1 = [];
        const alloc1 = appendRecordCollidersInBounds(rec, qBounds, out1, () => 0);
        assert.strictEqual(alloc1, 0, 'Static collider query must allocate 0 new colliders');
        assert.strictEqual(out1.length, rec.staticColliders.length);

        const out2 = [];
        const alloc2 = appendRecordCollidersInBounds(rec, qBounds, out2, () => 0);
        assert.strictEqual(alloc2, 0);
        assert.strictEqual(out2[0], out1[0], 'Cached static collider identity must be reused cleanly');

        // Verify parity against direct makeClientCollider
        const origin = [obj.gridX * CELL_SIZE, obj.gridY * CELL_SIZE, obj.gridZ * CELL_SIZE];
        const expected = makeClientCollider(woodDef.colliders[0], origin, obj.rotation, obj, 0);
        assert.deepStrictEqual(
            { minX: out1[0].minX, maxX: out1[0].maxX, minY: out1[0].minY, maxY: out1[0].maxY, minZ: out1[0].minZ, maxZ: out1[0].maxZ },
            { minX: expected.minX, maxX: expected.maxX, minY: expected.minY, maxY: expected.maxY, minZ: expected.minZ, maxZ: expected.maxZ }
        );
    }

    // 2. Semi-static hingedBox door: caches when stationary, invalidates ONLY when openAmount or doorOpen changes
    {
        const doorObj = { id: 'door-1', type: redDoorDef.id, gridX: 2, gridY: 1, gridZ: -4, rotation: 5, doorOpen: false };
        let openAmount = 0;
        const rec = buildObjectCollisionRecord(doorObj, redDoorDef, CELL_SIZE);
        assert(rec && rec.hingedParts.length > 0);

        const idx = new ClientSpatialIndex({ cellSize: 4 });
        idx.upsert(doorObj.id, rec.envelope, rec);

        const sweepBounds = { minX: -2, maxX: 6, minY: -1, maxY: 6, minZ: -6, maxZ: 2 };
        const out = [];
        const a1 = appendRecordCollidersInBounds(rec, sweepBounds, out, () => openAmount);
        assert(a1 > 0, 'First door query initializes door panel cache');
        const closedRef = out.find((c) => c.isDoorPanel);
        assert(closedRef && closedRef.isDoorOpen === false);

        // Repeat stationary query -> 0 allocations, identical ref
        out.length = 0;
        const a2 = appendRecordCollidersInBounds(rec, sweepBounds, out, () => openAmount);
        assert.strictEqual(a2, 0, 'Unchanged door must allocate 0 colliders');
        assert.strictEqual(out.find((c) => c.isDoorPanel), closedRef);

        // Animate halfway open -> rebuilds panel collider without mutating closedRef
        openAmount = 0.5;
        doorObj.doorOpen = true;
        out.length = 0;
        const a3 = appendRecordCollidersInBounds(rec, sweepBounds, out, () => openAmount);
        assert(a3 > 0, 'Animating door must update cached panel collider');
        const midRef = out.find((c) => c.isDoorPanel);
        assert.notStrictEqual(midRef, closedRef);
        assert.strictEqual(closedRef.isDoorOpen, false, 'Previously returned collider must not be mutated');
        assert.strictEqual(midRef.isDoorOpen, true);

        // Envelope contains full swing arc at all angles 0..1
        for (const t of [0, 0.25, 0.5, 0.75, 1]) {
            openAmount = t;
            const entries = [];
            idx.queryBounds(sweepBounds, entries);
            assert.strictEqual(entries.length, 1);
            const panels = [];
            appendRecordCollidersInBounds(entries[0].payload, entries[0].payload.envelope, panels, () => t);
            assert(panels.some((c) => c.isDoorPanel), `Door envelope must cover swing angle t=${t}`);
        }
    }

    console.log('✓ Static & semi-static collider cache reuse, non-mutation, door invalidation, and swing envelope tests passed.');
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});

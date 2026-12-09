'use strict';

const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');

function createMockTHREE() {
    class Vector3 {
        constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
        set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
        copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
        multiplyScalar(s) { this.x *= s; this.y *= s; this.z *= s; return this; }
        add(v) { this.x += v.x; this.y += v.y; this.z += v.z; return this; }
        distanceTo(v) { return Math.hypot(this.x - v.x, this.y - v.y, this.z - v.z); }
        applyMatrix4(m) {
            const e = m.elements;
            const x = this.x, y = this.y, z = this.z;
            const w = 1 / (e[3] * x + e[7] * y + e[11] * z + e[15]);
            this.x = (e[0] * x + e[4] * y + e[8] * z + e[12]) * w;
            this.y = (e[1] * x + e[5] * y + e[9] * z + e[13]) * w;
            this.z = (e[2] * x + e[6] * y + e[10] * z + e[14]) * w;
            return this;
        }
    }

    class Quaternion {
        constructor(x = 0, y = 0, z = 0, w = 1) { this.x = x; this.y = y; this.z = z; this.w = w; }
        setFromAxisAngle(axis, angle) {
            const half = angle / 2;
            const s = Math.sin(half);
            this.x = axis.x * s; this.y = axis.y * s; this.z = axis.z * s; this.w = Math.cos(half);
            return this;
        }
    }

    class Matrix4 {
        constructor() {
            this.elements = new Float32Array([
                1, 0, 0, 0,
                0, 1, 0, 0,
                0, 0, 1, 0,
                0, 0, 0, 1,
            ]);
        }
        identity() {
            this.elements.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
            return this;
        }
        clone() {
            const m = new Matrix4();
            m.elements.set(this.elements);
            return m;
        }
        copy(m) {
            this.elements.set(m.elements);
            return this;
        }
        fromArray(arr, offset = 0) {
            for (let i = 0; i < 16; i++) this.elements[i] = arr[offset + i];
            return this;
        }
        toArray(arr, offset = 0) {
            for (let i = 0; i < 16; i++) arr[offset + i] = this.elements[i];
            return arr;
        }
        makeScale(x, y, z) {
            this.identity();
            this.elements[0] = x; this.elements[5] = y; this.elements[10] = z;
            return this;
        }
        compose(pos, q, scale) {
            const te = this.elements;
            const x = q.x, y = q.y, z = q.z, w = q.w;
            const x2 = x + x, y2 = y + y, z2 = z + z;
            const xx = x * x2, xy = x * y2, xz = x * z2;
            const yy = y * y2, yz = y * z2, zz = z * z2;
            const wx = w * x2, wy = w * y2, wz = w * z2;
            const sx = scale.x, sy = scale.y, sz = scale.z;
            te[0] = (1 - (yy + zz)) * sx; te[1] = (xy + wz) * sx; te[2] = (xz - wy) * sx; te[3] = 0;
            te[4] = (xy - wz) * sy; te[5] = (1 - (xx + zz)) * sy; te[6] = (yz + wx) * sy; te[7] = 0;
            te[8] = (xz + wy) * sz; te[9] = (yz - wx) * sz; te[10] = (1 - (xx + yy)) * sz; te[11] = 0;
            te[12] = pos.x; te[13] = pos.y; te[14] = pos.z; te[15] = 1;
            return this;
        }
        multiply(m) {
            const ae = this.elements, be = m.elements;
            const out = new Float32Array(16);
            for (let row = 0; row < 4; row++) {
                for (let col = 0; col < 4; col++) {
                    out[col * 4 + row] =
                        ae[0 * 4 + row] * be[col * 4 + 0] +
                        ae[1 * 4 + row] * be[col * 4 + 1] +
                        ae[2 * 4 + row] * be[col * 4 + 2] +
                        ae[3 * 4 + row] * be[col * 4 + 3];
                }
            }
            this.elements.set(out);
            return this;
        }
    }

    class Sphere {
        constructor(center = new Vector3(), radius = -1) { this.center = center; this.radius = radius; }
        clone() { return new Sphere(new Vector3(this.center.x, this.center.y, this.center.z), this.radius); }
    }

    class Box3 {
        constructor(min = new Vector3(Infinity, Infinity, Infinity), max = new Vector3(-Infinity, -Infinity, -Infinity)) {
            this.min = min; this.max = max;
        }
        makeEmpty() {
            this.min.set(Infinity, Infinity, Infinity);
            this.max.set(-Infinity, -Infinity, -Infinity);
            return this;
        }
        isEmpty() {
            return (this.max.x < this.min.x) || (this.max.y < this.min.y) || (this.max.z < this.min.z);
        }
        clone() {
            return new Box3(new Vector3(this.min.x, this.min.y, this.min.z), new Vector3(this.max.x, this.max.y, this.max.z));
        }
        expandByPoint(p) {
            this.min.x = Math.min(this.min.x, p.x); this.min.y = Math.min(this.min.y, p.y); this.min.z = Math.min(this.min.z, p.z);
            this.max.x = Math.max(this.max.x, p.x); this.max.y = Math.max(this.max.y, p.y); this.max.z = Math.max(this.max.z, p.z);
            return this;
        }
        setFromObject(root) {
            this.makeEmpty();
            root.traverse((n) => {
                if (!n.isMesh || !n.geometry) return;
                if (!n.geometry.boundingBox) n.geometry.computeBoundingBox();
                const b = n.geometry.boundingBox;
                const p = new Vector3();
                for (const x of [b.min.x, b.max.x]) {
                    for (const y of [b.min.y, b.max.y]) {
                        for (const z of [b.min.z, b.max.z]) {
                            p.set(x, y, z).applyMatrix4(n.matrixWorld);
                            this.expandByPoint(p);
                        }
                    }
                }
            });
            return this;
        }
        getCenter(target = new Vector3()) {
            return target.set((this.min.x + this.max.x) * 0.5, (this.min.y + this.max.y) * 0.5, (this.min.z + this.max.z) * 0.5);
        }
        getBoundingSphere(target = new Sphere()) {
            this.getCenter(target.center);
            target.radius = Math.hypot(
                this.max.x - this.min.x,
                this.max.y - this.min.y,
                this.max.z - this.min.z
            ) * 0.5;
            return target;
        }
    }

    class BufferGeometry {
        constructor(positions, indices) {
            this.positions = new Float32Array(positions);
            this.indices = indices ? new Uint16Array(indices) : null;
            this.boundingBox = null;
            this.disposedCount = 0;
        }
        clone() {
            const g = new BufferGeometry(this.positions, this.indices);
            g.boundingBox = this.boundingBox ? this.boundingBox.clone() : null;
            return g;
        }
        getIndex() {
            if (!this.indices) return null;
            return { array: this.indices, needsUpdate: false };
        }
        getAttribute(name) {
            if (name === 'position') return { array: this.positions, itemSize: 3, count: this.positions.length / 3, needsUpdate: false };
            return null;
        }
        applyMatrix4(m) {
            const v = new Vector3();
            for (let i = 0; i < this.positions.length; i += 3) {
                v.set(this.positions[i], this.positions[i + 1], this.positions[i + 2]).applyMatrix4(m);
                this.positions[i] = v.x; this.positions[i + 1] = v.y; this.positions[i + 2] = v.z;
            }
            this.computeBoundingBox();
        }
        computeBoundingBox() {
            const b = new Box3();
            const v = new Vector3();
            for (let i = 0; i < this.positions.length; i += 3) {
                b.expandByPoint(v.set(this.positions[i], this.positions[i + 1], this.positions[i + 2]));
            }
            this.boundingBox = b;
        }
        computeBoundingSphere() {}
        dispose() { this.disposedCount++; }
    }

    class Material {
        constructor(opts = {}) {
            this.transparent = Boolean(opts.transparent);
            this.opacity = opts.opacity ?? 1;
            this.depthWrite = opts.depthWrite !== false;
            this.fog = true;
            this.userData = {};
            this.disposedCount = 0;
        }
        clone() { return new Material({ transparent: this.transparent, opacity: this.opacity, depthWrite: this.depthWrite }); }
        dispose() { this.disposedCount++; }
    }

    class Group {
        constructor() {
            this.position = new Vector3();
            this.scale = new Vector3(1, 1, 1);
            this.matrixWorld = new Matrix4();
            this.children = [];
            this.userData = {};
        }
        add(child) { this.children.push(child); }
        updateMatrixWorld() {
            this.matrixWorld.identity();
            this.matrixWorld.elements[0] = this.scale.x;
            this.matrixWorld.elements[5] = this.scale.y;
            this.matrixWorld.elements[10] = this.scale.z;
            this.matrixWorld.elements[12] = this.position.x;
            this.matrixWorld.elements[13] = this.position.y;
            this.matrixWorld.elements[14] = this.position.z;
            for (const c of this.children) c.updateMatrixWorld?.(this.matrixWorld);
        }
        traverse(fn) {
            fn(this);
            for (const c of this.children) c.traverse(fn);
        }
        clone() {
            const g = new Group();
            g.position.copy(this.position);
            g.scale.copy(this.scale);
            for (const c of this.children) g.add(c.clone());
            return g;
        }
    }

    class Mesh {
        constructor(geometry, material) {
            this.isMesh = true;
            this.geometry = geometry;
            this.material = material;
            this.position = new Vector3();
            this.matrixWorld = new Matrix4();
            this.userData = {};
        }
        updateMatrixWorld(parentMatrix) {
            this.matrixWorld.identity();
            this.matrixWorld.elements[12] = this.position.x + (parentMatrix ? parentMatrix.elements[12] : 0);
            this.matrixWorld.elements[13] = this.position.y + (parentMatrix ? parentMatrix.elements[13] : 0);
            this.matrixWorld.elements[14] = this.position.z + (parentMatrix ? parentMatrix.elements[14] : 0);
        }
        traverse(fn) { fn(this); }
        clone() {
            const m = new Mesh(this.geometry, this.material);
            m.position.copy(this.position);
            return m;
        }
    }

    class InstancedMesh {
        constructor(geometry, material, capacity) {
            this.isMesh = true;
            this.isInstancedMesh = true;
            this.geometry = geometry;
            this.material = material;
            this.count = capacity;
            this.instanceMatrix = { array: new Float32Array(capacity * 16), needsUpdate: false };
            this.boundingBox = null;
            this.boundingSphere = null;
            this.userData = {};
            this.disposed = false;
        }
        setMatrixAt(i, m) { m.toArray(this.instanceMatrix.array, i * 16); }
        getMatrixAt(i, m) { m.fromArray(this.instanceMatrix.array, i * 16); }
        updateMatrix() {}
        updateMatrixWorld() {}
        dispose() { this.disposed = true; }
    }

    class Scene {
        constructor() { this.children = new Set(); }
        add(obj) { this.children.add(obj); }
        remove(obj) { this.children.delete(obj); }
    }

    return { Vector3, Quaternion, Matrix4, Sphere, Box3, BufferGeometry, Material, Group, Mesh, InstancedMesh, Scene };
}

async function runTests() {
    const {
        extractStaticAssetTemplate,
        StaticInstancingManager,
    } = await import(
        pathToFileURL(path.resolve(__dirname, '../public/staticInstancing.mjs')).href
    );

    const THREE = createMockTHREE();

    // Helper: create mock GLTF with 2 child meshes (multi-primitive like table-carpet)
    const geomA = new THREE.BufferGeometry([
        -0.5, 0, -0.5, 0.5, 0, -0.5, 0, 1, 0.5,
    ], [0, 1, 2]);
    const geomB = new THREE.BufferGeometry([
        -0.25, 0.5, -0.25, 0.25, 0.5, -0.25, 0, 0.75, 0.25,
    ], [0, 1, 2]);
    const srcMatA = new THREE.Material();
    const srcMatB = new THREE.Material();

    const multiRoot = new THREE.Group();
    const mA = new THREE.Mesh(geomA, srcMatA);
    const mB = new THREE.Mesh(geomB, srcMatB);
    mB.position.set(0.2, 0.1, 0);
    multiRoot.add(mA);
    multiRoot.add(mB);

    const staticDef = { id: 'table-carpet', visual: { kind: 'gltf', assetUrl: '/custom-objects/TableCarpet.glb', offset: [0.5, 0, 0.5] } };

    // 1. Ineligible checks: animations (door), lights (lamp), skinned mesh
    assert.strictEqual(extractStaticAssetTemplate(THREE, { scene: multiRoot, animations: [{}] }, staticDef), null, 'Animated GLTF must not instance');
    assert.strictEqual(extractStaticAssetTemplate(THREE, { scene: multiRoot, animations: [] }, { ...staticDef, lights: [{}] }), null, 'Light fixture must not instance');
    assert.strictEqual(extractStaticAssetTemplate(THREE, { scene: multiRoot, animations: [] }, { ...staticDef, interaction: { behavior: 'door' } }), null, 'Door must not instance');

    // 2. Valid multi-primitive template extraction & shared prototype material
    let setupCalls = 0;
    const template = extractStaticAssetTemplate(THREE, { scene: multiRoot, animations: [] }, staticDef, {
        setupMaterial: () => { setupCalls++; },
        sharedOpaqueFadeUniform: { value: 1.0 },
    });
    assert(template && template.primitives.length === 2);
    assert.strictEqual(setupCalls, 2);
    assert.strictEqual(template.primitives[0].unflipped.geometry, geomA, 'Must share unflipped source geometry directly');

    // Verify flipped variant reverses index winding cleanly and preserves positive geometry bounds
    const flippedVariant = template.primitives[0].getVariant(true);
    assert.deepStrictEqual(Array.from(flippedVariant.geometry.indices), [0, 2, 1], 'Flipped variant must reverse triangle winding');

    // 3. Spatial batching, capacity growth, swap-and-pop compaction, negative coords, and resource ownership
    const scene = new THREE.Scene();
    const manager = new StaticInstancingManager({
        THREE,
        scene,
        cellSize: 16,
        gridCellSize: 0.5,
        initialCapacity: 4,
    });

    // Register 10 objects in negative & positive coords spanning cell boundaries -> triggers capacity growth 4 -> 8 -> 16!
    const cellAObjs = [];
    for (let i = 0; i < 6; i++) {
        const obj = { id: `obj-a-${i}`, type: staticDef.id, gridX: 2 + i, gridY: 0, gridZ: 2, rotation: i % 4 };
        const wb = { minX: i * 0.5, maxX: i * 0.5 + 2, minY: 0, maxY: 1, minZ: 1, maxZ: 3 };
        assert.strictEqual(manager.registerObject(obj, staticDef, template, wb), true);
        cellAObjs.push(obj);
    }
    const negObj = { id: 'obj-neg', type: staticDef.id, gridX: -40, gridY: -6, gridZ: -36, rotation: 5 };
    assert.strictEqual(
        manager.registerObject(negObj, staticDef, template, { minX: -20, maxX: -18, minY: -3, maxY: -2, minZ: -18, maxZ: -16 }),
        true
    );

    manager.flushDirtyUpdates();
    // Cell (0,0,0) has 2 primitives * 1 batch each = 2 batches (capacity grew 4 -> 8)
    // Cell (-2,-1,-2) has 2 flipped primitives = 2 batches
    assert.strictEqual(manager.batches.size, 4);
    assert.strictEqual(manager.stats.capacityGrowths, 2);

    const firstPrimBatch = [...manager.batches.values()].find((b) => b.count === 6);
    assert(firstPrimBatch && firstPrimBatch.capacity === 8);
    assert.strictEqual(scene.children.size, 4);

    // Lookup identity check
    for (let slot = 0; slot < firstPrimBatch.count; slot++) {
        const oid = manager.lookupInstanceObjectId(firstPrimBatch.mesh, slot);
        assert.strictEqual(oid, `obj-a-${slot}`);
    }

    // 4. Swap-and-pop removal from middle ('obj-a-1') & verify 'obj-a-5' takes slot 1 accurately
    assert.strictEqual(manager.unregisterObject('obj-a-1'), true);
    assert.strictEqual(firstPrimBatch.count, 5);
    assert.strictEqual(manager.lookupInstanceObjectId(firstPrimBatch.mesh, 1), 'obj-a-5');

    // Verify deactivation (fading/highlight transition) -> swaps out without deleting logical record
    assert.strictEqual(manager.setObjectActive('obj-a-0', false), true);
    assert.strictEqual(manager.isObjectActive('obj-a-0'), false);
    assert.strictEqual(manager.hasObject('obj-a-0'), true);
    assert.strictEqual(firstPrimBatch.count, 4);

    // Reactivate -> reinserts cleanly
    assert.strictEqual(manager.setObjectActive('obj-a-0', true), true);
    assert.strictEqual(manager.isObjectActive('obj-a-0'), true);
    assert.strictEqual(firstPrimBatch.count, 5);

    // Tight batch bounds check on negObj batch
    const negBatch = [...manager.batches.values()].find((b) => b.objectIds[0] === 'obj-neg');
    manager.flushDirtyUpdates();
    assert.strictEqual(negBatch.mesh.boundingBox.min.x, -20);
    assert.strictEqual(negBatch.mesh.boundingBox.min.y, -3);

    // Removing negObj disposes its empty batches WITHOUT disposing shared geometry/materials
    assert.strictEqual(manager.unregisterObject('obj-neg'), true);
    assert.strictEqual(manager.batches.size, 2);
    assert.strictEqual(geomA.disposedCount, 0, 'Empty batch disposal must NOT dispose shared source geometry');
    assert.strictEqual(template.primitives[0].unflipped.material.disposedCount, 0, 'Empty batch disposal must NOT dispose shared prototype material');

    // 5. World travel clear() cleans up all batches while leaving template intact
    manager.clear();
    assert.strictEqual(manager.batches.size, 0);
    assert.strictEqual(manager.objects.size, 0);
    assert.strictEqual(scene.children.size, 0);
    assert.strictEqual(geomA.disposedCount, 0);

    // Template explicit disposal cleans owned cloned/prototype resources
    template.dispose();
    assert.strictEqual(template.primitives[0].unflipped.material.disposedCount, 1);
    assert.strictEqual(flippedVariant.geometry.disposedCount, 1);

    console.log('✓ StaticInstancingManager eligibility, multi-primitive transforms, capacity growth, swap-and-pop, fading toggle, negative coords, and resource ownership tests passed.');
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});

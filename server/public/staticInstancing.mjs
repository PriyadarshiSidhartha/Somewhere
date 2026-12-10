/**
 * Static Geometry Instancing & Spatial Batch Manager for Somewhere (Phase 3B–3I).
 *
 * Separates logical world objects from their GPU InstancedMesh submissions:
 * - Objects are registered by logical objectId and spatial batch cell.
 * - Opaque solid objects inside range are active inside spatially bounded InstancedMesh batches.
 * - Fading (40–50u), highlighted (remove outline), or culled (>50u) objects swap out in O(1)
 *   so fading objects use per-object transparent sorting and culled objects submit zero instances.
 * - Shared geometries and shared prototype materials are owned by the template cache;
 *   batches own only their InstancedMesh + instanceMatrix buffer.
 */

const _tmpBox = { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0 };

export function computeInstancedObjectBounds(object, definition, template, gridCellSize, getObjectOffset, targetBox3) {
    const lb = template?.localBounds;
    if (!lb || lb.isEmpty()) return null;
    const rot = Number.isInteger(object.rotation) ? ((object.rotation % 8) + 8) % 8 : 0;
    const isFlipped = rot >= 4;
    const turn = rot % 4;
    const ox = object.gridX * gridCellSize;
    const oy = object.gridY * gridCellSize;
    const oz = object.gridZ * gridCellSize;
    const baseOffset = getObjectOffset ? getObjectOffset(definition) : (definition?.visual?.offset || [0, 0, 0]);
    let offX = isFlipped ? -baseOffset[0] : baseOffset[0];
    let offZ = baseOffset[2];
    for (let t = 0; t < turn; t++) {
        [offX, offZ] = [-offZ, offX];
    }
    const px = ox + offX;
    const py = oy + baseOffset[1];
    const pz = oz + offZ;

    const lx0 = isFlipped ? -lb.max.x : lb.min.x;
    const lx1 = isFlipped ? -lb.min.x : lb.max.x;
    const lz0 = lb.min.z;
    const lz1 = lb.max.z;

    let minX, maxX, minZ, maxZ;
    if (turn === 0) {
        minX = lx0; maxX = lx1; minZ = lz0; maxZ = lz1;
    } else if (turn === 1) {
        minX = -lz1; maxX = -lz0; minZ = lx0; maxZ = lx1;
    } else if (turn === 2) {
        minX = -lx1; maxX = -lx0; minZ = -lz1; maxZ = -lz0;
    } else {
        minX = lz0; maxX = lz1; minZ = -lx1; maxZ = -lx0;
    }
    targetBox3.min.set(px + minX, py + lb.min.y, pz + minZ);
    targetBox3.max.set(px + maxX, py + lb.max.y, pz + maxZ);
    return targetBox3;
}

function createFlippedGeometry(THREE, sourceGeometry, localMatrix) {
    const geom = sourceGeometry.clone();
    const bakeMat = new THREE.Matrix4().makeScale(-1, 1, 1).multiply(localMatrix);
    geom.applyMatrix4(bakeMat);

    // applyMatrix4 with negative determinant preserves vertex locations but flips winding;
    // swap triangle vertex indices (i1 <-> i2) so determinant/frontFace remains CCW (+1).
    const index = geom.getIndex();
    if (index) {
        const arr = index.array;
        for (let i = 0; i + 2 < arr.length; i += 3) {
            const tmp = arr[i + 1];
            arr[i + 1] = arr[i + 2];
            arr[i + 2] = tmp;
        }
        index.needsUpdate = true;
    } else {
        const pos = geom.getAttribute('position');
        const norm = geom.getAttribute('normal');
        const uv = geom.getAttribute('uv');
        const uv2 = geom.getAttribute('uv1') || geom.getAttribute('uv2');
        const attrs = [pos, norm, uv, uv2].filter(Boolean);
        for (const attr of attrs) {
            const itemSize = attr.itemSize;
            const arr = attr.array;
            const vertCount = attr.count;
            for (let v = 0; v + 2 < vertCount; v += 3) {
                const i1 = (v + 1) * itemSize;
                const i2 = (v + 2) * itemSize;
                for (let k = 0; k < itemSize; k++) {
                    const tmp = arr[i1 + k];
                    arr[i1 + k] = arr[i2 + k];
                    arr[i2 + k] = tmp;
                }
            }
            attr.needsUpdate = true;
        }
    }
    geom.computeBoundingBox();
    geom.computeBoundingSphere();
    return geom;
}

export function extractStaticAssetTemplate(THREE, gltf, definition, { setupMaterial, sharedOpaqueFadeUniform, getSharedMaterial } = {}) {
    if (!gltf?.scene || !definition) return null;
    if (gltf.animations && gltf.animations.length > 0) return null;
    if (definition.lights && definition.lights.length > 0) return null;
    if (definition.interaction?.behavior === 'door') return null;

    let hasSkinnedOrUnsupported = false;
    gltf.scene.traverse((node) => {
        if (node.isSkinnedMesh) hasSkinnedOrUnsupported = true;
    });
    if (hasSkinnedOrUnsupported) return null;

    const modelRoot = gltf.scene.clone(true);
    modelRoot.scale.multiplyScalar(definition.visual?.modelScale ?? 1);
    modelRoot.updateMatrixWorld(true);
    const modelBounds = new THREE.Box3().setFromObject(modelRoot);
    if (!modelBounds.isEmpty() && !definition.visual?.preserveModelOrigin) {
        const center = definition.visual?.centerModel === false
            ? new THREE.Vector3(0, modelBounds.min.y, 0)
            : modelBounds.getCenter(new THREE.Vector3());
        if (definition.visual?.centerModel !== false) {
            modelRoot.position.x -= center.x;
            modelRoot.position.z -= center.z;
        }
        modelRoot.position.y -= modelBounds.min.y;
    }
    modelRoot.updateMatrixWorld(true);

    const primitives = [];
    const assetUrl = definition.visual?.assetUrl || definition.id;

    modelRoot.traverse((node) => {
        if (!node.isMesh || !node.geometry) return;
        const sourceMats = Array.isArray(node.material) ? node.material : [node.material];
        if (sourceMats.length === 0 || !sourceMats[0]) return;
        // Multi-material arrays with geometry groups are safer via fallback unless split per group;
        // catalog GLBs split primitives into separate meshes/nodes (all 1 material per mesh).
        if (Array.isArray(node.material) && node.material.length > 1) {
            hasSkinnedOrUnsupported = true;
            return;
        }
        const sourceMaterial = sourceMats[0];
        if (sourceMaterial.transparent || (sourceMaterial.opacity ?? 1) < 0.999) {
            hasSkinnedOrUnsupported = true;
            return;
        }

        const localMatrix = node.matrixWorld.clone();
        if (!node.geometry.boundingBox) node.geometry.computeBoundingBox();
        const unflippedGeom = node.geometry;

        const makeProtoMaterial = () => {
            const mat = sourceMaterial.clone();
            mat.fog = true;
            mat.transparent = false;
            mat.depthWrite = true;
            if (typeof setupMaterial === 'function') {
                setupMaterial(mat, sharedOpaqueFadeUniform || { value: 1.0 });
            }
            mat.userData.isSharedInstancingPrototype = true;
            return mat;
        };

        let ownsMaterial = true;
        let unflippedMat;
        if (typeof getSharedMaterial === 'function') {
            unflippedMat = getSharedMaterial(sourceMaterial, makeProtoMaterial, 'instanced-opaque');
            ownsMaterial = !unflippedMat?.userData?.isSharedImmutableMaterial;
        } else {
            unflippedMat = makeProtoMaterial();
        }

        const primIndex = primitives.length;
        primitives.push({
            primIndex,
            templateKey: assetUrl,
            localMatrix,
            unflipped: {
                geometry: unflippedGeom,
                material: unflippedMat,
                localBounds: unflippedGeom.boundingBox ? unflippedGeom.boundingBox.clone() : new THREE.Box3(),
                ownsMaterial,
            },
            flipped: null,
            getVariant(isFlipped) {
                if (!isFlipped) return this.unflipped;
                if (!this.flipped) {
                    const flippedGeom = createFlippedGeometry(THREE, unflippedGeom, localMatrix);
                    this.flipped = {
                        geometry: flippedGeom,
                        material: unflippedMat,
                        localBounds: flippedGeom.boundingBox ? flippedGeom.boundingBox.clone() : new THREE.Box3(),
                        ownsClonedGeometry: true,
                        ownsMaterial: false,
                    };
                }
                return this.flipped;
            },
        });
    });

    if (hasSkinnedOrUnsupported || primitives.length === 0) return null;

    const normalizedBounds = new THREE.Box3().setFromObject(modelRoot);

    return {
        templateKey: assetUrl,
        localBounds: normalizedBounds,
        primitives,
        dispose() {
            for (const prim of primitives) {
                if (prim.unflipped?.ownsMaterial !== false) {
                    prim.unflipped?.material?.dispose?.();
                }
                if (prim.flipped) {
                    prim.flipped.geometry?.dispose?.();
                }
            }
        },
    };
}

export class StaticInstancingManager {
    constructor({
        THREE,
        scene,
        cellSize = 32,
        gridCellSize = 0.5,
        initialCapacity = 16,
        syncLayers = null,
        getObjectOffset = null,
    }) {
        if (!THREE || !scene) throw new Error('StaticInstancingManager requires THREE and scene');
        this.THREE = THREE;
        this.scene = scene;
        this.cellSize = Math.max(4, Number(cellSize) || 32);
        this.gridCellSize = gridCellSize;
        this.initialCapacity = Math.max(4, initialCapacity);
        this.syncLayers = syncLayers;
        this.getObjectOffset = getObjectOffset || ((def) => def?.visual?.offset || [0, 0, 0]);

        this.batches = new Map();       // batchKey -> batch
        this.objects = new Map();       // objectId -> logical record
        this.dirtyBatches = new Set();  // batches needing tight bounds recompute
        this.stats = {
            batchCreates: 0,
            batchDisposals: 0,
            instanceBufferUpdates: 0,
            capacityGrowths: 0,
            lastMaintenanceMs: 0,
        };

        this._tmpMatrix = new THREE.Matrix4();
        this._tmpQuat = new THREE.Quaternion();
        this._tmpPos = new THREE.Vector3();
        this._tmpScale = new THREE.Vector3(1, 1, 1);
        this._tmpYAxis = new THREE.Vector3(0, 1, 0);
        this._tmpMatB = new THREE.Matrix4();
        this._tmpBox3 = new THREE.Box3();
        this._dirtyMeshBufferUpdates = new Set();
    }

    setCellSize(nextCellSize) {
        const clamped = Math.max(4, Number(nextCellSize) || 32);
        if (clamped === this.cellSize) return false;
        const snapshot = [];
        for (const rec of this.objects.values()) {
            snapshot.push({
                object: rec.object,
                definition: rec.definition,
                template: rec.template,
                worldBounds: { ...rec.worldBounds },
                active: rec.active,
            });
        }
        this.clear();
        this.cellSize = clamped;
        for (const item of snapshot) {
            this.registerObject(item.object, item.definition, item.template, item.worldBounds, { active: item.active });
        }
        this.flushDirtyUpdates();
        return true;
    }

    _batchCellForBounds(worldBounds) {
        const inv = 1 / this.cellSize;
        const cx = (worldBounds.minX + worldBounds.maxX) * 0.5;
        const cy = (worldBounds.minY + worldBounds.maxY) * 0.5;
        const cz = (worldBounds.minZ + worldBounds.maxZ) * 0.5;
        return `${Math.floor(cx * inv)},${Math.floor(cy * inv)},${Math.floor(cz * inv)}`;
    }

    _composePrimitiveMatrix(object, definition, prim, isFlipped, outMatrix) {
        const rot = Number.isInteger(object.rotation) ? ((object.rotation % 8) + 8) % 8 : 0;
        const ox = object.gridX * this.gridCellSize;
        const oy = object.gridY * this.gridCellSize;
        const oz = object.gridZ * this.gridCellSize;
        const baseOffset = this.getObjectOffset(definition);
        let rx = isFlipped ? -baseOffset[0] : baseOffset[0];
        let rz = baseOffset[2];
        for (let t = 0; t < rot % 4; t++) {
            [rx, rz] = [-rz, rx];
        }
        this._tmpPos.set(ox + rx, oy + baseOffset[1], oz + rz);
        this._tmpQuat.setFromAxisAngle(this._tmpYAxis, -(rot % 4) * Math.PI * 0.5);
        outMatrix.compose(this._tmpPos, this._tmpQuat, this._tmpScale);
        if (!isFlipped) {
            outMatrix.multiply(prim.localMatrix);
        }
        return outMatrix;
    }

    _createInstancedMesh(geometry, material, capacity, batch) {
        const mesh = new this.THREE.InstancedMesh(geometry, material, capacity);
        mesh.count = 0;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.frustumCulled = true;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        mesh.updateMatrixWorld(true);
        mesh.userData.isStaticInstanceBatch = true;
        mesh.userData.batchKey = batch.key;
        mesh.userData.sharedCustomAssetGeometry = true;
        if (typeof this.syncLayers === 'function') {
            this.syncLayers(mesh);
        }
        return mesh;
    }

    _getOrCreateBatch(batchKey, prim, isFlipped) {
        let batch = this.batches.get(batchKey);
        if (batch) return batch;

        const variant = prim.getVariant(isFlipped);
        batch = {
            key: batchKey,
            templateKey: prim.templateKey,
            primIndex: prim.primIndex,
            isFlipped,
            variant,
            capacity: this.initialCapacity,
            count: 0,
            objectIds: new Array(this.initialCapacity),
            recordIndices: new Int32Array(this.initialCapacity),
            boundsDirty: false,
            mesh: null,
        };
        batch.mesh = this._createInstancedMesh(variant.geometry, variant.material, batch.capacity, batch);
        this.scene.add(batch.mesh);
        this.batches.set(batchKey, batch);
        this.stats.batchCreates++;
        return batch;
    }

    _growBatch(batch) {
        const nextCapacity = batch.capacity * 2;
        const nextMesh = this._createInstancedMesh(batch.variant.geometry, batch.variant.material, nextCapacity, batch);
        const oldMesh = batch.mesh;
        const nextObjectIds = new Array(nextCapacity);
        const nextRecordIndices = new Int32Array(nextCapacity);

        const srcArray = oldMesh.instanceMatrix.array;
        const dstArray = nextMesh.instanceMatrix.array;
        dstArray.set(srcArray.subarray(0, batch.count * 16));
        for (let i = 0; i < batch.count; i++) {
            nextObjectIds[i] = batch.objectIds[i];
            nextRecordIndices[i] = batch.recordIndices[i];
        }
        nextMesh.count = batch.count;
        nextMesh.instanceMatrix.needsUpdate = true;

        if (oldMesh.boundingBox) {
            nextMesh.boundingBox = oldMesh.boundingBox.clone();
        }
        if (oldMesh.boundingSphere) {
            nextMesh.boundingSphere = oldMesh.boundingSphere.clone();
        }

        this.scene.remove(oldMesh);
        oldMesh.dispose();
        this.scene.add(nextMesh);

        this._dirtyMeshBufferUpdates.delete(oldMesh);
        batch.mesh = nextMesh;
        batch.capacity = nextCapacity;
        batch.objectIds = nextObjectIds;
        batch.recordIndices = nextRecordIndices;
        this.stats.capacityGrowths++;
        return batch;
    }

    _disposeBatch(batch) {
        this.dirtyBatches.delete(batch);
        this._dirtyMeshBufferUpdates.delete(batch.mesh);
        this.scene.remove(batch.mesh);
        batch.mesh.dispose();
        this.batches.delete(batch.key);
        this.stats.batchDisposals++;
    }

    _activateRecord(rec) {
        if (rec.active) return;
        const cellKey = this._batchCellForBounds(rec.worldBounds);
        const isFlipped = rec.rotation >= 4;
        const primitives = rec.template.primitives;
        rec.slots.length = 0;

        for (let i = 0; i < primitives.length; i++) {
            const prim = primitives[i];
            const batchKey = `${cellKey}|${prim.templateKey}|${prim.primIndex}|${isFlipped ? 1 : 0}`;
            let batch = this._getOrCreateBatch(batchKey, prim, isFlipped);
            if (batch.count >= batch.capacity) {
                batch = this._growBatch(batch);
            }
            const slotIdx = batch.count;
            batch.count++;
            batch.objectIds[slotIdx] = rec.object.id;
            batch.recordIndices[slotIdx] = i;

            const matrix = this._composePrimitiveMatrix(rec.object, rec.definition, prim, isFlipped, this._tmpMatrix);
            batch.mesh.setMatrixAt(slotIdx, matrix);
            batch.mesh.count = batch.count;
            batch.mesh.instanceMatrix.needsUpdate = true;
            this._dirtyMeshBufferUpdates.add(batch.mesh);
            batch.boundsDirty = true;
            this.dirtyBatches.add(batch);

            rec.slots.push({ batchKey, slotIndex: slotIdx });
        }
        rec.active = true;
    }

    _deactivateRecord(rec) {
        if (!rec.active) return;
        for (let i = 0; i < rec.slots.length; i++) {
            const { batchKey, slotIndex } = rec.slots[i];
            const batch = this.batches.get(batchKey);
            if (!batch || slotIndex < 0 || slotIndex >= batch.count) continue;

            const lastIdx = batch.count - 1;
            if (slotIndex !== lastIdx) {
                const movedObjectId = batch.objectIds[lastIdx];
                const movedSlotPrimIdx = batch.recordIndices[lastIdx];
                batch.mesh.getMatrixAt(lastIdx, this._tmpMatB);
                batch.mesh.setMatrixAt(slotIndex, this._tmpMatB);
                batch.objectIds[slotIndex] = movedObjectId;
                batch.recordIndices[slotIndex] = movedSlotPrimIdx;

                const movedRec = this.objects.get(movedObjectId);
                if (movedRec && movedRec.slots[movedSlotPrimIdx]) {
                    movedRec.slots[movedSlotPrimIdx].slotIndex = slotIndex;
                }
            }
            batch.objectIds[lastIdx] = undefined;
            batch.recordIndices[lastIdx] = -1;
            batch.count = lastIdx;
            batch.mesh.count = lastIdx;

            if (lastIdx === 0) {
                this._disposeBatch(batch);
            } else {
                batch.mesh.instanceMatrix.needsUpdate = true;
                this._dirtyMeshBufferUpdates.add(batch.mesh);
                batch.boundsDirty = true;
                this.dirtyBatches.add(batch);
            }
        }
        rec.slots.length = 0;
        rec.active = false;
    }

    registerObject(object, definition, template, worldBounds, { active = true } = {}) {
        if (!object?.id || !definition || !template || !worldBounds) return false;
        if (this.objects.has(object.id)) {
            this.unregisterObject(object.id);
        }
        const rotation = Number.isInteger(object.rotation) ? ((object.rotation % 8) + 8) % 8 : 0;
        const rec = {
            object,
            definition,
            template,
            rotation,
            worldBounds: {
                minX: worldBounds.minX, maxX: worldBounds.maxX,
                minY: worldBounds.minY, maxY: worldBounds.maxY,
                minZ: worldBounds.minZ, maxZ: worldBounds.maxZ,
            },
            active: false,
            slots: [],
        };
        this.objects.set(object.id, rec);
        if (active) {
            this._activateRecord(rec);
        }
        return true;
    }

    setObjectActive(objectId, shouldBeActive) {
        const rec = this.objects.get(objectId);
        if (!rec) return false;
        if (shouldBeActive) {
            if (!rec.active) this._activateRecord(rec);
        } else {
            if (rec.active) this._deactivateRecord(rec);
        }
        return true;
    }

    isObjectActive(objectId) {
        return Boolean(this.objects.get(objectId)?.active);
    }

    hasObject(objectId) {
        return this.objects.has(objectId);
    }

    unregisterObject(objectId) {
        const rec = this.objects.get(objectId);
        if (!rec) return false;
        if (rec.active) {
            this._deactivateRecord(rec);
        }
        this.objects.delete(objectId);
        return true;
    }

    lookupInstanceObjectId(instancedMesh, instanceId) {
        if (!instancedMesh?.userData?.batchKey || !Number.isInteger(instanceId)) return null;
        const batch = this.batches.get(instancedMesh.userData.batchKey);
        if (!batch || instanceId < 0 || instanceId >= batch.count) return null;
        return batch.objectIds[instanceId] ?? null;
    }

    _recomputeBatchBounds(batch) {
        let minX = Infinity, minY = Infinity, minZ = Infinity;
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (let i = 0; i < batch.count; i++) {
            const rec = this.objects.get(batch.objectIds[i]);
            if (!rec) continue;
            const b = rec.worldBounds;
            if (b.minX < minX) minX = b.minX;
            if (b.minY < minY) minY = b.minY;
            if (b.minZ < minZ) minZ = b.minZ;
            if (b.maxX > maxX) maxX = b.maxX;
            if (b.maxY > maxY) maxY = b.maxY;
            if (b.maxZ > maxZ) maxZ = b.maxZ;
        }
        if (minX > maxX) {
            batch.boundsDirty = false;
            return;
        }
        const box = batch.mesh.boundingBox || (batch.mesh.boundingBox = new this.THREE.Box3());
        box.min.set(minX, minY, minZ);
        box.max.set(maxX, maxY, maxZ);
        const sphere = batch.mesh.boundingSphere || (batch.mesh.boundingSphere = new this.THREE.Sphere());
        box.getBoundingSphere(sphere);
        batch.boundsDirty = false;
    }

    flushDirtyUpdates() {
        const t0 = performance.now();
        if (this.dirtyBatches.size > 0) {
            for (const batch of this.dirtyBatches) {
                if (batch.count > 0 && batch.boundsDirty) {
                    this._recomputeBatchBounds(batch);
                }
            }
            this.dirtyBatches.clear();
        }
        if (this._dirtyMeshBufferUpdates.size > 0) {
            this.stats.instanceBufferUpdates += this._dirtyMeshBufferUpdates.size;
            this._dirtyMeshBufferUpdates.clear();
        }
        this.stats.lastMaintenanceMs = Math.round((performance.now() - t0) * 1000) / 1000;
    }

    getRuntimeMetrics(frustum = null) {
        let renderedInstances = 0;
        let visibleBatches = 0;
        let culledBatches = 0;
        let estimatedInstanceBufferBytes = 0;
        for (const batch of this.batches.values()) {
            estimatedInstanceBufferBytes += batch.capacity * 16 * 4;
            const visible = !frustum || !batch.mesh.boundingSphere || frustum.intersectsSphere(batch.mesh.boundingSphere);
            if (visible) {
                visibleBatches++;
                renderedInstances += batch.count;
            } else {
                culledBatches++;
            }
        }
        return {
            activeBatches: this.batches.size,
            visibleBatches,
            culledBatches,
            renderedInstances,
            batchCreates: this.stats.batchCreates,
            batchDisposals: this.stats.batchDisposals,
            instanceBufferUpdates: this.stats.instanceBufferUpdates,
            batchMaintenanceMs: this.stats.lastMaintenanceMs,
            estimatedInstanceBufferBytes,
        };
    }

    clear() {
        for (const batch of [...this.batches.values()]) {
            this._disposeBatch(batch);
        }
        this.batches.clear();
        this.objects.clear();
        this.dirtyBatches.clear();
        this._dirtyMeshBufferUpdates.clear();
    }
}

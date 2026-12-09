const clampRegion = (value, size) => Math.floor(value / size);

export function smoothstep(edge0, edge1, x) {
    if (edge1 === edge0) return x >= edge1 ? 1 : 0;
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
}

export function nearestPointOnBounds(point, bounds, target = { x: 0, y: 0, z: 0 }) {
    target.x = Math.max(bounds.minX, Math.min(bounds.maxX, point.x));
    target.y = Math.max(bounds.minY, Math.min(bounds.maxY, point.y));
    target.z = Math.max(bounds.minZ, Math.min(bounds.maxZ, point.z));
    return target;
}

export function distanceToBounds(point, bounds) {
    const dx = Math.max(bounds.minX - point.x, 0, point.x - bounds.maxX);
    const dy = Math.max(bounds.minY - point.y, 0, point.y - bounds.maxY);
    const dz = Math.max(bounds.minZ - point.z, 0, point.z - bounds.maxZ);
    return Math.hypot(dx, dy, dz);
}

export function computeFogFactor(distance, fogStart = 25, fogEnd = 40) {
    return smoothstep(fogStart, fogEnd, distance);
}

export function computeObjectFade(distance, fadeStart = 40, cullDistance = 50) {
    return 1 - smoothstep(fadeStart, cullDistance, distance);
}

/**
 * Browser-side regional request lifecycle. Rendering stays in the page; this
 * module owns region identity, request deduplication, retries, priority and
 * object-to-region references so shared edge objects are added once.
 */
export class WorldStreamingManager {
    constructor({
        regionSize = 32,
        verticalSliceHeight = 32,
        loadDistance = 58,
        unloadDistance = 78,
        evaluationMs = 300,
        requestTimeoutMs = 10000,
        maxConcurrentRequests = 4,
        retryDelayMs = 700,
    } = {}) {
        this.regionSize = regionSize;
        this.verticalSliceHeight = verticalSliceHeight;
        this.loadDistance = loadDistance;
        this.unloadDistance = unloadDistance;
        this.evaluationMs = evaluationMs;
        this.requestTimeoutMs = requestTimeoutMs;
        this.maxConcurrentRequests = maxConcurrentRequests;
        this.retryDelayMs = retryDelayMs;
        this.worldId = null;
        this.epoch = 0;
        this.nextRequestId = 1;
        this.lastEvaluationAt = -Infinity;
        this.regions = new Map();
        this.pending = new Map();
        this.objectRegions = new Map();
        this.knownObjects = new Set();
        this.focus = { x: 0, y: 0, z: 0 };
        this.metrics = {
            totalRequests: 0,
            totalResponses: 0,
            totalErrors: 0,
            lastLoadMs: 0,
            totalLoadMs: 0,
            lastTickCpuMs: 0,
        };
    }

    configure(options = {}) {
        if (Number.isFinite(options.loadDistance) && options.loadDistance > 0) {
            this.loadDistance = options.loadDistance;
        }
        if (Number.isFinite(options.unloadDistance) && options.unloadDistance > this.loadDistance) {
            this.unloadDistance = options.unloadDistance;
        }
        if (Number.isFinite(options.evaluationMs) && options.evaluationMs >= 0) {
            this.evaluationMs = options.evaluationMs;
        }
        if (Number.isInteger(options.maxConcurrentRequests) && options.maxConcurrentRequests >= 1) {
            this.maxConcurrentRequests = options.maxConcurrentRequests;
        }
        if (Number.isFinite(options.retryDelayMs) && options.retryDelayMs >= 50) {
            this.retryDelayMs = options.retryDelayMs;
        }
    }

    setWorld(worldId) {
        const nextWorldId = worldId ? String(worldId) : null;
        if (nextWorldId === this.worldId) return { changed: false, removedObjectIds: [] };
        const removedObjectIds = [...this.knownObjects];
        this.worldId = nextWorldId;
        this.reset();
        return { changed: true, removedObjectIds };
    }

    reset() {
        this.epoch++;
        this.lastEvaluationAt = -Infinity;
        this.regions.clear();
        this.pending.clear();
        this.objectRegions.clear();
        this.knownObjects.clear();
    }

    reconnect({ reconcileLoaded = true } = {}) {
        this.pending.clear();
        for (const region of this.regions.values()) {
            if (region.status === 'loading') region.status = 'idle';
            else if (reconcileLoaded && region.status === 'loaded') region.needsReconcile = true;
            region.requestId = null;
        }
        this.lastEvaluationAt = -Infinity;
    }

    markRegionsForResync(bounds) {
        if (!this.worldId || !bounds) return [];
        const marked = [];
        for (const region of this.regions.values()) {
            if (region.epoch !== this.epoch || !this._overlaps(bounds, region.bounds)) continue;
            if (region.status === 'loaded') {
                region.needsReconcile = true;
                marked.push(region.key);
            } else if (region.status === 'idle') {
                region.retryAt = 0;
                marked.push(region.key);
            }
        }
        if (marked.length > 0) this.lastEvaluationAt = -Infinity;
        return marked;
    }

    _sliceForY(y) {
        return Math.floor((y + this.verticalSliceHeight / 2) / this.verticalSliceHeight);
    }

    _key(rx, rz, slice) {
        return `${this.worldId}:${rx},${rz}:${slice}`;
    }

    _region(rx, rz, slice) {
        const key = this._key(rx, rz, slice);
        let region = this.regions.get(key);
        if (!region) {
            const size = this.regionSize;
            const height = this.verticalSliceHeight;
            const minY = slice * height - height / 2;
            region = {
                key, worldId: this.worldId, epoch: this.epoch, rx, rz, slice,
                bounds: {
                    minX: rx * size, maxX: (rx + 1) * size,
                    minY, maxY: minY + height,
                    minZ: rz * size, maxZ: (rz + 1) * size,
                },
                status: 'idle', objectIds: new Set(), requestId: null,
                retryAt: 0, attempts: 0,
            };
            this.regions.set(key, region);
        }
        return region;
    }

    _distanceToRegion(region, focus) {
        return distanceToBounds(focus, region.bounds);
    }

    _score(region, focus, velocity) {
        const b = region.bounds;
        const cx = (b.minX + b.maxX) / 2 - focus.x;
        const cy = (b.minY + b.maxY) / 2 - focus.y;
        const cz = (b.minZ + b.maxZ) / 2 - focus.z;
        const distance = this._distanceToRegion(region, focus);
        const speed = Math.hypot(velocity?.x || 0, velocity?.y || 0, velocity?.z || 0);
        if (speed < 0.2) return distance;
        const forward = (
            cx * (velocity?.x || 0) +
            cy * (velocity?.y || 0) +
            cz * (velocity?.z || 0)
        ) / Math.max(1e-6, Math.hypot(cx, cy, cz) * speed);
        return distance - Math.max(0, forward) * Math.min(28, speed * 2.5);
    }

    isRegionLoadedForPoint(point) {
        if (!this.worldId || !point) return false;
        const rx = clampRegion(point.x, this.regionSize);
        const rz = clampRegion(point.z, this.regionSize);
        const slice = this._sliceForY(point.y);
        const region = this.regions.get(this._key(rx, rz, slice));
        return region?.status === 'loaded';
    }

    areRegionsReadyForRadius(point, radiusXZ = 16, radiusY = 6) {
        if (!this.worldId || !point) return false;
        const minRx = clampRegion(point.x - radiusXZ, this.regionSize);
        const maxRx = clampRegion(point.x + radiusXZ, this.regionSize);
        const minRz = clampRegion(point.z - radiusXZ, this.regionSize);
        const maxRz = clampRegion(point.z + radiusXZ, this.regionSize);
        const minSlice = this._sliceForY(point.y - radiusY);
        const maxSlice = this._sliceForY(point.y + radiusY);
        for (let rx = minRx; rx <= maxRx; rx++) {
            for (let rz = minRz; rz <= maxRz; rz++) {
                for (let slice = minSlice; slice <= maxSlice; slice++) {
                    const region = this.regions.get(this._key(rx, rz, slice));
                    if (!region) return false;
                    if (region.status === 'loaded') continue;
                    // Exhausted retries should recover cleanly rather than deadlock loading.
                    if (region.status === 'idle' && region.attempts >= 3) continue;
                    return false;
                }
            }
        }
        return true;
    }

    getUnloadedRegionBarriers(bounds, capsuleCenter = null) {
        if (!this.worldId || !bounds) return [];
        const barriers = [];
        const minRx = clampRegion(bounds.minX, this.regionSize);
        const maxRx = clampRegion(bounds.maxX, this.regionSize);
        const minRz = clampRegion(bounds.minZ, this.regionSize);
        const maxRz = clampRegion(bounds.maxZ, this.regionSize);
        const minSlice = this._sliceForY(bounds.minY);
        const maxSlice = this._sliceForY(bounds.maxY);

        for (let rx = minRx; rx <= maxRx; rx++) {
            for (let rz = minRz; rz <= maxRz; rz++) {
                for (let slice = minSlice; slice <= maxSlice; slice++) {
                    const key = this._key(rx, rz, slice);
                    const region = this.regions.get(key);
                    if (region?.status === 'loaded') continue;
                    const minX = rx * this.regionSize;
                    const maxX = (rx + 1) * this.regionSize;
                    const minY = slice * this.verticalSliceHeight - this.verticalSliceHeight / 2;
                    const maxY = minY + this.verticalSliceHeight;
                    const minZ = rz * this.regionSize;
                    const maxZ = (rz + 1) * this.regionSize;
                    // Never push a player out of the region their center already occupies
                    // (e.g. cold spawn before initial stream finishes or offline play).
                    if (capsuleCenter &&
                        capsuleCenter.x >= minX && capsuleCenter.x <= maxX &&
                        capsuleCenter.y >= minY && capsuleCenter.y <= maxY &&
                        capsuleCenter.z >= minZ && capsuleCenter.z <= maxZ) {
                        continue;
                    }
                    barriers.push({
                        shape: 'box',
                        streamBarrier: true,
                        regionKey: key,
                        minX, maxX, minY, maxY, minZ, maxZ,
                    });
                }
            }
        }
        return barriers;
    }

    tick({ focus, velocity = { x: 0, y: 0, z: 0 }, now = performance.now(), emit, force = false, canUnloadObject = null }) {
        if (!this.worldId || !focus || typeof emit !== 'function') return { requested: [], removedObjectIds: [] };
        this.focus = { x: focus.x, y: focus.y, z: focus.z };
        if (!force && now - this.lastEvaluationAt < this.evaluationMs) return { requested: [], removedObjectIds: [] };
        const tickStarted = performance.now();
        this.lastEvaluationAt = now;

        const removedObjectIds = [];
        for (const [requestId, request] of this.pending) {
            if (now - request.createdAt <= this.requestTimeoutMs) continue;
            this.pending.delete(requestId);
            this.metrics.totalErrors++;
            const region = this.regions.get(request.regionKey);
            if (region?.requestId === requestId) {
                region.status = 'idle';
                region.requestId = null;
                region.attempts++;
                region.retryAt = now + Math.min(8000, this.retryDelayMs * (2 ** Math.min(region.attempts - 1, 4)));
            }
        }

        const size = this.regionSize;
        const reach = this.loadDistance + size;
        const minRx = clampRegion(focus.x - reach, size);
        const maxRx = clampRegion(focus.x + reach, size);
        const minRz = clampRegion(focus.z - reach, size);
        const maxRz = clampRegion(focus.z + reach, size);
        const minSlice = this._sliceForY(focus.y - this.loadDistance - this.verticalSliceHeight);
        const maxSlice = this._sliceForY(focus.y + this.loadDistance + this.verticalSliceHeight);
        const desired = [];
        for (let rx = minRx; rx <= maxRx; rx++) {
            for (let rz = minRz; rz <= maxRz; rz++) {
                for (let slice = minSlice; slice <= maxSlice; slice++) {
                    const region = this._region(rx, rz, slice);
                    const distance = this._distanceToRegion(region, focus);
                    if (distance <= this.loadDistance) desired.push(region);
                }
            }
        }

        for (const [key, region] of this.regions) {
            if (region.epoch !== this.epoch || this._distanceToRegion(region, focus) <= this.unloadDistance) continue;
            if (typeof canUnloadObject === 'function') {
                let keepRegion = false;
                for (const id of region.objectIds) {
                    const regionsForObj = this.objectRegions.get(id);
                    if (regionsForObj && regionsForObj.size <= 1 && !canUnloadObject(id)) {
                        keepRegion = true;
                        break;
                    }
                }
                if (keepRegion) continue;
            }
            if (region.requestId) this.pending.delete(region.requestId);
            this._dropRegion(key, removedObjectIds);
        }

        const requested = [];
        desired.sort((a, b) => this._score(a, focus, velocity) - this._score(b, focus, velocity));
        for (const region of desired) {
            if (this.pending.size >= this.maxConcurrentRequests) break;
            const wantsInitial = region.status === 'idle' && region.retryAt <= now;
            const wantsReconcile = region.status === 'loaded' && Boolean(region.needsReconcile) && !region.requestId && region.retryAt <= now;
            if (!wantsInitial && !wantsReconcile) continue;
            const requestId = `stream-${this.epoch}-${this.nextRequestId++}`;
            if (wantsInitial) region.status = 'loading';
            region.requestId = requestId;
            this.pending.set(requestId, {
                requestId, worldId: this.worldId, epoch: this.epoch,
                regionKey: region.key, createdAt: now, mutatedIds: new Set(),
                isReconcile: wantsReconcile,
            });
            this.metrics.totalRequests++;
            const request = { requestId, worldId: this.worldId, ...region.bounds };
            requested.push(request);
            emit(request);
        }
        this.metrics.lastTickCpuMs = Math.max(0, performance.now() - tickStarted);
        return { requested, removedObjectIds };
    }

    acceptResponse(payload, now = performance.now()) {
        const request = this.pending.get(payload?.requestId);
        if (!request || request.epoch !== this.epoch || request.worldId !== this.worldId || payload.worldId !== this.worldId) return null;
        const region = this.regions.get(request.regionKey);
        if (!region || region.requestId !== request.requestId || region.epoch !== this.epoch ||
            this._distanceToRegion(region, this.focus) > this.unloadDistance) {
            this.pending.delete(request.requestId);
            return null;
        }
        this.pending.delete(request.requestId);
        this.metrics.totalResponses++;
        const loadMs = Math.max(0, now - request.createdAt);
        this.metrics.lastLoadMs = loadMs;
        this.metrics.totalLoadMs += loadMs;

        region.status = 'loaded';
        region.needsReconcile = false;
        region.requestId = null;
        region.retryAt = 0;
        region.attempts = 0;

        const objectsToAdd = [];
        const objectsToRemove = [];
        const objectIds = [];
        const snapshotIds = new Set();
        for (const object of payload.objects || []) {
            if (!object?.id) continue;
            snapshotIds.add(object.id);
            if (request.mutatedIds.has(object.id)) continue;
            objectIds.push(object.id);
            this._addMembership(object.id, region.key);
            if (!this.knownObjects.has(object.id)) {
                this.knownObjects.add(object.id);
                objectsToAdd.push(object);
            }
        }
        if (request.isReconcile) {
            for (const existingId of [...region.objectIds]) {
                if (snapshotIds.has(existingId) || request.mutatedIds.has(existingId)) continue;
                region.objectIds.delete(existingId);
                const regionsForObj = this.objectRegions.get(existingId);
                regionsForObj?.delete(region.key);
                if (!regionsForObj || regionsForObj.size === 0) {
                    this.objectRegions.delete(existingId);
                    if (this.knownObjects.delete(existingId)) objectsToRemove.push(existingId);
                }
            }
        }
        return {
            regionKey: region.key,
            objectsToAdd,
            objectsToRemove,
            objectIds,
            requestId: request.requestId,
            receivedAt: now,
            loadMs,
            isReconcile: Boolean(request.isReconcile),
        };
    }

    acceptError(payload, now = performance.now()) {
        const request = this.pending.get(payload?.requestId);
        if (!request || request.epoch !== this.epoch || request.worldId !== this.worldId || payload.worldId !== this.worldId) return null;
        this.pending.delete(request.requestId);
        this.metrics.totalErrors++;
        const region = this.regions.get(request.regionKey);
        if (region?.requestId === request.requestId) {
            if (!request.isReconcile) region.status = 'idle';
            region.requestId = null;
            region.attempts++;
            region.retryAt = now + Math.min(8000, this.retryDelayMs * (2 ** Math.min(region.attempts - 1, 4)));
        }
        return { regionKey: request.regionKey, message: payload.message };
    }

    noteMutation(objectId) {
        for (const request of this.pending.values()) request.mutatedIds.add(objectId);
    }

    _addMembership(objectId, regionKey) {
        const region = this.regions.get(regionKey);
        if (!region) return;
        region.objectIds.add(objectId);
        if (!this.objectRegions.has(objectId)) this.objectRegions.set(objectId, new Set());
        this.objectRegions.get(objectId).add(regionKey);
    }

    trackObject(objectId, bounds, { force = false, focus = this.focus } = {}) {
        if (!objectId || !bounds || !this.worldId) return { tracked: false, added: false, regionKeys: [] };
        let candidates = [...this.regions.values()].filter((region) => this._overlaps(bounds, region.bounds));
        if (!candidates.length && force) {
            const size = this.regionSize;
            const minRx = clampRegion(bounds.minX, size), maxRx = clampRegion(bounds.maxX, size);
            const minRz = clampRegion(bounds.minZ, size), maxRz = clampRegion(bounds.maxZ, size);
            const minSlice = this._sliceForY(bounds.minY);
            const maxSlice = this._sliceForY(bounds.maxY);
            for (let rx = minRx; rx <= maxRx; rx++) {
                for (let rz = minRz; rz <= maxRz; rz++) {
                    for (let slice = minSlice; slice <= maxSlice; slice++) {
                        candidates.push(this._region(rx, rz, slice));
                    }
                }
            }
        }
        if (!candidates.length) return { tracked: false, added: false, regionKeys: [] };
        const added = !this.knownObjects.has(objectId);
        this.knownObjects.add(objectId);
        for (const region of candidates) this._addMembership(objectId, region.key);
        return { tracked: true, added, regionKeys: candidates.map((region) => region.key) };
    }

    removeObject(objectId) {
        const regionKeys = this.objectRegions.get(objectId) || new Set();
        for (const key of regionKeys) this.regions.get(key)?.objectIds.delete(objectId);
        this.objectRegions.delete(objectId);
        const known = this.knownObjects.delete(objectId);
        this.noteMutation(objectId);
        return known;
    }

    _overlaps(a, b) {
        return a.maxX >= b.minX && a.minX <= b.maxX && a.maxY >= b.minY && a.minY <= b.maxY &&
            a.maxZ >= b.minZ && a.minZ <= b.maxZ;
    }

    _dropRegion(key, removedObjectIds) {
        const region = this.regions.get(key);
        if (!region) return;
        for (const id of region.objectIds) {
            const keys = this.objectRegions.get(id);
            keys?.delete(key);
            if (keys?.size === 0) {
                this.objectRegions.delete(id);
                if (this.knownObjects.delete(id)) removedObjectIds.push(id);
            }
        }
        this.regions.delete(key);
    }

    getDebugRegions() {
        return [...this.regions.values()].map((region) => ({
            key: region.key,
            rx: region.rx,
            rz: region.rz,
            slice: region.slice,
            status: region.status,
            objectCount: region.objectIds.size,
            bounds: region.bounds,
        }));
    }

    getMetrics() {
        let loadedRegionCount = 0;
        let loadingRegionCount = 0;
        let idleRegionCount = 0;
        for (const region of this.regions.values()) {
            if (region.status === 'loaded') loadedRegionCount++;
            else if (region.status === 'loading') loadingRegionCount++;
            else idleRegionCount++;
        }
        return {
            worldId: this.worldId,
            epoch: this.epoch,
            loadedRegionCount,
            loadingRegionCount,
            idleRegionCount,
            regionCount: this.regions.size,
            pendingRequestCount: this.pending.size,
            trackedObjectCount: this.knownObjects.size,
            loadDistance: this.loadDistance,
            unloadDistance: this.unloadDistance,
            ...this.metrics,
            avgLoadMs: this.metrics.totalResponses > 0 ? this.metrics.totalLoadMs / this.metrics.totalResponses : 0,
        };
    }
}

export function raycastOccupiedGrid({
    origin,
    direction,
    maxDistance,
    cellSize = 0.5,
    getCellObjectId,
    acceptHit = null,
}) {
    if (!origin || !direction || typeof getCellObjectId !== 'function') return null;
    if (!Number.isFinite(maxDistance) || maxDistance <= 0) return null;

    const invCellSize = 1 / cellSize;
    const ox = origin.x * invCellSize + 0.5;
    const oy = origin.y * invCellSize + 0.5;
    const oz = origin.z * invCellSize + 0.5;

    let gx = Math.floor(ox);
    let gy = Math.floor(oy);
    let gz = Math.floor(oz);

    const dx = direction.x;
    const dy = direction.y;
    const dz = direction.z;

    const stepX = dx > 1e-12 ? 1 : (dx < -1e-12 ? -1 : 0);
    const stepY = dy > 1e-12 ? 1 : (dy < -1e-12 ? -1 : 0);
    const stepZ = dz > 1e-12 ? 1 : (dz < -1e-12 ? -1 : 0);

    const tDeltaX = stepX !== 0 ? cellSize / Math.abs(dx) : Infinity;
    const tDeltaY = stepY !== 0 ? cellSize / Math.abs(dy) : Infinity;
    const tDeltaZ = stepZ !== 0 ? cellSize / Math.abs(dz) : Infinity;

    let tMaxX = stepX > 0 ? (gx + 1 - ox) * tDeltaX : (stepX < 0 ? (ox - gx) * tDeltaX : Infinity);
    let tMaxY = stepY > 0 ? (gy + 1 - oy) * tDeltaY : (stepY < 0 ? (oy - gy) * tDeltaY : Infinity);
    let tMaxZ = stepZ > 0 ? (gz + 1 - oz) * tDeltaZ : (stepZ < 0 ? (oz - gz) * tDeltaZ : Infinity);

    const startObjectId = getCellObjectId(gx, gy, gz);
    if (startObjectId != null) {
        let tExit = Infinity;
        let nx = 0;
        let ny = 0;
        let nz = 0;
        if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
            tExit = tMaxX;
            nx = stepX;
        } else if (tMaxY <= tMaxZ) {
            tExit = tMaxY;
            ny = stepY;
        } else {
            tExit = tMaxZ;
            nz = stepZ;
        }
        if (tExit <= maxDistance) {
            const px = origin.x + dx * tExit;
            const py = origin.y + dy * tExit;
            const pz = origin.z + dz * tExit;
            if (!acceptHit || acceptHit(startObjectId, gx, gy, gz, px, py, pz, tExit)) {
                return {
                    objectId: startObjectId,
                    cellX: gx,
                    cellY: gy,
                    cellZ: gz,
                    normal: { x: nx, y: ny, z: nz },
                    distance: tExit,
                    point: { x: px, y: py, z: pz },
                    cellCenter: {
                        x: gx * cellSize,
                        y: gy * cellSize,
                        z: gz * cellSize,
                    },
                };
            }
        }
    }

    const maxSteps = Math.ceil(maxDistance * invCellSize) * 3 + 16;
    for (let step = 0; step < maxSteps; step++) {
        let tHit;
        let nx = 0;
        let ny = 0;
        let nz = 0;
        if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
            tHit = tMaxX;
            if (tHit > maxDistance) break;
            gx += stepX;
            tMaxX += tDeltaX;
            nx = -stepX;
        } else if (tMaxY <= tMaxZ) {
            tHit = tMaxY;
            if (tHit > maxDistance) break;
            gy += stepY;
            tMaxY += tDeltaY;
            ny = -stepY;
        } else {
            tHit = tMaxZ;
            if (tHit > maxDistance) break;
            gz += stepZ;
            tMaxZ += tDeltaZ;
            nz = -stepZ;
        }

        const objectId = getCellObjectId(gx, gy, gz);
        if (objectId != null) {
            const px = origin.x + dx * tHit;
            const py = origin.y + dy * tHit;
            const pz = origin.z + dz * tHit;
            if (!acceptHit || acceptHit(objectId, gx, gy, gz, px, py, pz, tHit)) {
                return {
                    objectId,
                    cellX: gx,
                    cellY: gy,
                    cellZ: gz,
                    normal: { x: nx, y: ny, z: nz },
                    distance: tHit,
                    point: { x: px, y: py, z: pz },
                    cellCenter: {
                        x: gx * cellSize,
                        y: gy * cellSize,
                        z: gz * cellSize,
                    },
                };
            }
        }
    }

    return null;
}

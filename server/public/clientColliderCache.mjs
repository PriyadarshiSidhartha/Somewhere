export function rotateHorizontalOffset([x, y, z], rotation = 0) {
    let rotatedX = rotation >= 4 ? -x : x;
    let rotatedZ = z;
    for (let turn = 0; turn < rotation % 4; turn++) {
        [rotatedX, rotatedZ] = [-rotatedZ, rotatedX];
    }
    return [rotatedX, y, rotatedZ];
}

export function makeClientCollider(part, origin, rotation = 0, object = null, doorOpenAmount = 0) {
    if (part.shape === 'hingedBox') {
        const flipped = rotation >= 4;
        const objectYaw = -(rotation % 4) * Math.PI / 2;
        const doorOpenAngle = part.openAngle * doorOpenAmount * (flipped ? -1 : 1);
        const yaw = objectYaw + doorOpenAngle;
        const [hingeX, hingeY, hingeZ] = rotateHorizontalOffset(part.hinge, rotation);
        const [offsetX, offsetY, offsetZ] = part.centerOffset;
        const mirroredOffsetX = flipped ? -offsetX : offsetX;
        const x = origin[0] + hingeX + Math.cos(yaw) * mirroredOffsetX + Math.sin(yaw) * offsetZ;
        const y = origin[1] + hingeY + offsetY;
        const z = origin[2] + hingeZ - Math.sin(yaw) * mirroredOffsetX + Math.cos(yaw) * offsetZ;
        const [hx, hy, hz] = part.halfExtents;
        const extentX = Math.abs(Math.cos(yaw)) * hx + Math.abs(Math.sin(yaw)) * hz;
        const extentZ = Math.abs(Math.sin(yaw)) * hx + Math.abs(Math.cos(yaw)) * hz;
        return {
            shape: 'orientedBox',
            x, y, z, yaw,
            halfExtents: part.halfExtents,
            isDoorPanel: true,
            isDoorOpen: Boolean(object?.doorOpen),
            minX: x - extentX, maxX: x + extentX,
            minY: y - hy, maxY: y + hy,
            minZ: z - extentZ, maxZ: z + extentZ,
        };
    }
    const [xOffset, yOffset, zOffset] = rotateHorizontalOffset(part.center, rotation);
    const x = xOffset + origin[0];
    const y = yOffset + origin[1];
    const z = zOffset + origin[2];
    if (part.shape === 'box') {
        const [hx, hy, hz] = rotation % 2
            ? [part.halfExtents[2], part.halfExtents[1], part.halfExtents[0]]
            : part.halfExtents;
        return {
            shape: 'box',
            minX: x - hx, maxX: x + hx,
            minY: y - hy, maxY: y + hy,
            minZ: z - hz, maxZ: z + hz,
        };
    }
    if (part.shape === 'sphere') {
        return {
            shape: 'sphere',
            x, y, z,
            radius: part.radius,
            minX: x - part.radius, maxX: x + part.radius,
            minY: y - part.radius, maxY: y + part.radius,
            minZ: z - part.radius, maxZ: z + part.radius,
        };
    }
    if (part.shape === 'cylinder') {
        return {
            shape: 'cylinder',
            x, z,
            radius: part.radius,
            minX: x - part.radius, maxX: x + part.radius,
            minY: origin[1] + part.minY, maxY: origin[1] + part.maxY,
            minZ: z - part.radius, maxZ: z + part.radius,
        };
    }
    return null;
}

export function buildObjectCollisionRecord(object, definition, cellSize = 0.5) {
    const parts = definition?.colliders;
    if (!object || !parts?.length) return null;
    const rotation = Number.isInteger(object.rotation) ? ((object.rotation % 8) + 8) % 8 : 0;
    const ox = object.gridX * cellSize;
    const oy = object.gridY * cellSize;
    const oz = object.gridZ * cellSize;
    const origin = [ox, oy, oz];

    const staticColliders = [];
    const hingedParts = [];
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (part.shape === 'hingedBox') {
            hingedParts.push(part);
            const [hingeX, hingeY, hingeZ] = rotateHorizontalOffset(part.hinge, rotation);
            const [offsetX, offsetY, offsetZ] = part.centerOffset;
            const [hx, hy, hz] = part.halfExtents;
            const reach = Math.hypot(Math.abs(offsetX) + hx, Math.abs(offsetZ) + hz);
            const cx = ox + hingeX;
            const cy = oy + hingeY + offsetY;
            const cz = oz + hingeZ;
            if (cx - reach < minX) minX = cx - reach;
            if (cx + reach > maxX) maxX = cx + reach;
            if (cy - hy < minY) minY = cy - hy;
            if (cy + hy > maxY) maxY = cy + hy;
            if (cz - reach < minZ) minZ = cz - reach;
            if (cz + reach > maxZ) maxZ = cz + reach;
        } else {
            const collider = makeClientCollider(part, origin, rotation, object, 0);
            if (!collider) continue;
            collider.objectType = object.type;
            collider.objectId = object.id;
            staticColliders.push(collider);
            if (collider.minX < minX) minX = collider.minX;
            if (collider.maxX > maxX) maxX = collider.maxX;
            if (collider.minY < minY) minY = collider.minY;
            if (collider.maxY > maxY) maxY = collider.maxY;
            if (collider.minZ < minZ) minZ = collider.minZ;
            if (collider.maxZ > maxZ) maxZ = collider.maxZ;
        }
    }

    if (minX > maxX) return null;

    return {
        object,
        definition,
        origin,
        rotation,
        envelope: { minX, maxX, minY, maxY, minZ, maxZ },
        staticColliders,
        hingedParts,
        cachedDoorColliders: [],
        lastOpenAmount: NaN,
        lastDoorOpenFlag: Boolean(object.doorOpen),
    };
}

export function appendRecordCollidersInBounds(record, bounds, outColliders, getDoorOpenAmount) {
    let allocations = 0;
    const bMinX = bounds.minX, bMaxX = bounds.maxX;
    const bMinY = bounds.minY, bMaxY = bounds.maxY;
    const bMinZ = bounds.minZ, bMaxZ = bounds.maxZ;

    const statics = record.staticColliders;
    for (let i = 0; i < statics.length; i++) {
        const c = statics[i];
        if (bMaxX >= c.minX && bMinX <= c.maxX &&
            bMaxY >= c.minY && bMinY <= c.maxY &&
            bMaxZ >= c.minZ && bMinZ <= c.maxZ) {
            outColliders.push(c);
        }
    }

    const hinged = record.hingedParts;
    if (hinged.length > 0) {
        const openAmount = getDoorOpenAmount(record.object);
        const doorOpenFlag = Boolean(record.object.doorOpen);
        if (!Number.isFinite(record.lastOpenAmount) || Math.abs(openAmount - record.lastOpenAmount) > 1e-5 || doorOpenFlag !== record.lastDoorOpenFlag) {
            const nextDoorColliders = [];
            for (let i = 0; i < hinged.length; i++) {
                const c = makeClientCollider(hinged[i], record.origin, record.rotation, record.object, openAmount);
                if (!c) continue;
                c.objectType = record.object.type;
                c.objectId = record.object.id;
                nextDoorColliders.push(c);
                allocations++;
            }
            record.cachedDoorColliders = nextDoorColliders;
            record.lastOpenAmount = openAmount;
            record.lastDoorOpenFlag = doorOpenFlag;
        }
        const doors = record.cachedDoorColliders;
        for (let i = 0; i < doors.length; i++) {
            const c = doors[i];
            if (bMaxX >= c.minX && bMinX <= c.maxX &&
                bMaxY >= c.minY && bMinY <= c.maxY &&
                bMaxZ >= c.minZ && bMinZ <= c.maxZ) {
                outColliders.push(c);
            }
        }
    }

    return allocations;
}

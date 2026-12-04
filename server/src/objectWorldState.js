// Persistent placed objects and their authoritative 0.5-unit occupancy grid.
const prisma = require('./db');
const objectCatalog = require('./objectCatalog');

const CELL_SIZE = objectCatalog.GRID_CELL_SIZE;
const ANCHOR_TYPE = 'world_anchor';
const ANCHOR_GRID_Y = 0;
const anchorVisual = objectCatalog.getObject(ANCHOR_TYPE).visual;
const ANCHOR_TOP_Y = ANCHOR_GRID_Y * CELL_SIZE + anchorVisual.center[1] + anchorVisual.size[1] / 2;

const worlds = new Map();
const loadedWorlds = new Set();
const pendingCells = new Set();

function cellKey(x, y, z) {
    return `${x},${y},${z}`;
}

function worldKey(worldId, x, y, z) {
    return `${worldId}:${cellKey(x, y, z)}`;
}

function makeWorldState() {
    return { objects: new Map(), occupied: new Map(), doorOpen: new Map() };
}

function getState(worldId) {
    const id = String(worldId || '');
    if (!id) throw new Error('A world ID is required.');
    if (!worlds.has(id)) worlds.set(id, makeWorldState());
    return worlds.get(id);
}

function isValidGridPosition(x, y, z) {
    return Number.isSafeInteger(x) && Number.isSafeInteger(y) && Number.isSafeInteger(z);
}

function getAbsoluteCells(type, gridX, gridY, gridZ) {
    const definition = objectCatalog.getObject(type);
    if (!definition) return null;
    return definition.occupiedCells.map(([x, y, z]) => [gridX + x, gridY + y, gridZ + z]);
}

function getAbsoluteRotatedCells(type, gridX, gridY, gridZ, rotation = 0) {
    const definition = objectCatalog.getObject(type);
    if (!definition) return null;
    return objectCatalog.getRotatedOccupiedCells(definition, rotation)
        .map(([x, y, z]) => [gridX + x, gridY + y, gridZ + z]);
}

async function loadWorld(worldId) {
    const id = String(worldId || '');
    if (!id) throw new Error('A world ID is required.');
    const state = getState(id);
    state.objects.clear();
    state.occupied.clear();
    state.doorOpen.clear();

    const rows = await prisma.worldObject.findMany({ where: { worldId: id } });
    const invalidRows = rows.filter((row) =>
        !objectCatalog.getObject(row.type) || !isValidGridPosition(row.gridX, row.gridY, row.gridZ)
    );
    const invalidObjectIds = new Set(invalidRows.map((row) => row.id));
    if (invalidObjectIds.size) {
        const objectIds = [...invalidObjectIds];
        // MongoDB does not cascade these records, so clear the occupied cells
        // explicitly before deleting objects whose catalog definitions vanished.
        await prisma.worldObjectCell.deleteMany({
            where: { worldId: id, objectId: { in: objectIds } },
        });
        await prisma.worldObject.deleteMany({
            where: { worldId: id, id: { in: objectIds } },
        });
    }

    // Clean cells left behind by older deletes or migrations even when their
    // WorldObject row is already gone.
    const validObjectIds = new Set(rows.filter((row) => !invalidObjectIds.has(row.id)).map((row) => row.id));
    const storedCells = await prisma.worldObjectCell.findMany({
        where: { worldId: id },
        select: { id: true, objectId: true },
    });
    const orphanCellIds = storedCells.filter((cell) => !validObjectIds.has(cell.objectId)).map((cell) => cell.id);
    if (orphanCellIds.length) {
        await prisma.worldObjectCell.deleteMany({ where: { id: { in: orphanCellIds } } });
    }

    for (const row of rows) {
        const definition = objectCatalog.getObject(row.type);
        if (invalidObjectIds.has(row.id) || !definition) continue;
        const object = {
            id: row.id,
            worldId: id,
            type: row.type,
            gridX: row.gridX,
            gridY: row.gridY,
            gridZ: row.gridZ,
            rotation: objectCatalog.normalizeRotation(row.rotation ?? 0) ?? 0,
        };
        const cells = getAbsoluteRotatedCells(row.type, row.gridX, row.gridY, row.gridZ, object.rotation);
        if (cells.some(([x, y, z]) => state.occupied.has(cellKey(x, y, z)))) continue;
        state.objects.set(object.id, object);
        for (const [x, y, z] of cells) state.occupied.set(cellKey(x, y, z), object.id);
    }
    loadedWorlds.add(id);
    return state;
}

async function ensureWorldLoaded(worldId) {
    const id = String(worldId || '');
    if (!loadedWorlds.has(id)) await loadWorld(id);
    return getState(id);
}

async function ensureWorldAnchor(worldRecord) {
    if (!worldRecord?.id) throw new Error('A world record is required to create its anchor.');
    const id = String(worldRecord.id);
    const state = await ensureWorldLoaded(id);
    const existing = [...state.objects.values()].find((object) => object.type === ANCHOR_TYPE);
    const gridX = Math.round((worldRecord.centerX || 0) / CELL_SIZE);
    const gridZ = Math.round((worldRecord.centerZ || 0) / CELL_SIZE);
    if (existing) {
        const positionChanged = existing.gridX !== gridX || existing.gridY !== ANCHOR_GRID_Y || existing.gridZ !== gridZ;
        const newCells = getAbsoluteCells(ANCHOR_TYPE, gridX, ANCHOR_GRID_Y, gridZ);
        if (newCells.some(([x, y, z]) => {
            const occupyingId = state.occupied.get(cellKey(x, y, z));
            return occupyingId && occupyingId !== existing.id;
        })) throw new Error(`The new anchor position overlaps an object in world ${id}.`);

        // Keep persisted occupancy in sync when anchor dimensions change across
        // server versions, even if the anchor stayed at the same grid origin.
        const storedCells = await prisma.worldObjectCell.findMany({
            where: { worldId: id, objectId: existing.id },
            select: { x: true, y: true, z: true },
        });
        const expectedKeys = new Set(newCells.map(([x, y, z]) => cellKey(x, y, z)));
        const storedMatches = storedCells.length === expectedKeys.size && storedCells.every(({ x, y, z }) => expectedKeys.has(cellKey(x, y, z)));
        if (!positionChanged && storedMatches) return existing;

        const record = await prisma.$transaction(async (tx) => {
            await tx.worldObjectCell.deleteMany({ where: { worldId: id, objectId: existing.id } });
            const updatedRecord = positionChanged ? await tx.worldObject.update({
                where: { id: existing.id },
                data: { gridX, gridY: ANCHOR_GRID_Y, gridZ },
            }) : await tx.worldObject.findUnique({ where: { id: existing.id } });
            await tx.worldObjectCell.createMany({
                data: newCells.map(([x, y, z]) => ({ worldId: id, objectId: existing.id, x, y, z })),
            });
            return updatedRecord;
        });
        if (positionChanged) {
            for (const [x, y, z] of getAbsoluteCells(existing.type, existing.gridX, existing.gridY, existing.gridZ)) {
                if (state.occupied.get(cellKey(x, y, z)) === existing.id) state.occupied.delete(cellKey(x, y, z));
            }
        }
        const updated = { id: record.id, worldId: id, type: ANCHOR_TYPE, gridX, gridY: ANCHOR_GRID_Y, gridZ };
        state.objects.set(updated.id, updated);
        for (const [x, y, z] of newCells) state.occupied.set(cellKey(x, y, z), updated.id);
        return updated;
    }

    const anchor = await placeObject(id, ANCHOR_TYPE, gridX, ANCHOR_GRID_Y, gridZ);
    if (!anchor) throw new Error(`Couldn't place the permanent anchor for world ${id}.`);
    return anchor;
}

function getAllObjects(worldId) {
    const state = getState(worldId);
    return [...state.objects.values()].map(({ id, type, gridX, gridY, gridZ, rotation = 0 }) => {
        const definition = objectCatalog.getObject(type);
        return {
            id, type, gridX, gridY, gridZ, rotation,
            ...(definition?.interaction?.behavior === 'door' ? { doorOpen: Boolean(state.doorOpen.get(id)) } : {}),
        };
    });
}

function getObjectAtCell(worldId, x, y, z) {
    const state = worlds.get(String(worldId || ''));
    if (!state) return null;
    const objectId = state.occupied.get(cellKey(x, y, z));
    return objectId ? state.objects.get(objectId) || null : null;
}

function getObject(worldId, objectId) {
    return worlds.get(String(worldId || ''))?.objects.get(String(objectId || '')) || null;
}

async function placeObject(worldId, type, gridX, gridY, gridZ, rotation = 0) {
    const id = String(worldId || '');
    const definition = objectCatalog.getObject(type);
    rotation = objectCatalog.normalizeRotation(rotation);
    if (!definition || rotation === null || !isValidGridPosition(gridX, gridY, gridZ)) return null;
    const state = await ensureWorldLoaded(id);
    const cells = getAbsoluteRotatedCells(type, gridX, gridY, gridZ, rotation);
    if (cells.some(([x, y, z]) => !isValidGridPosition(x, y, z))) return null;
    const reservations = cells.map(([x, y, z]) => worldKey(id, x, y, z));
    if (cells.some(([x, y, z], index) => state.occupied.has(cellKey(x, y, z)) || pendingCells.has(reservations[index]))) {
        return null;
    }
    for (const key of reservations) pendingCells.add(key);

    let objectRecord = null;
    try {
        objectRecord = await prisma.worldObject.create({
            data: { worldId: id, type, gridX, gridY, gridZ, rotation },
        });
        await prisma.worldObjectCell.createMany({
            data: cells.map(([x, y, z]) => ({ worldId: id, objectId: objectRecord.id, x, y, z })),
        });
        const object = { id: objectRecord.id, worldId: id, type, gridX, gridY, gridZ, rotation };
        state.objects.set(object.id, object);
        for (const [x, y, z] of cells) state.occupied.set(cellKey(x, y, z), object.id);
        return object;
    } catch (error) {
        if (objectRecord) {
            await prisma.worldObjectCell.deleteMany({ where: { objectId: objectRecord.id } }).catch(() => {});
            await prisma.worldObject.delete({ where: { id: objectRecord.id } }).catch(() => {});
        }
        if (error.code === 'P2002' || error.code === '11000') return null;
        throw error;
    } finally {
        for (const key of reservations) pendingCells.delete(key);
    }
}

async function removeObject(worldId, objectId) {
    const id = String(worldId || '');
    const state = await ensureWorldLoaded(id);
    const object = state.objects.get(String(objectId || ''));
    if (!object || object.type === ANCHOR_TYPE) return null;
    await prisma.worldObjectCell.deleteMany({ where: { worldId: id, objectId: object.id } });
    await prisma.worldObject.delete({ where: { id: object.id } });
    for (const [x, y, z] of getAbsoluteRotatedCells(object.type, object.gridX, object.gridY, object.gridZ, object.rotation ?? 0)) {
        state.occupied.delete(cellKey(x, y, z));
    }
    state.objects.delete(object.id);
    state.doorOpen.delete(object.id);
    return object;
}

function toggleDoor(worldId, objectId) {
    const state = worlds.get(String(worldId || ''));
    const object = state?.objects.get(String(objectId || ''));
    if (!object || objectCatalog.getObject(object.type)?.interaction?.behavior !== 'door') return null;
    const isOpen = !state.doorOpen.get(object.id);
    state.doorOpen.set(object.id, isOpen);
    return isOpen;
}

function getCollisionSource(worldId) {
    const id = String(worldId || '');
    return {
        getColliders(bounds) {
            const colliders = [];
            const state = worlds.get(id);
            if (!state) return colliders;
            for (const object of state.objects.values()) {
                const definition = objectCatalog.getObject(object.type);
                const origin = [object.gridX * CELL_SIZE, object.gridY * CELL_SIZE, object.gridZ * CELL_SIZE];
                for (const part of definition.colliders) {
                    if (part.shape === 'hingedBox') {
                        const objectRotation = objectCatalog.normalizeRotation(object.rotation ?? 0) ?? 0;
                        const flipped = objectRotation >= 4;
                        const objectYaw = -(objectRotation % 4) * Math.PI / 2;
                        const doorYaw = state.doorOpen.get(object.id)
                            ? part.openAngle * (flipped ? -1 : 1)
                            : 0;
                        const yaw = objectYaw + doorYaw;
                        const [hingeX, hingeY, hingeZ] = objectCatalog.rotateHorizontalOffset(part.hinge, objectRotation);
                        const [offsetX, offsetY, offsetZ] = part.centerOffset;
                        const mirroredOffsetX = flipped ? -offsetX : offsetX;
                        const x = origin[0] + hingeX + Math.cos(yaw) * mirroredOffsetX + Math.sin(yaw) * offsetZ;
                        const y = origin[1] + hingeY + offsetY;
                        const z = origin[2] + hingeZ - Math.sin(yaw) * mirroredOffsetX + Math.cos(yaw) * offsetZ;
                        const [hx, hy, hz] = part.halfExtents;
                        const extentX = Math.abs(Math.cos(yaw)) * hx + Math.abs(Math.sin(yaw)) * hz;
                        const extentZ = Math.abs(Math.sin(yaw)) * hx + Math.abs(Math.cos(yaw)) * hz;
                        const collider = {
                            shape: 'orientedBox', x, y, z, yaw, halfExtents: part.halfExtents,
                            minX: x - extentX, maxX: x + extentX, minY: y - hy, maxY: y + hy,
                            minZ: z - extentZ, maxZ: z + extentZ,
                        };
                        if (bounds.maxX >= collider.minX && bounds.minX <= collider.maxX &&
                            bounds.maxY >= collider.minY && bounds.minY <= collider.maxY &&
                            bounds.maxZ >= collider.minZ && bounds.minZ <= collider.maxZ) colliders.push(collider);
                        continue;
                    }
                    const [offsetX, offsetY, offsetZ] = objectCatalog.rotateHorizontalOffset(part.center, object.rotation ?? 0);
                    const [x, y, z] = [offsetX + origin[0], offsetY + origin[1], offsetZ + origin[2]];
                    let collider;
                    if (part.shape === 'box') {
                        const [hx, hy, hz] = (object.rotation ?? 0) % 2
                            ? [part.halfExtents[2], part.halfExtents[1], part.halfExtents[0]]
                            : part.halfExtents;
                        collider = { shape: 'box', minX: x - hx, maxX: x + hx, minY: y - hy, maxY: y + hy, minZ: z - hz, maxZ: z + hz };
                    } else if (part.shape === 'sphere') {
                        collider = { shape: 'sphere', x, y, z, radius: part.radius,
                            minX: x - part.radius, maxX: x + part.radius,
                            minY: y - part.radius, maxY: y + part.radius,
                            minZ: z - part.radius, maxZ: z + part.radius };
                    } else if (part.shape === 'cylinder') {
                        collider = { shape: 'cylinder', x, z, radius: part.radius,
                            minY: origin[1] + part.minY, maxY: origin[1] + part.maxY,
                            minX: x - part.radius, maxX: x + part.radius,
                            minZ: z - part.radius, maxZ: z + part.radius };
                    }
                    if (collider && bounds.maxX >= collider.minX && bounds.minX <= collider.maxX &&
                        bounds.maxY >= collider.minY && bounds.minY <= collider.maxY &&
                        bounds.maxZ >= collider.minZ && bounds.minZ <= collider.maxZ) colliders.push(collider);
                }
            }
            return colliders;
        },
    };
}

module.exports = {
    CELL_SIZE,
    ANCHOR_TYPE,
    ANCHOR_GRID_Y,
    ANCHOR_TOP_Y,
    isValidGridPosition,
    loadWorld,
    ensureWorldLoaded,
    ensureWorldAnchor,
    getAllObjects,
    getObjectAtCell,
    getObject,
    placeObject,
    removeObject,
    toggleDoor,
    getCollisionSource,
};

// Persistent per-dimension block worlds.
const prisma = require("./db");
const blockCatalog = require("./blockCatalog");

// worldId -> ("x,y,z" -> block)
const worlds = new Map();

function key(x, y, z) {
    return `${x},${y},${z}`;
}

function getMap(worldId) {
    const id = String(worldId || "");
    if (!id) throw new Error("A world ID is required.");
    if (!worlds.has(id)) worlds.set(id, new Map());
    return worlds.get(id);
}

async function migrateLegacyBlocks(defaultWorldId) {
    // Older installations stored all blocks without a world ID. Adopt those
    // blocks into the shared Somewhere dimension on the first upgraded boot.
    await prisma.block.updateMany({
        where: { worldId: null },
        data: { worldId: defaultWorldId },
    });
}

async function seedWorld(worldId) {
    const blocksToCreate = [];
    // Simple personal dimensions start with a 20x20 grass platform. The
    // center grass block is the permanent spawn anchor.
    for (let x = -10; x < 10; x++) {
        for (let z = -10; z < 10; z++) {
            blocksToCreate.push({ worldId, x, y: 0, z, type: "grass" });
        }
    }
    await prisma.block.createMany({ data: blocksToCreate });
}

async function loadWorld(worldId, { seedIfEmpty = true } = {}) {
    const id = String(worldId || "");
    if (!id) throw new Error("A world ID is required.");
    const blocks = getMap(id);
    blocks.clear();

    let dbBlocks = await prisma.block.findMany({ where: { worldId: id } });
    if (dbBlocks.length === 0 && seedIfEmpty) {
        await seedWorld(id);
        dbBlocks = await prisma.block.findMany({ where: { worldId: id } });
    }
    for (const block of dbBlocks) blocks.set(key(block.x, block.y, block.z), block);
    return blocks.size;
}

async function ensureWorldLoaded(worldId) {
    const blocks = getMap(worldId);
    if (blocks.size === 0) await loadWorld(worldId);
    return blocks;
}

async function ensureCenterBlock(worldId, center) {
    const blocks = await ensureWorldLoaded(worldId);
    const blockKey = key(center.x, center.y, center.z);
    const existing = blocks.get(blockKey);
    if (existing?.type === "grass") return existing;
    if (existing) {
        const updated = await prisma.block.update({ where: { id: existing.id }, data: { type: "grass" } });
        blocks.set(blockKey, updated);
        return updated;
    }
    const anchor = await prisma.block.create({
        data: { worldId, x: center.x, y: center.y, z: center.z, type: "grass" },
    });
    blocks.set(blockKey, anchor);
    return anchor;
}

async function placeBlock(worldId, x, y, z, type = "dirt") {
    const blocks = await ensureWorldLoaded(worldId);
    const blockKey = key(x, y, z);
    if (blocks.has(blockKey)) return null;
    const dbBlock = await prisma.block.create({ data: { worldId, x, y, z, type } });
    blocks.set(blockKey, dbBlock);
    return dbBlock;
}

async function removeBlock(worldId, x, y, z) {
    const blocks = await ensureWorldLoaded(worldId);
    const blockKey = key(x, y, z);
    const existing = blocks.get(blockKey);
    if (!existing) return false;
    await prisma.block.delete({ where: { id: existing.id } });
    blocks.delete(blockKey);
    return true;
}

function getAllBlocks(worldId) {
    return Array.from(getMap(worldId).values()).map(({ x, y, z, type }) => ({ x, y, z, type }));
}

const WORLD_LIMIT_XZ = 30;
const WORLD_LIMIT_Y_MIN = 0;
const WORLD_LIMIT_Y_MAX = 20;

function isValidBlockCoord(x, y, z) {
    return Number.isInteger(x) && Number.isInteger(y) && Number.isInteger(z) &&
        x >= -WORLD_LIMIT_XZ && x <= WORLD_LIMIT_XZ &&
        y >= WORLD_LIMIT_Y_MIN && y <= WORLD_LIMIT_Y_MAX &&
        z >= -WORLD_LIMIT_XZ && z <= WORLD_LIMIT_XZ;
}

function isValidBlockType(type) {
    return blockCatalog.isValidBlockId(type);
}

function isSolidAt(worldId, x, y, z) {
    const blocks = worlds.get(String(worldId || ""));
    return !!blocks && blocks.has(key(Math.round(x), Math.round(y), Math.round(z)));
}

function getBlockAt(worldId, x, y, z) {
    const blocks = worlds.get(String(worldId || ""));
    return blocks ? blocks.get(key(x, y, z)) || null : null;
}

module.exports = {
    migrateLegacyBlocks,
    loadWorld,
    ensureWorldLoaded,
    ensureCenterBlock,
    getAllBlocks,
    placeBlock,
    removeBlock,
    isValidBlockCoord,
    isValidBlockType,
    isSolidAt,
    getBlockAt,
};

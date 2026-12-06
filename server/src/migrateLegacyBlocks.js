// One-time migration for block records created before blocks were
// world-scoped. Run this before `prisma db push` when adding the compound
// unique index on (worldId, x, y, z).
require("dotenv").config();

const prisma = require("./db");

const DEFAULT_WORLD = {
    slug: "somewhere",
    name: "Somewhere",
    nameKey: "somewhere",
    isDefault: true,
    protectedRadius: 10,
    everyoneCanEdit: true,
    skyColor: "#f5a3bf",
    celShading: true,
    outlines: true,
};

async function migrate() {
    let defaultWorld = await prisma.world.findUnique({ where: { slug: DEFAULT_WORLD.slug } });
    if (!defaultWorld) {
        defaultWorld = await prisma.world.create({ data: DEFAULT_WORLD });
    }

    const blocks = await prisma.block.findMany({
        select: { id: true, worldId: true, x: true, y: true, z: true },
    });
    const cells = new Map();
    for (const block of blocks) {
        const worldId = block.worldId || defaultWorld.id;
        const cellKey = `${worldId}:${block.x},${block.y},${block.z}`;
        if (!cells.has(cellKey)) cells.set(cellKey, []);
        cells.get(cellKey).push(block);
    }

    // The game renders one block per cell. If legacy data contains duplicates,
    // retain the newest ObjectId (the latest inserted record) for that cell.
    const duplicateIds = [];
    for (const cellBlocks of cells.values()) {
        if (cellBlocks.length < 2) continue;
        cellBlocks.sort((a, b) => String(b.id).localeCompare(String(a.id)));
        duplicateIds.push(...cellBlocks.slice(1).map((block) => block.id));
    }

    for (let i = 0; i < duplicateIds.length; i += 500) {
        await prisma.block.deleteMany({ where: { id: { in: duplicateIds.slice(i, i + 500) } } });
    }

    const migrated = await prisma.block.updateMany({
        where: { worldId: null },
        data: { worldId: defaultWorld.id },
    });

    console.log(`Migrated ${migrated.count} legacy blocks into Somewhere.`);
    console.log(`Removed ${duplicateIds.length} duplicate block records.`);
    console.log("Now run `npx prisma db push` to create the world-scoped unique index.");
}

migrate()
    .catch((error) => {
        console.error("Legacy block migration failed:", error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await prisma.$disconnect();
    });

// One-time world reset: remove all saved placements and seed every dimension
// with its permanent center anchor. Run with DATABASE_URL set to the intended DB.
require('dotenv').config();

const prisma = require('./db');
const objectWorld = require('./objectWorldState');

async function resetWorlds() {
    const worlds = await prisma.world.findMany();

    // Remove occupied-cell rows first because MongoDB does not enforce the
    // relation as a cascading foreign key.
    const cells = await prisma.worldObjectCell.deleteMany({});
    const objects = await prisma.worldObject.deleteMany({});
    const legacyBlocks = await prisma.block.deleteMany({});

    for (const world of worlds) {
        await objectWorld.ensureWorldAnchor(world);
    }

    console.log(
        `Reset ${worlds.length} worlds: deleted ${objects.count} objects, ` +
        `${cells.count} occupied cells, and ${legacyBlocks.count} legacy blocks; ` +
        'seeded one permanent anchor per world.'
    );
}

resetWorlds()
    .catch((error) => {
        console.error('World object reset failed:', error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await prisma.$disconnect();
    });

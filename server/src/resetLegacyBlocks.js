// Explicit one-time cleanup for the pre-object block collection.
// Run after confirming DATABASE_URL points at the intended development DB.
require("dotenv").config();

const prisma = require("./db");

async function reset() {
    const result = await prisma.block.deleteMany({});
    console.log(`Removed ${result.count} legacy blocks. The world anchor provides the build surface.`);
}

reset()
    .catch((error) => {
        console.error("Legacy block cleanup failed:", error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await prisma.$disconnect();
    });

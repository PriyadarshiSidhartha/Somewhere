#!/usr/bin/env node
// Usage:
//   node scripts/check-world-integrity.js [--world <id|name>] [--apply]
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const prisma = require('../src/db');
const { auditWorldIntegrity, repairWorldIntegrity } = require('../src/worldIntegrity');

async function main() {
    const args = process.argv.slice(2);
    const apply = args.includes('--apply');
    const worldIdx = args.indexOf('--world');
    const worldArg = worldIdx >= 0 ? args[worldIdx + 1] : null;

    const worlds = await prisma.world.findMany({
        ...(worldArg ? { where: { OR: [{ id: worldArg }, { name: worldArg }, { slug: worldArg }] } } : {}),
        select: { id: true, name: true, slug: true },
    });

    if (!worlds.length) {
        console.log('No matching worlds found.');
        await prisma.$disconnect();
        return;
    }

    for (const w of worlds) {
        const res = await repairWorldIntegrity(w.id, { dryRun: !apply });
        console.log(JSON.stringify({
            world: w,
            healthy: res.audit.healthy,
            totalObjects: res.audit.totalObjects,
            totalCells: res.audit.totalCells,
            orphanCells: res.audit.orphanCells.length,
            duplicateCells: res.audit.duplicateCells.length,
            invalidObjects: res.audit.invalidObjects.length,
            missingCellsObjects: res.audit.missingCellsObjects.length,
            cellMismatches: res.audit.cellMismatches,
            dryRun: res.plan.dryRun,
            plannedChanges: {
                orphanCellDeletes: res.plan.orphanCellIdsToDelete.length,
                invalidObjectDeletes: res.plan.invalidObjectIdsToDelete.length,
                cellRealignments: res.plan.cellRealignments.map((r) => ({ objectId: r.objectId, type: r.type, cellCount: r.cells.length })),
                skippedConflicts: res.plan.skippedConflicts,
            },
        }, null, 2));
    }
    await prisma.$disconnect();
}

main().catch(async (err) => {
    console.error(err);
    await prisma.$disconnect().catch(() => {});
    process.exit(1);
});

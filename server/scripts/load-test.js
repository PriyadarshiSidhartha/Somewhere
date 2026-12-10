#!/usr/bin/env node
// Reusable isolated multiplayer load-testing utility (Phase 6J & 6K).
// Usage:
//   node scripts/load-test.js --scenario gathering --players 30 --duration 5
//   node scripts/load-test.js --scenario all --players 1,5,10,20,30,50
const os = require('os');
const { performance } = require('perf_hooks');
const { startIsolatedTestServer, SyntheticSocketClient } = require('./load-test-harness');

function parseArgs(argv) {
    const opts = {
        scenario: 'gathering',
        players: [1, 5, 10, 20, 30],
        worlds: 4,
        objects: 1500,
        durationSec: 4,
        dbLatencyMs: 0,
        buildRateHz: 2,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = argv[i + 1];
        if (arg === '--scenario' && next) { opts.scenario = next; i++; }
        else if (arg === '--players' && next) {
            opts.players = next.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
            i++;
        }
        else if (arg === '--worlds' && next) { opts.worlds = Math.max(1, Number(next)); i++; }
        else if (arg === '--objects' && next) { opts.objects = Math.max(0, Number(next)); i++; }
        else if (arg === '--duration' && next) { opts.durationSec = Math.max(1, Number(next)); i++; }
        else if (arg === '--dbLatencyMs' && next) { opts.dbLatencyMs = Math.max(0, Number(next)); i++; }
    }
    return opts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runSingleBenchmark({ scenario, playerCount, worlds, objects, durationSec, dbLatencyMs }) {
    const extraWorlds = scenario === 'distributed' || scenario === 'churn' ? Math.max(1, worlds - 1) : 0;
    const denseCount = scenario === 'dense' ? Math.max(1500, objects) : 0;

    const env = await startIsolatedTestServer({
        userCount: Math.max(playerCount, extraWorlds + 1),
        extraWorldCount: extraWorlds,
        denseObjectCount: denseCount,
        dbLatencyMs,
        quiet: true,
    });

    const clients = [];
    const intervals = [];
    let errors = 0;
    let totalSnapMsgs = 0;
    let placedConfirmed = 0;

    try {
        // Connect synthetic players cleanly
        for (let i = 0; i < playerCount; i++) {
            const client = new SyntheticSocketClient(env.port, { userId: env.users[i].id });
            client.on('request_rejected', () => {});
            client.on('movement_snapshot', () => { totalSnapMsgs++; });
            client.on('object:placed', () => { placedConfirmed++; });
            client.on('object:placed_batch', (b) => { placedConfirmed += (b?.objects?.length || 0); });
            await client.connect();
            clients.push(client);
        }

        // Wait briefly for initial spawn welcome & warm
        await sleep(300);

        // Spread worlds or set initial positions if distributed/exploration
        if (scenario === 'distributed' && env.extraWorlds.length) {
            for (let i = 0; i < clients.length; i++) {
                const target = i % (env.extraWorlds.length + 1);
                if (target > 0) {
                    clients[i].emit('world:travel', { name: env.extraWorlds[target - 1].name });
                }
            }
            await sleep(250);
        }

        env.server.serverMetrics.resetWindow();
        const metricsStartDb = env.prisma._getDbOpCount();
        const clientsStartBytesIn = clients.reduce((s, c) => s + c.bytesIn, 0);
        const clientsStartBytesOut = clients.reduce((s, c) => s + c.bytesOut, 0);
        const startCpu = process.cpuUsage();
        const startWall = performance.now();

        // Start per-client realistic 60Hz input & scenario actions
        clients.forEach((client, idx) => {
            let seq = 100;
            let tickCounter = 0;
            const worldStep = setInterval(() => {
                if (!client.connected) return;
                tickCounter++;
                let forward = 0;
                let strafe = 0;
                const yaw = (idx * 0.7 + tickCounter * 0.03) % (Math.PI * 2);

                if (scenario === 'gathering') {
                    // Mostly chatting/idle, occasional small shifts every ~2s
                    forward = (tickCounter % 120 < 20) ? 1 : 0;
                } else if (scenario === 'exploration' || scenario === 'dense' || scenario === 'distributed') {
                    forward = 1;
                    strafe = (tickCounter % 90 < 30) ? 0.5 : 0;
                } else if (scenario === 'building') {
                    forward = (tickCounter % 60 < 20) ? 1 : 0;
                } else if (scenario === 'churn') {
                    forward = 1;
                }

                client.emit('movement_input', {
                    forward,
                    strafe,
                    yaw,
                    jump: scenario === 'dense' && tickCounter % 180 === 0,
                    seq: seq++,
                });

                // Regional streaming every ~300ms for exploring bots
                if ((scenario === 'exploration' || scenario === 'dense') && tickCounter % 18 === 0) {
                    const rx = Math.round(Math.cos(yaw) * 40);
                    const rz = Math.round(Math.sin(yaw) * 40);
                    client.emit('world:objects:request', {
                        requestId: `stream-${idx}-${tickCounter}`,
                        minX: rx - 16, maxX: rx + 16,
                        minY: -16, maxY: 16,
                        minZ: rz - 16, maxZ: rz + 16,
                    });
                }

                // Active building in building scenario
                if (scenario === 'building' && idx < Math.max(1, Math.floor(playerCount / 2)) && tickCounter % 30 === 0) {
                    const gx = 12 + idx * 4;
                    const gz = 12 + (Math.floor(tickCounter / 30) % 10) * 4;
                    client.emit('object:place', {
                        x: gx, y: 1, z: gz, type: 'short-wall', rotation: 0,
                        requestId: `b-${idx}-${tickCounter}`,
                    });
                }

                // Chat occasionally in gathering
                if (scenario === 'gathering' && tickCounter % 150 === 0) {
                    client.emit('chat:message', { message: `hello ${idx}` });
                }

                // World travel / reconnect churn
                if (scenario === 'churn' && tickCounter % 60 === 0 && env.extraWorlds.length) {
                    const target = (Math.floor(tickCounter / 60) + idx) % (env.extraWorlds.length + 1);
                    client.emit('world:travel', target === 0 ? { name: 'Somewhere' } : { name: env.extraWorlds[target - 1].name });
                }
            }, 1000 / 60);
            intervals.push(worldStep);
        });

        await sleep(durationSec * 1000);
        for (const t of intervals) clearInterval(t);
        intervals.length = 0;

        const wallElapsedMs = performance.now() - startWall;
        const cpuUsed = process.cpuUsage(startCpu);
        const totalProcessCpuPct = Math.round(((cpuUsed.user + cpuUsed.system) / 1000 / wallElapsedMs) * 10000) / 100;
        const clientsEndBytesIn = clients.reduce((s, c) => s + c.bytesIn, 0);
        const clientsEndBytesOut = clients.reduce((s, c) => s + c.bytesOut, 0);
        const elapsedSec = wallElapsedMs / 1000;

        const pingStats = await clients[0].emitAck('stats:ping');
        const p6 = pingStats?.phase6Metrics || {};
        const worldM = pingStats?.serverMetrics || {};

        return {
            scenario,
            players: playerCount,
            worlds: extraWorlds + 1,
            objects: denseCount,
            durationSec: Math.round(elapsedSec * 10) / 10,
            combinedProcessCpuPct: totalProcessCpuPct, // Includes server + in-process load bots on localhost
            rssMb: p6.memory?.rssMb ?? null,
            heapUsedMb: p6.memory?.heapUsedMb ?? null,
            gcCount: p6.gc?.count ?? null,
            gcMs: p6.gc?.totalMs ?? null,
            avgTickMs: p6.simulation?.avgMs ?? null,
            p95TickMs: p6.simulation?.p95Ms ?? null,
            p99TickMs: p6.simulation?.p99Ms ?? null,
            tickOverruns: p6.simulation?.tickOverruns ?? null,
            elP95DelayMs: p6.eventLoop?.p95DelayMs ?? null,
            snapBuildAvgMs: p6.snapshots?.avgBuildMs ?? null,
            serverOutKbpsPerClient: Math.round(((clientsEndBytesIn - clientsStartBytesIn) / elapsedSec / playerCount / 1024) * 100) / 100,
            serverOutTotalMbps: Math.round(((clientsEndBytesIn - clientsStartBytesIn) * 8 / elapsedSec / 1e6) * 1000) / 1000,
            serverInTotalMbps: Math.round(((clientsEndBytesOut - clientsStartBytesOut) * 8 / elapsedSec / 1e6) * 1000) / 1000,
            dbOpsTotal: env.prisma._getDbOpCount() - metricsStartDb,
            dbOpsPerSec: Math.round(((env.prisma._getDbOpCount() - metricsStartDb) / elapsedSec) * 100) / 100,
            cacheHitRate: Math.round((worldM.hitRate ?? 1) * 1000) / 1000,
            placedConfirmed,
            rateLimited: p6.network?.rateLimited ?? 0,
            errors,
        };
    } finally {
        for (const t of intervals) clearInterval(t);
        for (const c of clients) c.close();
        await env.cleanup();
    }
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const scenarios = opts.scenario === 'all'
        ? ['gathering', 'exploration', 'distributed', 'building', 'dense', 'churn']
        : [opts.scenario];

    console.log('Somewhere Phase 6 Load Test Harness');
    console.log({
        machine: `${os.platform()}/${os.arch()} ${os.cpus()[0]?.model} (${os.cpus().length} cores, ${Math.round(os.totalmem() / 1024 ** 3)} GB RAM)`,
        node: process.version,
        scenarios,
        playerSteps: opts.players,
        durationSecPerStep: opts.durationSec,
        dbLatencyMs: opts.dbLatencyMs,
        note: 'Synthetic WebSocket bots share localhost process CPU with test server; RSS & tick timings isolate server loop work accurately.',
    });

    const results = [];
    for (const scenario of scenarios) {
        console.log(`\n=== SCENARIO: ${scenario} ===`);
        for (const playerCount of opts.players) {
            const r = await runSingleBenchmark({
                scenario,
                playerCount,
                worlds: opts.worlds,
                objects: opts.objects,
                durationSec: opts.durationSec,
                dbLatencyMs: opts.dbLatencyMs,
            });
            results.push(r);
            console.log(JSON.stringify(r));
        }
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

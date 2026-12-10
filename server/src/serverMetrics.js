// Phase 6A server performance & resource instrumentation.
// Lightweight, aggregate-only metrics (no PII or sensitive session state).
const { monitorEventLoopDelay, performance, PerformanceObserver } = require('perf_hooks');

const TICK_BUDGET_MS = 1000 / 60;
const TICK_WINDOW_SIZE = 600; // 10 seconds at 60 Hz

function payloadBytes(data) {
    if (data === undefined || data === null) return 0;
    if (Buffer.isBuffer(data)) return data.length;
    if (typeof data === 'string') return Buffer.byteLength(data, 'utf8');
    try {
        return Buffer.byteLength(JSON.stringify(data), 'utf8');
    } catch {
        return 0;
    }
}

class ServerMetrics {
    constructor() {
        this.startedAt = Date.now();
        this.enabled = process.env.SERVER_METRICS !== '0';

        // CPU & Event loop tracking
        this.lastCpuUsage = process.cpuUsage();
        this.lastCpuWallMs = performance.now();
        this.lastCpuPct = 0;
        this.elDelay = monitorEventLoopDelay({ resolution: 10 });
        this.elDelay.enable();
        this.lastElu = performance.eventLoopUtilization();

        // GC tracking
        this.gc = { count: 0, totalMs: 0, maxMs: 0, lastKind: null };
        try {
            this.gcObserver = new PerformanceObserver((list) => {
                for (const entry of list.getEntries()) {
                    this.gc.count++;
                    this.gc.totalMs += entry.duration;
                    if (entry.duration > this.gc.maxMs) this.gc.maxMs = entry.duration;
                    this.gc.lastKind = entry.detail?.kind ?? entry.kind ?? null;
                }
            });
            this.gcObserver.observe({ entryTypes: ['gc'], buffered: false });
        } catch {
            this.gcObserver = null;
        }

        // Simulation ticks
        this.tickWindow = new Float64Array(TICK_WINDOW_SIZE);
        this.tickWindowIndex = 0;
        this.tickWindowCount = 0;
        this.ticksTotal = 0;
        this.tickOverruns = 0;
        this.ticksSkippedIdle = 0;
        this.lastTickMs = 0;
        this.maxTickMs = 0;
        this.physicsWindow = {
            substeps: 0,
            sleepingSkipped: 0,
            broadphaseQueries: 0,
            candidatesReturned: 0,
        };

        // Snapshot tracking
        this.snapshots = {
            count: 0,
            totalBuildMs: 0,
            lastBuildMs: 0,
            maxBuildMs: 0,
            lastPayloadBytes: 0,
            totalBytes: 0,
            totalEntriesSent: 0,
            lastRecipientCount: 0,
        };

        // Socket ingress/egress
        this.network = {
            eventsIn: 0,
            bytesIn: 0,
            eventsOut: 0,
            bytesOut: 0,
            rateLimited: 0,
            byEventIn: Object.create(null),
            byEventOut: Object.create(null),
        };

        // Database ops by category
        this.db = {
            totalCount: 0,
            totalMs: 0,
            byCategory: Object.create(null),
        };
    }

    recordTick(durationMs, { activePlayers = 0, sleepingSkipped = 0 } = {}) {
        if (!this.enabled) return;
        this.ticksTotal++;
        this.lastTickMs = durationMs;
        if (durationMs > this.maxTickMs) this.maxTickMs = durationMs;
        if (durationMs > TICK_BUDGET_MS) this.tickOverruns++;
        this.tickWindow[this.tickWindowIndex] = durationMs;
        this.tickWindowIndex = (this.tickWindowIndex + 1) % TICK_WINDOW_SIZE;
        if (this.tickWindowCount < TICK_WINDOW_SIZE) this.tickWindowCount++;
        if (activePlayers === 0) this.ticksSkippedIdle++;
        this.physicsWindow.sleepingSkipped += sleepingSkipped;
    }

    recordPhysicsQuery(candidatesCount) {
        if (!this.enabled) return;
        this.physicsWindow.broadphaseQueries++;
        this.physicsWindow.candidatesReturned += candidatesCount;
    }

    recordPhysicsSubstep() {
        if (!this.enabled) return;
        this.physicsWindow.substeps++;
    }

    recordSnapshot(buildMs, bytesSent, recipientCount, totalEntries) {
        if (!this.enabled) return;
        this.snapshots.count++;
        this.snapshots.totalBuildMs += buildMs;
        this.snapshots.lastBuildMs = buildMs;
        if (buildMs > this.snapshots.maxBuildMs) this.snapshots.maxBuildMs = buildMs;
        this.snapshots.lastPayloadBytes = bytesSent;
        this.snapshots.totalBytes += bytesSent;
        this.snapshots.lastRecipientCount = recipientCount;
        this.snapshots.totalEntriesSent += totalEntries;
    }

    recordSocketIn(eventName, bytes = 0) {
        if (!this.enabled) return;
        this.network.eventsIn++;
        this.network.bytesIn += bytes;
        let bucket = this.network.byEventIn[eventName];
        if (!bucket) bucket = this.network.byEventIn[eventName] = { count: 0, bytes: 0 };
        bucket.count++;
        bucket.bytes += bytes;
    }

    recordSocketOut(eventName, bytes = 0, multiplier = 1) {
        if (!this.enabled) return;
        const totalBytes = bytes * Math.max(1, multiplier);
        this.network.eventsOut += Math.max(1, multiplier);
        this.network.bytesOut += totalBytes;
        let bucket = this.network.byEventOut[eventName];
        if (!bucket) bucket = this.network.byEventOut[eventName] = { count: 0, bytes: 0 };
        bucket.count += Math.max(1, multiplier);
        bucket.bytes += totalBytes;
    }

    recordRateLimit() {
        this.network.rateLimited++;
    }

    recordDbOp(category, durationMs) {
        if (!this.enabled) return;
        const ms = Math.max(0, durationMs);
        this.db.totalCount++;
        this.db.totalMs += ms;
        let bucket = this.db.byCategory[category];
        if (!bucket) bucket = this.db.byCategory[category] = { count: 0, totalMs: 0, maxMs: 0 };
        bucket.count++;
        bucket.totalMs += ms;
        if (ms > bucket.maxMs) bucket.maxMs = ms;
    }

    sampleCpuPct() {
        const now = performance.now();
        const wallDeltaMs = Math.max(1, now - this.lastCpuWallMs);
        const cpuDelta = process.cpuUsage(this.lastCpuUsage);
        this.lastCpuUsage = process.cpuUsage();
        this.lastCpuWallMs = now;
        const cpuTotalMs = (cpuDelta.user + cpuDelta.system) / 1000;
        this.lastCpuPct = (cpuTotalMs / wallDeltaMs) * 100;
        return this.lastCpuPct;
    }

    getTickPercentiles() {
        const n = this.tickWindowCount;
        if (n === 0) return { avgMs: 0, p95Ms: 0, p99Ms: 0, maxMs: this.maxTickMs };
        const copy = Array.from(this.tickWindow.subarray(0, n)).sort((a, b) => a - b);
        let sum = 0;
        for (let i = 0; i < n; i++) sum += copy[i];
        return {
            avgMs: Math.round((sum / n) * 1000) / 1000,
            p95Ms: Math.round(copy[Math.min(n - 1, Math.floor(n * 0.95))] * 1000) / 1000,
            p99Ms: Math.round(copy[Math.min(n - 1, Math.floor(n * 0.99))] * 1000) / 1000,
            maxMs: Math.round(this.maxTickMs * 1000) / 1000,
        };
    }

    getSnapshot({ activePlayers = 0, activeWorlds = 0, objectWorldMetrics = null } = {}) {
        const mem = process.memoryUsage();
        const elu = performance.eventLoopUtilization(this.lastElu);
        this.lastElu = performance.eventLoopUtilization();
        const cpuPct = Math.round(this.sampleCpuPct() * 100) / 100;
        const tickPct = this.getTickPercentiles();
        const uptimeSec = Math.max(0.001, (Date.now() - this.startedAt) / 1000);
        const avgCandidates = this.physicsWindow.broadphaseQueries > 0
            ? this.physicsWindow.candidatesReturned / this.physicsWindow.broadphaseQueries
            : 0;

        return {
            uptimeSec: Math.round(uptimeSec * 10) / 10,
            cpuPct,
            eventLoop: {
                utilization: Math.round(elu.utilization * 1000) / 1000,
                p95DelayMs: Math.round((this.elDelay.percentile(95) / 1e6) * 1000) / 1000,
                p99DelayMs: Math.round((this.elDelay.percentile(99) / 1e6) * 1000) / 1000,
                maxDelayMs: Math.round((this.elDelay.max / 1e6) * 1000) / 1000,
            },
            memory: {
                rssMb: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
                heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
                heapTotalMb: Math.round((mem.heapTotal / (1024 * 1024)) * 10) / 10,
                externalMb: Math.round((mem.external / (1024 * 1024)) * 10) / 10,
            },
            gc: {
                count: this.gc.count,
                totalMs: Math.round(this.gc.totalMs * 100) / 100,
                maxMs: Math.round(this.gc.maxMs * 100) / 100,
            },
            players: { active: activePlayers, worldsActive: activeWorlds },
            simulation: {
                ticksTotal: this.ticksTotal,
                tickOverruns: this.tickOverruns,
                ticksSkippedIdle: this.ticksSkippedIdle,
                lastTickMs: Math.round(this.lastTickMs * 1000) / 1000,
                ...tickPct,
                substeps: this.physicsWindow.substeps,
                sleepingSkipped: this.physicsWindow.sleepingSkipped,
                broadphaseQueries: this.physicsWindow.broadphaseQueries,
                avgCandidatesPerQuery: Math.round(avgCandidates * 100) / 100,
            },
            snapshots: {
                count: this.snapshots.count,
                avgBuildMs: this.snapshots.count > 0
                    ? Math.round((this.snapshots.totalBuildMs / this.snapshots.count) * 1000) / 1000
                    : 0,
                maxBuildMs: Math.round(this.snapshots.maxBuildMs * 1000) / 1000,
                lastPayloadBytes: this.snapshots.lastPayloadBytes,
                totalBytes: this.snapshots.totalBytes,
                bytesPerSec: Math.round(this.snapshots.totalBytes / uptimeSec),
                lastRecipientCount: this.snapshots.lastRecipientCount,
            },
            network: {
                eventsIn: this.network.eventsIn,
                bytesIn: this.network.bytesIn,
                eventsOut: this.network.eventsOut,
                bytesOut: this.network.bytesOut,
                rateLimited: this.network.rateLimited,
                inBytesPerSec: Math.round(this.network.bytesIn / uptimeSec),
                outBytesPerSec: Math.round(this.network.bytesOut / uptimeSec),
            },
            db: {
                totalCount: this.db.totalCount,
                totalMs: Math.round(this.db.totalMs * 100) / 100,
                opsPerSec: Math.round((this.db.totalCount / uptimeSec) * 100) / 100,
                byCategory: this.db.byCategory,
            },
            world: objectWorldMetrics,
        };
    }

    resetWindow() {
        this.elDelay.reset();
        this.tickWindowCount = 0;
        this.tickWindowIndex = 0;
        this.maxTickMs = 0;
        this.physicsWindow.substeps = 0;
        this.physicsWindow.sleepingSkipped = 0;
        this.physicsWindow.broadphaseQueries = 0;
        this.physicsWindow.candidatesReturned = 0;
    }

    destroy() {
        try { this.elDelay.disable(); } catch {}
        try { this.gcObserver?.disconnect(); } catch {}
    }
}

module.exports = { ServerMetrics, payloadBytes, TICK_BUDGET_MS };

// server.js — Main entry point.
//
// Responsibilities:
//   - Express HTTP server (static files + auth routes + API routes)
//   - Socket.IO real-time server (movement, object placement, chat)
//   - Ties together: auth.js, simulation.js, objectWorldState.js, db.js

require("dotenv").config();

const express    = require("express");
const compression = require("compression");
const crypto     = require("crypto");
const http       = require("http");
const path       = require("path");
const passport   = require("passport");
const { Server } = require("socket.io");

const { createSessionMiddleware, mountAuthRoutes } = require("./auth");
const {
    WORLD_CONFIG,
    PHYSICS_CONFIG,
    createPlayer,
    getPublicPlayerState,
    setPlayerMovementInput,
    resetPlayerMovementInput,
    revivePlayer,
    simulateTick,
    createSnapshot,
    createInterestSnapshotsForWorld,
    setWorldCollisionFn,
    setSimulationMetricsCollector,
} = require("./simulation");
const objectWorld = require("./objectWorldState");
const { ServerMetrics, payloadBytes } = require("./serverMetrics");
const serverMetrics = new ServerMetrics();
objectWorld.setMetricsCollector(serverMetrics);
const worldIntegrity = require("./worldIntegrity");
const prisma = require("./db");
const objectCatalog = require("./objectCatalog");

const app        = express();
const httpServer = http.createServer(app);
const io         = new Server(httpServer);
const PORT       = process.env.PORT || 3000;
const INTERACTION_HANDLERS = new Map([
    ['door', async (worldId, objectId, requestId) => {
        const result = await objectWorld.toggleDoor(worldId, objectId);
        if (!result) return false;
        io.to(worldRoom(worldId)).emit('object:door-state', {
            worldId,
            objectId,
            isOpen: result.isOpen,
            fromAmount: result.fromAmount,
            durationMs: result.durationMs,
            requestId,
        });
        return result;
    }],
]);

// --------------------------------------------------
// MIDDLEWARE
// --------------------------------------------------

app.use(express.json({ limit: "5mb" }));

// Session middleware (must come before passport).
const sessionMiddleware = createSessionMiddleware();
app.use(sessionMiddleware);

app.use(compression({
    filter: (req, res) => {
        if (/\.(ktx2|png|jpe?g|webp|woff2?)(\?|$)/i.test(req.path)) return false;
        if (/\.(glb|gltf|wasm|mjs|js|css|html|json)(\?|$)/i.test(req.path)) return true;
        return compression.filter(req, res);
    },
}));

// Passport authentication.
app.use(passport.initialize());
app.use(passport.session());

// Serve optimized content-addressed KTX2 textures and versioned GLBs as immutable.
const PUBLIC_DIR = path.join(__dirname, "../public");
app.use("/custom-objects-optimized/textures", express.static(path.join(PUBLIC_DIR, "custom-objects-optimized/textures"), {
    maxAge: "365d",
    immutable: true,
    etag: true,
    setHeaders: (res, filePath) => {
        if (filePath.endsWith(".ktx2")) res.type("image/ktx2");
    },
}));
app.use("/custom-objects-optimized", express.static(path.join(PUBLIC_DIR, "custom-objects-optimized"), {
    etag: true,
    lastModified: true,
    setHeaders: (res, filePath, stat) => {
        if (filePath.endsWith(".glb")) res.type("model/gltf-binary");
        const reqUrl = res.req?.originalUrl || "";
        if (reqUrl.includes("?v=") || reqUrl.includes("&v=")) {
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        } else {
            res.setHeader("Cache-Control", "public, max-age=300");
        }
    },
}));

// Self-hosted Basis transcoder resources and vendor assets.
app.use("/vendor", express.static(path.join(PUBLIC_DIR, "vendor"), {
    maxAge: "30d",
    etag: true,
    setHeaders: (res, filePath) => {
        if (filePath.endsWith(".wasm")) res.type("application/wasm");
        // Vendor JS/CSS/JSON modules can evolve with client releases, so keep
        // revalidation active like other public scripts instead of locking 30d.
        if (/\.(mjs|js|css|json)$/i.test(filePath)) {
            res.setHeader("Cache-Control", "no-cache");
        }
    },
}));

// Unmodified source assets and thumbnails: cached with ETag revalidation.
app.use("/custom-objects", express.static(path.join(PUBLIC_DIR, "custom-objects"), {
    maxAge: "1d",
    etag: true,
    lastModified: true,
    setHeaders: (res, filePath) => {
        if (filePath.endsWith(".glb")) res.type("model/gltf-binary");
    },
}));

// Serve static files from /public (always revalidate HTML/scripts cleanly).
app.use(express.static(PUBLIC_DIR, {
    etag: true,
    lastModified: true,
    setHeaders: (res, filePath) => {
        if (filePath.endsWith(".html") || filePath === PUBLIC_DIR) {
            res.setHeader("Cache-Control", "no-cache");
        } else if (/\.(mjs|js|css|json)$/i.test(filePath)) {
            res.setHeader("Cache-Control", "no-cache");
        } else if (/\.(jpg|jpeg|png|webp)$/i.test(filePath)) {
            res.setHeader("Cache-Control", "public, max-age=86400");
        }
    },
}));

// Serve shared physics.js so the client can load it.
app.get("/shared/physics.js", (req, res) => {
    res.type("application/javascript");
    res.sendFile(path.join(__dirname, "physics.js"));
});

// --------------------------------------------------
// AUTH ROUTES  (/auth/google, /auth/logout, /api/me)
// --------------------------------------------------

mountAuthRoutes(app);

const PUBLIC_CATALOG_CACHE = {
    optimized: buildCatalogPayload({ assetMode: "optimized" }),
    source: buildCatalogPayload({ assetMode: "source" }),
};

function buildCatalogPayload(options = {}) {
    const json = JSON.stringify({
        objects: objectCatalog.getPublicCatalog(options),
        ...objectCatalog.getStandaloneAssets(options),
    });
    const etag = `W/"${crypto.createHash("sha256").update(json).digest("hex").slice(0, 16)}"`;
    return { buffer: Buffer.from(json, "utf8"), etag };
}

// Placeable object catalogue endpoint (pre-serialized + ETag)
app.get("/api/objects", (req, res) => {
    const entry = req.query.assetMode === "source" ? PUBLIC_CATALOG_CACHE.source : PUBLIC_CATALOG_CACHE.optimized;
    res.setHeader("ETag", entry.etag);
    res.setHeader("Cache-Control", "no-cache");
    if (req.headers["if-none-match"] === entry.etag) {
        return res.status(304).end();
    }
    res.type("application/json").send(entry.buffer);
});

// Health check
app.get("/health", (req, res) => {
    res.json({ status: "ok", name: "Somewhere" });
});

// --------------------------------------------------
// PROFILE & FRIENDS API
// --------------------------------------------------

const DEFAULT_WORLD_SLUG = "somewhere";
const DEFAULT_WORLD_NAME = "Somewhere";
const DEFAULT_WORLD_PROTECTED_RADIUS = 50;
const DEFAULT_SKY_COLOR = "#f5a3bf";
const RESERVED_WORLD_NAMES = new Set(["center"]);
const COLLISION_WARM_INTERVAL_MS = Number(process.env.WORLD_COLLISION_WARM_INTERVAL_MS) || 250;
const COLLISION_WARM_RADIUS_XZ = Number(process.env.WORLD_COLLISION_WARM_RADIUS_XZ) || 18;
const COLLISION_WARM_RADIUS_Y = Number(process.env.WORLD_COLLISION_WARM_RADIUS_Y) || 12;
let defaultWorld = null;
const worldsById = new Map();

function worldRoom(worldId) {
    return `world:${worldId}`;
}

function normalizeWorldName(name) {
    return String(name || "").trim().toLocaleLowerCase();
}

function isAdminUser(user) {
    return user?.role === "admin";
}

function serializeWorld(worldRecord, userId, canBuild = false, isAdmin = false) {
    if (!worldRecord) return null;
    const canManage = Boolean(isAdmin || (worldRecord.ownerId && worldRecord.ownerId === userId));
    const legacyCartoonStyle = typeof worldRecord.cartoonStyle === "boolean" ? worldRecord.cartoonStyle : true;
    const celShading = typeof worldRecord.celShading === "boolean" ? worldRecord.celShading : legacyCartoonStyle;
    const outlines = typeof worldRecord.outlines === "boolean" ? worldRecord.outlines : legacyCartoonStyle;
    return {
        id: worldRecord.id,
        name: worldRecord.name,
        isDefault: worldRecord.isDefault,
        canManage,
        canBuild,
        center: { x: worldRecord.centerX, y: worldRecord.centerY, z: worldRecord.centerZ },
        protectedRadius: worldRecord.protectedRadius,
        ...(canManage ? {
            everyoneCanEdit: worldRecord.everyoneCanEdit,
            friendsCanEdit: worldRecord.friendsCanEdit,
            editorIds: worldRecord.editorIds || [],
        } : {}),
        skyColor: worldRecord.skyColor,
        fogColor: typeof worldRecord.fogColor === "string" && /^#[0-9a-f]{6}$/i.test(worldRecord.fogColor) ? worldRecord.fogColor : null,
        sunAzimuth: Number.isFinite(worldRecord.sunAzimuth) ? worldRecord.sunAzimuth : 45,
        sunElevation: Number.isFinite(worldRecord.sunElevation) ? worldRecord.sunElevation : 18,
        cloudCoverage: Number.isFinite(worldRecord.cloudCoverage) ? worldRecord.cloudCoverage : 0.72,
        cloudThickness: Number.isFinite(worldRecord.cloudThickness) ? worldRecord.cloudThickness : 1.0,
        celShading,
        outlines,
        cartoonStyle: celShading && outlines,
    };
}

async function ensureDefaultWorld() {
    let record = await prisma.world.findUnique({ where: { slug: DEFAULT_WORLD_SLUG } });
    if (!record) {
        record = await prisma.world.create({
            data: {
                slug: DEFAULT_WORLD_SLUG,
                name: DEFAULT_WORLD_NAME,
                nameKey: normalizeWorldName(DEFAULT_WORLD_NAME),
                isDefault: true,
                protectedRadius: DEFAULT_WORLD_PROTECTED_RADIUS,
                everyoneCanEdit: true,
                skyColor: DEFAULT_SKY_COLOR,
                celShading: true,
                outlines: true,
            },
        });
    } else if (record.protectedRadius !== DEFAULT_WORLD_PROTECTED_RADIUS) {
        record = await prisma.world.update({
            where: { id: record.id },
            data: { protectedRadius: DEFAULT_WORLD_PROTECTED_RADIUS },
        });
    }
    defaultWorld = record;
    worldsById.set(record.id, record);
    await objectWorld.initializeWorld(record.id);
    await objectWorld.ensureWorldAnchor(record);
    return record;
}

async function ensureHomeWorld(user) {
    const slug = `home-${user.id}`;
    let record = await prisma.world.findUnique({ where: { slug } });
    if (!record) {
        const baseName = `${user.displayName || "Player"}'s dimension`;
        let name = baseName;
        let suffix = 2;
        while (await prisma.world.findUnique({ where: { nameKey: normalizeWorldName(name) } })) {
            name = `${baseName} (${suffix++})`;
        }
        record = await prisma.world.create({
            data: {
                slug,
                name,
                nameKey: normalizeWorldName(name),
                ownerId: user.id,
                skyColor: DEFAULT_SKY_COLOR,
                celShading: true,
                outlines: true,
            },
        });
    }
    if (user.homeWorldId !== record.id) {
        await prisma.user.update({ where: { id: user.id }, data: { homeWorldId: record.id } });
        user.homeWorldId = record.id;
    }
    worldsById.set(record.id, record);
    await objectWorld.initializeWorld(record.id);
    await objectWorld.ensureWorldAnchor(record);
    return record;
}

const PERMISSION_CACHE_TTL_MS = Number(process.env.WORLD_PERMISSION_CACHE_TTL_MS) || 30_000;
const PERMISSION_CACHE_MAX = 4096;
const WORLD_IDLE_CACHE_TTL_MS = Number(process.env.WORLD_IDLE_CACHE_TTL_MS) || 5 * 60_000;
const worldEditPermissionCache = new Map();
const worldLastActiveAt = new Map();
const socketRateBuckets = new Map();
const socketActiveBatches = new Map();

function clearWorldEditPermissions(worldId) {
    const prefix = `${worldId}:`;
    for (const key of worldEditPermissionCache.keys()) {
        if (key.startsWith(prefix)) worldEditPermissionCache.delete(key);
    }
}

function clearUserEditPermissions(userId) {
    const suffix = `:${userId}`;
    for (const key of worldEditPermissionCache.keys()) {
        if (key.endsWith(suffix)) worldEditPermissionCache.delete(key);
    }
}

function allowSocketRate(socketId, action, ratePerSec, burst) {
    const now = performance.now();
    let perSocket = socketRateBuckets.get(socketId);
    if (!perSocket) {
        perSocket = new Map();
        socketRateBuckets.set(socketId, perSocket);
    }
    let bucket = perSocket.get(action);
    if (!bucket) {
        bucket = { tokens: burst, lastRefillMs: now };
        perSocket.set(action, bucket);
    } else {
        const elapsedSec = Math.max(0, (now - bucket.lastRefillMs) / 1000);
        bucket.tokens = Math.min(burst, bucket.tokens + elapsedSec * ratePerSec);
        bucket.lastRefillMs = now;
    }
    if (bucket.tokens < 1) {
        serverMetrics.recordRateLimit();
        return false;
    }
    bucket.tokens -= 1;
    return true;
}

async function canEditWorldBase(worldRecord, userId, isAdmin = false) {
    if (!worldRecord || !userId) return false;
    if (isAdmin) return true;
    if (worldRecord.ownerId === userId || worldRecord.everyoneCanEdit) return true;
    if ((worldRecord.editorIds || []).includes(userId)) return true;
    if (!worldRecord.friendsCanEdit || !worldRecord.ownerId) return false;

    const cacheKey = `${worldRecord.id}:${userId}`;
    const cached = worldEditPermissionCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
        return cached.allowed;
    }

    const dbStarted = performance.now();
    const friendship = await prisma.friendship.findUnique({
        where: { userId_friendId: { userId: worldRecord.ownerId, friendId: userId } },
    });
    serverMetrics.recordDbOp('permission', performance.now() - dbStarted);
    const allowed = Boolean(friendship);
    if (worldEditPermissionCache.size >= PERMISSION_CACHE_MAX) {
        const oldestKey = worldEditPermissionCache.keys().next().value;
        worldEditPermissionCache.delete(oldestKey);
    }
    worldEditPermissionCache.set(cacheKey, { allowed, expiresAt: now + PERMISSION_CACHE_TTL_MS });
    return allowed;
}

function isOutsideProtectedArea(worldRecord, x, z) {
    if (!worldRecord || worldRecord.protectedRadius <= 0) return true;
    return Math.hypot(x - worldRecord.centerX, z - worldRecord.centerZ) >= worldRecord.protectedRadius;
}

function isObjectOutsideProtectedArea(worldRecord, type, gridX, gridZ, rotation = 0) {
    if (!worldRecord || worldRecord.protectedRadius <= 0) return true;
    const definition = objectCatalog.getObject(type);
    if (!definition) return false;
    return objectCatalog.getRotatedOccupiedCells(definition, rotation).every(([offsetX, , offsetZ]) => {
        const x = (gridX + offsetX) * objectWorld.CELL_SIZE;
        const z = (gridZ + offsetZ) * objectWorld.CELL_SIZE;
        const dx = Math.max(Math.abs(x - worldRecord.centerX) - objectWorld.CELL_SIZE / 2, 0);
        const dz = Math.max(Math.abs(z - worldRecord.centerZ) - objectWorld.CELL_SIZE / 2, 0);
        return Math.hypot(dx, dz) >= worldRecord.protectedRadius;
    });
}

function getWorldSpawnPosition(worldRecord) {
    return {
        x: worldRecord.centerX,
        y: objectWorld.ANCHOR_TOP_Y + PHYSICS_CONFIG.capsuleHeight / 2 + 0.02,
        z: worldRecord.centerZ,
    };
}

async function findWorldTravelTarget(userId, target) {
    if (target && target.home === true) {
        return prisma.world.findUnique({ where: { slug: `home-${userId}` } });
    }
    if (target && typeof target.name === "string") {
        const name = target.name.trim();
        if (normalizeWorldName(name) === "last") {
            const user = await prisma.user.findUnique({
                where: { id: userId },
                select: { previousWorldId: true },
            });
            if (!user?.previousWorldId) return null;
            return prisma.world.findUnique({ where: { id: user.previousWorldId } });
        }
        if (name.length > 0 && name.length <= 32) {
            return prisma.world.findUnique({ where: { nameKey: normalizeWorldName(name) } });
        }
    }
    return null;
}

function worldTravelMissingMessage(target) {
    if (target?.home === true) return "Your home world isn't ready yet.";
    if (typeof target?.name === "string" && normalizeWorldName(target.name) === "last") {
        return "You may need to visit somewhere first";
    }
    return "No world has that name.";
}

const INTERACTION_RANGE = 3.75;
const INTERACTION_FACING_DOT = 0.35;

function isPlayerFacingInteractable(player, object) {
    const definition = objectCatalog.getObject(object?.type);
    const visual = definition?.visual;
    if (!visual?.size) return false;
    // Custom catalog entries store their model offset and dimensions separately;
    // derive the visual bounds center just as the client does for dust/object bounds.
    const center = visual.center || [
        visual.offset?.[0] || 0,
        (visual.offset?.[1] || 0) + visual.size[1] / 2,
        visual.offset?.[2] || 0,
    ];

    const orientation = ((object.rotation || 0) % 8 + 8) % 8;
    const quarterTurns = orientation % 4;
    const [centerOffsetX, , centerOffsetZ] = objectCatalog.rotateHorizontalOffset(center, orientation);
    const centerX = object.gridX * objectWorld.CELL_SIZE + centerOffsetX;
    const centerY = object.gridY * objectWorld.CELL_SIZE + center[1];
    const centerZ = object.gridZ * objectWorld.CELL_SIZE + centerOffsetZ;
    const halfX = (quarterTurns % 2 ? visual.size[2] : visual.size[0]) / 2;
    const halfY = visual.size[1] / 2;
    const halfZ = (quarterTurns % 2 ? visual.size[0] : visual.size[2]) / 2;
    const position = player.position;
    const nearestX = Math.max(centerX - halfX, Math.min(position.x, centerX + halfX));
    const nearestY = Math.max(centerY - halfY, Math.min(position.y, centerY + halfY));
    const nearestZ = Math.max(centerZ - halfZ, Math.min(position.z, centerZ + halfZ));
    const dx = nearestX - position.x;
    const dy = nearestY - position.y;
    const dz = nearestZ - position.z;
    if (Math.hypot(dx, dy, dz) > INTERACTION_RANGE) return false;

    const horizontalDistance = Math.hypot(dx, dz);
    if (horizontalDistance < 1e-3) return true;
    const yaw = player.input.yaw;
    const facingX = -Math.sin(yaw);
    const facingZ = -Math.cos(yaw);
    return (facingX * dx + facingZ * dz) / horizontalDistance >= INTERACTION_FACING_DOT;
}

async function canPlayerBuild(worldRecord, userId, position, isAdmin = false) {
    return Boolean(await canEditWorldBase(worldRecord, userId, isAdmin) &&
        (isAdmin ||
        isOutsideProtectedArea(worldRecord, position.x, position.z)));
}

async function saveWorldPosition(userId, worldId, position) {
    await prisma.worldPosition.upsert({
        where: { userId_worldId: { userId, worldId } },
        create: { userId, worldId, x: position.x, y: position.y, z: position.z },
        update: { x: position.x, y: position.y, z: position.z },
    });
}

async function persistPlayerPosition(player, position, sessionUser = null) {
    const savedPosition = { x: position.x, y: position.y, z: position.z };
    const userPosition = {
        lastWorldId: player.worldId,
        posX: savedPosition.x,
        posY: savedPosition.y,
        posZ: savedPosition.z,
        hasSpawned: true,
    };
    await Promise.all([
        saveWorldPosition(player.userId, player.worldId, savedPosition),
        prisma.user.update({ where: { id: player.userId }, data: userPosition }),
    ]);
    if (sessionUser) Object.assign(sessionUser, userPosition);
    return savedPosition;
}

// Map: userId -> Set of socketId (real-time presence)
const onlineUsers = new Map();

function getOnlineWorldName(userId) {
    const socketIds = onlineUsers.get(userId);
    if (!socketIds) return null;
    for (const socketId of socketIds) {
        const player = players.get(socketId);
        const currentWorld = player && worldsById.get(player.worldId);
        if (currentWorld) return currentWorld.name;
    }
    return null;
}

app.get("/api/worlds/:worldId/settings", async (req, res) => {
    if (!req.user) return res.status(401).json({ error: "Unauthorized" });
    try {
        const currentWorld = await prisma.world.findUnique({ where: { id: req.params.worldId } });
        if (!currentWorld) return res.status(404).json({ error: "World not found." });
        const isAdmin = isAdminUser(req.user);
        if (currentWorld.ownerId !== req.user.id && !isAdmin) {
            return res.status(403).json({ error: "Only the world owner can access these settings." });
        }
        res.json({ world: serializeWorld(currentWorld, req.user.id, false, isAdmin) });
    } catch (err) {
        res.status(400).json({ error: "Invalid world ID." });
    }
});

app.put("/api/worlds/:worldId/settings", async (req, res) => {
    if (!req.user) return res.status(401).json({ error: "Unauthorized" });
    try {
        const currentWorld = await prisma.world.findUnique({ where: { id: req.params.worldId } });
        if (!currentWorld) return res.status(404).json({ error: "World not found." });
        const isAdmin = isAdminUser(req.user);
        if ((currentWorld.ownerId !== req.user.id && !isAdmin) || (currentWorld.isDefault && !isAdmin)) {
            return res.status(403).json({ error: "You can't change this world's settings." });
        }

        const { name, skyColor, fogColor, sunAzimuth, sunElevation, cloudCoverage, cloudThickness, celShading, outlines, cartoonStyle, everyoneCanEdit, friendsCanEdit, editorIds } = req.body || {};
        const nextCelShading = typeof celShading === "boolean" ? celShading : cartoonStyle;
        const nextOutlines = typeof outlines === "boolean" ? outlines : cartoonStyle;
        if (typeof everyoneCanEdit !== "boolean" || typeof friendsCanEdit !== "boolean") {
            return res.status(400).json({ error: "Choose valid build permissions." });
        }
        if (everyoneCanEdit && friendsCanEdit) {
            return res.status(400).json({ error: "Everyone and friends permissions cannot both be enabled." });
        }
        if (typeof name !== "string" || name.trim().length < 5 || name.trim().length > 32) {
            return res.status(400).json({ error: "World names must be 5 to 32 characters." });
        }
        const nextName = name.trim();
        const nameKey = normalizeWorldName(nextName);
        if (RESERVED_WORLD_NAMES.has(nameKey)) {
            return res.status(400).json({ error: "That world name is reserved for a command." });
        }
        const nameConflict = await prisma.world.findUnique({ where: { nameKey } });
        if (nameConflict && nameConflict.id !== currentWorld.id) {
            return res.status(409).json({ error: "That world name is already in use." });
        }
        if (typeof skyColor !== "string" || !/^#[0-9a-f]{6}$/i.test(skyColor)) {
            return res.status(400).json({ error: "Choose a valid sky color." });
        }
        let nextFogColor = null;
        if (fogColor !== undefined && fogColor !== null && fogColor !== "") {
            if (typeof fogColor !== "string" || !/^#[0-9a-f]{6}$/i.test(fogColor.trim())) {
                return res.status(400).json({ error: "Choose a valid fog color." });
            }
            nextFogColor = fogColor.trim();
        }
        if (!Number.isFinite(sunAzimuth) || sunAzimuth < 0 || sunAzimuth > 360 ||
            !Number.isFinite(sunElevation) || sunElevation < -80 || sunElevation > 80 ||
            !Number.isFinite(cloudCoverage) || cloudCoverage < 0 || cloudCoverage > 1 ||
            !Number.isFinite(cloudThickness) || cloudThickness < 0.1 || cloudThickness > 1.8) {
            return res.status(400).json({ error: "Choose valid sky and cloud settings." });
        }
        if (typeof nextCelShading !== "boolean" || typeof nextOutlines !== "boolean") {
            return res.status(400).json({ error: "Choose valid cel shading and outline settings." });
        }
        if (!Array.isArray(editorIds) || editorIds.length > 100 || editorIds.some((id) => typeof id !== "string")) {
            return res.status(400).json({ error: "Choose valid friend editors." });
        }
        const uniqueEditorIds = [...new Set(editorIds)].filter((id) => id !== currentWorld.ownerId);
        if (uniqueEditorIds.some((id) => !/^[a-f\d]{24}$/i.test(id))) {
            return res.status(400).json({ error: "Choose valid friend editors." });
        }
        if (uniqueEditorIds.length && isAdmin && currentWorld.ownerId !== req.user.id) {
            const users = await prisma.user.findMany({
                where: { id: { in: uniqueEditorIds } },
                select: { id: true },
            });
            const allowed = new Set(users.map((user) => user.id));
            if (uniqueEditorIds.some((id) => !allowed.has(id))) {
                return res.status(400).json({ error: "Choose valid world editors." });
            }
        } else if (uniqueEditorIds.length) {
            const friendships = await prisma.friendship.findMany({
                where: { userId: currentWorld.ownerId, friendId: { in: uniqueEditorIds } },
                select: { friendId: true },
            });
            const allowed = new Set(friendships.map((friendship) => friendship.friendId));
            if (uniqueEditorIds.some((id) => !allowed.has(id))) {
                return res.status(400).json({ error: "Only friends can be added as editors." });
            }
        }

        const updatedWorld = await prisma.world.update({
            where: { id: currentWorld.id },
            data: {
                name: nextName,
                nameKey,
                skyColor,
                fogColor: nextFogColor,
                sunAzimuth,
                sunElevation,
                cloudCoverage,
                cloudThickness,
                celShading: nextCelShading,
                outlines: nextOutlines,
                cartoonStyle: nextCelShading && nextOutlines,
                everyoneCanEdit,
                friendsCanEdit,
                editorIds: uniqueEditorIds,
            },
        });
        worldsById.set(updatedWorld.id, updatedWorld);
        clearWorldEditPermissions(updatedWorld.id);

        const room = worldRoom(updatedWorld.id);
        io.to(room).emit("world:settings_updated", {
            world: serializeWorld(updatedWorld, null),
        });
        for (const player of players.values()) {
            if (player.worldId !== updatedWorld.id) continue;
            player.baseCanBuild = await canEditWorldBase(updatedWorld, player.userId, player.isAdmin);
            player.canBuild = await canPlayerBuild(updatedWorld, player.userId, player.position, player.isAdmin);
            io.to(player.id).emit("world:build_access", { canBuild: player.canBuild });
        }

        res.json({ success: true, world: serializeWorld(updatedWorld, req.user.id, false, isAdmin) });
    } catch (err) {
        console.error("Failed to update world settings:", err);
        if (err.code === "P2002") return res.status(409).json({ error: "That world name is already in use." });
        res.status(500).json({ error: "Failed to update world settings." });
    }
});

// Helper: retrieve friends for a user with privacy-filtered world and online presence
async function getFriendsForUser(userId) {
    const friendships = await prisma.friendship.findMany({
        where: { userId },
    });

    const friendIds = friendships.map((f) => f.friendId);
    if (friendIds.length === 0) return [];

    const users = await prisma.user.findMany({
        where: { id: { in: friendIds } },
        select: {
            id: true,
            displayName: true,
            avatar: true,
            showWorldToFriends: true,
            lastActive: true,
        },
    });

    return users.map((u) => {
        const isOnline = onlineUsers.has(u.id) && onlineUsers.get(u.id).size > 0;
        return {
            id: u.id,
            displayName: u.displayName,
            avatar: u.avatar || null,
            isOnline,
            currentWorld: (isOnline && u.showWorldToFriends) ? getOnlineWorldName(u.id) : null,
            lastActive: u.lastActive,
        };
    });
}

// Helper: notify online friends of user's presence or profile updates
async function notifyFriendsOfPresence(userId) {
    try {
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true,
                displayName: true,
                avatar: true,
                showWorldToFriends: true,
                lastActive: true,
            },
        });
        if (!user) return;

        const isOnline = onlineUsers.has(userId) && onlineUsers.get(userId).size > 0;
        // Only notify users who have added this person to their own list.
        const friendships = await prisma.friendship.findMany({ where: { friendId: userId } });

        for (const f of friendships) {
            const friendId = f.userId;
            const socketSet = onlineUsers.get(friendId);
            if (socketSet && socketSet.size > 0) {
                const friendData = {
                    id: user.id,
                    displayName: user.displayName,
                    avatar: user.avatar || null,
                    isOnline,
                    currentWorld: (isOnline && user.showWorldToFriends) ? getOnlineWorldName(user.id) : null,
                    lastActive: user.lastActive,
                };
                for (const sId of socketSet) {
                    io.to(sId).emit("friends:presence", friendData);
                }
            }
        }
    } catch (err) {
        console.error("notifyFriendsOfPresence error:", err);
    }
}

// PUT /api/profile — Update username, avatar, or location privacy
app.put("/api/profile", async (req, res) => {
    if (!req.user) {
        return res.status(401).json({ error: "Unauthorized" });
    }

    const { displayName, avatar, showWorldToFriends } = req.body;
    const updateData = {};

    // Validate username
    if (displayName !== undefined) {
        if (typeof displayName !== "string") {
            return res.status(400).json({ error: "Invalid username format." });
        }
        const trimmed = displayName.trim();
        if (trimmed.length < 3 || trimmed.length > 20) {
            return res.status(400).json({ error: "Username must be between 3 and 20 characters." });
        }
        if (!/^[a-zA-Z0-9_\- ]+$/.test(trimmed)) {
            return res.status(400).json({ error: "Username can only contain letters, numbers, spaces, underscores, and hyphens." });
        }

        // Check uniqueness across other users
        const existing = await prisma.user.findFirst({
            where: {
                displayName: { equals: trimmed, mode: "insensitive" },
                NOT: { id: req.user.id },
            },
        });
        if (existing) {
            return res.status(400).json({ error: "Username is already taken." });
        }
        updateData.displayName = trimmed;
    }

    // Validate avatar image
    if (avatar !== undefined) {
        if (avatar === null || avatar === "") {
            updateData.avatar = null;
        } else if (typeof avatar === "string") {
            if (avatar.length > 3 * 1024 * 1024) {
                return res.status(400).json({ error: "Avatar image is too large (max 2MB)." });
            }
            if (!avatar.startsWith("data:image/") && !avatar.startsWith("http://") && !avatar.startsWith("https://")) {
                return res.status(400).json({ error: "Invalid avatar format. Must be an image or URL." });
            }
            updateData.avatar = avatar;
        }
    }

    // Validate location privacy toggle
    if (showWorldToFriends !== undefined) {
        if (typeof showWorldToFriends !== "boolean") {
            return res.status(400).json({ error: "Invalid showWorldToFriends setting." });
        }
        updateData.showWorldToFriends = showWorldToFriends;
    }

    if (Object.keys(updateData).length === 0) {
        return res.status(400).json({ error: "No fields provided to update." });
    }

    try {
        const updatedUser = await prisma.user.update({
            where: { id: req.user.id },
            data: updateData,
        });

        // Update passport session
        Object.assign(req.user, updatedUser);

        // Update in-memory player state (only if name or avatar changed)
        if (updateData.displayName || updateData.avatar !== undefined) {
            for (const [sId, p] of players) {
                if (p.userId === req.user.id) {
                    if (updateData.displayName) {
                        p.name = updateData.displayName;
                    }
                    io.to(worldRoom(p.worldId)).emit("player_updated", {
                        playerId: sId,
                        userId: req.user.id,
                        name: p.name,
                        avatar: updatedUser.avatar,
                    });
                }
            }
        }

        // Notify friends of updated presence / world visibility
        notifyFriendsOfPresence(req.user.id);

        res.json({
            success: true,
            user: {
                id: updatedUser.id,
                displayName: updatedUser.displayName,
                avatar: updatedUser.avatar,
                showWorldToFriends: updatedUser.showWorldToFriends,
                lastActive: updatedUser.lastActive,
            },
        });
    } catch (err) {
        console.error("Failed to update profile:", err);
        res.status(500).json({ error: "Failed to update profile." });
    }
});

// GET /api/friends — List friends with real-time status and privacy-filtered world
app.get("/api/friends", async (req, res) => {
    if (!req.user) {
        return res.status(401).json({ error: "Unauthorized" });
    }
    try {
        const friends = await getFriendsForUser(req.user.id);
        res.json({ friends });
    } catch (err) {
        console.error("Failed to get friends:", err);
        res.status(500).json({ error: "Failed to get friends." });
    }
});

// GET /api/players/:socketId — Profile details for a player currently in the world.
app.get("/api/players/:socketId", async (req, res) => {
    if (!req.user) return res.status(401).json({ error: "Unauthorized" });
    const targetPlayer = players.get(req.params.socketId);
    if (!targetPlayer || targetPlayer.userId === req.user.id) {
        return res.status(404).json({ error: "Player not found." });
    }
    try {
        const targetUser = await prisma.user.findUnique({
            where: { id: targetPlayer.userId },
            select: {
                id: true,
                displayName: true,
                avatar: true,
                showWorldToFriends: true,
                lastActive: true,
            },
        });
        if (!targetUser) return res.status(404).json({ error: "Player not found." });
        const friendship = await prisma.friendship.findUnique({
            where: { userId_friendId: { userId: req.user.id, friendId: targetUser.id } },
        });
        // This route only resolves a player currently in the live player map,
        // so presence should follow that authoritative lookup rather than the
        // separately maintained friend-presence cache.
        const isOnline = true;
        res.json({
            ...targetUser,
            isFriend: !!friendship,
            isOnline,
            currentWorld: isOnline && friendship && targetUser.showWorldToFriends
                ? worldsById.get(targetPlayer.worldId)?.name || null
                : null,
        });
    } catch (err) {
        console.error("Failed to load player profile:", err);
        res.status(500).json({ error: "Failed to load player profile." });
    }
});

// POST /api/friends/add — Add an online player to the current user's friend list.
app.post("/api/friends/add", async (req, res) => {
    if (!req.user) return res.status(401).json({ error: "Unauthorized" });
    const { socketId, targetUserId } = req.body || {};
    let friendId = null;
    if (typeof socketId === "string") {
        const targetPlayer = players.get(socketId);
        if (targetPlayer) friendId = targetPlayer.userId;
    } else if (typeof targetUserId === "string" && /^[a-f\d]{24}$/i.test(targetUserId)) {
        friendId = targetUserId;
    }
    if (!friendId || friendId === req.user.id) {
        return res.status(404).json({ error: "Player is no longer available." });
    }
    try {
        const targetUser = await prisma.user.findUnique({ where: { id: friendId }, select: { id: true } });
        if (!targetUser) return res.status(404).json({ error: "Player was not found." });
        await prisma.friendship.create({ data: { userId: req.user.id, friendId } });
        clearUserEditPermissions(req.user.id);
        clearUserEditPermissions(friendId);
        const friends = await getFriendsForUser(req.user.id);
        res.status(201).json({ success: true, alreadyAdded: false, friends });
    } catch (err) {
        if (err.code === "P2002") {
            return res.json({ success: true, alreadyAdded: true });
        }
        console.error("Failed to add friend:", err);
        res.status(500).json({ error: "Failed to add friend." });
    }
});

// DELETE /api/friends/:id — Remove friend
app.delete("/api/friends/:id", async (req, res) => {
    if (!req.user) {
        return res.status(401).json({ error: "Unauthorized" });
    }
    const friendId = req.params.id;

    try {
        await prisma.friendship.deleteMany({
            where: { userId: req.user.id, friendId },
        });
        clearUserEditPermissions(req.user.id);
        clearUserEditPermissions(friendId);

        notifyFriendsOfPresence(req.user.id);

        res.json({ success: true });
    } catch (err) {
        console.error("Failed to remove friend:", err);
        res.status(500).json({ error: "Failed to remove friend." });
    }
});

// --------------------------------------------------
// SHARE SESSION WITH SOCKET.IO
// --------------------------------------------------
// This lets Socket.IO handlers read req.session and req.user,
// so we can verify who the connected player is.

const wrap = (middleware) => (socket, next) =>
    middleware(socket.request, socket.request.res || {}, next);

io.use(wrap(sessionMiddleware));
io.use(wrap(passport.initialize()));
io.use(wrap(passport.session()));

// Gate: reject socket connections from unauthenticated users.
io.use((socket, next) => {
    if (socket.request.user) {
        return next();
    }
    next(new Error("Not authenticated"));
});

// --------------------------------------------------
// IN-MEMORY PLAYER STATE
// --------------------------------------------------

// Map: socketId -> player object
const players = new Map();

// --------------------------------------------------
// SIMULATION + BROADCAST LOOPS
// --------------------------------------------------

let lastSimTime = performance.now();

const simulationInterval = setInterval(() => {
    const now = performance.now();
    const dt  = (now - lastSimTime) / 1000;
    lastSimTime = now;

    if (players.size > 0) {
        const tickStart = performance.now();
        const diedPlayers = simulateTick(players.values(), dt);
        for (const deadPlayer of diedPlayers) {
            io.to(deadPlayer.id).emit("player:died", {
                deathCount: deadPlayer.deathCount,
                velocityY: Math.round(deadPlayer.physics.velocity.y * 1000) / 1000,
            });
        }
        serverMetrics.recordTick(performance.now() - tickStart, { activePlayers: players.size });
    } else {
        serverMetrics.recordTick(0, { activePlayers: 0 });
    }
}, 1000 / WORLD_CONFIG.simulationTickRate);

// Warm a bounded collision neighbourhood ahead of movement. Physics ticks use
// only the synchronous cache; MongoDB is never queried from collision checks.
function playerNeighborhoodBounds(position, velocity = null) {
    const lookaheadX = Math.max(-16, Math.min(16, (velocity?.x || 0) * 0.5));
    const lookaheadY = Math.max(-16, Math.min(16, (velocity?.y || 0) * 0.5));
    const lookaheadZ = Math.max(-16, Math.min(16, (velocity?.z || 0) * 0.5));
    return {
        minX: position.x + Math.min(0, lookaheadX) - COLLISION_WARM_RADIUS_XZ,
        maxX: position.x + Math.max(0, lookaheadX) + COLLISION_WARM_RADIUS_XZ,
        minY: position.y + Math.min(0, lookaheadY) - COLLISION_WARM_RADIUS_Y,
        maxY: position.y + Math.max(0, lookaheadY) + COLLISION_WARM_RADIUS_Y,
        minZ: position.z + Math.min(0, lookaheadZ) - COLLISION_WARM_RADIUS_XZ,
        maxZ: position.z + Math.max(0, lookaheadZ) + COLLISION_WARM_RADIUS_XZ,
    };
}

let collisionWarmRunning = false;
const collisionWarmInterval = setInterval(async () => {
    // Skip work cleanly when empty; otherwise deduplicate chunk coords per
    // world and skip stationary players whose region hasn't mutated.
    if (collisionWarmRunning || players.size === 0) return;
    collisionWarmRunning = true;
    try {
        const now = Date.now();
        const pinnedKeys = new Set();
        const boundsByWorld = new Map();
        const cache = objectWorld.getChunkCache();

        for (const player of players.values()) {
            const worldId = player.worldId;
            if (!worldId) continue;
            const pos = player.physics.position;
            const vel = player.physics.velocity;
            const bounds = playerNeighborhoodBounds(pos, vel);
            const coords = objectWorld.cellChunksForBounds(worldId, bounds, 0);
            for (let i = 0; i < coords.length; i++) {
                const [, cx, cy, cz] = coords[i];
                pinnedKeys.add(`${worldId}:${cx},${cy},${cz}`);
            }

            const worldVersion = objectWorld.getWorldVersion(worldId);
            const prev = player._warmState;
            const movedDistSq = prev && prev.worldId === worldId
                ? (pos.x - prev.x) ** 2 + (pos.y - prev.y) ** 2 + (pos.z - prev.z) ** 2
                : Infinity;
            const allCached = coords.every(([wId, cx, cy, cz]) => cache.chunks.has(`${wId}:${cx},${cy},${cz}`));
            if (allCached && movedDistSq < 2.25 && prev && prev.worldVersion === worldVersion && now - prev.at < 5000) {
                continue;
            }
            player._warmState = { worldId, x: pos.x, y: pos.y, z: pos.z, worldVersion, at: now };

            let worldCoords = boundsByWorld.get(worldId);
            if (!worldCoords) {
                worldCoords = new Map();
                boundsByWorld.set(worldId, worldCoords);
            }
            for (let i = 0; i < coords.length; i++) {
                const coord = coords[i];
                worldCoords.set(`${coord[1]},${coord[2]},${coord[3]}`, coord);
            }
        }

        const tasks = [];
        for (const [worldId, coordMap] of boundsByWorld) {
            // Merge deduplicated chunk loads per world using ensureChunksForBounds on individual chunk cells
            for (const [, cx, cy, cz] of coordMap.values()) {
                if (cache.chunks.has(`${worldId}:${cx},${cy},${cz}`)) continue;
                const b = objectWorld.chunkCellBounds(cx, cy, cz);
                const worldBounds = {
                    minX: b.minX * objectWorld.CELL_SIZE,
                    maxX: b.maxX * objectWorld.CELL_SIZE,
                    minY: b.minY * objectWorld.CELL_SIZE,
                    maxY: b.maxY * objectWorld.CELL_SIZE,
                    minZ: b.minZ * objectWorld.CELL_SIZE,
                    maxZ: b.maxZ * objectWorld.CELL_SIZE,
                };
                tasks.push(
                    objectWorld.ensureChunksForBounds(worldId, worldBounds)
                        .catch((error) => console.error('[World chunks] collision prefetch failed:', error.message))
                );
            }
        }
        if (tasks.length) {
            for (let start = 0; start < tasks.length; start += 8) {
                await Promise.all(tasks.slice(start, start + 8));
            }
        }
        objectWorld.setActiveChunkPins(pinnedKeys);
    } finally {
        collisionWarmRunning = false;
    }
}, COLLISION_WARM_INTERVAL_MS);
collisionWarmInterval.unref?.();

let snapshotTickIndex = 0;
const snapshotInterval = setInterval(() => {
    if (players.size === 0) return;
    snapshotTickIndex++;
    const playersByWorld = new Map();
    for (const player of players.values()) {
        const currentWorld = worldsById.get(player.worldId);
        if (currentWorld) {
            const canBuild = Boolean(player.baseCanBuild && (player.isAdmin ||
                isOutsideProtectedArea(currentWorld, player.position.x, player.position.z)));
            if (canBuild !== player.canBuild) {
                player.canBuild = canBuild;
                io.to(player.id).emit("world:build_access", { canBuild });
            }
        }
        if (!playersByWorld.has(player.worldId)) playersByWorld.set(player.worldId, []);
        playersByWorld.get(player.worldId).push(player);
    }
    const now = Date.now();
    for (const [, worldPlayers] of playersByWorld) {
        const buildStart = performance.now();
        const recipients = createInterestSnapshotsForWorld(worldPlayers, {
            tickIndex: snapshotTickIndex,
            timestamp: now,
        });
        const buildMs = performance.now() - buildStart;
        let bytesTotal = 0;
        let totalEntries = 0;
        for (let i = 0; i < recipients.length; i++) {
            const { player, payload } = recipients[i];
            const payloadBytesCount = Buffer.byteLength(JSON.stringify(payload), 'utf8');
            bytesTotal += payloadBytesCount;
            totalEntries += payload.players.length;
            io.to(player.id).emit("movement_snapshot", payload);
        }
        serverMetrics.recordSnapshot(buildMs, bytesTotal, recipients.length, totalEntries);
        serverMetrics.recordSocketOut('movement_snapshot', bytesTotal, 1);
    }
}, 1000 / WORLD_CONFIG.snapshotRate);

const lifecycleSweepInterval = setInterval(() => {
    const now = Date.now();
    const activeWorldIds = new Set();
    for (const p of players.values()) {
        if (p.worldId) {
            activeWorldIds.add(p.worldId);
            worldLastActiveAt.set(p.worldId, now);
        }
    }
    objectWorld.pruneTransientState(activeWorldIds, now);
    for (const [key, entry] of worldEditPermissionCache) {
        if (entry.expiresAt <= now) worldEditPermissionCache.delete(key);
    }
    for (const [worldId, lastAt] of worldLastActiveAt) {
        if (!activeWorldIds.has(worldId) && now - lastAt > WORLD_IDLE_CACHE_TTL_MS) {
            objectWorld.clearWorldTransientState(worldId);
            worldLastActiveAt.delete(worldId);
        }
    }
}, 60_000);
lifecycleSweepInterval.unref?.();

// --------------------------------------------------
// SOCKET.IO EVENT HANDLERS
// --------------------------------------------------

io.on("connection", async (socket) => {
    socket.onAny((eventName, payload) => {
        serverMetrics.recordSocketIn(eventName, payloadBytes(payload));
    });

    socket.on("stats:ping", (acknowledge) => {
        if (typeof acknowledge === "function") {
            const activeWorlds = new Set();
            for (const p of players.values()) activeWorlds.add(p.worldId);
            const owMetrics = objectWorld.getMetrics();
            acknowledge({
                serverMetrics: owMetrics,
                phase6Metrics: serverMetrics.getSnapshot({
                    activePlayers: players.size,
                    activeWorlds: activeWorlds.size,
                    objectWorldMetrics: owMetrics,
                }),
                activePlayerCount: players.size,
            });
        }
    });

    socket.on('world:objects:request', async (request = {}) => {
        const p = players.get(socket.id);
        if (!p || typeof request.requestId !== 'string' || request.requestId.length > 96) return;
        const requestWorldId = p.worldId;
        if (!allowSocketRate(socket.id, 'world:objects:request', 24, 60)) {
            socket.emit('world:objects:error', { requestId: request.requestId, worldId: requestWorldId, message: 'Too many region requests.' });
            return;
        }
        const values = [request.minX, request.maxX, request.minY, request.maxY, request.minZ, request.maxZ];
        if (!values.every(Number.isFinite) || values.some((value) => Math.abs(value) > 1e7) ||
            request.maxX < request.minX || request.maxY < request.minY || request.maxZ < request.minZ ||
            request.maxX - request.minX > 180 || request.maxY - request.minY > 180 || request.maxZ - request.minZ > 180) {
            socket.emit('world:objects:error', { requestId: request.requestId, worldId: requestWorldId, message: 'Invalid region bounds.' });
            return;
        }
        try {
            // Trim exact chunk-boundary max edges to half-open intervals and omit
            // extra cell padding so adjacent visual regions do not overlap chunks.
            const queryBounds = {
                minX: request.minX,
                maxX: Math.max(request.minX, request.maxX - 1e-4),
                minY: request.minY,
                maxY: Math.max(request.minY, request.maxY - 1e-4),
                minZ: request.minZ,
                maxZ: Math.max(request.minZ, request.maxZ - 1e-4),
            };
            const objects = await objectWorld.getVisualObjectsInBounds(requestWorldId, queryBounds, 0);
            socket.emit('world:objects:result', {
                objects, requestId: request.requestId, worldId: requestWorldId,
                mutationRevision: request.mutationRevision,
            });
        } catch (error) {
            console.error('[World chunks] visual request failed:', error.message);
            socket.emit('world:objects:error', { requestId: request.requestId, worldId: requestWorldId, message: 'Region data is temporarily unavailable.' });
        }
    });

    // The authenticated user is on socket.request.user (set by Passport).
    const dbUser = socket.request.user;

    // A user may have only one active game connection. The newest connection
    // takes over and tells any previous tab why it is being disconnected.
    const previousSockets = onlineUsers.get(dbUser.id);
    if (previousSockets) {
        for (const previousSocketId of previousSockets) {
            const previousSocket = io.sockets.sockets.get(previousSocketId);
            if (previousSocket) {
                previousSocket.data.sessionReplaced = true;
                previousSocket.emit("session:replaced", {
                    message: "Looks like you joined from somewhere else",
                });
                previousSocket.disconnect(true);
            }
        }
    }

    await ensureHomeWorld(dbUser);
    let activeWorld = dbUser.lastWorldId
        ? (worldsById.get(dbUser.lastWorldId) || await prisma.world.findUnique({ where: { id: dbUser.lastWorldId } }))
        : null;
    // Older saved sessions did not record lastWorldId. Recover their most
    // recently visited dimension from per-world position timestamps once.
    if (!activeWorld) {
        const latestWorldPosition = await prisma.worldPosition.findFirst({
            where: { userId: dbUser.id },
            orderBy: { updatedAt: "desc" },
        });
        if (latestWorldPosition) {
            activeWorld = await prisma.world.findUnique({ where: { id: latestWorldPosition.worldId } });
        }
    }
    activeWorld ||= defaultWorld;
    worldsById.set(activeWorld.id, activeWorld);
    await prisma.user.update({
        where: { id: dbUser.id },
        data: { lastWorldId: activeWorld.id },
    });
    dbUser.lastWorldId = activeWorld.id;
    await objectWorld.initializeWorld(activeWorld.id);
    await objectWorld.ensureWorldAnchor(activeWorld);

    let savedPosition = await prisma.worldPosition.findUnique({
        where: { userId_worldId: { userId: dbUser.id, worldId: activeWorld.id } },
    });
    if (!savedPosition && dbUser.hasSpawned) {
        savedPosition = { x: dbUser.posX, y: dbUser.posY, z: dbUser.posZ };
        await saveWorldPosition(dbUser.id, activeWorld.id, savedPosition);
    }
    const spawnPosition = savedPosition || getWorldSpawnPosition(activeWorld);

    const player = createPlayer(socket.id, dbUser.displayName, spawnPosition, activeWorld.id);
    player.userId = dbUser.id;
    player.isAdmin = isAdminUser(dbUser);
    player.baseCanBuild = await canEditWorldBase(activeWorld, dbUser.id, player.isAdmin);
    player.canBuild = Boolean(player.baseCanBuild && (player.isAdmin ||
        isOutsideProtectedArea(activeWorld, player.position.x, player.position.z)));

    await objectWorld.ensureChunksForBounds(activeWorld.id, playerNeighborhoodBounds(spawnPosition));

    players.set(socket.id, player);
    socket.join(worldRoom(activeWorld.id));

    // Track online user presence
    if (!onlineUsers.has(dbUser.id)) {
        onlineUsers.set(dbUser.id, new Set());
    }
    onlineUsers.get(dbUser.id).add(socket.id);

    // Update lastActive timestamp in DB
    prisma.user.update({
        where: { id: dbUser.id },
        data: { lastActive: new Date() },
    }).catch((err) => console.error("Failed to update lastActive:", err));

    // Notify friends of presence
    notifyFriendsOfPresence(dbUser.id);

    console.log(`${player.name} connected (userId: ${dbUser.id})`);

    // 1. Tell this client who they are + world config.
    socket.emit("welcome", {
        player: getPublicPlayerState(player),
        world: WORLD_CONFIG,
        physics: PHYSICS_CONFIG,
        worldName: activeWorld.name,
        playerCount: [...players.values()].filter((entry) => entry.worldId === activeWorld.id).length,
        worldInfo: serializeWorld(activeWorld, dbUser.id, player.canBuild, player.isAdmin),
    });

    const activeWorldPlayerCount = [...players.values()].filter((entry) => entry.worldId === activeWorld.id).length;
    io.to(worldRoom(activeWorld.id)).emit("world:info", {
        worldName: activeWorld.name,
        playerCount: activeWorldPlayerCount,
    });

    // 2. Signal that initial world setup is ready. Visual objects arrive via
    // bounded regional requests from the browser as the camera moves.
    socket.emit("world_state", { objects: [] });

    // 3. Send the list of other players currently connected.
    const otherPlayers = [];
    for (const [id, p] of players) {
        if (id !== socket.id && p.worldId === activeWorld.id) {
            otherPlayers.push(getPublicPlayerState(p));
        }
    }
    socket.emit("players_state", { players: otherPlayers });

    // 4. Tell all OTHER players that this person joined.
    socket.to(worldRoom(activeWorld.id)).emit("player_joined", getPublicPlayerState(player));

    // --------------------------------------------------
    // PLAYER RESPAWN (DEATH / VOID FALL)
    // --------------------------------------------------

    socket.on("player:respawn", async () => {
        const p = players.get(socket.id);
        if (!p) return;

        const currentWorld = worldsById.get(p.worldId);
        const spawnPosition = getWorldSpawnPosition(currentWorld);
        try {
            await objectWorld.ensureChunksForBounds(currentWorld.id, playerNeighborhoodBounds(spawnPosition));
        } catch (error) {
            console.error("[World chunks] respawn prefetch failed:", error.message);
        }
        revivePlayer(p, spawnPosition);
        let saved = true;
        try {
            await persistPlayerPosition(p, p.position, socket.request.user);
        } catch (err) {
            saved = false;
            console.error(`Failed to save respawn position for ${p.name}:`, err);
        }

        socket.emit("player:respawn_confirmed", {
            position: { x: p.physics.position.x, y: p.physics.position.y, z: p.physics.position.z },
            velocity: { x: 0, y: 0, z: 0 },
            saved,
        });

        console.log(`${p.name} respawned in ${currentWorld.name} at (${spawnPosition.x}, ${spawnPosition.y}, ${spawnPosition.z})`);
    });

    socket.on("player:center", async () => {
        const p = players.get(socket.id);
        const currentWorld = p && worldsById.get(p.worldId);
        if (!p || !currentWorld) return;

        const spawnPosition = getWorldSpawnPosition(currentWorld);
        try {
            await objectWorld.ensureChunksForBounds(currentWorld.id, playerNeighborhoodBounds(spawnPosition));
        } catch (error) {
            console.error("[World chunks] center prefetch failed:", error.message);
        }
        revivePlayer(p, spawnPosition);
        let saved = true;
        try {
            await persistPlayerPosition(p, p.position, socket.request.user);
        } catch (err) {
            saved = false;
            console.error(`Failed to save centered position for ${p.name}:`, err);
        }

        socket.emit("player:respawn_confirmed", {
            position: { x: p.physics.position.x, y: p.physics.position.y, z: p.physics.position.z },
            velocity: { x: 0, y: 0, z: 0 },
            saved,
        });
        console.log(`${p.name} respawned at the center of ${currentWorld.name} (${spawnPosition.x}, ${spawnPosition.y}, ${spawnPosition.z})`);
    });

    // --------------------------------------------------
    // MOVEMENT INPUT
    // --------------------------------------------------

    socket.on("movement_input", (data) => {
        const p = players.get(socket.id);
        if (!p) return;
        if (!allowSocketRate(socket.id, 'movement_input', 100, 45)) return;

        const ok = setPlayerMovementInput(p, data);
        if (!ok) {
            socket.emit("request_rejected", {
                action: "movement_input",
                reason: "Invalid movement input.",
            });
        }
    });

    socket.on("player:save_position", async (data, acknowledge) => {
        const p = players.get(socket.id);
        if (!p) {
            if (typeof acknowledge === "function") {
                acknowledge({ success: false, message: "Player session is unavailable." });
            }
            return;
        }

        const inputSequence = Number.isSafeInteger(data?.inputSequence) ? data.inputSequence : -1;
        const deadline = Date.now() + 2000;
        while (inputSequence >= 0 && p.lastProcessedSeq < inputSequence && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 16));
        }
        if (inputSequence >= 0 && p.lastProcessedSeq < inputSequence) {
            if (typeof acknowledge === "function") {
                acknowledge({ success: false, message: "Your position is still syncing. Try again." });
            }
            return;
        }

        try {
            const position = await persistPlayerPosition(p, p.position, socket.request.user);
            if (typeof acknowledge === "function") acknowledge({ success: true, position });
        } catch (err) {
            console.error(`Failed to save position for ${p.name}:`, err);
            if (typeof acknowledge === "function") {
                acknowledge({ success: false, message: "Couldn't save your position. Try again." });
            }
        }
    });

    socket.on("world:check", async (data, acknowledge) => {
        if (typeof acknowledge !== "function") return;
        if (!allowSocketRate(socket.id, 'world:check', 2, 6)) {
            acknowledge({ exists: false, message: 'Slow down a moment before checking worlds again.' });
            return;
        }
        try {
            const targetWorld = await findWorldTravelTarget(dbUser.id, data);
            acknowledge(targetWorld
                ? { exists: true, id: targetWorld.id, name: targetWorld.name }
                : {
                    exists: false,
                    message: worldTravelMissingMessage(data),
                });
        } catch (err) {
            console.error("World existence check failed:", err);
            acknowledge({ exists: false, message: "Couldn't check that world. Try again." });
        }
    });

    socket.on("world:travel", async (data) => {
        const p = players.get(socket.id);
        if (!p) return;
        if (!allowSocketRate(socket.id, 'world:travel', 1, 4)) {
            socket.emit("request_rejected", {
                action: "world:travel",
                reason: "Travelling too quickly. Wait a moment.",
            });
            return;
        }
        try {
            const targetWorld = await findWorldTravelTarget(p.userId, data);
            if (!targetWorld) {
                socket.emit("request_rejected", {
                    action: "world:travel",
                    reason: worldTravelMissingMessage(data),
                });
                return;
            }
            worldsById.set(targetWorld.id, targetWorld);
            await objectWorld.initializeWorld(targetWorld.id);
            await objectWorld.ensureWorldAnchor(targetWorld);
            if (targetWorld.id === p.worldId) {
                socket.emit("world:travel_result", { success: true, message: `You're already in ${targetWorld.name}.` });
                return;
            }

            const oldWorld = worldsById.get(p.worldId);
            const oldRoom = worldRoom(p.worldId);
            await saveWorldPosition(p.userId, p.worldId, p.position);
            await prisma.user.update({
                where: { id: p.userId },
                data: { posX: p.position.x, posY: p.position.y, posZ: p.position.z, hasSpawned: true },
            });
            socket.leave(oldRoom);
            socket.to(oldRoom).emit("player_left", { playerId: p.id, name: p.name });

            let savedPosition = await prisma.worldPosition.findUnique({
                where: { userId_worldId: { userId: p.userId, worldId: targetWorld.id } },
            });
            if (!savedPosition && targetWorld.isDefault && socket.request.user.hasSpawned) {
                savedPosition = {
                    x: socket.request.user.posX,
                    y: socket.request.user.posY,
                    z: socket.request.user.posZ,
                };
                await saveWorldPosition(p.userId, targetWorld.id, savedPosition);
            }
            const destination = savedPosition || getWorldSpawnPosition(targetWorld);
            await objectWorld.ensureChunksForBounds(targetWorld.id, playerNeighborhoodBounds(destination));
            p.worldId = targetWorld.id;
            p.simTime = 0;
            revivePlayer(p, destination);
            socket.join(worldRoom(targetWorld.id));
            await prisma.user.update({
                where: { id: p.userId },
                data: {
                    lastWorldId: targetWorld.id,
                    previousWorldId: oldWorld.id,
                    posX: destination.x,
                    posY: destination.y,
                    posZ: destination.z,
                    hasSpawned: true,
                },
            });
            socket.request.user.lastWorldId = targetWorld.id;

            p.baseCanBuild = await canEditWorldBase(targetWorld, p.userId, p.isAdmin);
            p.canBuild = Boolean(p.baseCanBuild && (p.isAdmin ||
                isOutsideProtectedArea(targetWorld, p.position.x, p.position.z)));
            const destinationPlayers = [...players.values()].filter((other) => other.worldId === targetWorld.id);
            socket.emit("world_state", { objects: [], replace: true, worldId: targetWorld.id });
            socket.emit("world:entered", {
                worldInfo: serializeWorld(targetWorld, p.userId, p.canBuild, p.isAdmin),
                worldName: targetWorld.name,
                playerCount: destinationPlayers.length,
                position: destination,
            });
            socket.emit("players_state", {
                players: destinationPlayers.filter((other) => other.id !== p.id).map(getPublicPlayerState),
            });
            socket.to(worldRoom(targetWorld.id)).emit("player_joined", getPublicPlayerState(p));
            io.to(worldRoom(targetWorld.id)).emit("world:info", {
                worldName: targetWorld.name,
                playerCount: destinationPlayers.length,
            });
            if (oldWorld) {
                const oldCount = [...players.values()].filter((other) => other.worldId === oldWorld.id).length;
                if (oldCount === 0) worldLastActiveAt.set(oldWorld.id, Date.now());
                io.to(oldRoom).emit("world:info", { worldName: oldWorld.name, playerCount: oldCount });
            }
            worldLastActiveAt.set(targetWorld.id, Date.now());
            notifyFriendsOfPresence(p.userId);
            socket.emit("world:travel_result", { success: true, message: `Entered ${targetWorld.name}.` });
            console.log(`${p.name} travelled to ${targetWorld.name}`);
        } catch (err) {
            console.error("World travel failed:", err);
            socket.emit("request_rejected", { action: "world:travel", reason: "Couldn't enter that world." });
        }
    });

    // --------------------------------------------------
    // OBJECTS: AUTHORITATIVE PLACEMENT AND REMOVAL
    // --------------------------------------------------

    const MAX_BATCH_COMMANDS = 1000;

    socket.on("object:place", async (data) => {
        if (!data) return;
        const { x, y, z, type, requestId } = data;
        const rotation = objectCatalog.normalizeRotation(data.rotation ?? 0);
        const targetWorldId = player.worldId;
        const currentWorld = worldsById.get(targetWorldId);
        const reject = (reason, extra = {}) => socket.emit("request_rejected", {
            action: "object:place", reason, x, y, z, requestId, worldId: targetWorldId, ...extra,
        });
        if (!allowSocketRate(socket.id, 'object:place', 35, 45)) {
            reject("Building too quickly. Slow down slightly.");
            return;
        }
        if (data.worldId && data.worldId !== targetWorldId) {
            reject("You left that world before the placement completed.");
            return;
        }
        const canEditBase = currentWorld && (player.isAdmin || await canEditWorldBase(currentWorld, player.userId));
        if (!currentWorld || !canEditBase ||
            (!player.isAdmin && !isOutsideProtectedArea(currentWorld, player.position.x, player.position.z))) {
            reject("You can't build there");
            return;
        }
        const definition = objectCatalog.getObject(type);
        if (!definition || definition.buildable === false || rotation === null || !objectWorld.isValidGridPosition(x, y, z)) {
            reject("Invalid object placement.");
            return;
        }
        if (!player.isAdmin && !isObjectOutsideProtectedArea(currentWorld, type, x, z, rotation)) {
            reject("You can't build there");
            return;
        }
        try {
            if (!socket.connected || player.worldId !== targetWorldId) return;
            const { placed, reason, conflict } = await objectWorld.placeObjectDetailed(targetWorldId, type, x, y, z, rotation);
            if (!placed) {
                reject(reason || "That object overlaps something else.", conflict ? { conflict } : {});
                return;
            }
            if (!socket.connected || player.worldId !== targetWorldId) return;
            io.to(worldRoom(targetWorldId)).emit("object:placed", { ...placed, requestId });
            console.log(`${player.name} placed ${type} at grid (${x},${y},${z})`);
        } catch (err) {
            console.error("object:place error:", err);
            reject("Couldn't place that object.");
        }
    });

    socket.on("object:place_batch", async (data) => {
        if (!data || !Array.isArray(data.items)) return;
        const targetWorldId = player.worldId;
        const currentWorld = worldsById.get(targetWorldId);
        const batchId = typeof data.batchId === 'string' && data.batchId.length <= 96 ? data.batchId : null;
        const replyResult = (payload) => socket.emit("object:place_batch_result", {
            worldId: targetWorldId,
            batchId,
            ...payload,
        });
        if (data.worldId && data.worldId !== targetWorldId) {
            replyResult({ placed: [], rejected: data.items.map((item, index) => ({ index, requestId: item?.requestId ?? null, reason: 'World changed before batch started.' })), aborted: true });
            return;
        }
        if (data.items.length === 0 || data.items.length > MAX_BATCH_COMMANDS) {
            replyResult({ placed: [], rejected: [{ index: 0, requestId: null, reason: `Batch size must be between 1 and ${MAX_BATCH_COMMANDS}.` }], aborted: true });
            return;
        }
        if (!allowSocketRate(socket.id, 'object:batch', 4, 15)) {
            replyResult({ placed: [], rejected: data.items.map((item, index) => ({ index, requestId: item?.requestId ?? null, reason: 'Too many build commands at once.' })), aborted: true });
            return;
        }
        const activeBatches = socketActiveBatches.get(socket.id) || 0;
        if (activeBatches >= 2) {
            replyResult({ placed: [], rejected: data.items.map((item, index) => ({ index, requestId: item?.requestId ?? null, reason: 'Another build batch is still finishing.' })), aborted: true });
            return;
        }
        const canEditBase = currentWorld && (player.isAdmin || await canEditWorldBase(currentWorld, player.userId));
        if (!currentWorld || !canEditBase ||
            (!player.isAdmin && !isOutsideProtectedArea(currentWorld, player.position.x, player.position.z))) {
            replyResult({
                placed: [],
                rejected: data.items.map((item, index) => ({ index, requestId: item?.requestId ?? null, reason: "You can't build there" })),
                aborted: true,
            });
            return;
        }
        socketActiveBatches.set(socket.id, activeBatches + 1);
        try {
            const result = await objectWorld.placeObjectsBatch(targetWorldId, data.items, {
                atomic: Boolean(data.atomic),
                chunkSize: 50,
                shouldAbort: () => !socket.connected || player.worldId !== targetWorldId,
                validateItem: (item, prep) => {
                    if (prep.definition.buildable === false) return 'Invalid object placement.';
                    if (!player.isAdmin && !isObjectOutsideProtectedArea(currentWorld, item.type, item.x, item.z, prep.rotation)) {
                        return "You can't build there";
                    }
                    return null;
                },
            });
            if (result.placed.length > 0) {
                io.to(worldRoom(targetWorldId)).emit("object:placed_batch", {
                    worldId: targetWorldId,
                    batchId,
                    objects: result.placed,
                });
                console.log(`${player.name} placed batch of ${result.placed.length} objects (${result.rejected.length} rejected) in ${currentWorld.name}`);
            }
            if (socket.connected && player.worldId === targetWorldId) {
                replyResult({
                    placed: result.placed,
                    rejected: result.rejected,
                    aborted: result.aborted,
                });
            }
        } catch (err) {
            console.error("object:place_batch error:", err);
            replyResult({
                placed: [],
                rejected: data.items.map((item, index) => ({ index, requestId: item?.requestId ?? null, reason: "Couldn't place those objects." })),
                aborted: true,
            });
        } finally {
            const rem = (socketActiveBatches.get(socket.id) || 1) - 1;
            if (rem <= 0) socketActiveBatches.delete(socket.id);
            else socketActiveBatches.set(socket.id, rem);
        }
    });

    socket.on("object:remove", async (data) => {
        if (!data || !objectWorld.isValidGridPosition(data.x, data.y, data.z)) return;
        const targetWorldId = player.worldId;
        const currentWorld = worldsById.get(targetWorldId);
        const reject = (reason) => socket.emit("request_rejected", {
            action: "object:remove", reason, requestId: data.requestId, worldId: targetWorldId,
        });
        if (!allowSocketRate(socket.id, 'object:remove', 35, 45)) {
            reject("Removing too quickly. Slow down slightly.");
            return;
        }
        if (data.worldId && data.worldId !== targetWorldId) {
            reject("You left that world before the removal completed.");
            return;
        }
        const object = await objectWorld.getObjectAtCell(targetWorldId, data.x, data.y, data.z);
        if (!object) {
            reject("No object found there.");
            return;
        }
        if (object.type === objectWorld.ANCHOR_TYPE) {
            reject("The world anchor can't be removed.");
            return;
        }
        if (!currentWorld || (!player.isAdmin && (!await canEditWorldBase(currentWorld, player.userId) ||
            !isOutsideProtectedArea(currentWorld, player.position.x, player.position.z) ||
            !isObjectOutsideProtectedArea(currentWorld, object.type, object.gridX, object.gridZ, object.rotation ?? 0)))) {
            reject("You can't build there");
            return;
        }
        try {
            if (!socket.connected || player.worldId !== targetWorldId) return;
            const removed = await objectWorld.removeObject(targetWorldId, object.id);
            if (!removed) {
                reject("That object is no longer there.");
                return;
            }
            io.to(worldRoom(targetWorldId)).emit("object:removed", { worldId: targetWorldId, objectId: removed.id, requestId: data.requestId });
            console.log(`${player.name} removed ${removed.type} at grid (${removed.gridX},${removed.gridY},${removed.gridZ})`);
        } catch (err) {
            console.error("object:remove error:", err);
            reject("Couldn't remove that object.");
        }
    });

    socket.on("object:remove_batch", async (data) => {
        if (!data || !Array.isArray(data.items)) return;
        const targetWorldId = player.worldId;
        const currentWorld = worldsById.get(targetWorldId);
        const batchId = typeof data.batchId === 'string' && data.batchId.length <= 96 ? data.batchId : null;
        const replyResult = (payload) => socket.emit("object:remove_batch_result", {
            worldId: targetWorldId,
            batchId,
            ...payload,
        });
        if (data.worldId && data.worldId !== targetWorldId) {
            replyResult({ removed: [], rejected: [{ reason: 'World changed before batch started.' }], aborted: true });
            return;
        }
        if (data.items.length === 0 || data.items.length > MAX_BATCH_COMMANDS) {
            replyResult({ removed: [], rejected: [{ reason: `Batch size must be between 1 and ${MAX_BATCH_COMMANDS}.` }], aborted: true });
            return;
        }
        if (!allowSocketRate(socket.id, 'object:batch', 4, 15)) {
            replyResult({ removed: [], rejected: data.items.map((item) => ({ objectId: item?.objectId ?? null, requestId: item?.requestId ?? null, reason: 'Too many remove commands at once.' })), aborted: true });
            return;
        }
        const activeBatches = socketActiveBatches.get(socket.id) || 0;
        if (activeBatches >= 2) {
            replyResult({ removed: [], rejected: data.items.map((item) => ({ objectId: item?.objectId ?? null, requestId: item?.requestId ?? null, reason: 'Another build batch is still finishing.' })), aborted: true });
            return;
        }
        const canEditBase = currentWorld && (player.isAdmin || await canEditWorldBase(currentWorld, player.userId));
        if (!currentWorld || !canEditBase ||
            (!player.isAdmin && !isOutsideProtectedArea(currentWorld, player.position.x, player.position.z))) {
            replyResult({
                removed: [],
                rejected: data.items.map((item) => ({ objectId: item?.objectId ?? null, requestId: item?.requestId ?? null, reason: "You can't build there" })),
                aborted: true,
            });
            return;
        }
        socketActiveBatches.set(socket.id, activeBatches + 1);
        try {
            const candidateIds = [];
            const rejected = [];
            const requestIdByObjectId = new Map();
            const explicitIds = [...new Set(data.items.map((it) => it?.objectId).filter((id) => typeof id === 'string' && id.length > 0))];
            const loadedById = explicitIds.length
                ? new Map((await prisma.worldObject.findMany({ where: { worldId: targetWorldId, id: { in: explicitIds } } })).map((o) => [o.id, o]))
                : new Map();

            for (const item of data.items) {
                let obj = item?.objectId ? loadedById.get(item.objectId) || null : null;
                if (!obj && objectWorld.isValidGridPosition(item?.x, item?.y, item?.z)) {
                    obj = await objectWorld.getObjectAtCell(targetWorldId, item.x, item.y, item.z);
                }
                if (!obj) {
                    rejected.push({ objectId: item?.objectId ?? null, requestId: item?.requestId ?? null, reason: 'No object found there.' });
                    continue;
                }
                if (obj.type === objectWorld.ANCHOR_TYPE) {
                    rejected.push({ objectId: obj.id, requestId: item?.requestId ?? null, reason: "The world anchor can't be removed." });
                    continue;
                }
                if (!player.isAdmin && !isObjectOutsideProtectedArea(currentWorld, obj.type, obj.gridX, obj.gridZ, obj.rotation ?? 0)) {
                    rejected.push({ objectId: obj.id, requestId: item?.requestId ?? null, reason: "You can't build there" });
                    continue;
                }
                if (!requestIdByObjectId.has(obj.id)) {
                    candidateIds.push(obj.id);
                    requestIdByObjectId.set(obj.id, item?.requestId ?? null);
                }
            }

            const result = await objectWorld.removeObjectsBatch(targetWorldId, candidateIds, {
                shouldAbort: () => !socket.connected || player.worldId !== targetWorldId,
            });
            for (const skip of result.skipped) {
                rejected.push({ objectId: skip.objectId, requestId: requestIdByObjectId.get(skip.objectId) ?? null, reason: skip.reason });
            }
            const removedEntries = result.removed.map((obj) => ({
                objectId: obj.id,
                requestId: requestIdByObjectId.get(obj.id) ?? null,
            }));
            if (removedEntries.length > 0) {
                io.to(worldRoom(targetWorldId)).emit("object:removed_batch", {
                    worldId: targetWorldId,
                    batchId,
                    items: removedEntries,
                });
                console.log(`${player.name} removed batch of ${removedEntries.length} objects in ${currentWorld.name}`);
            }
            if (socket.connected && player.worldId === targetWorldId) {
                replyResult({ removed: removedEntries, rejected, aborted: false });
            }
        } catch (err) {
            console.error("object:remove_batch error:", err);
            replyResult({
                removed: [],
                rejected: data.items.map((item) => ({ objectId: item?.objectId ?? null, requestId: item?.requestId ?? null, reason: "Couldn't remove those objects." })),
                aborted: true,
            });
        } finally {
            const rem = (socketActiveBatches.get(socket.id) || 1) - 1;
            if (rem <= 0) socketActiveBatches.delete(socket.id);
            else socketActiveBatches.set(socket.id, rem);
        }
    });

    socket.on("world:inspect", async (data = {}, acknowledge) => {
        if (typeof acknowledge !== 'function') return;
        const p = players.get(socket.id);
        if (!p) return acknowledge({ error: 'Not authenticated.' });
        if (!allowSocketRate(socket.id, 'world:inspect', 3, 6)) {
            return acknowledge({ error: 'Inspecting too quickly. Wait a moment.' });
        }
        const currentWorld = worldsById.get(p.worldId);
        const authorized = currentWorld && (p.isAdmin || await canEditWorldBase(currentWorld, p.userId));
        if (!authorized) {
            return acknowledge({ error: 'Insufficient permissions to inspect world state.' });
        }
        try {
            const objectId = typeof data?.objectId === 'string' && data.objectId.length <= 64 ? data.objectId : null;
            const x = Number.isInteger(data?.x) ? data.x : null;
            const y = Number.isInteger(data?.y) ? data.y : null;
            const z = Number.isInteger(data?.z) ? data.z : null;
            const report = await worldIntegrity.inspectWorldTarget(currentWorld.id, { objectId, x, y, z });
            acknowledge({ ok: true, report });
        } catch (err) {
            acknowledge({ error: err.message });
        }
    });

    socket.on("object:interact", async (data) => {
        const p = players.get(socket.id);
        const objectId = typeof data?.objectId === 'string' ? data.objectId : '';
        const requestId = typeof data?.requestId === 'string' && data.requestId.length <= 96
            ? data.requestId
            : null;
        const reject = (isOpen = null) => {
            if (requestId) socket.emit('object:interact:result', {
                objectId, requestId, accepted: false, isOpen,
            });
        };
        if (!p || !objectId || !allowSocketRate(socket.id, 'object:interact', 10, 12)) {
            reject();
            return;
        }
        if (data?.worldId && data.worldId !== p.worldId) {
            reject();
            return;
        }
        const currentWorld = worldsById.get(p.worldId);
        if (!currentWorld) {
            reject();
            return;
        }
        const object = await objectWorld.getObject(currentWorld.id, objectId);
        if (!object || !isPlayerFacingInteractable(p, object)) {
            reject(typeof object?.doorOpen === 'boolean' ? object.doorOpen : null);
            return;
        }

        // Type-specific actions plug into the shared proximity/facing system.
        const behavior = objectCatalog.getObject(object.type)?.interaction?.behavior;
        const handler = INTERACTION_HANDLERS.get(behavior);
        if (!handler) {
            reject(typeof object.doorOpen === 'boolean' ? object.doorOpen : null);
            return;
        }
        const result = await handler(currentWorld.id, objectId, requestId);
        if (!result) reject(typeof object.doorOpen === 'boolean' ? object.doorOpen : null);
    });

    // --------------------------------------------------
    // CHAT
    // --------------------------------------------------

    socket.on("chat:message", (data) => {
        if (!data || typeof data.message !== "string") return;
        if (!allowSocketRate(socket.id, 'chat:message', 2, 8)) return;

        const message = data.message.trim();
        if (message.length === 0 || message.length > 500) return;

        const chatPayload = {
            playerId:   player.id,
            playerName: player.name,
            message,
            timestamp:  Date.now(),
        };

        // Broadcast to everyone (including sender).
        io.to(worldRoom(player.worldId)).emit("chat:message", chatPayload);

        // Clear any typing indicator for this player.
        socket.to(worldRoom(player.worldId)).emit("chat:typing", { playerId: player.id, text: "" });

        console.log(`[Chat] ${player.name}: ${message}`);
    });

    // Real-time typing broadcast (so others see text as you type).
    socket.on("chat:typing", (data) => {
        if (!data || typeof data.text !== "string") return;
        if (!allowSocketRate(socket.id, 'chat:typing', 20, 25)) return;
        const text = data.text.slice(0, 100); // cap at max length
        socket.to(worldRoom(player.worldId)).emit("chat:typing", {
            playerId: player.id,
            text,
        });
    });

    // Friend ping event
    socket.on("friend:ping", async (data) => {
        if (!data || !data.friendId) return;
        if (!allowSocketRate(socket.id, 'friend:ping', 1, 5)) return;
        const friendSockets = onlineUsers.get(data.friendId);
        if (!friendSockets || friendSockets.size === 0) return;
        try {
            const sender = await prisma.user.findUnique({
                where: { id: dbUser.id },
                select: { id: true, displayName: true, showWorldToFriends: true },
            });
            if (!sender) return;
            const existingFriendship = await prisma.friendship.findUnique({
                where: { userId_friendId: { userId: data.friendId, friendId: sender.id } },
            });
            const ping = {
                fromId: sender.id,
                fromName: sender.displayName,
                fromWorld: sender.showWorldToFriends ? getOnlineWorldName(sender.id) : null,
                showFriendButton: !existingFriendship,
            };
            for (const sId of friendSockets) {
                io.to(sId).emit("friend:pinged", ping);
            }
        } catch (err) {
            console.error("Failed to send friend ping:", err);
        }
    });

    // --------------------------------------------------
    // DISCONNECT
    // --------------------------------------------------

    socket.on("disconnect", async (reason) => {
        socketRateBuckets.delete(socket.id);
        socketActiveBatches.delete(socket.id);
        const p = players.get(socket.id);
        if (!p) return;

        resetPlayerMovementInput(p);
        p._interestVisibleSet = null;

        // Remove from online user socket set
        if (onlineUsers.has(p.userId)) {
            const userSockets = onlineUsers.get(p.userId);
            userSockets.delete(socket.id);
            if (userSockets.size === 0) {
                onlineUsers.delete(p.userId);
                // Update lastActive timestamp in DB
                const now = new Date();
                prisma.user.update({
                    where: { id: p.userId },
                    data: { lastActive: now },
                }).catch((err) => console.error("Failed to update lastActive on disconnect:", err));
                // Notify friends that user went offline
                notifyFriendsOfPresence(p.userId);
            }
        }

        const disconnectedWorldId = p.worldId;
        const disconnectedWorld = worldsById.get(disconnectedWorldId);

        // Remove the player from live state before doing database work. A slow
        // MongoDB write must not leave a disconnected player visible or counted.
        players.delete(socket.id);

        const remainingInWorld = [...players.values()].filter((entry) => entry.worldId === disconnectedWorldId).length;
        if (remainingInWorld === 0 && disconnectedWorldId) {
            worldLastActiveAt.set(disconnectedWorldId, Date.now());
        }

        // Broadcast updated world player count
        io.to(worldRoom(disconnectedWorldId)).emit("world:info", {
            worldName: disconnectedWorld?.name || DEFAULT_WORLD_NAME,
            playerCount: remainingInWorld,
        });

        // Tell all other clients this player left.
        socket.to(worldRoom(disconnectedWorldId)).emit("player_left", { playerId: socket.id, name: p.name });

        console.log(`${p.name} disconnected. Reason: ${reason}`);

        // A replaced socket must not overwrite the position of the new session.
        if (!socket.data.sessionReplaced) {
            Promise.all([
                prisma.user.update({
                    where: { id: p.userId },
                    data: {
                        lastWorldId: disconnectedWorldId,
                        posX: p.position.x,
                        posY: p.position.y,
                        posZ: p.position.z,
                        hasSpawned: true,
                    },
                }),
                saveWorldPosition(p.userId, disconnectedWorldId, p.position),
            ]).catch((err) => console.error(`Failed to save position for ${p.name}:`, err));
        }
    });
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

async function start(listenPort = PORT) {
    // Initialize world metadata and anchors only. Spatial object data is loaded
    // on demand around players and requested visual regions.
    await ensureDefaultWorld();
    // Keep every existing home-world anchor aligned with the current grid-unit
    // footprint before clients can join or travel there.
    const existingWorlds = await prisma.world.findMany();
    for (const worldRecord of existingWorlds) {
        worldsById.set(worldRecord.id, worldRecord);
        await objectWorld.initializeWorld(worldRecord.id);
        await objectWorld.ensureWorldAnchor(worldRecord);
    }
    await prisma.user.updateMany({ where: { hasSpawned: null }, data: { hasSpawned: true } });

    setSimulationMetricsCollector(serverMetrics);
    // Use object-specific collision shapes for server-authoritative movement.
    setWorldCollisionFn((worldId) => objectWorld.getCollisionSource(worldId));

    await new Promise((resolve) => {
        httpServer.listen(listenPort, () => {
            const addr = httpServer.address();
            const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
            console.log(`Somewhere server running → http://localhost:${actualPort}`);
            resolve();
        });
    });
    const addr = httpServer.address();
    return { port: typeof addr === 'object' && addr ? addr.port : listenPort };
}

async function stop() {
    clearInterval(simulationInterval);
    clearInterval(collisionWarmInterval);
    clearInterval(snapshotInterval);
    clearInterval(lifecycleSweepInterval);
    serverMetrics.destroy();
    await new Promise((resolve) => io.close(() => resolve()));
    await new Promise((resolve) => httpServer.close(() => resolve()));
}

if (require.main === module) {
    start().catch((err) => {
        console.error("Failed to start server:", err);
        process.exit(1);
    });
}

module.exports = {
    app,
    httpServer,
    io,
    start,
    stop,
    players,
    worldsById,
    serverMetrics,
    objectWorld,
    allowSocketRate,
    canEditWorldBase,
};

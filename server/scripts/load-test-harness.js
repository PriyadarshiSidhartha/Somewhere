// Isolated local test & load-testing server harness + real Socket.IO WebSocket client.
// Strictly for isolated CLI benchmarks and automated integration tests; never mounted in production.
const crypto = require('crypto');
const path = require('path');
const { WebSocket } = require('ws');
const objectCatalog = require('../src/objectCatalog');

function newHexId() {
    return crypto.randomBytes(12).toString('hex');
}

function createIsolatedPrismaStore({ dbLatencyMs = 0 } = {}) {
    const users = new Map();
    const worlds = new Map();
    const worldObjects = new Map();
    const worldObjectCells = [];
    const worldPositions = new Map();
    const friendships = [];
    let dbOpCount = 0;

    const maybeDelay = async () => {
        dbOpCount++;
        if (dbLatencyMs > 0) await new Promise((r) => setTimeout(r, dbLatencyMs));
    };

    const matchWorldWhere = (w, where = {}) => {
        if (where.id && w.id !== where.id) return false;
        if (where.slug && w.slug !== where.slug) return false;
        if (where.nameKey && w.nameKey !== where.nameKey) return false;
        return true;
    };

    const api = {
        user: {
            findUnique: async ({ where = {}, select } = {}) => {
                await maybeDelay();
                let u = null;
                if (where.id) u = users.get(where.id) || null;
                else if (where.googleId) u = [...users.values()].find((x) => x.googleId === where.googleId) || null;
                if (!u) return null;
                if (!select) return { ...u };
                const out = {};
                for (const k of Object.keys(select)) if (select[k]) out[k] = u[k];
                return out;
            },
            findFirst: async ({ where = {} } = {}) => {
                await maybeDelay();
                const u = [...users.values()].find((x) => {
                    if (where.NOT?.id && x.id === where.NOT.id) return false;
                    if (where.displayName?.equals) {
                        const lhs = (x.displayName || '').toLowerCase();
                        const rhs = where.displayName.equals.toLowerCase();
                        if (lhs !== rhs) return false;
                    }
                    return true;
                });
                return u ? { ...u } : null;
            },
            findMany: async ({ where = {} } = {}) => {
                await maybeDelay();
                return [...users.values()].filter((u) => {
                    if (where.id?.in && !where.id.in.includes(u.id)) return false;
                    return true;
                }).map((u) => ({ ...u }));
            },
            create: async ({ data }) => {
                await maybeDelay();
                const id = data.id || newHexId();
                const row = {
                    id,
                    googleId: data.googleId || `synth-${id}`,
                    email: data.email || null,
                    role: data.role || 'user',
                    displayName: data.displayName || `Bot-${id.slice(0, 6)}`,
                    avatar: data.avatar || null,
                    posX: data.posX ?? 0,
                    posY: data.posY ?? 2.5,
                    posZ: data.posZ ?? 0,
                    homeWorldId: data.homeWorldId || null,
                    lastWorldId: data.lastWorldId || null,
                    previousWorldId: data.previousWorldId || null,
                    hasSpawned: data.hasSpawned ?? false,
                    showWorldToFriends: data.showWorldToFriends ?? false,
                    lastActive: data.lastActive || new Date(),
                    recentBlocks: data.recentBlocks || [],
                    createdAt: new Date(),
                    updatedAt: new Date(),
                };
                users.set(id, row);
                return { ...row };
            },
            update: async ({ where, data }) => {
                await maybeDelay();
                const u = users.get(where.id);
                if (!u) return null;
                Object.assign(u, data, { updatedAt: new Date() });
                return { ...u };
            },
            updateMany: async ({ where = {}, data = {} } = {}) => {
                await maybeDelay();
                let count = 0;
                for (const u of users.values()) {
                    if (where.hasSpawned === null && u.hasSpawned !== null && u.hasSpawned !== undefined) continue;
                    Object.assign(u, data);
                    count++;
                }
                return { count };
            },
        },
        world: {
            findUnique: async ({ where = {} } = {}) => {
                await maybeDelay();
                const w = [...worlds.values()].find((item) => matchWorldWhere(item, where));
                return w ? { ...w } : null;
            },
            findMany: async () => {
                await maybeDelay();
                return [...worlds.values()].map((w) => ({ ...w }));
            },
            create: async ({ data }) => {
                await maybeDelay();
                const id = data.id || newHexId();
                const row = {
                    id,
                    slug: data.slug,
                    name: data.name,
                    nameKey: data.nameKey,
                    ownerId: data.ownerId || null,
                    isDefault: Boolean(data.isDefault),
                    centerX: data.centerX ?? 0,
                    centerY: data.centerY ?? 0,
                    centerZ: data.centerZ ?? 0,
                    protectedRadius: data.protectedRadius ?? 0,
                    everyoneCanEdit: Boolean(data.everyoneCanEdit),
                    friendsCanEdit: Boolean(data.friendsCanEdit),
                    editorIds: data.editorIds || [],
                    skyColor: data.skyColor || '#f5a3bf',
                    fogColor: data.fogColor || null,
                    sunAzimuth: data.sunAzimuth ?? 45,
                    sunElevation: data.sunElevation ?? 18,
                    cloudCoverage: data.cloudCoverage ?? 0.72,
                    cloudThickness: data.cloudThickness ?? 1.0,
                    celShading: data.celShading ?? true,
                    outlines: data.outlines ?? true,
                    cartoonStyle: data.cartoonStyle ?? true,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                };
                worlds.set(id, row);
                return { ...row };
            },
            update: async ({ where, data }) => {
                await maybeDelay();
                const w = worlds.get(where.id);
                if (!w) return null;
                Object.assign(w, data, { updatedAt: new Date() });
                return { ...w };
            },
        },
        worldPosition: {
            findUnique: async ({ where }) => {
                await maybeDelay();
                const k = where?.userId_worldId;
                if (!k) return null;
                const row = worldPositions.get(`${k.userId}:${k.worldId}`);
                return row ? { ...row } : null;
            },
            findFirst: async ({ where = {} } = {}) => {
                await maybeDelay();
                return [...worldPositions.values()].find((r) => (!where.userId || r.userId === where.userId)) || null;
            },
            upsert: async ({ where, create, update }) => {
                await maybeDelay();
                const k = where.userId_worldId;
                const key = `${k.userId}:${k.worldId}`;
                const existing = worldPositions.get(key);
                if (existing) {
                    Object.assign(existing, update, { updatedAt: new Date() });
                    return { ...existing };
                }
                const row = { id: newHexId(), ...create, updatedAt: new Date() };
                worldPositions.set(key, row);
                return { ...row };
            },
        },
        friendship: {
            findUnique: async ({ where }) => {
                await maybeDelay();
                const k = where?.userId_friendId;
                if (!k) return null;
                return friendships.find((f) => f.userId === k.userId && f.friendId === k.friendId) || null;
            },
            findMany: async ({ where = {} } = {}) => {
                await maybeDelay();
                return friendships.filter((f) => {
                    if (where.userId && f.userId !== where.userId) return false;
                    if (where.friendId && f.friendId !== where.friendId) return false;
                    if (where.friendId?.in && !where.friendId.in.includes(f.friendId)) return false;
                    return true;
                });
            },
            create: async ({ data }) => {
                await maybeDelay();
                if (friendships.some((f) => f.userId === data.userId && f.friendId === data.friendId)) {
                    const err = new Error('Unique constraint');
                    err.code = 'P2002';
                    throw err;
                }
                const row = { id: newHexId(), ...data, createdAt: new Date() };
                friendships.push(row);
                return row;
            },
            deleteMany: async ({ where = {} } = {}) => {
                await maybeDelay();
                let count = 0;
                for (let i = friendships.length - 1; i >= 0; i--) {
                    const f = friendships[i];
                    if (where.userId && f.userId !== where.userId) continue;
                    if (where.friendId && f.friendId !== where.friendId) continue;
                    friendships.splice(i, 1);
                    count++;
                }
                return { count };
            },
        },
        worldObject: {
            findFirst: async ({ where = {} } = {}) => {
                await maybeDelay();
                return [...worldObjects.values()].find((o) => {
                    if (where.id && o.id !== where.id) return false;
                    if (where.worldId && o.worldId !== where.worldId) return false;
                    if (where.type && o.type !== where.type) return false;
                    return true;
                }) || null;
            },
            findUnique: async ({ where }) => {
                await maybeDelay();
                return worldObjects.get(where.id) || null;
            },
            findMany: async ({ where = {} } = {}) => {
                await maybeDelay();
                return [...worldObjects.values()].filter((o) => {
                    if (where.worldId && o.worldId !== where.worldId) return false;
                    if (where.id?.in && !where.id.in.includes(o.id)) return false;
                    return true;
                });
            },
            create: async ({ data }) => {
                await maybeDelay();
                const row = { id: data.id || newHexId(), createdAt: new Date(), ...data };
                worldObjects.set(row.id, row);
                return { ...row };
            },
            createMany: async ({ data = [] }) => {
                await maybeDelay();
                for (const item of data) {
                    const row = { id: item.id || newHexId(), createdAt: new Date(), ...item };
                    worldObjects.set(row.id, row);
                }
                return { count: data.length };
            },
            update: async ({ where, data }) => {
                await maybeDelay();
                const existing = worldObjects.get(where.id);
                if (existing) Object.assign(existing, data);
                return existing ? { ...existing } : null;
            },
            deleteMany: async ({ where = {} } = {}) => {
                await maybeDelay();
                let count = 0;
                for (const [id, o] of worldObjects) {
                    if (where.id?.in && !where.id.in.includes(id)) continue;
                    if (typeof where.id === 'string' && id !== where.id) continue;
                    if (where.worldId && o.worldId !== where.worldId) continue;
                    worldObjects.delete(id);
                    count++;
                }
                return { count };
            },
        },
        worldObjectCell: {
            findUnique: async ({ where }) => {
                await maybeDelay();
                const k = where?.worldId_x_y_z;
                if (!k) return null;
                return worldObjectCells.find((c) => c.worldId === k.worldId && c.x === k.x && c.y === k.y && c.z === k.z) || null;
            },
            findMany: async ({ where = {} } = {}) => {
                await maybeDelay();
                return worldObjectCells.filter((c) => {
                    if (where.worldId && c.worldId !== where.worldId) return false;
                    if (where.objectId?.not && c.objectId === where.objectId.not) return false;
                    if (typeof where.objectId === 'string' && c.objectId !== where.objectId) return false;
                    if (where.x && (c.x < where.x.gte || c.x > where.x.lte)) return false;
                    if (where.y && (c.y < where.y.gte || c.y > where.y.lte)) return false;
                    if (where.z && (c.z < where.z.gte || c.z > where.z.lte)) return false;
                    if (where.OR) {
                        const hit = where.OR.some((clause) => c.x === clause.x && c.y === clause.y && c.z === clause.z);
                        if (!hit) return false;
                    }
                    return true;
                });
            },
            createMany: async ({ data = [] }) => {
                await maybeDelay();
                const staged = [];
                for (const row of data) {
                    const dup = worldObjectCells.some((c) => c.worldId === row.worldId && c.x === row.x && c.y === row.y && c.z === row.z)
                        || staged.some((s) => s.worldId === row.worldId && s.x === row.x && s.y === row.y && s.z === row.z);
                    if (dup) {
                        const err = new Error('Unique constraint failed');
                        err.code = 'P2002';
                        throw err;
                    }
                    staged.push({ id: newHexId(), ...row });
                }
                worldObjectCells.push(...staged);
                return { count: staged.length };
            },
            deleteMany: async ({ where = {} } = {}) => {
                await maybeDelay();
                let count = 0;
                for (let i = worldObjectCells.length - 1; i >= 0; i--) {
                    const c = worldObjectCells[i];
                    if (where.worldId && c.worldId !== where.worldId) continue;
                    if (where.objectId?.in && !where.objectId.in.includes(c.objectId)) continue;
                    if (typeof where.objectId === 'string' && c.objectId !== where.objectId) continue;
                    if (where.id?.in && !where.id.in.includes(c.id)) continue;
                    worldObjectCells.splice(i, 1);
                    count++;
                }
                return { count };
            },
        },
        $transaction: async (fn) => {
            const snapObjects = new Map([...worldObjects.entries()].map(([k, v]) => [k, { ...v }]));
            const snapCells = worldObjectCells.map((c) => ({ ...c }));
            try {
                return await fn(api);
            } catch (err) {
                worldObjects.clear();
                for (const [k, v] of snapObjects) worldObjects.set(k, v);
                worldObjectCells.length = 0;
                worldObjectCells.push(...snapCells);
                throw err;
            }
        },
        _state: { users, worlds, worldObjects, worldObjectCells, worldPositions, friendships },
        _getDbOpCount: () => dbOpCount,
    };

    return api;
}

class SyntheticSocketClient {
    constructor(port, { userId } = {}) {
        this.port = port;
        this.userId = userId;
        this.ws = null;
        this.sid = null;
        this.listeners = new Map();
        this.acks = new Map();
        this.nextAckId = 1;
        this.bytesIn = 0;
        this.bytesOut = 0;
        this.eventsIn = 0;
        this.eventsOut = 0;
        this.connected = false;
    }

    on(event, fn) {
        let list = this.listeners.get(event);
        if (!list) {
            list = [];
            this.listeners.set(event, list);
        }
        list.push(fn);
        return this;
    }

    off(event, fn) {
        const list = this.listeners.get(event);
        if (!list) return this;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
        return this;
    }

    _dispatch(event, ...args) {
        const list = this.listeners.get(event);
        if (!list) return;
        for (const fn of [...list]) fn(...args);
    }

    connect(timeoutMs = 5000) {
        return new Promise((resolve, reject) => {
            const headers = this.userId ? { 'x-test-user-id': this.userId } : {};
            const ws = new WebSocket(`ws://127.0.0.1:${this.port}/socket.io/?EIO=4&transport=websocket`, { headers });
            this.ws = ws;
            let settled = false;
            const timer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    reject(new Error(`Socket connect timeout (${this.userId})`));
                }
            }, timeoutMs);

            ws.on('message', (raw) => {
                const text = typeof raw === 'string' ? raw : raw.toString('utf8');
                this.bytesIn += Buffer.byteLength(text, 'utf8');
                if (text === '2') {
                    ws.send('3');
                    this.bytesOut += 1;
                    return;
                }
                if (text.startsWith('0')) {
                    ws.send('40');
                    this.bytesOut += 2;
                    return;
                }
                if (text.startsWith('40')) {
                    try {
                        const info = JSON.parse(text.slice(2) || '{}');
                        this.sid = info.sid || null;
                    } catch {}
                    this.connected = true;
                    if (!settled) {
                        settled = true;
                        clearTimeout(timer);
                        resolve(this);
                    }
                    this._dispatch('connect');
                    return;
                }
                if (text.startsWith('42')) {
                    const body = text.slice(2);
                    const arrIdx = body.indexOf('[');
                    if (arrIdx < 0) return;
                    try {
                        const [eventName, ...args] = JSON.parse(body.slice(arrIdx));
                        this.eventsIn++;
                        this._dispatch(eventName, ...args);
                    } catch {}
                    return;
                }
                if (text.startsWith('43')) {
                    const body = text.slice(2);
                    const arrIdx = body.indexOf('[');
                    if (arrIdx < 0) return;
                    const ackId = Number(body.slice(0, arrIdx));
                    const resolver = this.acks.get(ackId);
                    if (resolver) {
                        this.acks.delete(ackId);
                        try {
                            const args = JSON.parse(body.slice(arrIdx));
                            resolver(...args);
                        } catch {
                            resolver(null);
                        }
                    }
                    return;
                }
                if (text.startsWith('44')) {
                    if (!settled) {
                        settled = true;
                        clearTimeout(timer);
                        reject(new Error(`Auth/connect error: ${text.slice(2)}`));
                    }
                }
            });

            ws.on('close', (code, reason) => {
                this.connected = false;
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(new Error(`Socket closed before connect (${code}): ${reason}`));
                }
                this._dispatch('disconnect', reason?.toString() || String(code));
            });

            ws.on('error', (err) => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(err);
                }
            });
        });
    }

    emit(eventName, payload, ack = null) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        let msg;
        if (typeof ack === 'function') {
            const id = this.nextAckId++;
            this.acks.set(id, ack);
            msg = `42${id}${JSON.stringify(payload === undefined ? [eventName] : [eventName, payload])}`;
        } else {
            msg = `42${JSON.stringify(payload === undefined ? [eventName] : [eventName, payload])}`;
        }
        this.eventsOut++;
        this.bytesOut += Buffer.byteLength(msg, 'utf8');
        this.ws.send(msg);
    }

    emitAck(eventName, payload, timeoutMs = 5000) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`Ack timeout for ${eventName}`)), timeoutMs);
            this.emit(eventName, payload, (res) => {
                clearTimeout(timer);
                resolve(res);
            });
        });
    }

    close() {
        this.connected = false;
        if (this.ws) {
            try { this.ws.close(); } catch {}
        }
    }
}

async function seedDenseObjects(prisma, worldId, count = 0) {
    if (!count || count <= 0) return;
    const cols = Math.ceil(Math.sqrt(count));
    const objectDocs = [];
    const cellDocs = [];
    for (let i = 0; i < count; i++) {
        const gx = ((i % cols) - Math.floor(cols / 2)) * 4;
        const gz = (Math.floor(i / cols) - Math.floor(cols / 2)) * 4;
        const type = i % 16 === 0 ? 'red-door' : (i % 3 === 0 ? 'short-wall' : 'wooden-platform');
        const rot = i % 4;
        // Skip anchor area [-3..3] around (0, 0)
        if (Math.abs(gx) <= 4 && Math.abs(gz) <= 4) continue;
        const id = newHexId();
        objectDocs.push({ id, worldId, type, gridX: gx, gridY: 0, gridZ: gz, rotation: rot, doorOpen: false });
        const def = objectCatalog.getObject(type);
        for (const [dx, dy, dz] of objectCatalog.getRotatedOccupiedCells(def, rot)) {
            cellDocs.push({ worldId, objectId: id, x: gx + dx, y: dy, z: gz + dz });
        }
    }
    if (objectDocs.length) await prisma.worldObject.createMany({ data: objectDocs });
    if (cellDocs.length) await prisma.worldObjectCell.createMany({ data: cellDocs });
}

async function startIsolatedTestServer({
    userCount = 10,
    extraWorldCount = 0,
    denseObjectCount = 0,
    dbLatencyMs = 0,
    quiet = true,
} = {}) {
    const prismaPath = require.resolve('../src/db');
    const authPath = require.resolve('../src/auth');
    const serverPath = require.resolve('../src/server');
    const objectWorldPath = require.resolve('../src/objectWorldState');
    const simPath = require.resolve('../src/simulation');

    // Clear module cache so each harness run starts cleanly isolated.
    delete require.cache[serverPath];
    delete require.cache[objectWorldPath];
    delete require.cache[simPath];

    const prisma = createIsolatedPrismaStore({ dbLatencyMs });
    require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: prisma };

    const passport = require('passport');
    require.cache[authPath] = {
        id: authPath,
        filename: authPath,
        loaded: true,
        exports: {
            createSessionMiddleware: () => (req, res, next) => {
                const testUid = req.headers['x-test-user-id'];
                if (testUid && prisma._state.users.has(testUid)) {
                    const user = prisma._state.users.get(testUid);
                    req.user = user;
                    req.isAuthenticated = () => true;
                } else {
                    req.isAuthenticated = () => false;
                }
                req.session = req.session || {};
                next();
            },
            mountAuthRoutes: () => {},
        },
    };
    // Ensure passport.session() doesn't reject our injected req.user
    passport.initialize = () => (req, res, next) => next();
    passport.session = () => (req, res, next) => next();

    // Suppress chat/connection spam logs during high-concurrency load runs
    const origLog = console.log;
    if (quiet) console.log = () => {};

    const serverMod = require('../src/server');
    const defaultWorld = await prisma.world.create({
        data: {
            slug: 'somewhere',
            name: 'Somewhere',
            nameKey: 'somewhere',
            isDefault: true,
            protectedRadius: 0, // Allow test bots to build freely across test arena if desired
            everyoneCanEdit: true,
        },
    });
    await prisma.world.update({ where: { id: defaultWorld.id }, data: { everyoneCanEdit: true } });

    const createdUsers = [];
    for (let i = 0; i < userCount; i++) {
        const u = await prisma.user.create({
            data: {
                googleId: `synth-google-${i}`,
                displayName: `SynthBot${i}`,
                role: 'user',
                hasSpawned: true,
                lastWorldId: defaultWorld.id,
            },
        });
        createdUsers.push(u);
    }

    const extraWorlds = [];
    for (let w = 0; w < extraWorldCount; w++) {
        const owner = createdUsers[w % createdUsers.length];
        const world = await prisma.world.create({
            data: {
                slug: `home-${owner.id}-extra-${w}`,
                name: `ExtraWorld${w}`,
                nameKey: `extraworld${w}`,
                ownerId: owner.id,
                everyoneCanEdit: true,
            },
        });
        extraWorlds.push(world);
    }

    const { port } = await serverMod.start(0);
    // Allow isolated load-test builders near center in defaultWorld cleanly.
    await prisma.world.update({ where: { id: defaultWorld.id }, data: { protectedRadius: 0 } });
    const defInCache = serverMod.worldsById.get(defaultWorld.id);
    if (defInCache) defInCache.protectedRadius = 0;

    if (denseObjectCount > 0) {
        await seedDenseObjects(prisma, defaultWorld.id, denseObjectCount);
    }

    return {
        port,
        prisma,
        server: serverMod,
        defaultWorld,
        extraWorlds,
        users: createdUsers,
        async cleanup() {
            console.log = origLog;
            await serverMod.stop();
            delete require.cache[serverPath];
            delete require.cache[objectWorldPath];
            delete require.cache[simPath];
            delete require.cache[authPath];
            delete require.cache[prismaPath];
        },
    };
}

module.exports = {
    createIsolatedPrismaStore,
    SyntheticSocketClient,
    startIsolatedTestServer,
    seedDenseObjects,
};

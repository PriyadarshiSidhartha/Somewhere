// simulation.js — Server-authoritative 3D movement simulation with physics.
//
// The server is the source of truth for all player positions, velocities,
// and grounded state. Clients send directional input + jump + sequence number.
// The server runs the shared physics step (from physics.js) with collision
// detection against the block world.
//
// This module replaces the old flat-XZ movement with full 3D physics:
//   - Acceleration / deceleration
//   - Gravity
//   - Jumping (with coyote time and jump buffering)
//   - Capsule-vs-block collision

const {
    PHYSICS_CONFIG,
    PHYSICS_DT,
    physicsStep,
    hasReachedTerminalVelocity,
    createPhysicsState,
    clonePhysicsState,
    capsuleHalfHeight,
} = require("./physics");

// Re-export PHYSICS_CONFIG as WORLD_CONFIG for backwards compatibility
// with server.js and tests that reference WORLD_CONFIG.
const WORLD_CONFIG = {
    moveSpeed:          PHYSICS_CONFIG.moveSpeed,
    simulationTickRate: PHYSICS_CONFIG.physicsTickRate,
    snapshotRate:       PHYSICS_CONFIG.snapshotRate,
    boundXZ:            PHYSICS_CONFIG.boundXZ,
    defaultY:           5, // spawn height (high enough to fall onto terrain)
};

// --------------------------------------------------
// PLAYER STATE
// --------------------------------------------------

// A reference to the world's isSolidAt function, set by the server at startup.
let _worldIsSolidAt = () => false;

function setWorldCollisionFn(fn) {
    _worldIsSolidAt = fn;
}

function createPlayer(socketId, displayName, spawnPos, worldId = null) {
    const spawnX = spawnPos ? spawnPos.x : 0;
    const spawnY = spawnPos ? spawnPos.y : WORLD_CONFIG.defaultY;
    const spawnZ = spawnPos ? spawnPos.z : 0;

    return {
        id: socketId,
        userId: null,
        worldId,
        name: displayName || `Player-${socketId.slice(0, 6)}`,

        // Physics state (position is capsule center).
        physics: createPhysicsState(spawnX, spawnY, spawnZ),

        // Convenience accessor: matches old API.
        get position() { return this.physics.position; },

        // Movement input from the client.
        input: {
            forward: 0,
            strafe: 0,
            yaw: 0,
            jump: false,
            seq: -1,
        },

        // Sequence number tracking for client reconciliation.
        lastProcessedSeq: -1,
        lastReceivedSeq: -1,
        pendingInputs: [],

        // Accumulated simulation time for this player.
        simTime: 0,

        // Accumulator for fixed-timestep sub-stepping.
        accumulator: 0,

        // Authoritative death state latched when downward speed hits terminalVelocity.
        isDead: false,
        deathCount: 0,
    };
}

// What we send to other clients — only public information.
function getPublicPlayerState(player) {
    const pos = player.physics.position;
    return {
        id: player.id,
        name: player.name,
        position: {
            x: Math.round(pos.x * 1000) / 1000,
            y: Math.round(pos.y * 1000) / 1000,
            z: Math.round(pos.z * 1000) / 1000,
        },
        yaw: Math.round(player.input.yaw * 1000) / 1000,
    };
}

// --------------------------------------------------
// INPUT VALIDATION
// --------------------------------------------------

function isValidMovementInput(data) {
    if (!data || typeof data !== "object") return false;

    if (typeof data.forward !== "number" || !Number.isFinite(data.forward)) return false;
    if (typeof data.strafe !== "number" || !Number.isFinite(data.strafe)) return false;
    if (typeof data.yaw !== "number" || !Number.isFinite(data.yaw)) return false;

    if (data.forward < -1 || data.forward > 1) return false;
    if (data.strafe < -1 || data.strafe > 1) return false;
    if (Math.abs(data.yaw) > 2 * Math.PI * 100) return false;

    // seq must be a non-negative integer if present.
    if (data.seq !== undefined && data.seq !== null) {
        if (typeof data.seq !== "number" || !Number.isInteger(data.seq) || data.seq < 0) return false;
    }

    return true;
}

function setPlayerMovementInput(player, inputData) {
    if (!isValidMovementInput(inputData)) {
        return false;
    }
    if (player.isDead) {
        return true;
    }
    // Socket delivery is ordered in normal operation, but ignore duplicates or
    // delayed packets so an old input cannot replace a newer one.
    if (typeof inputData.seq === "number" && inputData.seq <= player.lastReceivedSeq) {
        return true;
    }

    if (typeof inputData.seq === "number") {
        // Preserve the input timeline. The simulation consumes one sample per
        // fixed step, and acknowledges only the sample used by that step.
        player.pendingInputs.push({
            forward: inputData.forward,
            strafe: inputData.strafe,
            yaw: inputData.yaw,
            jump: !!inputData.jump,
            seq: inputData.seq,
        });
        player.lastReceivedSeq = inputData.seq;
    } else {
        // Compatibility for older clients without sequence numbers.
        player.input.forward = inputData.forward;
        player.input.strafe = inputData.strafe;
        player.input.yaw = inputData.yaw;
        player.input.jump = !!inputData.jump;
    }

    return true;
}

function resetPlayerMovementInput(player) {
    if (player && player.input) {
        player.input.forward = 0;
        player.input.strafe = 0;
        player.input.jump = false;
        player.input.seq = player.lastProcessedSeq;
        player.pendingInputs.length = 0;
    }
}

// --------------------------------------------------
// MOVEMENT SIMULATION (fixed timestep)
// --------------------------------------------------

function updatePlayerPosition(player, deltaTime) {
    if (player.isDead) {
        player.accumulator = 0;
        player.pendingInputs.length = 0;
        return false;
    }

    // Accumulate frame time and step in fixed increments.
    player.accumulator += deltaTime;

    // Safety cap: prevent spiral of death if server lags.
    if (player.accumulator > 0.25) {
        player.accumulator = 0.25;
    }

    while (player.accumulator >= PHYSICS_DT) {
        player.accumulator -= PHYSICS_DT;
        player.simTime += PHYSICS_DT;

        const nextInput = player.pendingInputs.shift();
        if (nextInput) player.input = nextInput;

        const collisionSource = _worldIsSolidAt.length <= 1
            ? _worldIsSolidAt(player.worldId)
            : _worldIsSolidAt.length === 3
                ? (x, y, z) => _worldIsSolidAt(x, y, z)
                : (x, y, z) => _worldIsSolidAt(player.worldId, x, y, z);
        physicsStep(
            player.physics,
            player.input,
            collisionSource,
            PHYSICS_CONFIG,
            PHYSICS_DT,
            player.simTime
        );
        if (typeof player.input.seq === "number") {
            player.lastProcessedSeq = Math.max(player.lastProcessedSeq, player.input.seq);
        }
        if (!player.isDead && hasReachedTerminalVelocity(player.physics, PHYSICS_CONFIG)) {
            player.isDead = true;
            player.deathCount = (player.deathCount || 0) + 1;
            player.accumulator = 0;
            resetPlayerMovementInput(player);
            return true;
        }
    }
    return false;
}

function revivePlayer(player, spawnPos = null) {
    if (!player) return;
    if (spawnPos) {
        player.physics.position.x = spawnPos.x;
        player.physics.position.y = spawnPos.y;
        player.physics.position.z = spawnPos.z;
    }
    player.physics.velocity.x = 0;
    player.physics.velocity.y = 0;
    player.physics.velocity.z = 0;
    player.physics.grounded = false;
    player.physics.lastGroundedTime = -Infinity;
    player.physics.jumpBufferTime = -Infinity;
    player.physics.jumpWasPressed = false;
    player.accumulator = 0;
    player.isDead = false;
    resetPlayerMovementInput(player);
}

function simulateTick(playersIterable, deltaTime) {
    const diedPlayers = [];
    for (const player of playersIterable) {
        if (updatePlayerPosition(player, deltaTime)) {
            diedPlayers.push(player);
        }
    }
    return diedPlayers;
}

// --------------------------------------------------
// SNAPSHOT GENERATION (broadcast to clients)
// --------------------------------------------------

function createSnapshot(playersIterable) {
    const playersList = [];
    for (const player of playersIterable) {
        const pos = player.physics.position;
        const vel = player.physics.velocity;
        playersList.push({
            id: player.id,
            position: {
                x: Math.round(pos.x * 1000) / 1000,
                y: Math.round(pos.y * 1000) / 1000,
                z: Math.round(pos.z * 1000) / 1000,
            },
            velocity: {
                x: Math.round(vel.x * 1000) / 1000,
                y: Math.round(vel.y * 1000) / 1000,
                z: Math.round(vel.z * 1000) / 1000,
            },
            yaw: Math.round(player.input.yaw * 1000) / 1000,
            grounded: player.physics.grounded,
            jumpWasPressed: !!player.physics.jumpWasPressed,
            lastGroundedTime: Number.isFinite(player.physics.lastGroundedTime)
                ? player.physics.lastGroundedTime
                : null,
            jumpBufferTime: Number.isFinite(player.physics.jumpBufferTime)
                ? player.physics.jumpBufferTime
                : null,
            lastProcessedSeq: player.lastProcessedSeq,
            simTime: player.simTime,
        });
    }
    return { timestamp: Date.now(), players: playersList };
}

module.exports = {
    WORLD_CONFIG,
    PHYSICS_CONFIG,
    PHYSICS_DT,
    createPlayer,
    getPublicPlayerState,
    isValidMovementInput,
    setPlayerMovementInput,
    resetPlayerMovementInput,
    updatePlayerPosition,
    revivePlayer,
    simulateTick,
    createSnapshot,
    setWorldCollisionFn,
};

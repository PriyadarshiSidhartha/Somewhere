// physics.js — Shared physics configuration, capsule-vs-block collision solver,
// and deterministic physics step function.
//
// This module is the SINGLE SOURCE OF TRUTH for all physics parameters.
// It is used identically on the server (Node.js require) and the client
// (embedded inline). Both must produce the same results given the same inputs.
//
// Design decisions:
//   - Capsule collision shape (not point, not sphere, not AABB).
//   - Broad-phase: compute which block cells overlap the capsule's AABB.
//   - Narrow-phase: capsule-vs-axis-aligned-box overlap + penetration resolution.
//   - Iterative collision resolution (3 passes) handles corners and multi-contact.
//   - Fixed-timestep sub-stepping for determinism.
//   - No external physics engine — purpose-built for block worlds.

// --------------------------------------------------
// PHYSICS CONFIGURATION
// --------------------------------------------------

const PHYSICS_CONFIG = {
    // --- Movement ---
    moveSpeed: 8.0,    // Target horizontal speed (units/second), increased by 25% from 6.4.
    acceleration: 40,     // How quickly player reaches target speed (units/s²)
    deceleration: 30,     // How quickly player stops when no input (units/s²)

    // --- Gravity & Jumping ---
    gravity: 28,     // Downward acceleration (units/s²)
    jumpForce: 10,     // Initial upward velocity on jump (units/s)
    terminalVelocity: 50,     // Maximum falling speed (units/s)

    // --- Capsule Collision Shape ---
    capsuleRadius: 0.35,    // Radius of the capsule cylinder/hemispheres
    capsuleHeight: 1.8,    // Total height of the capsule (tip to tip)
    collisionSkin: 0.001,  // Small tolerance to prevent floating-point sticking

    // --- Jump Assists ---
    coyoteTime: 0.12,   // Grace period after leaving ledge where jump is still allowed (seconds)
    jumpBuffer: 0.10,   // Time window to register jump input before landing (seconds)

    // --- Simulation ---
    physicsTickRate: 60,    // Fixed physics timestep frequency (Hz)
    snapshotRate: 20,    // How often the server broadcasts state (Hz)

    // --- World Bounds ---
    boundXZ: 1000,     // World XZ boundary (from -bound to +bound)
    boundYMax: 100,    // Maximum Y
};

// Derived constants (computed once)
const PHYSICS_DT = 1 / PHYSICS_CONFIG.physicsTickRate;

// --------------------------------------------------
// CAPSULE GEOMETRY HELPERS
// --------------------------------------------------

// A capsule is defined by its center position (the midpoint of the capsule),
// radius, and half-height (from center to hemisphere tip = capsuleHeight/2).
// The two hemisphere centers are at:
//   top    = center.y + halfHeight - radius
//   bottom = center.y - halfHeight + radius
// where halfHeight = capsuleHeight / 2.

function capsuleHalfHeight(config) {
    return config.capsuleHeight / 2;
}

// Get the AABB of the capsule for broad-phase.
// Position is the capsule CENTER (player position is typically feet-based,
// so we convert: center.y = feet.y + halfHeight).
function capsuleAABB(cx, cy, cz, config) {
    const hh = capsuleHalfHeight(config);
    const r = config.capsuleRadius;
    return {
        minX: cx - r,
        maxX: cx + r,
        minY: cy - hh,
        maxY: cy + hh,
        minZ: cz - r,
        maxZ: cz + r,
    };
}

// --------------------------------------------------
// CAPSULE VS AXIS-ALIGNED BOX COLLISION
// --------------------------------------------------

// Each block occupies [bx - 0.5, bx + 0.5] × [by - 0.5, by + 0.5] × [bz - 0.5, bz + 0.5] in world space.
// The block's integer coordinates (bx, by, bz) are its center (matching Three.js BoxGeometry(1, 1, 1)).
//
// Collision test: find the closest point on the capsule's line segment
// to the box, then check if that distance is less than the capsule radius.
//
// Returns null if no collision, or { nx, ny, nz, penetration } if colliding.

function capsuleVsBlock(cx, cy, cz, config, bx, by, bz) {
    const r = config.capsuleRadius;
    const hh = capsuleHalfHeight(config);

    // Capsule line segment endpoints (the two hemisphere centers).
    const segTopY = cy + hh - r;
    const segBottomY = cy - hh + r;

    // Block AABB: centered at (bx, by, bz) with size 1x1x1
    const boxMinX = bx - 0.5, boxMaxX = bx + 0.5;
    const boxMinY = by - 0.5, boxMaxY = by + 0.5;
    const boxMinZ = bz - 0.5, boxMaxZ = bz + 0.5;

    // Find the closest point on the capsule's vertical line segment
    // to the block AABB.
    //
    // The capsule segment is at (cx, t, cz) where t ∈ [segBottomY, segTopY].
    // We clamp t to the box's Y range to find the best Y on the segment
    // closest to the box.

    // Clamp the segment Y to the box Y range, then clamp that to the segment range.
    const closestSegY = Math.max(segBottomY, Math.min(segTopY,
        Math.max(boxMinY, Math.min(boxMaxY, (segBottomY + segTopY) / 2))
    ));

    // Now find closest point on the box to (cx, closestSegY, cz).
    // But we need to iterate: find the closest point on the box to the
    // segment, not just to the segment midpoint.

    // More robust approach: clamp box Y to segment, find closest on segment,
    // then find closest on box to that segment point.

    // Step 1: Clamp segment Y to box Y range → candidate Y on the box side.
    const boxClampedY = Math.max(boxMinY, Math.min(boxMaxY,
        Math.max(segBottomY, Math.min(segTopY, (boxMinY + boxMaxY) / 2))
    ));

    // Step 2: The closest point on the segment to the box in Y is:
    const segY = Math.max(segBottomY, Math.min(segTopY, boxClampedY));

    // Step 3: Closest point on the box AABB to (cx, segY, cz).
    const closestX = Math.max(boxMinX, Math.min(boxMaxX, cx));
    const closestY = Math.max(boxMinY, Math.min(boxMaxY, segY));
    const closestZ = Math.max(boxMinZ, Math.min(boxMaxZ, cz));

    // Distance from capsule segment point to closest box point.
    const dx = cx - closestX;
    const dy = segY - closestY;
    const dz = cz - closestZ;
    const distSq = dx * dx + dy * dy + dz * dz;

    const skinR = r + config.collisionSkin;

    if (distSq >= skinR * skinR) {
        return null; // No collision.
    }

    const dist = Math.sqrt(distSq);

    // Compute penetration normal and depth.
    let nx, ny, nz, penetration;

    if (dist < 1e-8) {
        // Capsule center is inside the box — use minimum separation axis.
        // Find the axis with least penetration and push out along it.
        const penXPos = boxMaxX - (cx - r);
        const penXNeg = (cx + r) - boxMinX;
        const penYPos = boxMaxY - (segY - r);
        const penYNeg = (segY + r) - boxMinY;
        const penZPos = boxMaxZ - (cz - r);
        const penZNeg = (cz + r) - boxMinZ;

        // Find minimum penetration.
        let minPen = penXPos;
        nx = 1; ny = 0; nz = 0;

        if (penXNeg < minPen) { minPen = penXNeg; nx = -1; ny = 0; nz = 0; }
        if (penYPos < minPen) { minPen = penYPos; nx = 0; ny = 1; nz = 0; }
        if (penYNeg < minPen) { minPen = penYNeg; nx = 0; ny = -1; nz = 0; }
        if (penZPos < minPen) { minPen = penZPos; nx = 0; ny = 0; nz = 1; }
        if (penZNeg < minPen) { minPen = penZNeg; nx = 0; ny = 0; nz = -1; }

        penetration = minPen;
    } else {
        // Normal case: push capsule out along the vector from closest point to segment.
        nx = dx / dist;
        ny = dy / dist;
        nz = dz / dist;
        penetration = skinR - dist;
    }

    return { nx, ny, nz, penetration };
}

const _orientedBoxScratch = { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0 };
const _hitScratch = { nx: 0, ny: 0, nz: 0, penetration: 0 };
const _preHitScratch = { nx: 0, ny: 0, nz: 0, penetration: 0 };
const _substepAABBScratch = { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0 };
const _substepQueryBounds = { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0 };
const _substepFilteredCandidates = [];
let _substepDepth = 0;
let _substepOuterSource = null;
let _substepOuterCandidates = null;
let _substepQMinX = 0, _substepQMaxX = 0, _substepQMinY = 0, _substepQMaxY = 0, _substepQMinZ = 0, _substepQMaxZ = 0;
const _reusableSubstepSource = {
    getColliders(subBounds) {
        if (subBounds.minX < _substepQMinX || subBounds.maxX > _substepQMaxX ||
            subBounds.minY < _substepQMinY || subBounds.maxY > _substepQMaxY ||
            subBounds.minZ < _substepQMinZ || subBounds.maxZ > _substepQMaxZ) {
            return _substepOuterSource.getColliders(subBounds);
        }
        _substepFilteredCandidates.length = 0;
        const bMinX = subBounds.minX, bMaxX = subBounds.maxX;
        const bMinY = subBounds.minY, bMaxY = subBounds.maxY;
        const bMinZ = subBounds.minZ, bMaxZ = subBounds.maxZ;
        const candidates = _substepOuterCandidates;
        for (let i = 0; i < candidates.length; i++) {
            const c = candidates[i];
            if (bMaxX >= c.minX && bMinX <= c.maxX &&
                bMaxY >= c.minY && bMinY <= c.maxY &&
                bMaxZ >= c.minZ && bMinZ <= c.maxZ) {
                _substepFilteredCandidates.push(c);
            }
        }
        return _substepFilteredCandidates;
    },
};

function capsuleVsAABBInto(cx, cy, cz, config, box, outHit) {
    const r = config.capsuleRadius;
    const hh = capsuleHalfHeight(config);
    const segBottom = cy - hh + r;
    const segTop = cy + hh - r;
    const closestX = Math.max(box.minX, Math.min(box.maxX, cx));
    const closestZ = Math.max(box.minZ, Math.min(box.maxZ, cz));
    let segmentY;
    let boxY;
    if (segTop < box.minY) {
        segmentY = segTop;
        boxY = box.minY;
    } else if (segBottom > box.maxY) {
        segmentY = segBottom;
        boxY = box.maxY;
    } else {
        segmentY = Math.max(segBottom, Math.min(segTop, (box.minY + box.maxY) / 2));
        boxY = segmentY;
    }

    const dx = cx - closestX;
    const dy = segmentY - boxY;
    const dz = cz - closestZ;
    const distance = Math.hypot(dx, dy, dz);
    const limit = r + config.collisionSkin;
    if (distance >= limit) return null;
    if (distance > 1e-8) {
        outHit.nx = dx / distance;
        outHit.ny = dy / distance;
        outHit.nz = dz / distance;
        outHit.penetration = limit - distance;
        return outHit;
    }

    const skin = config.collisionSkin;
    let bestAmount = Infinity;
    let bestNx = 0, bestNy = 0, bestNz = 0;

    const p0 = box.maxX - (cx - r) + skin;
    if (p0 > 0 && p0 < bestAmount) { bestAmount = p0; bestNx = 1; bestNy = 0; bestNz = 0; }
    const p1 = (cx + r) - box.minX + skin;
    if (p1 > 0 && p1 < bestAmount) { bestAmount = p1; bestNx = -1; bestNy = 0; bestNz = 0; }
    const p2 = box.maxY - (cy - hh) + skin;
    if (p2 > 0 && p2 < bestAmount) { bestAmount = p2; bestNx = 0; bestNy = 1; bestNz = 0; }
    const p3 = (cy + hh) - box.minY + skin;
    if (p3 > 0 && p3 < bestAmount) { bestAmount = p3; bestNx = 0; bestNy = -1; bestNz = 0; }
    const p4 = box.maxZ - (cz - r) + skin;
    if (p4 > 0 && p4 < bestAmount) { bestAmount = p4; bestNx = 0; bestNy = 0; bestNz = 1; }
    const p5 = (cz + r) - box.minZ + skin;
    if (p5 > 0 && p5 < bestAmount) { bestAmount = p5; bestNx = 0; bestNy = 0; bestNz = -1; }

    if (!(bestAmount < Infinity)) return null;
    outHit.nx = bestNx;
    outHit.ny = bestNy;
    outHit.nz = bestNz;
    outHit.penetration = bestAmount;
    return outHit;
}

function capsuleVsAABB(cx, cy, cz, config, box) {
    const hit = capsuleVsAABBInto(cx, cy, cz, config, box, _hitScratch);
    return hit ? { nx: hit.nx, ny: hit.ny, nz: hit.nz, penetration: hit.penetration } : null;
}

function capsuleVsSphereInto(cx, cy, cz, config, sphere, outHit) {
    const r = config.capsuleRadius;
    const hh = capsuleHalfHeight(config);
    const segBottom = cy - hh + r;
    const segTop = cy + hh - r;
    const closestY = Math.max(segBottom, Math.min(segTop, sphere.y));
    let dx = cx - sphere.x;
    let dy = closestY - sphere.y;
    let dz = cz - sphere.z;
    let distance = Math.hypot(dx, dy, dz);
    const limit = r + sphere.radius + config.collisionSkin;
    if (distance >= limit) return null;
    if (distance < 1e-8) {
        dx = 1; dy = 0; dz = 0; distance = 0;
    }
    const inv = 1 / (distance || 1);
    outHit.nx = dx * inv;
    outHit.ny = dy * inv;
    outHit.nz = dz * inv;
    outHit.penetration = limit - distance;
    return outHit;
}

function capsuleVsCylinderInto(cx, cy, cz, config, cylinder, outHit) {
    const r = config.capsuleRadius;
    const hh = capsuleHalfHeight(config);
    const segBottom = cy - hh + r;
    const segTop = cy + hh - r;
    let segmentY;
    let cylinderY;
    if (segTop < cylinder.minY) {
        segmentY = segTop;
        cylinderY = cylinder.minY;
    } else if (segBottom > cylinder.maxY) {
        segmentY = segBottom;
        cylinderY = cylinder.maxY;
    } else {
        segmentY = Math.max(segBottom, Math.min(segTop, (cylinder.minY + cylinder.maxY) / 2));
        cylinderY = segmentY;
    }

    let dx = cx - cylinder.x;
    let dz = cz - cylinder.z;
    const radialDistance = Math.hypot(dx, dz);
    const radialGap = Math.max(0, radialDistance - cylinder.radius);
    const verticalGap = segmentY - cylinderY;
    const distance = Math.hypot(radialGap, verticalGap);
    const limit = r + config.collisionSkin;
    if (distance >= limit) return null;

    if (radialDistance < 1e-8) {
        dx = 1;
        dz = 0;
    } else {
        dx /= radialDistance;
        dz /= radialDistance;
    }

    if (distance < 1e-8) {
        outHit.nx = dx;
        outHit.ny = 0;
        outHit.nz = dz;
        outHit.penetration = limit + cylinder.radius;
        return outHit;
    }
    const horizontalScale = radialGap > 0 ? radialGap / distance : 0;
    outHit.nx = dx * horizontalScale;
    outHit.ny = verticalGap / distance;
    outHit.nz = dz * horizontalScale;
    outHit.penetration = limit - distance;
    return outHit;
}

function capsuleVsOrientedBoxInto(cx, cy, cz, config, box, outHit) {
    const dx = cx - box.x;
    const dz = cz - box.z;
    const cos = Math.cos(box.yaw);
    const sin = Math.sin(box.yaw);
    const localX = cos * dx - sin * dz;
    const localZ = sin * dx + cos * dz;
    const [hx, hy, hz] = box.halfExtents;
    _orientedBoxScratch.minX = -hx;
    _orientedBoxScratch.maxX = hx;
    _orientedBoxScratch.minY = box.y - hy;
    _orientedBoxScratch.maxY = box.y + hy;
    _orientedBoxScratch.minZ = -hz;
    _orientedBoxScratch.maxZ = hz;
    const hit = capsuleVsAABBInto(localX, cy, localZ, config, _orientedBoxScratch, outHit);
    if (!hit) return null;
    const nx = cos * hit.nx + sin * hit.nz;
    const nz = -sin * hit.nx + cos * hit.nz;
    hit.nx = nx;
    hit.nz = nz;
    return hit;
}

function capsuleVsColliderInto(cx, cy, cz, config, collider, outHit) {
    if (collider.shape === 'sphere') return capsuleVsSphereInto(cx, cy, cz, config, collider, outHit);
    if (collider.shape === 'cylinder') return capsuleVsCylinderInto(cx, cy, cz, config, collider, outHit);
    if (collider.shape === 'orientedBox') return capsuleVsOrientedBoxInto(cx, cy, cz, config, collider, outHit);
    return capsuleVsAABBInto(cx, cy, cz, config, collider, outHit);
}

function capsuleVsCollider(cx, cy, cz, config, collider) {
    const hit = capsuleVsColliderInto(cx, cy, cz, config, collider, _hitScratch);
    return hit ? { nx: hit.nx, ny: hit.ny, nz: hit.nz, penetration: hit.penetration } : null;
}

// --------------------------------------------------
// COLLISION RESOLUTION
// --------------------------------------------------

// Given the player's capsule center position, check all nearby blocks
// and resolve collisions iteratively.
//
// `isSolidAt(x, y, z)` — function that returns true if integer block coords
// contain a solid block. This is provided by worldState on the server
// and by the client's block map.
//
// Returns: { x, y, z, groundedThisFrame }
// where x, y, z are the corrected capsule center position.

function resolveCollisions(cx, cy, cz, config, isSolidAt, preStepPos = null) {
    const r = config.capsuleRadius;
    const hh = capsuleHalfHeight(config);
    let groundedThisFrame = false;
    const useColliderSource = Boolean(isSolidAt && typeof isSolidAt.getColliders === 'function');
    const aabb = _substepAABBScratch;

    // We iterate collision resolution multiple times to handle corners
    // and multiple simultaneous contacts.
    const MAX_ITERATIONS = 4;

    for (let iter = 0; iter < MAX_ITERATIONS; iter++) {
        // Broad phase: compute AABB of capsule, find overlapping block cells.
        aabb.minX = cx - r;
        aabb.maxX = cx + r;
        aabb.minY = cy - hh;
        aabb.maxY = cy + hh;
        aabb.minZ = cz - r;
        aabb.maxZ = cz + r;

        let deepestPen = 0;
        let bestNx = 0, bestNy = 0, bestNz = 0;

        if (useColliderSource) {
            const colliders = isSolidAt.getColliders(aabb);
            for (let i = 0; i < colliders.length; i++) {
                const collider = colliders[i];
                if (collider.isDoorPanel && !collider.isDoorOpen && preStepPos) {
                    const preHit = capsuleVsColliderInto(preStepPos.x, preStepPos.y, preStepPos.z, config, collider, _preHitScratch);
                    if (preHit && preHit.penetration > 0.05) continue;
                }
                const hit = capsuleVsColliderInto(cx, cy, cz, config, collider, _hitScratch);
                if (hit && hit.penetration > deepestPen) {
                    deepestPen = hit.penetration;
                    bestNx = hit.nx;
                    bestNy = hit.ny;
                    bestNz = hit.nz;
                }
            }
        } else {
            const minBX = Math.floor(aabb.minX - 0.5 - config.collisionSkin);
            const maxBX = Math.ceil(aabb.maxX + 0.5 + config.collisionSkin);
            const minBY = Math.floor(aabb.minY - 0.5 - config.collisionSkin);
            const maxBY = Math.ceil(aabb.maxY + 0.5 + config.collisionSkin);
            const minBZ = Math.floor(aabb.minZ - 0.5 - config.collisionSkin);
            const maxBZ = Math.ceil(aabb.maxZ + 0.5 + config.collisionSkin);

            // Backwards-compatible cell collision for existing callers.
            for (let bx = minBX; bx <= maxBX; bx++) {
                for (let by = minBY; by <= maxBY; by++) {
                    for (let bz = minBZ; bz <= maxBZ; bz++) {
                        if (!isSolidAt(bx, by, bz)) continue;
                        const hit = capsuleVsBlock(cx, cy, cz, config, bx, by, bz);
                        if (hit && hit.penetration > deepestPen) {
                            deepestPen = hit.penetration;
                            bestNx = hit.nx;
                            bestNy = hit.ny;
                            bestNz = hit.nz;
                        }
                    }
                }
            }
        }

        if (deepestPen <= 0) break; // No more collisions.

        // Resolve: push capsule out along the deepest penetration normal.
        cx += bestNx * deepestPen;
        cy += bestNy * deepestPen;
        cz += bestNz * deepestPen;

        // If the push-out normal points upward (ground), mark grounded.
        if (bestNy > 0.5) {
            groundedThisFrame = true;
        }
    }

    return { x: cx, y: cy, z: cz, groundedThisFrame };
}

// --------------------------------------------------
// GROUNDED CHECK (auxiliary — used for coyote time)
// --------------------------------------------------

// A quick probe: is there a solid block just below the player's feet?
// This supplements the collision-resolution grounded detection.
function probeGrounded(cx, cy, cz, config, isSolidAt) {
    const hh = capsuleHalfHeight(config);
    const r = config.capsuleRadius;
    const feetY = cy - hh;

    // Check a small distance below the capsule bottom.
    const probeDepth = 0.05;
    const probeY = feetY - probeDepth;

    if (isSolidAt && typeof isSolidAt.getColliders === 'function') {
        const probeBounds = _substepAABBScratch;
        probeBounds.minX = cx - r;
        probeBounds.maxX = cx + r;
        probeBounds.minY = cy - probeDepth - hh;
        probeBounds.maxY = cy - probeDepth + hh;
        probeBounds.minZ = cz - r;
        probeBounds.maxZ = cz + r;
        const colliders = isSolidAt.getColliders(probeBounds);
        for (let i = 0; i < colliders.length; i++) {
            const hit = capsuleVsColliderInto(cx, cy - probeDepth, cz, config, colliders[i], _hitScratch);
            if (hit && hit.ny > 0.5) return true;
        }
        return false;
    }

    // Check the block cells the capsule footprint overlaps at the probe Y.
    const minBX = Math.round(cx - r);
    const maxBX = Math.round(cx + r);
    const minBZ = Math.round(cz - r);
    const maxBZ = Math.round(cz + r);
    const by = Math.round(probeY);

    for (let bx = minBX; bx <= maxBX; bx++) {
        for (let bz = minBZ; bz <= maxBZ; bz++) {
            if (isSolidAt(bx, by, bz)) return true;
        }
    }
    return false;
}

// --------------------------------------------------
// PHYSICS STEP (one fixed timestep)
// --------------------------------------------------

// Advances a player's physics state by one fixed timestep.
// This is called identically on server and client for determinism.
//
// playerState: { position: {x,y,z}, velocity: {x,y,z}, grounded, lastGroundedTime, jumpBufferTime }
// input: { forward, strafe, yaw, jump }
// isSolidAt: function(bx, by, bz) => boolean
// config: PHYSICS_CONFIG
// dt: fixed delta time
// time: current simulation time (for coyote/buffer timing)

function physicsStep(playerState, input, isSolidAt, config, dt, time) {
    const pos = playerState.position;
    const vel = playerState.velocity;

    // --- Horizontal movement (acceleration / deceleration) ---
    const { forward, strafe, yaw } = input;
    const sinYaw = Math.sin(yaw);
    const cosYaw = Math.cos(yaw);

    // Desired direction in world space.
    let wishX = -sinYaw * forward + cosYaw * strafe;
    let wishZ = -cosYaw * forward - sinYaw * strafe;

    // Normalize if diagonal.
    const wishMag = Math.hypot(wishX, wishZ);
    if (wishMag > 1) {
        wishX /= wishMag;
        wishZ /= wishMag;
    }

    const targetVX = wishX * config.moveSpeed;
    const targetVZ = wishZ * config.moveSpeed;

    // Accelerate or decelerate toward target.
    const hasInput = (forward !== 0 || strafe !== 0);
    const accelRate = hasInput ? config.acceleration : config.deceleration;

    const nextHorizontalVelocity = moveTowardVector2(
        vel.x, vel.z, targetVX, targetVZ, accelRate * dt
    );
    vel.x = nextHorizontalVelocity.x;
    vel.z = nextHorizontalVelocity.z;

    // --- Gravity ---
    if (!playerState.grounded) {
        vel.y -= config.gravity * dt;
        // Clamp to terminal velocity.
        if (vel.y < -config.terminalVelocity) {
            vel.y = -config.terminalVelocity;
        }
    }

    // --- Jumping ---
    // Treat jump as an edge-triggered action: holding the key cannot retrigger
    // a jump after landing. Buffer only the initial press for landing assists.
    const jumpIsPressed = !!input.jump;
    const jumpJustPressed = jumpIsPressed && !playerState.jumpWasPressed;
    playerState.jumpWasPressed = jumpIsPressed;
    if (jumpJustPressed) {
        playerState.jumpBufferTime = time;
    }

    const canCoyote = config.coyoteTime > 0 &&
        (time - playerState.lastGroundedTime) <= config.coyoteTime;
    const canBuffer = config.jumpBuffer > 0 &&
        (time - playerState.jumpBufferTime) <= config.jumpBuffer;
    const isGroundedOrCoyote = playerState.grounded || canCoyote;

    let justJumped = false;
    if (isGroundedOrCoyote && canBuffer) {
        vel.y = config.jumpForce;
        playerState.grounded = false;
        justJumped = true;
        // Consume both timers to prevent double-jump.
        playerState.lastGroundedTime = -Infinity;
        playerState.jumpBufferTime = -Infinity;
    }

    // --- Apply velocity to position ---
    // We use the capsule CENTER as the physics position.
    // capsule center Y = feet Y + halfHeight
    const hh = capsuleHalfHeight(config);
    let cx = pos.x + vel.x * dt;
    let cy = pos.y + vel.y * dt;
    let cz = pos.z + vel.z * dt;

    // If we just jumped, nudge the capsule up by collisionSkin * 2 to clear
    // the floor surface before collision resolution runs. Without this,
    // the resolver re-detects the floor and pushes the capsule back down,
    // which then zeros the jump velocity.
    if (justJumped) {
        cy += config.collisionSkin * 4;
    }

    // --- Collision detection and resolution ---
    let collisionSource = isSolidAt;
    const useReusableSubstep = _substepDepth === 0 && isSolidAt && typeof isSolidAt.getColliders === 'function';
    if (useReusableSubstep) {
        const r = config.capsuleRadius;
        const marginXZ = 0.75;
        const marginY = 0.9;
        _substepQMinX = Math.min(pos.x, cx) - r - marginXZ;
        _substepQMaxX = Math.max(pos.x, cx) + r + marginXZ;
        _substepQMinY = Math.min(pos.y, cy) - hh - marginY;
        _substepQMaxY = Math.max(pos.y, cy) + hh + marginY;
        _substepQMinZ = Math.min(pos.z, cz) - r - marginXZ;
        _substepQMaxZ = Math.max(pos.z, cz) + r + marginXZ;
        _substepQueryBounds.minX = _substepQMinX;
        _substepQueryBounds.maxX = _substepQMaxX;
        _substepQueryBounds.minY = _substepQMinY;
        _substepQueryBounds.maxY = _substepQMaxY;
        _substepQueryBounds.minZ = _substepQMinZ;
        _substepQueryBounds.maxZ = _substepQMaxZ;
        _substepOuterSource = isSolidAt;
        _substepOuterCandidates = isSolidAt.getColliders(_substepQueryBounds);
        collisionSource = _reusableSubstepSource;
    }

    _substepDepth++;
    let result;
    let probed = false;
    try {
        result = resolveCollisions(cx, cy, cz, config, collisionSource, pos);
        cx = result.x;
        cy = result.y;
        cz = result.z;

        // If collision pushed us upward (ground), zero downward velocity.
        // Skip grounding on the jump frame — we just left the ground intentionally.
        if (result.groundedThisFrame && !justJumped) {
            if (vel.y < 0) vel.y = 0;
            playerState.grounded = true;
            playerState.lastGroundedTime = time;
        } else if (!justJumped) {
            // Also do auxiliary ground probe for edge cases
            // (e.g., standing still on flat ground where capsule barely touches).
            probed = probeGrounded(cx, cy, cz, config, collisionSource);
            if (probed && vel.y <= 0) {
                playerState.grounded = true;
                playerState.lastGroundedTime = time;
                if (vel.y < 0) vel.y = 0;
            } else if (!probed) {
                playerState.grounded = false;
            }
        }
    } finally {
        _substepDepth--;
        if (useReusableSubstep) {
            _substepOuterSource = null;
            _substepOuterCandidates = null;
        }
    }

    // --- Correct velocity from collision resolution ---
    // If position was adjusted by collision, adjust velocity to match.
    // This prevents velocity from accumulating into walls.

    // If the resolved position is different from what velocity predicted,
    // it means collision pushed us — dampen velocity on that axis.
    // Skip Y velocity correction on the jump frame to prevent the floor
    // collision from killing the jump impulse.
    const predictedX = pos.x + vel.x * dt;
    const predictedZ = pos.z + vel.z * dt;

    if (Math.abs(cx - predictedX) > config.collisionSkin) {
        vel.x = 0;
    }
    if (!justJumped) {
        const predictedY = pos.y + vel.y * dt;
        if (Math.abs(cy - predictedY) > config.collisionSkin) {
            // Only zero Y velocity in the blocked direction
            if ((cy > predictedY && vel.y < 0) || (cy < predictedY && vel.y > 0)) {
                vel.y = 0;
            }
        }
    }
    if (Math.abs(cz - predictedZ) > config.collisionSkin) {
        vel.z = 0;
    }

    // --- World bounds clamping ---
    const b = config.boundXZ;
    if (cx < -b) { cx = -b; vel.x = 0; }
    if (cx > b) { cx = b; vel.x = 0; }
    if (cz < -b) { cz = -b; vel.z = 0; }
    if (cz > b) { cz = b; vel.z = 0; }
    if (cy > config.boundYMax) { cy = config.boundYMax; vel.y = 0; }

    // --- Update position ---
    pos.x = cx;
    pos.y = cy;
    pos.z = cz;
}

// --------------------------------------------------
// UTILITY
// --------------------------------------------------

// Scalar helper retained for existing callers and physics utility tests.
function moveToward(current, target, maxDelta) {
    if (Math.abs(target - current) <= maxDelta) return target;
    return current + Math.sign(target - current) * maxDelta;
}

function moveTowardVector2(currentX, currentZ, targetX, targetZ, maxDelta) {
    const deltaX = targetX - currentX;
    const deltaZ = targetZ - currentZ;
    const distance = Math.hypot(deltaX, deltaZ);
    if (distance <= maxDelta || distance === 0) {
        return { x: targetX, z: targetZ };
    }
    const scale = maxDelta / distance;
    return {
        x: currentX + deltaX * scale,
        z: currentZ + deltaZ * scale,
    };
}

function hasReachedTerminalVelocity(playerState, config = PHYSICS_CONFIG) {
    if (!playerState || playerState.grounded) return false;
    const terminal = Number(config?.terminalVelocity);
    if (!Number.isFinite(terminal) || terminal <= 0) return false;
    return playerState.velocity.y <= -(terminal - 1e-4);
}

// Create a fresh player physics state.
function createPhysicsState(spawnX, spawnY, spawnZ) {
    return {
        position: {
            x: Number.isFinite(spawnX) ? spawnX : 0,
            y: Number.isFinite(spawnY) ? spawnY : 5,
            z: Number.isFinite(spawnZ) ? spawnZ : 0,
        },
        velocity: { x: 0, y: 0, z: 0 },
        grounded: false,
        lastGroundedTime: -Infinity,
        jumpBufferTime: -Infinity,
        jumpWasPressed: false,
    };
}

// Clone a physics state (for prediction snapshots).
function clonePhysicsState(state) {
    return {
        position: { x: state.position.x, y: state.position.y, z: state.position.z },
        velocity: { x: state.velocity.x, y: state.velocity.y, z: state.velocity.z },
        grounded: state.grounded,
        lastGroundedTime: state.lastGroundedTime,
        jumpBufferTime: state.jumpBufferTime,
        jumpWasPressed: !!state.jumpWasPressed,
    };
}

// --------------------------------------------------
// EXPORTS
// --------------------------------------------------

// Support both CommonJS (Node.js server) and embedding in browser.
// When loaded via <script>, these are assigned to window.Physics.
const Physics = {
    PHYSICS_CONFIG,
    PHYSICS_DT,
    capsuleHalfHeight,
    capsuleAABB,
    capsuleVsBlock,
    capsuleVsCollider,
    resolveCollisions,
    probeGrounded,
    physicsStep,
    hasReachedTerminalVelocity,
    moveToward,
    createPhysicsState,
    clonePhysicsState,
};

if (typeof module !== "undefined" && module.exports) {
    module.exports = Physics;
}
if (typeof window !== "undefined") {
    window.Physics = Physics;
}

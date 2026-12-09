const EPSILON = 1e-7;

const _aabbOut = { entry: 0, exit: 0, startsInside: false };
const _segResult = { entry: 0, exit: 0, startsInside: false };
const _breaks = [];
const _localStart = { x: 0, y: 0, z: 0 };
const _localEnd = { x: 0, y: 0, z: 0 };
const _localMove = { x: 0, y: 0, z: 0 };
const _escapeOut = { x: 0, y: 0, z: 0 };
const _boundsTmp = [0, 0, 0, 0, 0, 0];

function writeColliderBounds(collider, out) {
    if (Number.isFinite(collider.minX) && Number.isFinite(collider.maxX) &&
        Number.isFinite(collider.minY) && Number.isFinite(collider.maxY) &&
        Number.isFinite(collider.minZ) && Number.isFinite(collider.maxZ)) {
        out[0] = collider.minX; out[1] = collider.maxX;
        out[2] = collider.minY; out[3] = collider.maxY;
        out[4] = collider.minZ; out[5] = collider.maxZ;
        return true;
    }
    if (collider.shape === 'sphere') {
        const r = collider.radius;
        out[0] = collider.x - r; out[1] = collider.x + r;
        out[2] = collider.y - r; out[3] = collider.y + r;
        out[4] = collider.z - r; out[5] = collider.z + r;
        return true;
    }
    if (collider.shape === 'cylinder') {
        const r = collider.radius;
        out[0] = collider.x - r; out[1] = collider.x + r;
        out[2] = collider.minY; out[3] = collider.maxY;
        out[4] = collider.z - r; out[5] = collider.z + r;
        return true;
    }
    return false;
}

function sphereOverlapsAabb(x, y, z, minX, maxX, minY, maxY, minZ, maxZ, radius) {
    const dx = Math.max(minX - x, 0, x - maxX);
    const dy = Math.max(minY - y, 0, y - maxY);
    const dz = Math.max(minZ - z, 0, z - maxZ);
    return dx * dx + dy * dy + dz * dz < radius * radius;
}

function segmentAabbEntryScalar(start, end, minX, maxX, minY, maxY, minZ, maxZ, radius, out) {
    let entry = 0;
    let exit = 1;

    // X
    {
        const minB = minX - radius;
        const maxB = maxX + radius;
        const d = end.x - start.x;
        if (Math.abs(d) < EPSILON) {
            if (start.x < minB || start.x > maxB) return null;
        } else {
            let near = (minB - start.x) / d;
            let far = (maxB - start.x) / d;
            if (near > far) { const tmp = near; near = far; far = tmp; }
            if (near > entry) entry = near;
            if (far < exit) exit = far;
            if (entry > exit) return null;
        }
    }
    // Y
    {
        const minB = minY - radius;
        const maxB = maxY + radius;
        const d = end.y - start.y;
        if (Math.abs(d) < EPSILON) {
            if (start.y < minB || start.y > maxB) return null;
        } else {
            let near = (minB - start.y) / d;
            let far = (maxB - start.y) / d;
            if (near > far) { const tmp = near; near = far; far = tmp; }
            if (near > entry) entry = near;
            if (far < exit) exit = far;
            if (entry > exit) return null;
        }
    }
    // Z
    {
        const minB = minZ - radius;
        const maxB = maxZ + radius;
        const d = end.z - start.z;
        if (Math.abs(d) < EPSILON) {
            if (start.z < minB || start.z > maxB) return null;
        } else {
            let near = (minB - start.z) / d;
            let far = (maxB - start.z) / d;
            if (near > far) { const tmp = near; near = far; far = tmp; }
            if (near > entry) entry = near;
            if (far < exit) exit = far;
            if (entry > exit) return null;
        }
    }

    if (exit < 0 || entry > 1) return null;
    out.entry = entry > 0 ? entry : 0;
    out.exit = exit < 1 ? exit : 1;
    out.startsInside = false;
    return out;
}

function segmentSphereEntry(start, end, center, radius, out) {
    const dx = end.x - start.x, dy = end.y - start.y, dz = end.z - start.z;
    const mx = start.x - center.x, my = start.y - center.y, mz = start.z - center.z;
    const a = dx * dx + dy * dy + dz * dz;
    const c = mx * mx + my * my + mz * mz - radius * radius;
    const b = 2 * (mx * dx + my * dy + mz * dz);
    if (c < -EPSILON) { out.entry = 0; out.exit = 1; out.startsInside = true; return out; }
    if (Math.abs(c) <= EPSILON && b >= 0) return null;
    if (a < EPSILON) return null;
    const discriminant = b * b - 4 * a * c;
    if (discriminant < 0) return null;
    const root = Math.sqrt(discriminant);
    const entry = (-b - root) / (2 * a);
    const exit = (-b + root) / (2 * a);
    if (exit < 0 || entry > 1) return null;
    out.entry = entry > 0 ? entry : 0;
    out.exit = exit < 1 ? exit : 1;
    out.startsInside = false;
    return out;
}

function segmentSphereAabbEntry(start, end, minX, maxX, minY, maxY, minZ, maxZ, radius, out) {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const dz = end.z - start.z;

    _breaks.length = 2;
    _breaks[0] = 0;
    _breaks[1] = 1;

    if (Math.abs(dx) >= EPSILON) {
        const t1 = (minX - start.x) / dx; if (t1 > 0 && t1 < 1) _breaks.push(t1);
        const t2 = (maxX - start.x) / dx; if (t2 > 0 && t2 < 1) _breaks.push(t2);
    }
    if (Math.abs(dy) >= EPSILON) {
        const t1 = (minY - start.y) / dy; if (t1 > 0 && t1 < 1) _breaks.push(t1);
        const t2 = (maxY - start.y) / dy; if (t2 > 0 && t2 < 1) _breaks.push(t2);
    }
    if (Math.abs(dz) >= EPSILON) {
        const t1 = (minZ - start.z) / dz; if (t1 > 0 && t1 < 1) _breaks.push(t1);
        const t2 = (maxZ - start.z) / dz; if (t2 > 0 && t2 < 1) _breaks.push(t2);
    }
    _breaks.sort((a, b) => a - b);

    const radiusSquared = radius * radius;
    for (let intervalIndex = 1; intervalIndex < _breaks.length; intervalIndex += 1) {
        const low = _breaks[intervalIndex - 1];
        const high = _breaks[intervalIndex];
        const midpoint = (low + high) * 0.5;
        let a = 0, b = 0, c = -radiusSquared;

        {
            const middle = start.x + dx * midpoint;
            let edge = NaN;
            if (middle < minX) edge = minX;
            else if (middle > maxX) edge = maxX;
            if (Number.isFinite(edge)) {
                const offset = start.x - edge;
                a += dx * dx;
                b += 2 * offset * dx;
                c += offset * offset;
            }
        }
        {
            const middle = start.y + dy * midpoint;
            let edge = NaN;
            if (middle < minY) edge = minY;
            else if (middle > maxY) edge = maxY;
            if (Number.isFinite(edge)) {
                const offset = start.y - edge;
                a += dy * dy;
                b += 2 * offset * dy;
                c += offset * offset;
            }
        }
        {
            const middle = start.z + dz * midpoint;
            let edge = NaN;
            if (middle < minZ) edge = minZ;
            else if (middle > maxZ) edge = maxZ;
            if (Number.isFinite(edge)) {
                const offset = start.z - edge;
                a += dz * dz;
                b += 2 * offset * dz;
                c += offset * offset;
            }
        }

        if ((a * low + b) * low + c <= EPSILON) {
            out.entry = low; out.exit = high; out.startsInside = low === 0;
            return out;
        }
        if (a < EPSILON) continue;
        const vertex = Math.max(low, Math.min(high, -b / (2 * a)));
        if ((a * vertex + b) * vertex + c > EPSILON) continue;
        const discriminant = b * b - 4 * a * c;
        if (discriminant < 0) continue;
        const root = (-b - Math.sqrt(discriminant)) / (2 * a);
        if (root <= high + EPSILON) {
            out.entry = root > low ? root : low;
            out.exit = high;
            out.startsInside = false;
            return out;
        }
    }
    return null;
}

function cameraSphereOverlapsCollider(x, y, z, collider, radius) {
    if (collider.shape === 'orientedBox') {
        const dx = x - collider.x;
        const dz = z - collider.z;
        const cos = Math.cos(collider.yaw), sin = Math.sin(collider.yaw);
        const lx = cos * dx - sin * dz;
        const lz = sin * dx + cos * dz;
        const [halfX, , halfZ] = collider.halfExtents;
        return sphereOverlapsAabb(lx, y, lz,
            -halfX, halfX, collider.minY, collider.maxY, -halfZ, halfZ, radius);
    }
    if (collider.shape === 'box') {
        return sphereOverlapsAabb(x, y, z,
            collider.minX, collider.maxX, collider.minY, collider.maxY,
            collider.minZ, collider.maxZ, radius);
    }
    if (collider.shape === 'sphere') {
        const dx = x - collider.x, dy = y - collider.y, dz = z - collider.z;
        const sum = radius + collider.radius;
        return dx * dx + dy * dy + dz * dz < sum * sum;
    }
    if (collider.shape === 'cylinder') {
        const radialGap = Math.max(Math.hypot(x - collider.x, z - collider.z) - collider.radius, 0);
        const verticalGap = Math.max(collider.minY - y, 0, y - collider.maxY);
        return radialGap * radialGap + verticalGap * verticalGap < radius * radius;
    }
    return writeColliderBounds(collider, _boundsTmp)
        ? sphereOverlapsAabb(x, y, z, _boundsTmp[0], _boundsTmp[1], _boundsTmp[2], _boundsTmp[3], _boundsTmp[4], _boundsTmp[5], radius)
        : false;
}

function nearestAabbEscapeDirectionInto(px, py, pz, minX, maxX, minY, maxY, minZ, maxZ, radius, mvX, mvY, mvZ, out) {
    const cx = Math.max(minX, Math.min(maxX, px));
    const cy = Math.max(minY, Math.min(maxY, py));
    const cz = Math.max(minZ, Math.min(maxZ, pz));
    const dx = px - cx, dy = py - cy, dz = pz - cz;
    const length = Math.hypot(dx, dy, dz);
    if (length > EPSILON) {
        out.x = dx / length; out.y = dy / length; out.z = dz / length;
        return out;
    }

    const g0 = px - minX + radius;
    const g1 = maxX + radius - px;
    const g2 = py - minY + radius;
    const g3 = maxY + radius - py;
    const g4 = pz - minZ + radius;
    const g5 = maxZ + radius - pz;

    let nearestGap = g0;
    if (g1 < nearestGap) nearestGap = g1;
    if (g2 < nearestGap) nearestGap = g2;
    if (g3 < nearestGap) nearestGap = g3;
    if (g4 < nearestGap) nearestGap = g4;
    if (g5 < nearestGap) nearestGap = g5;

    const tieLimit = nearestGap + 1e-5;
    let bestScore = -Infinity;
    let bx = -1, by = 0, bz = 0;

    if (g0 <= tieLimit && -mvX > bestScore) { bestScore = -mvX; bx = -1; by = 0; bz = 0; }
    if (g1 <= tieLimit && mvX > bestScore) { bestScore = mvX; bx = 1; by = 0; bz = 0; }
    if (g2 <= tieLimit && -mvY > bestScore) { bestScore = -mvY; bx = 0; by = -1; bz = 0; }
    if (g3 <= tieLimit && mvY > bestScore) { bestScore = mvY; bx = 0; by = 1; bz = 0; }
    if (g4 <= tieLimit && -mvZ > bestScore) { bestScore = -mvZ; bx = 0; by = 0; bz = -1; }
    if (g5 <= tieLimit && mvZ > bestScore) { bestScore = mvZ; bx = 0; by = 0; bz = 1; }

    out.x = bx; out.y = by; out.z = bz;
    return out;
}

function movesOutOfInitialOverlap(start, end, collider, radius) {
    const mvX = end.x - start.x, mvY = end.y - start.y, mvZ = end.z - start.z;
    const moveLen = Math.hypot(mvX, mvY, mvZ);
    if (moveLen < EPSILON) return false;
    let ex = 0, ey = 0, ez = 0;
    if (collider.shape === 'sphere') {
        const dx = start.x - collider.x, dy = start.y - collider.y, dz = start.z - collider.z;
        const length = Math.hypot(dx, dy, dz);
        if (length > EPSILON) { ex = dx / length; ey = dy / length; ez = dz / length; }
        else { ex = mvX; ey = mvY; ez = mvZ; }
    } else if (collider.shape === 'cylinder') {
        const dx = start.x - collider.x, dz = start.z - collider.z;
        const radialLength = Math.hypot(dx, dz);
        const insideCore = radialLength <= collider.radius && start.y >= collider.minY && start.y <= collider.maxY;
        if (insideCore) {
            const hMoveLen = Math.hypot(mvX, mvZ);
            const rx = radialLength > EPSILON ? dx / radialLength : (hMoveLen > EPSILON ? mvX / hMoveLen : 1);
            const rz = radialLength > EPSILON ? dz / radialLength : (hMoveLen > EPSILON ? mvZ / hMoveLen : 0);
            const g0 = collider.radius + radius - radialLength;
            const g1 = collider.maxY + radius - start.y;
            const g2 = start.y - collider.minY + radius;
            let nearestGap = g0;
            if (g1 < nearestGap) nearestGap = g1;
            if (g2 < nearestGap) nearestGap = g2;
            const tieLimit = nearestGap + 1e-5;
            let bestScore = -Infinity;
            const s0 = mvX * rx + mvZ * rz;
            if (g0 <= tieLimit && s0 > bestScore) { bestScore = s0; ex = rx; ey = 0; ez = rz; }
            if (g1 <= tieLimit && mvY > bestScore) { bestScore = mvY; ex = 0; ey = 1; ez = 0; }
            if (g2 <= tieLimit && -mvY > bestScore) { bestScore = -mvY; ex = 0; ey = -1; ez = 0; }
        } else {
            const closestRadius = Math.min(collider.radius, radialLength);
            const cx = radialLength > EPSILON ? collider.x + dx / radialLength * closestRadius : collider.x;
            const cy = Math.max(collider.minY, Math.min(collider.maxY, start.y));
            const cz = radialLength > EPSILON ? collider.z + dz / radialLength * closestRadius : collider.z;
            const vx = start.x - cx, vy = start.y - cy, vz = start.z - cz;
            const length = Math.hypot(vx, vy, vz);
            if (length > EPSILON) { ex = vx / length; ey = vy / length; ez = vz / length; }
            else { ex = mvX; ey = mvY; ez = mvZ; }
        }
    } else if (collider.shape === 'orientedBox') {
        const sdx = start.x - collider.x, sdz = start.z - collider.z;
        const edx = end.x - collider.x, edz = end.z - collider.z;
        const cos = Math.cos(collider.yaw), sin = Math.sin(collider.yaw);
        const lpx = cos * sdx - sin * sdz, lpz = sin * sdx + cos * sdz;
        const lex = cos * edx - sin * edz, lez = sin * edx + cos * edz;
        const [halfX, , halfZ] = collider.halfExtents;
        nearestAabbEscapeDirectionInto(
            lpx, start.y, lpz,
            -halfX, halfX, collider.minY, collider.maxY, -halfZ, halfZ,
            radius, lex - lpx, mvY, lez - lpz, _escapeOut
        );
        ex = cos * _escapeOut.x + sin * _escapeOut.z;
        ey = _escapeOut.y;
        ez = -sin * _escapeOut.x + cos * _escapeOut.z;
    } else {
        if (!writeColliderBounds(collider, _boundsTmp)) return false;
        nearestAabbEscapeDirectionInto(
            start.x, start.y, start.z,
            _boundsTmp[0], _boundsTmp[1], _boundsTmp[2], _boundsTmp[3], _boundsTmp[4], _boundsTmp[5],
            radius, mvX, mvY, mvZ, _escapeOut
        );
        ex = _escapeOut.x; ey = _escapeOut.y; ez = _escapeOut.z;
    }
    return mvX * ex + mvY * ey + mvZ * ez > EPSILON;
}

function segmentColliderEntry(start, end, collider, radius, out) {
    if (collider.shape === 'sphere') {
        return segmentSphereEntry(start, end, collider, Math.max(0, collider.radius) + radius, out);
    }
    if (collider.shape === 'cylinder') {
        const radialRadius = collider.radius + radius;
        if (!segmentAabbEntryScalar(
            start, end,
            collider.x - radialRadius, collider.x + radialRadius,
            collider.minY - radius, collider.maxY + radius,
            collider.z - radialRadius, collider.z + radialRadius,
            0, _aabbOut
        )) return null;
        const dx = end.x - start.x, dz = end.z - start.z;
        const mx = start.x - collider.x, mz = start.z - collider.z;
        const a = dx * dx + dz * dz;
        const b = 2 * (mx * dx + mz * dz);
        const c = mx * mx + mz * mz - radialRadius * radialRadius;
        let radialEntry = 0, radialExit = 1;
        if (a < EPSILON) {
            if (c > 0) return null;
        } else {
            const discriminant = b * b - 4 * a * c;
            if (discriminant < 0) return null;
            const root = Math.sqrt(discriminant);
            radialEntry = Math.max(0, (-b - root) / (2 * a));
            radialExit = Math.min(1, (-b + root) / (2 * a));
            if (radialEntry > radialExit) return null;
        }
        const vertical = segmentAabbEntryScalar(
            start, end,
            -Infinity, Infinity, collider.minY, collider.maxY, -Infinity, Infinity,
            radius, _aabbOut
        );
        if (!vertical) return null;
        const entry = Math.max(radialEntry, vertical.entry);
        const exit = Math.min(radialExit, vertical.exit);
        if (entry > exit) return null;
        out.entry = entry;
        out.exit = exit;
        out.startsInside = cameraSphereOverlapsCollider(start.x, start.y, start.z, collider, radius);
        return out;
    }
    if (collider.shape === 'orientedBox') {
        const sdx = start.x - collider.x, sdz = start.z - collider.z;
        const edx = end.x - collider.x, edz = end.z - collider.z;
        const cos = Math.cos(collider.yaw), sin = Math.sin(collider.yaw);
        _localStart.x = cos * sdx - sin * sdz; _localStart.y = start.y; _localStart.z = sin * sdx + cos * sdz;
        _localEnd.x = cos * edx - sin * edz; _localEnd.y = end.y; _localEnd.z = sin * edx + cos * edz;
        const [halfX, , halfZ] = collider.halfExtents;
        const interval = segmentSphereAabbEntry(
            _localStart, _localEnd,
            -halfX, halfX, collider.minY, collider.maxY, -halfZ, halfZ,
            radius, out
        );
        if (!interval) return null;
        interval.startsInside = sphereOverlapsAabb(
            _localStart.x, _localStart.y, _localStart.z,
            -halfX, halfX, collider.minY, collider.maxY, -halfZ, halfZ, radius
        );
        return interval;
    }

    if (!writeColliderBounds(collider, _boundsTmp)) return null;
    const interval = segmentSphereAabbEntry(
        start, end,
        _boundsTmp[0], _boundsTmp[1], _boundsTmp[2], _boundsTmp[3], _boundsTmp[4], _boundsTmp[5],
        radius, out
    );
    if (!interval) return null;
    interval.startsInside = sphereOverlapsAabb(
        start.x, start.y, start.z,
        _boundsTmp[0], _boundsTmp[1], _boundsTmp[2], _boundsTmp[3], _boundsTmp[4], _boundsTmp[5], radius
    );
    return interval;
}

export function cameraSphereOverlaps(x, y, z, collider, radius) {
    if (Array.isArray(collider)) {
        for (let i = 0; i < collider.length; i++) {
            if (cameraSphereOverlapsCollider(x, y, z, collider[i], radius)) return true;
        }
        return false;
    }
    return cameraSphereOverlapsCollider(x, y, z, collider, radius);
}

export function firstCameraSphereHit(start, end, colliders, radius, _step = 0.08, { allowInitialOverlap = false } = {}) {
    const length = Math.hypot(end.x - start.x, end.y - start.y, end.z - start.z);
    let bestDistance = Infinity;
    let bestCollider = null;
    for (let i = 0; i < colliders.length; i++) {
        const collider = colliders[i];
        if (writeColliderBounds(collider, _boundsTmp)) {
            if (!segmentAabbEntryScalar(
                start, end,
                _boundsTmp[0], _boundsTmp[1], _boundsTmp[2], _boundsTmp[3], _boundsTmp[4], _boundsTmp[5],
                radius, _aabbOut
            )) continue;
        }
        const interval = segmentColliderEntry(start, end, collider, radius, _segResult);
        if (!interval) continue;
        if (allowInitialOverlap && interval.startsInside &&
            movesOutOfInitialOverlap(start, end, collider, radius)) continue;
        const distance = interval.entry * length;
        if (!bestCollider || distance < bestDistance - 1e-6) {
            bestDistance = distance;
            bestCollider = collider;
        }
    }
    return bestCollider
        ? { blocked: true, distance: bestDistance, collider: bestCollider }
        : { blocked: false, distance: length, collider: null };
}

function candidateKey(offsetRight, offsetUp, retraction) {
    return [offsetRight, offsetUp, retraction].map((value) => Number(value.toFixed(3))).join(':');
}

export function positionCameraCandidate(pivot, boomDirection, cameraRight, cameraUp, candidate) {
    return {
        x: pivot.x + boomDirection.x * candidate.length
            + cameraRight.x * candidate.right + cameraUp.x * candidate.up,
        y: pivot.y + boomDirection.y * candidate.length
            + cameraRight.y * candidate.right + cameraUp.y * candidate.up,
        z: pivot.z + boomDirection.z * candidate.length
            + cameraRight.z * candidate.right + cameraUp.z * candidate.up,
    };
}

export function generateCameraCandidates({
    idealLength,
    maxHorizontalOffset = 1.4,
    maxVerticalOffset = 1.2,
    candidateStep = 0.35,
    minBoomLength = 0.55,
    retractionStep = 0.5,
}) {
    const safeStep = Math.max(EPSILON, candidateStep);
    const offsets = [{ right: 0, up: 0 }];
    const maxOffset = Math.max(maxHorizontalOffset, maxVerticalOffset);
    const ringCount = Math.ceil(maxOffset / safeStep);
    const directions = [
        [1, 0], [0.70710678, 0.70710678], [0, 1], [-0.70710678, 0.70710678],
        [-1, 0], [-0.70710678, -0.70710678], [0, -1], [0.70710678, -0.70710678],
    ];
    for (let ring = 1; ring <= ringCount; ring += 1) {
        const distance = Math.min(ring * safeStep, maxOffset);
        for (const [rightDir, upDir] of directions) {
            const right = rightDir * distance;
            const up = upDir * distance;
            if (Math.abs(right) > maxHorizontalOffset + EPSILON
                || Math.abs(up) > maxVerticalOffset + EPSILON) continue;
            if (offsets.some((offset) => Math.hypot(offset.right - right, offset.up - up) < EPSILON)) continue;
            offsets.push({ right, up });
        }
    }

    const maxRetraction = Math.max(0, idealLength - minBoomLength);
    const retractions = [0];
    for (let retraction = retractionStep; retraction < maxRetraction; retraction += retractionStep) {
        retractions.push(retraction);
    }
    if (maxRetraction > EPSILON) retractions.push(maxRetraction);

    const candidates = [];
    for (const retraction of retractions) {
        for (const offset of offsets) {
            candidates.push({
                ...offset,
                retraction,
                length: idealLength - retraction,
                key: candidateKey(offset.right, offset.up, retraction),
            });
        }
    }
    return candidates;
}

function candidateScore(candidate, evaluation, previous, weights) {
    const missingTargets = Math.max(0, evaluation.totalTargets - evaluation.visibleTargets);
    const offsetDistance = Math.hypot(candidate.right, candidate.up);
    const previousOffsetDistance = previous
        ? Math.hypot(candidate.right - previous.right, candidate.up - previous.up)
            + Math.abs(candidate.retraction - previous.retraction)
        : 0;
    return missingTargets * weights.visibility
        + candidate.retraction * weights.retraction
        + offsetDistance * weights.offset
        + offsetDistance * offsetDistance * weights.offsetSquared
        + previousOffsetDistance * weights.temporal;
}

export function chooseCameraCandidate(candidates, evaluateCandidate, {
    previousKey = null,
    switchHysteresis = 0.35,
    weights = {},
} = {}) {
    const scoreWeights = {
        visibility: 24,
        retraction: 4,
        offset: 0.9,
        offsetSquared: 0.15,
        temporal: 0.8,
        ...weights,
    };
    const previousCandidate = candidates.find((candidate) => candidate.key === previousKey) || null;
    let best = null;
    let previousFeasible = null;
    for (const candidate of candidates) {
        const evaluation = evaluateCandidate(candidate);
        if (!evaluation?.feasible) continue;
        const score = candidateScore(candidate, evaluation, previousCandidate, scoreWeights);
        const scored = { ...candidate, ...evaluation, score };
        if (candidate.key === previousKey) previousFeasible = scored;
        if (!best || score < best.score - EPSILON) best = scored;
    }

    if (!best) return null;
    if (previousFeasible && previousFeasible.key !== best.key
        && previousFeasible.score <= best.score + Math.max(0, switchHysteresis)) {
        return previousFeasible;
    }
    return best;
}

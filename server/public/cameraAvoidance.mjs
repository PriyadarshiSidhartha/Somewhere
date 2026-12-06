const EPSILON = 1e-7;

function colliderBounds(collider) {
    if ([collider.minX, collider.maxX, collider.minY, collider.maxY, collider.minZ, collider.maxZ]
        .every(Number.isFinite)) {
        return [collider.minX, collider.maxX, collider.minY, collider.maxY, collider.minZ, collider.maxZ];
    }
    if (collider.shape === 'sphere') {
        const r = collider.radius;
        return [collider.x - r, collider.x + r, collider.y - r, collider.y + r,
            collider.z - r, collider.z + r];
    }
    if (collider.shape === 'cylinder') {
        const r = collider.radius;
        return [collider.x - r, collider.x + r, collider.minY, collider.maxY,
            collider.z - r, collider.z + r];
    }
    return null;
}

function sphereOverlapsAabb(x, y, z, minX, maxX, minY, maxY, minZ, maxZ, radius) {
    const dx = Math.max(minX - x, 0, x - maxX);
    const dy = Math.max(minY - y, 0, y - maxY);
    const dz = Math.max(minZ - z, 0, z - maxZ);
    return dx * dx + dy * dy + dz * dz < radius * radius;
}

function segmentAabbEntry(start, end, bounds, radius) {
    const [minX, maxX, minY, maxY, minZ, maxZ] = bounds;
    const mins = [minX - radius, minY - radius, minZ - radius];
    const maxs = [maxX + radius, maxY + radius, maxZ + radius];
    const origin = [start.x, start.y, start.z];
    const delta = [end.x - start.x, end.y - start.y, end.z - start.z];
    let entry = 0;
    let exit = 1;
    for (let axis = 0; axis < 3; axis += 1) {
        if (Math.abs(delta[axis]) < EPSILON) {
            if (origin[axis] < mins[axis] || origin[axis] > maxs[axis]) return null;
            continue;
        }
        let near = (mins[axis] - origin[axis]) / delta[axis];
        let far = (maxs[axis] - origin[axis]) / delta[axis];
        if (near > far) [near, far] = [far, near];
        entry = Math.max(entry, near);
        exit = Math.min(exit, far);
        if (entry > exit) return null;
    }
    if (exit < 0 || entry > 1) return null;
    return { entry: Math.max(0, entry), exit: Math.min(1, exit) };
}

function segmentSphereEntry(start, end, center, radius) {
    const dx = end.x - start.x, dy = end.y - start.y, dz = end.z - start.z;
    const mx = start.x - center.x, my = start.y - center.y, mz = start.z - center.z;
    const a = dx * dx + dy * dy + dz * dz;
    const c = mx * mx + my * my + mz * mz - radius * radius;
    const b = 2 * (mx * dx + my * dy + mz * dz);
    if (c < -EPSILON) return { entry: 0, exit: 1, startsInside: true };
    if (Math.abs(c) <= EPSILON && b >= 0) return null;
    if (a < EPSILON) return null;
    const discriminant = b * b - 4 * a * c;
    if (discriminant < 0) return null;
    const root = Math.sqrt(discriminant);
    const entry = (-b - root) / (2 * a);
    const exit = (-b + root) / (2 * a);
    if (exit < 0 || entry > 1) return null;
    return { entry: Math.max(0, entry), exit: Math.min(1, exit), startsInside: false };
}

function segmentSphereAabbEntry(start, end, bounds, radius) {
    const mins = [bounds[0], bounds[2], bounds[4]];
    const maxs = [bounds[1], bounds[3], bounds[5]];
    const origin = [start.x, start.y, start.z];
    const delta = [end.x - start.x, end.y - start.y, end.z - start.z];
    const breaks = [0, 1];
    for (let axis = 0; axis < 3; axis += 1) {
        if (Math.abs(delta[axis]) < EPSILON) continue;
        for (const edge of [mins[axis], maxs[axis]]) {
            const t = (edge - origin[axis]) / delta[axis];
            if (t > 0 && t < 1) breaks.push(t);
        }
    }
    breaks.sort((a, b) => a - b);

    const radiusSquared = radius * radius;
    for (let intervalIndex = 1; intervalIndex < breaks.length; intervalIndex += 1) {
        const low = breaks[intervalIndex - 1];
        const high = breaks[intervalIndex];
        const midpoint = (low + high) * 0.5;
        let a = 0, b = 0, c = -radiusSquared;
        for (let axis = 0; axis < 3; axis += 1) {
            const middle = origin[axis] + delta[axis] * midpoint;
            let edge = null;
            if (middle < mins[axis]) edge = mins[axis];
            else if (middle > maxs[axis]) edge = maxs[axis];
            if (edge === null) continue;
            const offset = origin[axis] - edge;
            a += delta[axis] * delta[axis];
            b += 2 * offset * delta[axis];
            c += offset * offset;
        }

        const evaluate = (t) => (a * t + b) * t + c;
        if (evaluate(low) <= EPSILON) return { entry: low, exit: high, startsInside: low === 0 };
        if (a < EPSILON) continue;
        const vertex = Math.max(low, Math.min(high, -b / (2 * a)));
        if (evaluate(vertex) > EPSILON) continue;
        const discriminant = b * b - 4 * a * c;
        if (discriminant < 0) continue;
        const root = (-b - Math.sqrt(discriminant)) / (2 * a);
        if (root <= high + EPSILON) return { entry: Math.max(low, root), exit: high, startsInside: false };
    }
    return null;
}

function localizePoint(point, collider) {
    const dx = point.x - collider.x;
    const dz = point.z - collider.z;
    const cos = Math.cos(collider.yaw), sin = Math.sin(collider.yaw);
    return { x: cos * dx - sin * dz, y: point.y, z: sin * dx + cos * dz };
}

function cameraSphereOverlapsCollider(x, y, z, collider, radius) {
    if (collider.shape === 'orientedBox') {
        const local = localizePoint({ x, y, z }, collider);
        const [halfX, , halfZ] = collider.halfExtents;
        return sphereOverlapsAabb(local.x, local.y, local.z,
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
    const bounds = colliderBounds(collider);
    return bounds ? sphereOverlapsAabb(x, y, z, ...bounds, radius) : false;
}

function nearestAabbEscapeDirection(point, minX, maxX, minY, maxY, minZ, maxZ, radius, movement) {
    const closest = {
        x: Math.max(minX, Math.min(maxX, point.x)),
        y: Math.max(minY, Math.min(maxY, point.y)),
        z: Math.max(minZ, Math.min(maxZ, point.z)),
    };
    let direction = { x: point.x - closest.x, y: point.y - closest.y, z: point.z - closest.z };
    let length = Math.hypot(direction.x, direction.y, direction.z);
    if (length > EPSILON) {
        return { x: direction.x / length, y: direction.y / length, z: direction.z / length };
    }

    const exits = [
        { gap: point.x - minX + radius, x: -1, y: 0, z: 0 },
        { gap: maxX + radius - point.x, x: 1, y: 0, z: 0 },
        { gap: point.y - minY + radius, x: 0, y: -1, z: 0 },
        { gap: maxY + radius - point.y, x: 0, y: 1, z: 0 },
        { gap: point.z - minZ + radius, x: 0, y: 0, z: -1 },
        { gap: maxZ + radius - point.z, x: 0, y: 0, z: 1 },
    ];
    exits.sort((a, b) => a.gap - b.gap
        || (movement.x * b.x + movement.y * b.y + movement.z * b.z)
            - (movement.x * a.x + movement.y * a.y + movement.z * a.z));
    const nearestGap = exits[0].gap;
    const tied = exits.filter((exit) => exit.gap <= nearestGap + 1e-5);
    tied.sort((a, b) => (movement.x * b.x + movement.y * b.y + movement.z * b.z)
        - (movement.x * a.x + movement.y * a.y + movement.z * a.z));
    return { x: tied[0].x, y: tied[0].y, z: tied[0].z };
}

function movesOutOfInitialOverlap(start, end, collider, radius) {
    const movement = { x: end.x - start.x, y: end.y - start.y, z: end.z - start.z };
    if (Math.hypot(movement.x, movement.y, movement.z) < EPSILON) return false;
    let escape;
    if (collider.shape === 'sphere') {
        const dx = start.x - collider.x, dy = start.y - collider.y, dz = start.z - collider.z;
        const length = Math.hypot(dx, dy, dz);
        escape = length > EPSILON
            ? { x: dx / length, y: dy / length, z: dz / length }
            : { x: movement.x, y: movement.y, z: movement.z };
    } else if (collider.shape === 'cylinder') {
        const dx = start.x - collider.x, dz = start.z - collider.z;
        const radialLength = Math.hypot(dx, dz);
        const insideCore = radialLength <= collider.radius && start.y >= collider.minY && start.y <= collider.maxY;
        if (insideCore) {
            const radialEscapeX = radialLength > EPSILON ? dx / radialLength
                : Math.hypot(movement.x, movement.z) > EPSILON
                    ? movement.x / Math.hypot(movement.x, movement.z) : 1;
            const radialEscapeZ = radialLength > EPSILON ? dz / radialLength
                : Math.hypot(movement.x, movement.z) > EPSILON
                    ? movement.z / Math.hypot(movement.x, movement.z) : 0;
            const exits = [
                { gap: collider.radius + radius - radialLength,
                    x: radialEscapeX, y: 0, z: radialEscapeZ },
                { gap: collider.maxY + radius - start.y, x: 0, y: 1, z: 0 },
                { gap: start.y - collider.minY + radius, x: 0, y: -1, z: 0 },
            ];
            exits.sort((a, b) => a.gap - b.gap);
            const nearestGap = exits[0].gap;
            const tied = exits.filter((exit) => exit.gap <= nearestGap + 1e-5);
            tied.sort((a, b) => movement.x * b.x + movement.y * b.y + movement.z * b.z
                - (movement.x * a.x + movement.y * a.y + movement.z * a.z));
            escape = tied[0];
        } else {
            const closestRadius = Math.min(collider.radius, radialLength);
            const closest = radialLength > EPSILON
                ? { x: collider.x + dx / radialLength * closestRadius,
                    y: Math.max(collider.minY, Math.min(collider.maxY, start.y)),
                    z: collider.z + dz / radialLength * closestRadius }
                : { x: collider.x, y: Math.max(collider.minY, Math.min(collider.maxY, start.y)), z: collider.z };
            const vx = start.x - closest.x, vy = start.y - closest.y, vz = start.z - closest.z;
            const length = Math.hypot(vx, vy, vz);
            escape = length > EPSILON ? { x: vx / length, y: vy / length, z: vz / length } : movement;
        }
    } else {
        let point = start;
        let bounds = colliderBounds(collider);
        let rotateBack = null;
        if (collider.shape === 'orientedBox') {
            point = localizePoint(start, collider);
            const [halfX, , halfZ] = collider.halfExtents;
            bounds = [-halfX, halfX, collider.minY, collider.maxY, -halfZ, halfZ];
            const cos = Math.cos(collider.yaw), sin = Math.sin(collider.yaw);
            rotateBack = (v) => ({ x: cos * v.x + sin * v.z, y: v.y, z: -sin * v.x + cos * v.z });
        }
        if (!bounds) return false;
        const localMovement = collider.shape === 'orientedBox'
            ? localizePoint({ x: end.x, y: end.y, z: end.z }, collider)
            : end;
        const delta = { x: localMovement.x - point.x, y: localMovement.y - point.y, z: localMovement.z - point.z };
        escape = nearestAabbEscapeDirection(point, bounds[0], bounds[1], bounds[2], bounds[3],
            bounds[4], bounds[5], radius, delta);
        if (rotateBack) escape = rotateBack(escape);
    }
    return movement.x * escape.x + movement.y * escape.y + movement.z * escape.z > EPSILON;
}

function segmentColliderEntry(start, end, collider, radius) {
    if (collider.shape === 'sphere') {
        return segmentSphereEntry(start, end, collider,
            Math.max(0, collider.radius) + radius);
    }
    if (collider.shape === 'cylinder') {
        // The rounded cylinder sweep is conservatively bounded by the expanded
        // cylinder. Its small cap-corner margin favors clearance over clipping.
        const radialRadius = collider.radius + radius;
        const bounds = [
            collider.x - radialRadius, collider.x + radialRadius,
            collider.minY - radius, collider.maxY + radius,
            collider.z - radialRadius, collider.z + radialRadius,
        ];
        const broad = segmentAabbEntry(start, end, bounds, 0);
        if (!broad) return null;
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
        const vertical = segmentAabbEntry(start, end,
            [-Infinity, Infinity, collider.minY, collider.maxY, -Infinity, Infinity], radius);
        if (!vertical) return null;
        const entry = Math.max(radialEntry, vertical.entry);
        const exit = Math.min(radialExit, vertical.exit);
        return entry <= exit ? { entry, exit, startsInside: cameraSphereOverlapsCollider(
            start.x, start.y, start.z, collider, radius
        ) } : null;
    }

    let localStart = start, localEnd = end;
    let bounds = colliderBounds(collider);
    if (collider.shape === 'orientedBox') {
        localStart = localizePoint(start, collider);
        localEnd = localizePoint(end, collider);
        const [halfX, , halfZ] = collider.halfExtents;
        bounds = [-halfX, halfX, collider.minY, collider.maxY, -halfZ, halfZ];
    }
    if (!bounds) return null;
    const interval = segmentSphereAabbEntry(localStart, localEnd, bounds, radius);
    if (!interval) return null;
    return {
        ...interval,
        startsInside: cameraSphereOverlapsCollider(start.x, start.y, start.z, collider, radius),
    };
}

export function cameraSphereOverlaps(x, y, z, collider, radius) {
    if (Array.isArray(collider)) {
        return collider.some((entry) => cameraSphereOverlapsCollider(x, y, z, entry, radius));
    }
    return cameraSphereOverlapsCollider(x, y, z, collider, radius);
}

export function firstCameraSphereHit(start, end, colliders, radius, _step = 0.08, { allowInitialOverlap = false } = {}) {
    const length = Math.hypot(end.x - start.x, end.y - start.y, end.z - start.z);
    let nearest = null;
    for (const collider of colliders) {
        const bounds = colliderBounds(collider);
        if (bounds && !segmentAabbEntry(start, end, bounds, radius)) continue;
        const interval = segmentColliderEntry(start, end, collider, radius);
        if (!interval) continue;
        if (allowInitialOverlap && interval.startsInside
            && movesOutOfInitialOverlap(start, end, collider, radius)) continue;
        const distance = interval.entry * length;
        if (!nearest || distance < nearest.distance - 1e-6) nearest = { distance, collider };
    }
    return nearest ? { blocked: true, ...nearest } : { blocked: false, distance: length, collider: null };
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

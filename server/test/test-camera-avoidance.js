const assert = require('node:assert/strict');

async function main() {
    const {
        generateCameraCandidates,
        chooseCameraCandidate,
        cameraSphereOverlaps,
        firstCameraSphereHit,
        positionCameraCandidate,
    } = await import('../public/cameraAvoidance.mjs');

    const box = (minX, maxX, minY, maxY, minZ, maxZ) => ({
        shape: 'box', minX, maxX, minY, maxY, minZ, maxZ,
    });

    const candidates = generateCameraCandidates({
        idealLength: 4.25,
        maxHorizontalOffset: 0.9,
        maxVerticalOffset: 0.75,
        candidateStep: 0.3,
        minBoomLength: 0.55,
        retractionStep: 0.5,
    });
    assert(candidates.length > 30, 'candidate set includes combined lateral and vertical alternatives');
    assert(candidates.some((candidate) => candidate.right > 0 && candidate.up > 0), 'includes right-and-up alternatives');
    assert(candidates.some((candidate) => candidate.right < 0 && candidate.up < 0), 'includes left-and-down alternatives');
    assert(candidates.every((candidate) => Math.abs(candidate.right) <= 0.9 + 1e-6), 'respects horizontal bound');
    assert(candidates.every((candidate) => Math.abs(candidate.up) <= 0.75 + 1e-6), 'respects vertical bound');
    assert(candidates.every((candidate) => candidate.length >= 0.55 - 1e-6), 'respects minimum boom length');

    const side = candidates.find((candidate) => candidate.right > 0.3 && candidate.up === 0 && candidate.retraction === 0);
    const center = candidates.find((candidate) => candidate.right === 0 && candidate.up === 0 && candidate.retraction === 0);
    assert(side && center, 'has centered and side candidates at full distance');

    const picksVisibleAlternative = chooseCameraCandidate([center, side], (candidate) => ({
        feasible: candidate.key === side.key,
        visibleTargets: 4,
        totalTargets: 4,
    }));
    assert.equal(picksVisibleAlternative.key, side.key, 'rejects colliding center and selects reachable side view');

    const fullLength = { ...side, key: 'full', retraction: 0, right: 0.4, up: 0 };
    const retracted = { ...side, key: 'short', retraction: 0.5, right: 0, up: 0 };
    const preservesDistance = chooseCameraCandidate([fullLength, retracted], () => ({
        feasible: true,
        visibleTargets: 4,
        totalTargets: 4,
    }));
    assert.equal(preservesDistance.key, 'full', 'prefers a full-length alternative over retracting');

    const retainedSide = chooseCameraCandidate([center, side], (candidate) => ({
        feasible: true,
        visibleTargets: 4,
        totalTargets: 4,
    }), { previousKey: side.key, switchHysteresis: 0.5 });
    assert.equal(retainedSide.key, side.key, 'hysteresis retains a similarly good prior candidate');

    const noCandidate = chooseCameraCandidate([center, side], () => ({ feasible: false }));
    assert.equal(noCandidate, null, 'reports when every transition is unsafe');

    const wall = box(-0.2, 0.2, -1, 2, -0.2, 0.2);
    assert(cameraSphereOverlaps(0, 0, 0, wall, 0.22), 'camera-sized probe detects wall penetration');
    const blockedTransition = firstCameraSphereHit(
        { x: -2, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }, [wall], 0.22, 0.05
    );
    assert(blockedTransition.blocked, 'rejects a candidate whose travel path crosses a wall');
    assert(blockedTransition.distance < 2, 'reports collision before the clear endpoint beyond the wall');

    const doorway = [
        box(-1.4, -0.5, 0, 2.5, -0.2, 0.2),
        box(0.5, 1.4, 0, 2.5, -0.2, 0.2),
        box(-0.5, 0.5, 2.1, 2.5, -0.2, 0.2),
    ];
    assert(!firstCameraSphereHit(
        { x: 0, y: 1.2, z: -2 }, { x: 0, y: 1.2, z: 2 }, doorway, 0.22, 0.05
    ).blocked, 'camera sphere can pass through a doorway with adequate clearance');
    assert(firstCameraSphereHit(
        { x: 0, y: 1.2, z: -2 }, { x: 0.65, y: 1.2, z: 2 }, doorway, 0.22, 0.05
    ).blocked, 'door jamb rejects a side candidate that is too close to the frame');

    const ceiling = box(-2, 2, 1.5, 1.8, -2, 2);
    assert(firstCameraSphereHit(
        { x: 0, y: 1.0, z: 0 }, { x: 0, y: 1.7, z: 0 }, [ceiling], 0.22, 0.05
    ).blocked, 'camera sphere rejects a path into a low ceiling');
    assert(!firstCameraSphereHit(
        { x: 0, y: 1.0, z: 0 }, { x: 0, y: 0.7, z: 0 }, [ceiling], 0.22, 0.05
    ).blocked, 'camera may choose a safe downward alternative beneath a ceiling');

    // Exact volume checks avoid treating diagonal space beside a wall corner
    // as occupied, while continuous sweeps still catch thin obstacles.
    const cornerBlock = box(0, 1, 0, 1, 0, 1);
    assert(!cameraSphereOverlaps(-0.15, -0.15, 0.5, cornerBlock, 0.2),
        'rounded camera volume clears a diagonal box corner');
    assert(firstCameraSphereHit(
        { x: -1, y: 0.5, z: 0.5 }, { x: 1, y: 0.5, z: 0.5 },
        [box(-0.01, 0.01, 0, 1, 0, 1)], 0.01
    ).blocked, 'continuous sweep detects a thin panel that falls between coarse samples');

    const startingWall = box(-0.5, 0.5, -1, 2, -0.5, 0.5);
    const laterWall = box(1.5, 2, -1, 2, -0.5, 0.5);
    const recoveryPath = firstCameraSphereHit(
        { x: 0, y: 0, z: 0 }, { x: 3, y: 0, z: 0 }, [startingWall, laterWall], 0.22,
        0.08, { allowInitialOverlap: true }
    );
    assert(recoveryPath.blocked && recoveryPath.collider === laterWall,
        'starting-overlap recovery can exit one obstacle but still catches a later one');
    assert(firstCameraSphereHit(
        { x: 0, y: 0, z: 0 }, { x: 3, y: 0, z: 0 }, [startingWall], 0.22,
        0.08, { allowInitialOverlap: true }
    ).blocked === false, 'an embedded camera may recover through the nearest clear face');
    assert(firstCameraSphereHit(
        { x: 0.3, y: 0, z: 0 }, { x: -3, y: 0, z: 0 }, [startingWall], 0.22,
        0.08, { allowInitialOverlap: true }
    ).blocked, 'an embedded camera cannot recover through the far side of the same wall');

    const sphere = { shape: 'sphere', x: 0, y: 0, z: 0, radius: 0.5 };
    assert(cameraSphereOverlaps(0.6, 0, 0, sphere, 0.22), 'sphere collider blocks the camera volume');
    assert(!cameraSphereOverlaps(0.6, 0.6, 0, sphere, 0.22), 'sphere volume does not use a false AABB corner hit');
    assert(firstCameraSphereHit(
        { x: -0.72, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, [sphere], 0.22
    ).blocked, 'a camera touching a sphere cannot move inward through it');
    assert(!firstCameraSphereHit(
        { x: -0.72, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, [sphere], 0.22
    ).blocked, 'a camera touching a sphere may move away from it');
    const cylinder = { shape: 'cylinder', x: 0, z: 0, radius: 0.5, minY: 0, maxY: 2,
        minX: -0.5, maxX: 0.5, minZ: -0.5, maxZ: 0.5 };
    assert(firstCameraSphereHit(
        { x: -1, y: 1, z: 0 }, { x: 1, y: 1, z: 0 }, [cylinder], 0.22
    ).blocked, 'cylindrical obstacles are included in continuous camera sweeps');

    // The equally good point between left and right obstacles should win over
    // either side, avoiding the old left-right tug-of-war behavior.
    const opposingWalls = [
        box(-1.2, -0.48, -1, 2, -2, 2),
        box(0.48, 1.2, -1, 2, -2, 2),
    ];
    const balancedCandidates = [
        { key: 'center', right: 0, up: 0, retraction: 0, position: { x: 0, y: 1, z: 0 } },
        { key: 'left', right: -0.7, up: 0, retraction: 0, position: { x: -0.7, y: 1, z: 0 } },
        { key: 'right', right: 0.7, up: 0, retraction: 0, position: { x: 0.7, y: 1, z: 0 } },
    ];
    const balanced = chooseCameraCandidate(balancedCandidates, (candidate) => ({
        feasible: !cameraSphereOverlaps(
            candidate.position.x, candidate.position.y, candidate.position.z, opposingWalls, 0.22
        ) && !firstCameraSphereHit(
            { x: 0, y: 1, z: -2 }, candidate.position, opposingWalls, 0.22
        ).blocked,
        visibleTargets: 5,
        totalTargets: 5,
    }));
    assert.equal(balanced?.key, 'center', 'two opposing walls resolve to the clear middle candidate');

    const corridor = [
        box(-0.45, -0.3, -2, 3, -5, 5),
        box(0.3, 0.45, -2, 3, -5, 5),
    ];
    assert(!cameraSphereOverlaps(0, 1, 0, corridor, 0.22), 'camera fits in a corridor with physical clearance');
    assert(cameraSphereOverlaps(0.2, 1, 0, corridor, 0.22), 'camera cannot be pushed to a corridor wall');

    // A moving hinged door is represented by its current oriented panel. The
    // solver must use the animated pose each frame, without a door-specific rule.
    const closedDoor = { shape: 'orientedBox', x: 0, y: 1, z: 0, yaw: 0,
        halfExtents: [0.45, 1, 0.06], minY: 0, maxY: 2,
        minX: -0.45, maxX: 0.45, minZ: -0.06, maxZ: 0.06 };
    const openDoor = { ...closedDoor, x: 1, yaw: Math.PI / 2,
        minX: 0.94, maxX: 1.06, minZ: -0.45, maxZ: 0.45 };
    assert(firstCameraSphereHit(
        { x: 0, y: 1, z: -1 }, { x: 0, y: 1, z: 1 }, [closedDoor], 0.22
    ).blocked, 'closed moving-door panel obstructs camera travel');
    assert(!firstCameraSphereHit(
        { x: 0, y: 1, z: -1 }, { x: 0, y: 1, z: 1 }, [openDoor], 0.22
    ).blocked, 'opened door pose updates collision without special handling');

    // Candidate offsets are expressed in the current camera frame, keeping
    // yaw and pitch unchanged when the player rotates quickly.
    const rotatedRight = positionCameraCandidate(
        { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 },
        { x: 0, y: 0, z: -1 }, { x: 0, y: 1, z: 0 },
        { length: 4, right: 0.5, up: 0.25 }
    );
    assert.deepEqual(rotatedRight, { x: 0, y: 0.25, z: 3.5 },
        'rotated candidate follows the current camera right/up basis');

    let prior = 'left';
    for (let frame = 0; frame < 60; frame += 1) {
        const choice = chooseCameraCandidate(balancedCandidates, (candidate) => ({
            feasible: true, visibleTargets: 5, totalTargets: 5,
        }), { previousKey: prior, switchHysteresis: 0.5 });
        prior = choice.key;
    }
    assert.equal(prior, 'left', 'small ties retain a stable candidate instead of oscillating');

    console.log('Camera avoidance geometry and stability tests passed');
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});

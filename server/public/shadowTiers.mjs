// Pure helpers for distance-based shadow quality tiers, blending weights,
// visibility fading, and guaranteed-overlap cascade frustum slices.

export const DEFAULT_SHADOW_SETTINGS = {
    nearQualityDistance: 20,      // 0–20: Full quality (cascade 0)
    nearBlendEndDistance: 25,     // 20–25: Smooth Full -> Half transition
    mediumQualityDistance: 40,    // 25–40: Stable Half quality (cascade 1)
    mediumBlendEndDistance: 45,   // 40–45: Smooth Half -> Quarter transition
    fadeStartDistance: 40,        // 40–50: Smooth shadow fade-out (1 -> 0)
    maxDistance: 50,              // 50+: Completely invisible
    mapSizes: [2048, 1024, 512],
    cascadeCoveragePadding: 1.2,
    cascadeOverlapPadding: 2.0,
    followStep: 0.5,
    bias: -0.0001,
    normalBias: 0.008,
};

export function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

export function smoothstep(edge0, edge1, x) {
    if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
}

/**
 * Evaluates the exact convex cascade blend weights and independent shadow
 * visibility at Euclidean distance `distance` from the camera.
 * Guarantees w0 + w1 + w2 === 1.0 whenever maxDistance >= fadeStartDistance.
 */
export function evaluateShadowTierAndFade(distance, settings = DEFAULT_SHADOW_SETTINGS) {
    const t1Start = Number(settings.nearQualityDistance ?? 20);
    const t1End = Math.max(t1Start, Number(settings.nearBlendEndDistance ?? 25));
    const t2End = Math.max(t1End, Number(settings.mediumQualityDistance ?? 40));
    const t3Start = Math.max(t2End, Number(settings.mediumBlendEndDistance ?? 45));
    const fadeStart = Number(settings.fadeStartDistance ?? 40);
    const maxDist = Math.max(fadeStart, Number(settings.maxDistance ?? 50));

    const d = Math.max(0, Number(distance) || 0);
    const fullToHalf = smoothstep(t1Start, t1End, d);
    const halfToQuarter = smoothstep(t2End, t3Start, d);

    const w0 = 1 - fullToHalf;
    const w1 = fullToHalf * (1 - halfToQuarter);
    const w2 = halfToQuarter;

    const visibility = d >= maxDist ? 0 : (1 - smoothstep(fadeStart, maxDist, d));

    return {
        distance: d,
        weights: [w0, w1, w2],
        totalWeight: w0 + w1 + w2,
        visibility,
    };
}

/**
 * Computes conservative view-space Z [nearZ, farZ] ranges for all 3 cascades
 * relative to a perspective camera's FOV and aspect ratio so that every fragment
 * with Euclidean distance in any tier or blend window (even at extreme screen
 * corners) lies inside every active cascade's frustum slice.
 */
export function computeCascadeViewRanges(fovDeg, aspect, cameraNear, settings = DEFAULT_SHADOW_SETTINGS) {
    const t1Start = Math.max(0, Number(settings.nearQualityDistance ?? 20));
    const t1End = Math.max(t1Start, Number(settings.nearBlendEndDistance ?? 25));
    const t2End = Math.max(t1End, Number(settings.mediumQualityDistance ?? 40));
    const t3Start = Math.max(t2End, Number(settings.mediumBlendEndDistance ?? 45));
    const maxDist = Math.max(t3Start, Number(settings.maxDistance ?? 50));
    const overlapPad = Math.max(0, Number(settings.cascadeOverlapPadding ?? 2.0));

    const halfVertRad = ((Number(fovDeg) || 70) * 0.5) * Math.PI / 180;
    const tanY = Math.tan(halfVertRad);
    const tanX = tanY * Math.max(0.5, Number(aspect) || 1);
    const cosCorner = 1 / Math.sqrt(1 + tanX * tanX + tanY * tanY);

    const near = Math.max(0.01, Number(cameraNear) || 0.01);
    const effectiveMaxFar = maxDist + overlapPad;
    const depthSpan = Math.max(1, effectiveMaxFar - near);

    // For Euclidean distance d, view-Z falls within [d * cosCorner, d].
    // Extend each cascade slice to bracket both bounds plus overlap padding.
    const rawRanges = [
        {
            nearZ: near,
            farZ: Math.min(effectiveMaxFar, t1End + overlapPad),
        },
        {
            nearZ: Math.max(near, Math.max(0, t1Start - overlapPad) * cosCorner),
            farZ: Math.min(effectiveMaxFar, t3Start + overlapPad),
        },
        {
            nearZ: Math.max(near, Math.max(0, t2End - overlapPad) * cosCorner),
            farZ: effectiveMaxFar,
        },
    ];

    return {
        effectiveMaxFar,
        cosCorner,
        slices: rawRanges.map((slice) => ({
            nearZ: slice.nearZ,
            farZ: Math.max(slice.nearZ + 0.5, slice.farZ),
            tNear: clamp((slice.nearZ - near) / depthSpan, 0, 1),
            tFar: clamp((Math.max(slice.nearZ + 0.5, slice.farZ) - near) / depthSpan, 0, 1),
        })),
    };
}

/**
 * Decides per-cascade shadow map re-render flags while preserving exact coverage:
 * - Stationary scene & camera reuses valid cached shadow maps (all false).
 * - World edits, door animations, streaming changes, config changes, or fast
 *   camera swings force immediate updates on all cascades.
 * - Gentle player walking/camera motion always updates cascade 0 immediately
 *   and allows staggered refresh on far cascades [1, 2].
 */
export function evaluateCascadeShadowUpdates({
    enabled = true,
    forceAll = false,
    worldGeometryDirty = false,
    localPlayerMoved = false,
    sunOrConfigDirty = false,
    matricesDirty = [true, true, true],
    cascadeFramesSinceUpdate = [0, 0, 0],
    cascadeUpdateIntervals = [1, 2, 3],
    cameraMoveDist = 0,
    cameraAngleDeltaRad = 0,
    maxCameraStep = 0.45,
    maxAngleRad = 0.045,
} = {}) {
    if (!enabled) return [false, false, false];
    if (forceAll || worldGeometryDirty || sunOrConfigDirty) {
        return [true, true, true];
    }
    const rapidCameraMotion = cameraMoveDist > maxCameraStep || cameraAngleDeltaRad > maxAngleRad;
    if (rapidCameraMotion) {
        return [true, true, true];
    }
    const out = [false, false, false];
    for (let i = 0; i < 3; i++) {
        const dirty = Boolean(matricesDirty[i]) || (i === 0 && localPlayerMoved);
        if (!dirty) {
            out[i] = false;
            continue;
        }
        const interval = Math.max(1, Number(cascadeUpdateIntervals[i]) || 1);
        const age = Number(cascadeFramesSinceUpdate[i]) || 0;
        out[i] = i === 0 || (age + 1) >= interval;
    }
    return out;
}

/**
 * Allocates a reusable typed snapshot buffer that stores a cascade light's
 * world transform, shadow camera frustum/matrices, and shadow matrix so a
 * cached shadow depth map is always sampled with the exact projection that
 * generated it.
 */
export function createCascadeShadowSnapshot() {
    return {
        valid: false,
        lightPos: new Float64Array(3),
        targetPos: new Float64Array(3),
        camPos: new Float64Array(3),
        camQuat: new Float64Array(4),
        frustum: new Float64Array(6),
        projMatrix: new Float32Array(16),
        matrixWorld: new Float32Array(16),
        matrixWorldInverse: new Float32Array(16),
        shadowMatrix: new Float32Array(16),
    };
}

export function captureCascadeShadowState(light, snapshot) {
    if (!light || !light.shadow?.camera || !snapshot) return snapshot;
    const sc = light.shadow.camera;
    snapshot.lightPos[0] = light.position.x;
    snapshot.lightPos[1] = light.position.y;
    snapshot.lightPos[2] = light.position.z;
    if (light.target?.position) {
        snapshot.targetPos[0] = light.target.position.x;
        snapshot.targetPos[1] = light.target.position.y;
        snapshot.targetPos[2] = light.target.position.z;
    }
    snapshot.camPos[0] = sc.position.x;
    snapshot.camPos[1] = sc.position.y;
    snapshot.camPos[2] = sc.position.z;
    snapshot.camQuat[0] = sc.quaternion.x;
    snapshot.camQuat[1] = sc.quaternion.y;
    snapshot.camQuat[2] = sc.quaternion.z;
    snapshot.camQuat[3] = sc.quaternion.w;
    snapshot.frustum[0] = sc.left ?? 0;
    snapshot.frustum[1] = sc.right ?? 0;
    snapshot.frustum[2] = sc.top ?? 0;
    snapshot.frustum[3] = sc.bottom ?? 0;
    snapshot.frustum[4] = sc.near ?? 0.5;
    snapshot.frustum[5] = sc.far ?? 160;
    if (sc.projectionMatrix?.elements) snapshot.projMatrix.set(sc.projectionMatrix.elements);
    if (sc.matrixWorld?.elements) snapshot.matrixWorld.set(sc.matrixWorld.elements);
    if (sc.matrixWorldInverse?.elements) snapshot.matrixWorldInverse.set(sc.matrixWorldInverse.elements);
    if (light.shadow.matrix?.elements) snapshot.shadowMatrix.set(light.shadow.matrix.elements);
    snapshot.valid = true;
    return snapshot;
}

export function restoreCascadeShadowState(light, snapshot) {
    if (!light || !light.shadow?.camera || !snapshot?.valid) return false;
    const sc = light.shadow.camera;
    light.position.set(snapshot.lightPos[0], snapshot.lightPos[1], snapshot.lightPos[2]);
    if (light.target?.position) {
        light.target.position.set(snapshot.targetPos[0], snapshot.targetPos[1], snapshot.targetPos[2]);
        light.target.updateMatrixWorld?.();
    }
    light.updateMatrixWorld?.();
    sc.position.set(snapshot.camPos[0], snapshot.camPos[1], snapshot.camPos[2]);
    sc.quaternion.set(snapshot.camQuat[0], snapshot.camQuat[1], snapshot.camQuat[2], snapshot.camQuat[3]);
    sc.left = snapshot.frustum[0];
    sc.right = snapshot.frustum[1];
    sc.top = snapshot.frustum[2];
    sc.bottom = snapshot.frustum[3];
    sc.near = snapshot.frustum[4];
    sc.far = snapshot.frustum[5];
    sc.projectionMatrix?.fromArray?.(snapshot.projMatrix);
    sc.matrixWorld?.fromArray?.(snapshot.matrixWorld);
    sc.matrixWorldInverse?.fromArray?.(snapshot.matrixWorldInverse);
    light.shadow.matrix?.fromArray?.(snapshot.shadowMatrix);
    return true;
}

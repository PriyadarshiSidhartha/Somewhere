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

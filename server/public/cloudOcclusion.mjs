// Shared volumetric cloud transmittance/inscattering evaluation & compositing
// helpers for Somewhere's transparent and distance-fading rendering pipeline.

export const CLOUD_TRANSMITTANCE_KNOTS = Object.freeze([
    5.0,
    11.0,
    18.0,
    26.0,
    35.0,
    43.0,
    50.0,
    75.0,
]);

export const CLOUD_NEAR_LIGHT_DISTANCE = 50.0;
export const CLOUD_PROFILE_FAR_DISTANCE = 100.0;

/**
 * Pure reference evaluator matching the GLSL cloud occlusion profile lookup.
 * Given cumulative transmittance knots [5, 11, 18, 26, 35, 43, 50, 75],
 * near accumulated light L(0, 50), full cloud (color, alpha), and fragment
 * ray distance `dist`, returns { transmittance, light } for segment [0, dist].
 */
export function evaluateCloudOcclusionProfile({
    knots,
    nearLight = [0, 0, 0],
    fullColor = [0, 0, 0],
    fullAlpha = 0,
    distance = 0,
}) {
    const d = Math.max(0, Number(distance) || 0);
    const fullA = Math.min(1, Math.max(0, Number(fullAlpha) || 0));
    const fullT = Math.min(1, Math.max(0, 1 - fullA));
    const k = knots && knots.length === 8 ? knots : [1, 1, 1, 1, 1, 1, 1, 1];
    const dists = CLOUD_TRANSMITTANCE_KNOTS;

    let T = fullT;
    if (d <= dists[0]) {
        const f = Math.min(1, Math.max(0, d / dists[0]));
        T = 1 + (k[0] - 1) * f;
    } else if (d <= dists[7]) {
        for (let i = 1; i < dists.length; i++) {
            if (d <= dists[i]) {
                const f = (d - dists[i - 1]) / (dists[i] - dists[i - 1]);
                T = k[i - 1] + (k[i] - k[i - 1]) * f;
                break;
            }
        }
    } else {
        const f = Math.min(1, Math.max(0, (d - dists[7]) / (CLOUD_PROFILE_FAR_DISTANCE - dists[7])));
        T = k[7] + (fullT - k[7]) * f;
    }
    T = Math.min(1, Math.max(0, T));

    const nearT = Math.min(1, Math.max(0, k[6]));
    const alphaNear = Math.max(0, 1 - nearT);
    const fullLight = [
        (fullColor[0] || 0) * fullA,
        (fullColor[1] || 0) * fullA,
        (fullColor[2] || 0) * fullA,
    ];

    const light = [0, 0, 0];
    if (d <= CLOUD_NEAR_LIGHT_DISTANCE) {
        const alphaDist = Math.min(alphaNear, Math.max(0, 1 - T));
        if (alphaNear > 0.002) {
            const scale = alphaDist / alphaNear;
            light[0] = (nearLight[0] || 0) * scale;
            light[1] = (nearLight[1] || 0) * scale;
            light[2] = (nearLight[2] || 0) * scale;
        } else {
            const a = 1 - T;
            light[0] = (fullColor[0] || 0) * a;
            light[1] = (fullColor[1] || 0) * a;
            light[2] = (fullColor[2] || 0) * a;
        }
    } else {
        const extraTotal = Math.max(0, nearT - fullT);
        const extraFrac = extraTotal > 0.002
            ? Math.min(1, Math.max(0, (nearT - T) / extraTotal))
            : 0;
        for (let c = 0; c < 3; c++) {
            const nl = nearLight[c] || 0;
            light[c] = nl + (fullLight[c] - nl) * extraFrac;
        }
    }

    return { transmittance: T, light };
}

/**
 * Pure reference radiative-transfer NormalBlending composite helper for tests:
 * attenuates `objColor` by front-cloud (T_front, L_front) and blends over `dstColor`
 * at `objAlpha`.
 */
export function compositeTransparentOverCloud({
    dstColor,
    objColor,
    objAlpha,
    frontTransmittance,
    frontLight,
}) {
    const a = Math.min(1, Math.max(0, objAlpha));
    const t = Math.min(1, Math.max(0, frontTransmittance));
    return [0, 1, 2].map((c) => {
        const shaded = t * (objColor[c] || 0) + (frontLight[c] || 0);
        return a * shaded + (1 - a) * (dstColor[c] || 0);
    });
}

export const CLOUD_TRANSPARENT_PARS_GLSL = /* glsl */ `
uniform float uCloudTransparentApply;
uniform sampler2D uCloudOutput;
uniform sampler2D uCloudTransA;
uniform sampler2D uCloudTransB;
uniform sampler2D uCloudNearLight;
uniform sampler2D uCloudSceneDepth;
uniform vec2 uCloudTexelSize;
uniform vec2 uCloudScreenTexelSize;
uniform vec2 uCloudCameraNearFar;

float cloudOcclusionLinearDepth(float depth) {
    float z = depth * 2.0 - 1.0;
    float nearPlane = uCloudCameraNearFar.x;
    float farPlane = uCloudCameraNearFar.y;
    return (2.0 * nearPlane * farPlane)
        / max(0.0001, farPlane + nearPlane - z * (farPlane - nearPlane));
}

float sampleCloudKnotTransmittance(vec4 tA, vec4 tB, float T_full, float dist) {
    if (dist <= 5.0) {
        return mix(1.0, tA.x, clamp(dist / 5.0, 0.0, 1.0));
    } else if (dist <= 11.0) {
        return mix(tA.x, tA.y, (dist - 5.0) / 6.0);
    } else if (dist <= 18.0) {
        return mix(tA.y, tA.z, (dist - 11.0) / 7.0);
    } else if (dist <= 26.0) {
        return mix(tA.z, tA.w, (dist - 18.0) / 8.0);
    } else if (dist <= 35.0) {
        return mix(tA.w, tB.x, (dist - 26.0) / 9.0);
    } else if (dist <= 43.0) {
        return mix(tB.x, tB.y, (dist - 35.0) / 8.0);
    } else if (dist <= 50.0) {
        return mix(tB.y, tB.z, (dist - 43.0) / 7.0);
    } else if (dist <= 75.0) {
        return mix(tB.z, tB.w, (dist - 50.0) / 25.0);
    }
    return mix(tB.w, T_full, clamp((dist - 75.0) / 25.0, 0.0, 1.0));
}

void accumulateCloudTap(vec2 sampleUv, float tapKernelWeight, float fragViewZ,
                        inout vec4 sumPremulFull, inout vec4 sumTransA,
                        inout vec4 sumTransB, inout vec3 sumNearLight,
                        inout float sumWeight) {
    float rawDepth = texture2D(uCloudSceneDepth, sampleUv).x;
    float depthWeight = 1.0;
    if (rawDepth < 0.999999) {
        float sampleViewZ = cloudOcclusionLinearDepth(rawDepth);
        depthWeight = smoothstep(fragViewZ - 0.8, fragViewZ - 0.1, sampleViewZ);
    }
    float w = tapKernelWeight * depthWeight;
    if (w <= 0.0001) return;
    vec4 cOut = texture2D(uCloudOutput, sampleUv);
    sumPremulFull += vec4(cOut.rgb * cOut.a, cOut.a) * w;
    sumTransA += texture2D(uCloudTransA, sampleUv) * w;
    sumTransB += texture2D(uCloudTransB, sampleUv) * w;
    sumNearLight += texture2D(uCloudNearLight, sampleUv).rgb * w;
    sumWeight += w;
}

vec3 applyVolumetricCloudOcclusion(vec3 surfaceColor, float dist) {
    if (uCloudTransparentApply < 0.5) return surfaceColor;
    vec2 uv = gl_FragCoord.xy * uCloudScreenTexelSize;
    float fragViewZ = cloudOcclusionLinearDepth(gl_FragCoord.z);
    vec2 blurStep = uCloudTexelSize * 0.8;

    vec4 sumPremulFull = vec4(0.0);
    vec4 sumTransA = vec4(0.0);
    vec4 sumTransB = vec4(0.0);
    vec3 sumNearLight = vec3(0.0);
    float sumWeight = 0.0;

    accumulateCloudTap(uv, 0.40, fragViewZ, sumPremulFull, sumTransA, sumTransB, sumNearLight, sumWeight);
    accumulateCloudTap(uv + vec2(blurStep.x, 0.0), 0.15, fragViewZ, sumPremulFull, sumTransA, sumTransB, sumNearLight, sumWeight);
    accumulateCloudTap(uv - vec2(blurStep.x, 0.0), 0.15, fragViewZ, sumPremulFull, sumTransA, sumTransB, sumNearLight, sumWeight);
    accumulateCloudTap(uv + vec2(0.0, blurStep.y), 0.15, fragViewZ, sumPremulFull, sumTransA, sumTransB, sumNearLight, sumWeight);
    accumulateCloudTap(uv - vec2(0.0, blurStep.y), 0.15, fragViewZ, sumPremulFull, sumTransA, sumTransB, sumNearLight, sumWeight);

    vec4 premulFull;
    vec4 tA;
    vec4 tB;
    vec3 nearLight;
    if (sumWeight > 0.0001) {
        float invW = 1.0 / sumWeight;
        premulFull = sumPremulFull * invW;
        tA = sumTransA * invW;
        tB = sumTransB * invW;
        nearLight = sumNearLight * invW;
    } else {
        vec4 cOut = texture2D(uCloudOutput, uv);
        premulFull = vec4(cOut.rgb * cOut.a, cOut.a);
        tA = texture2D(uCloudTransA, uv);
        tB = texture2D(uCloudTransB, uv);
        nearLight = texture2D(uCloudNearLight, uv).rgb;
    }

    float fullAlpha = clamp(premulFull.a, 0.0, 1.0);
    float T_full = clamp(1.0 - fullAlpha, 0.0, 1.0);
    vec3 fullColor = fullAlpha > 0.001 ? (premulFull.rgb / fullAlpha) : vec3(0.0);
    float T_dist = clamp(sampleCloudKnotTransmittance(tA, tB, T_full, dist), 0.0, 1.0);

    float T_near50 = clamp(tB.z, 0.0, 1.0);
    float alphaNear50 = max(1.0 - T_near50, 0.0);
    vec3 L_dist = vec3(0.0);
    if (dist <= 50.0) {
        float alphaDist = clamp(1.0 - T_dist, 0.0, alphaNear50);
        if (alphaNear50 > 0.002) {
            L_dist = nearLight * (alphaDist / alphaNear50);
        } else {
            L_dist = fullColor * (1.0 - T_dist);
        }
    } else {
        float extraTotal = max(T_near50 - T_full, 0.0);
        if (extraTotal > 0.002) {
            float extraFrac = clamp((T_near50 - T_dist) / extraTotal, 0.0, 1.0);
            L_dist = mix(nearLight, premulFull.rgb, extraFrac);
        } else {
            L_dist = nearLight;
        }
    }

    return surfaceColor * T_dist + L_dist;
}
`;

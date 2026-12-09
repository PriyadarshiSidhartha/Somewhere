// Shared graphics quality preset definitions, validation, and spawn-asset
// prioritization helpers for Somewhere (Phases 5I–5J).

export const GRAPHICS_QUALITY_STORAGE_KEY = 'somewhere.graphicsQuality';
export const GRAPHICS_PRESET_NAMES = ['low', 'medium', 'high', 'ultra'];
export const DEFAULT_GRAPHICS_PRESET = 'high';

export const GRAPHICS_PRESETS = Object.freeze({
    low: Object.freeze({
        label: 'Low',
        maxPixelRatio: 1.0,
        clouds: true,
        cloudScale: 0.26,
        cloudStepScale: 1.45,
        godRays: false,
        godRayScale: 0.25,
        godRaySamples: 0,
        celestialShadows: true,
        shadowMapSizes: [1024, 512, 256],
        shadowCascadeIntervals: [1, 3, 5],
        contourOutlines: true,
        contourTapMode: 4,
        bloom: false,
        bloomResolutionScale: 0.5,
        antialiasing: false,
    }),
    medium: Object.freeze({
        label: 'Medium',
        maxPixelRatio: 1.25,
        clouds: true,
        cloudScale: 0.34,
        cloudStepScale: 1.2,
        godRays: true,
        godRayScale: 0.32,
        godRaySamples: 16,
        celestialShadows: true,
        shadowMapSizes: [1024, 768, 512],
        shadowCascadeIntervals: [1, 2, 4],
        contourOutlines: true,
        contourTapMode: 4,
        bloom: true,
        bloomResolutionScale: 0.5,
        antialiasing: true,
    }),
    high: Object.freeze({
        label: 'High',
        maxPixelRatio: 1.5,
        clouds: true,
        cloudScale: 0.42,
        cloudStepScale: 1.0,
        godRays: true,
        godRayScale: 0.42,
        godRaySamples: 24,
        celestialShadows: true,
        shadowMapSizes: [2048, 1024, 512],
        shadowCascadeIntervals: [1, 2, 3],
        contourOutlines: true,
        contourTapMode: 8,
        bloom: true,
        bloomResolutionScale: 0.75,
        antialiasing: true,
    }),
    ultra: Object.freeze({
        label: 'Ultra',
        maxPixelRatio: null,
        clouds: true,
        cloudScale: 0.48,
        cloudStepScale: 0.9,
        godRays: true,
        godRayScale: 0.5,
        godRaySamples: 32,
        celestialShadows: true,
        shadowMapSizes: [2048, 1024, 512],
        shadowCascadeIntervals: [1, 1, 2],
        contourOutlines: true,
        contourTapMode: 8,
        bloom: true,
        bloomResolutionScale: 1.0,
        antialiasing: true,
    }),
});

export function normalizeGraphicsPresetName(name, fallback = DEFAULT_GRAPHICS_PRESET) {
    if (typeof name !== 'string') return fallback;
    const normalized = name.trim().toLowerCase();
    return GRAPHICS_PRESET_NAMES.includes(normalized) ? normalized : fallback;
}

export function getGraphicsPresetConfig(name = DEFAULT_GRAPHICS_PRESET) {
    const presetKey = normalizeGraphicsPresetName(name, DEFAULT_GRAPHICS_PRESET);
    const preset = GRAPHICS_PRESETS[presetKey];
    return {
        preset: presetKey,
        ...preset,
        shadowMapSizes: [...preset.shadowMapSizes],
        shadowCascadeIntervals: [...preset.shadowCascadeIntervals],
    };
}

export function loadSavedGraphicsPreset(storage = globalThis.localStorage) {
    try {
        const raw = storage?.getItem?.(GRAPHICS_QUALITY_STORAGE_KEY);
        return normalizeGraphicsPresetName(raw, DEFAULT_GRAPHICS_PRESET);
    } catch {
        return DEFAULT_GRAPHICS_PRESET;
    }
}

export function saveGraphicsPreset(name, storage = globalThis.localStorage) {
    const valid = normalizeGraphicsPresetName(name, DEFAULT_GRAPHICS_PRESET);
    try {
        storage?.setItem?.(GRAPHICS_QUALITY_STORAGE_KEY, valid);
    } catch {
        // Storage unavailable (private mode or sandboxed test)
    }
    return valid;
}

/**
 * Computes whether a newly streamed object falls inside the spawn-essential
 * readiness radius so distant assets (28–58+ units away) can stream and
 * transcode asynchronously without delaying initial reveal.
 */
export function isObjectEssentialForReveal(bounds, focusPosition, essentialRadius = 24) {
    if (!bounds || !focusPosition) return true;
    const r = Math.max(8, Number(essentialRadius) || 24);
    const fx = Number(focusPosition.x) || 0;
    const fy = Number(focusPosition.y) || 0;
    const fz = Number(focusPosition.z) || 0;
    const minX = bounds.min ? bounds.min.x : bounds.minX;
    const maxX = bounds.max ? bounds.max.x : bounds.maxX;
    const minY = bounds.min ? bounds.min.y : bounds.minY;
    const maxY = bounds.max ? bounds.max.y : bounds.maxY;
    const minZ = bounds.min ? bounds.min.z : bounds.minZ;
    const maxZ = bounds.max ? bounds.max.z : bounds.maxZ;
    if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return true;
    const nx = fx < minX ? minX : (fx > maxX ? maxX : fx);
    const ny = fy < minY ? minY : (fy > maxY ? maxY : fy);
    const nz = fz < minZ ? minZ : (fz > maxZ ? maxZ : fz);
    const dx = fx - nx;
    const dy = fy - ny;
    const dz = fz - nz;
    return (dx * dx + dy * dy + dz * dz) <= (r * r);
}

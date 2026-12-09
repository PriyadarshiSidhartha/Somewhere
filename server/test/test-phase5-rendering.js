const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const objectCatalog = require('../src/objectCatalog');

async function main() {
    const shadowTiers = await import(
        pathToFileURL(path.join(__dirname, '..', 'public', 'shadowTiers.mjs')).href
    );
    const graphicsQuality = await import(
        pathToFileURL(path.join(__dirname, '..', 'public', 'graphicsQuality.mjs')).href
    );
    const {
        evaluateCascadeShadowUpdates,
        createCascadeShadowSnapshot,
        captureCascadeShadowState,
        restoreCascadeShadowState,
    } = shadowTiers;
    const {
        GRAPHICS_PRESET_NAMES,
        GRAPHICS_PRESETS,
        DEFAULT_GRAPHICS_PRESET,
        normalizeGraphicsPresetName,
        getGraphicsPresetConfig,
        loadSavedGraphicsPreset,
        saveGraphicsPreset,
        isObjectEssentialForReveal,
    } = graphicsQuality;

    // 1. Celestial shadow cascade reuse & selective update policy (Phase 5D)
    assert.deepStrictEqual(
        evaluateCascadeShadowUpdates({ enabled: false, forceAll: true }),
        [false, false, false],
        'Disabled celestial shadows must never schedule cascade renders'
    );
    assert.deepStrictEqual(
        evaluateCascadeShadowUpdates({
            enabled: true,
            forceAll: false,
            worldGeometryDirty: false,
            localPlayerMoved: false,
            sunOrConfigDirty: false,
            matricesDirty: [false, false, false],
        }),
        [false, false, false],
        'Stationary camera and static world must reuse all 3 cached cascade shadow maps'
    );
    assert.deepStrictEqual(
        evaluateCascadeShadowUpdates({
            enabled: true,
            worldGeometryDirty: true,
            matricesDirty: [false, false, false],
        }),
        [true, true, true],
        'Object placement, removal, or door animation must invalidate all cascades immediately'
    );
    assert.deepStrictEqual(
        evaluateCascadeShadowUpdates({
            enabled: true,
            sunOrConfigDirty: true,
            matricesDirty: [false, false, false],
        }),
        [true, true, true],
        'Sun/moon direction or preset config change must update all cascades'
    );
    assert.deepStrictEqual(
        evaluateCascadeShadowUpdates({
            enabled: true,
            matricesDirty: [true, true, true],
            cameraMoveDist: 0.9,
            cascadeFramesSinceUpdate: [0, 0, 0],
        }),
        [true, true, true],
        'Rapid camera movement or teleportation must bypass cascade staggering'
    );
    assert.deepStrictEqual(
        evaluateCascadeShadowUpdates({
            enabled: true,
            matricesDirty: [true, true, true],
            cameraAngleDeltaRad: 0.25,
            cascadeFramesSinceUpdate: [0, 0, 0],
        }),
        [true, true, true],
        'Rapid camera rotation must update all cascades without lag'
    );
    // Smooth walking/panning: near cascade updates every frame; far cascades stagger [1, 2, 3]
    assert.deepStrictEqual(
        evaluateCascadeShadowUpdates({
            enabled: true,
            localPlayerMoved: true,
            matricesDirty: [true, true, true],
            cascadeFramesSinceUpdate: [0, 0, 0],
            cascadeUpdateIntervals: [1, 2, 3],
            cameraMoveDist: 0.08,
            cameraAngleDeltaRad: 0.01,
        }),
        [true, false, false],
        'Smooth movement updates cascade 0 every frame and defers cascades 1/2 until interval'
    );
    assert.deepStrictEqual(
        evaluateCascadeShadowUpdates({
            enabled: true,
            localPlayerMoved: true,
            matricesDirty: [true, true, true],
            cascadeFramesSinceUpdate: [0, 1, 1],
            cascadeUpdateIntervals: [1, 2, 3],
            cameraMoveDist: 0.08,
            cameraAngleDeltaRad: 0.01,
        }),
        [true, true, false],
        'Cascade 1 refreshes on interval=2 while cascade 2 waits until interval=3'
    );
    assert.deepStrictEqual(
        evaluateCascadeShadowUpdates({
            enabled: true,
            localPlayerMoved: true,
            matricesDirty: [true, true, true],
            cascadeFramesSinceUpdate: [0, 0, 2],
            cascadeUpdateIntervals: [1, 2, 3],
            cameraMoveDist: 0.08,
            cameraAngleDeltaRad: 0.01,
        }),
        [true, false, true],
        'Cascade 2 refreshes on its 3rd dirty frame'
    );

    // 2. Graphics quality presets & persistence (Phase 5I)
    assert.deepStrictEqual(GRAPHICS_PRESET_NAMES, ['low', 'medium', 'high', 'ultra']);
    assert.strictEqual(DEFAULT_GRAPHICS_PRESET, 'high');
    assert.strictEqual(normalizeGraphicsPresetName('  ULTRA  '), 'ultra');
    assert.strictEqual(normalizeGraphicsPresetName('invalid'), 'high');
    for (const preset of GRAPHICS_PRESET_NAMES) {
        const cfg = getGraphicsPresetConfig(preset);
        assert.strictEqual(cfg.preset, preset);
        assert(cfg.cloudScale >= 0.2 && cfg.cloudScale <= 0.6);
        assert(Array.isArray(cfg.shadowMapSizes) && cfg.shadowMapSizes.length === 3);
        assert(Array.isArray(cfg.shadowCascadeIntervals) && cfg.shadowCascadeIntervals.length === 3);
        assert(cfg.contourTapMode === 4 || cfg.contourTapMode === 8);
    }
    // Reference High preset must retain visual fidelity parameters
    assert.strictEqual(GRAPHICS_PRESETS.high.cloudScale, 0.42);
    assert.strictEqual(GRAPHICS_PRESETS.high.cloudStepScale, 1.0);
    assert.strictEqual(GRAPHICS_PRESETS.high.godRays, true);
    assert.strictEqual(GRAPHICS_PRESETS.high.contourTapMode, 8);
    assert.strictEqual(GRAPHICS_PRESETS.high.antialiasing, true);
    assert.deepStrictEqual(GRAPHICS_PRESETS.high.shadowMapSizes, [2048, 1024, 512]);
    assert.strictEqual(GRAPHICS_PRESETS.ultra.maxPixelRatio, null);

    const store = new Map();
    const mockStorage = {
        getItem: (k) => store.get(k) ?? null,
        setItem: (k, v) => store.set(k, String(v)),
    };
    assert.strictEqual(loadSavedGraphicsPreset(mockStorage), 'high');
    assert.strictEqual(saveGraphicsPreset('medium', mockStorage), 'medium');
    assert.strictEqual(loadSavedGraphicsPreset(mockStorage), 'medium');
    assert.strictEqual(loadSavedGraphicsPreset(null), 'high');

    // 3. Spawn-essential object classification (Phase 5J)
    const spawn = { x: 0, y: 2.5, z: 0 };
    assert.strictEqual(
        isObjectEssentialForReveal({ minX: -2, maxX: 2, minY: 0, maxY: 3, minZ: -2, maxZ: 2 }, spawn, 24),
        true,
        'Object at spawn must be marked essential'
    );
    assert.strictEqual(
        isObjectEssentialForReveal({ minX: 20, maxX: 30, minY: 0, maxY: 4, minZ: 0, maxZ: 2 }, spawn, 24),
        true,
        'Large object overlapping the 24-unit essential sphere must remain essential'
    );
    assert.strictEqual(
        isObjectEssentialForReveal({ minX: 40, maxX: 44, minY: 0, maxY: 4, minZ: 0, maxZ: 4 }, spawn, 24),
        false,
        'Far-edge object outside 24u radius loads in background without blocking initial reveal'
    );

    // 4. Standalone KTX2 moon asset & preserved original (Phase 5G)
    const origMoonPath = path.join(__dirname, '..', 'public', 'assets', 'moon-lroc-2k.jpg');
    assert(fs.existsSync(origMoonPath), 'Original moon-lroc-2k.jpg must remain preserved');
    const standalone = objectCatalog.getStandaloneAssets();
    assert.strictEqual(standalone.moonTexture.assetMode, 'optimized');
    assert(standalone.moonTexture.url.includes('.ktx2?v='), 'Optimized moon texture must resolve immutable KTX2 URL');
    const ktxDiskPath = path.join(
        __dirname,
        '..',
        'public',
        standalone.moonTexture.url.split('?')[0].replace(/^\//, '')
    );
    assert(fs.existsSync(ktxDiskPath), `Moon KTX2 file missing at ${ktxDiskPath}`);
    assert(
        fs.statSync(ktxDiskPath).size < fs.statSync(origMoonPath).size,
        'Moon KTX2 payload must be smaller than source moon JPG'
    );
    const sourceFallback = objectCatalog.getStandaloneAssets({ assetMode: 'source' });
    assert.strictEqual(sourceFallback.moonTexture.assetMode, 'source');
    assert.strictEqual(sourceFallback.moonTexture.url, '/assets/moon-lroc-2k.jpg');

    // 5. Cached cascade shadow snapshot capture & restore (Issue 1 regression fix)
    const mkMat4 = (seed) => {
        const elements = new Float32Array(16);
        for (let i = 0; i < 16; i++) elements[i] = seed + i * 0.25;
        return {
            elements,
            fromArray(arr) { this.elements.set(arr); },
        };
    };
    const mkVec3 = (x, y, z) => ({
        x, y, z,
        set(nx, ny, nz) { this.x = nx; this.y = ny; this.z = nz; },
    });
    const mkQuat = (x, y, z, w) => ({
        x, y, z, w,
        set(nx, ny, nz, nw) { this.x = nx; this.y = ny; this.z = nz; this.w = nw; },
    });
    const mockLight = {
        position: mkVec3(10, 25, -8),
        target: { position: mkVec3(11, 24, -7), matrixUpdates: 0, updateMatrixWorld() { this.matrixUpdates++; } },
        matrixUpdates: 0,
        updateMatrixWorld() { this.matrixUpdates++; },
        shadow: {
            matrix: mkMat4(2),
            camera: {
                position: mkVec3(10, 25, -8),
                quaternion: mkQuat(0.1, 0.2, 0.3, 0.9),
                left: -22, right: 22, top: 22, bottom: -22, near: 0.5, far: 160,
                projectionMatrix: mkMat4(10),
                matrixWorld: mkMat4(20),
                matrixWorldInverse: mkMat4(30),
            },
        },
    };
    const snap = createCascadeShadowSnapshot();
    assert.strictEqual(restoreCascadeShadowState(mockLight, snap), false, 'Uncaptured snapshot must not overwrite light state');
    captureCascadeShadowState(mockLight, snap);
    assert.strictEqual(snap.valid, true);
    // Simulate activeCsm.update() + shadow.updateMatrices() mutating a cascade that is skipped
    mockLight.position.set(99, 88, 77);
    mockLight.target.position.set(100, 87, 78);
    mockLight.shadow.camera.position.set(99, 88, 77);
    mockLight.shadow.camera.left = -40;
    mockLight.shadow.matrix.elements.fill(999);
    mockLight.shadow.camera.matrixWorldInverse.elements.fill(888);
    assert.strictEqual(restoreCascadeShadowState(mockLight, snap), true);
    assert.strictEqual(mockLight.position.x, 10);
    assert.strictEqual(mockLight.position.y, 25);
    assert.strictEqual(mockLight.target.position.z, -7);
    assert.strictEqual(mockLight.shadow.camera.left, -22);
    assert.strictEqual(mockLight.shadow.matrix.elements[0], 2);
    assert.strictEqual(mockLight.shadow.matrix.elements[15], 2 + 15 * 0.25);
    assert.strictEqual(mockLight.shadow.camera.matrixWorldInverse.elements[0], 30);

    // 6. Verify OutputPass restoration & shadow snapshot hooks in index.html (Issue 1 + Issue 2)
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert(
        /composer\.addPass\(foregroundOverlayPass\);\s*const outputPass = new OutputPass\(\);\s*composer\.addPass\(outputPass\);/.test(indexHtml),
        'OutputPass must be registered immediately after foregroundOverlayPass for Linear->sRGB conversion'
    );
    assert(
        indexHtml.includes('restoreCascadeShadowState(light, cachedCascadeSnapshots[i])'),
        'Skipped CSM cascades must restore their cached shadow matrix snapshot'
    );

    console.log('test-phase5-rendering.js: all checks passed');
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

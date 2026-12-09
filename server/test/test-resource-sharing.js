'use strict';

const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');

async function main() {
    const resourceSharingUrl = pathToFileURL(path.join(__dirname, '../public/resourceSharing.mjs')).href;
    const {
        SharedTextureRegistry,
        SharedMaterialRegistry,
        wrapKtx2LoaderWithSharedCache,
        disposeObjectResources,
        estimateTexturesGpuMemoryBytes,
        describeTextureFormat,
    } = await import(resourceSharingUrl);

    const staticInstancingUrl = pathToFileURL(path.join(__dirname, '../public/staticInstancing.mjs')).href;
    const { extractStaticAssetTemplate } = await import(staticInstancingUrl);

    const mockTHREE = {
        RepeatWrapping: 1000,
        ClampToEdgeWrapping: 1001,
        LinearFilter: 1006,
        LinearMipmapLinearFilter: 1008,
        RGBAFormat: 1023,
        RGBA_BPTC_Format: 36492,
        RGBA_ASTC_4x4_Format: 37808,
    };

    function createTex(opts = {}) {
        const tex = {
            uuid: `tex-${Math.random().toString(36).slice(2)}`,
            name: opts.name || 'textures/abc.ktx2',
            colorSpace: opts.colorSpace ?? 'srgb',
            wrapS: opts.wrapS ?? mockTHREE.RepeatWrapping,
            wrapT: opts.wrapT ?? mockTHREE.RepeatWrapping,
            magFilter: opts.magFilter ?? mockTHREE.LinearFilter,
            minFilter: opts.minFilter ?? mockTHREE.LinearMipmapLinearFilter,
            flipY: opts.flipY ?? false,
            anisotropy: opts.anisotropy ?? 1,
            repeat: opts.repeat || { x: 1, y: 1 },
            offset: opts.offset || { x: 0, y: 0 },
            center: opts.center || { x: 0, y: 0 },
            rotation: opts.rotation ?? 0,
            mapping: 300,
            generateMipmaps: true,
            isCompressedTexture: opts.isCompressedTexture ?? true,
            format: opts.format ?? mockTHREE.RGBA_BPTC_Format,
            mipmaps: opts.mipmaps || [{ width: 512, height: 512, data: { byteLength: 262144 } }, { width: 256, height: 256, data: { byteLength: 65536 } }],
            source: opts.source || { uuid: opts.sourceUuid || 'src-1' },
            userData: { ...(opts.userData || {}) },
            disposed: false,
            clone() {
                return createTex({
                    ...opts,
                    source: this.source,
                    mipmaps: this.mipmaps,
                    userData: { ...this.userData },
                });
            },
            dispose() { this.disposed = true; },
        };
        return tex;
    }

    // 1. SharedTextureRegistry identity & sampler/colorSpace differentiation
    const texReg = new SharedTextureRegistry(mockTHREE);
    const t1 = createTex({ userData: { sharedSourceUrl: '/custom-objects-optimized/textures/wall.ktx2' } });
    const t2 = createTex({ userData: { sharedSourceUrl: '/custom-objects-optimized/textures/wall.ktx2' } });
    const tDiffWrap = createTex({ wrapS: mockTHREE.ClampToEdgeWrapping, userData: { sharedSourceUrl: '/custom-objects-optimized/textures/wall.ktx2' } });
    const tDiffCs = createTex({ colorSpace: '', userData: { sharedSourceUrl: '/custom-objects-optimized/textures/wall.ktx2' } });

    const c1 = texReg.canonicalizeTexture(t1);
    const c2 = texReg.canonicalizeTexture(t2);
    const cWrap = texReg.canonicalizeTexture(tDiffWrap);
    const cCs = texReg.canonicalizeTexture(tDiffCs);

    assert.strictEqual(c1, t1);
    assert.strictEqual(c2, t1, 'Identical texture config must share canonical Texture object');
    assert.strictEqual(t2.disposed, true, 'Duplicate wrapper must be disposed when replaced');
    assert.notStrictEqual(cWrap, c1, 'Different wrapS must remain distinct Texture instance');
    assert.notStrictEqual(cCs, c1, 'Different colorSpace must remain distinct Texture instance');
    assert.strictEqual(texReg.stats.deduplicatedRefs, 1);

    // GPU byte estimation deduplicates by source.uuid
    const memEst = estimateTexturesGpuMemoryBytes(mockTHREE, [c1, cWrap, cCs]);
    assert.strictEqual(memEst.uniqueSources, 1, 'Cloned textures sharing source.uuid count GPU source bytes once');
    assert.strictEqual(memEst.totalBytes, 262144 + 65536);
    assert.strictEqual(describeTextureFormat(mockTHREE, 37808), 'ASTC_4x4');
    assert.strictEqual(describeTextureFormat(mockTHREE, 36492), 'BC7');

    // 2. KTX2 shared cache in-flight deduplication and retry on failure
    let underlyingCalls = 0;
    let shouldFailOnce = true;
    const mockKtx2Loader = {
        load(url, onLoad, _onProg, onError) {
            underlyingCalls++;
            setTimeout(() => {
                if (shouldFailOnce) {
                    shouldFailOnce = false;
                    onError(new Error('transient error'));
                    return;
                }
                onLoad(createTex({ name: url, format: mockTHREE.RGBA_ASTC_4x4_Format }));
            }, 5);
        },
    };
    wrapKtx2LoaderWithSharedCache(mockKtx2Loader, mockTHREE);

    await assert.rejects(() => new Promise((res, rej) => mockKtx2Loader.load('/custom-objects-optimized/textures/a.ktx2', res, null, rej)));
    const [ka, kb] = await Promise.all([
        new Promise((res, rej) => mockKtx2Loader.load('/custom-objects-optimized/textures/a.ktx2?x=1', res, null, rej)),
        new Promise((res, rej) => mockKtx2Loader.load('/custom-objects-optimized/textures/a.ktx2?x=1', res, null, rej)),
    ]);
    assert.strictEqual(underlyingCalls, 2, 'Should fail once, evict cache, then transcode once for concurrent hits');
    assert.notStrictEqual(ka, kb, 'Each GLB parse gets its own clonable Texture wrapper sharing Source until canonicalized');
    assert.strictEqual(ka.source, kb.source);
    assert.strictEqual(mockKtx2Loader.sharedStats.deduplicatedHits, 1);
    assert.strictEqual(mockKtx2Loader.sharedStats.transcodedCount, 1);

    // 3. SharedMaterialRegistry vs mutable material separation
    const matReg = new SharedMaterialRegistry();
    function makeSrcMat(overrides = {}) {
        return {
            type: 'MeshStandardMaterial',
            color: { getHexString: () => 'ffffff' },
            emissive: { getHexString: () => '000000' },
            emissiveIntensity: 1,
            roughness: 0.7,
            metalness: 0.1,
            opacity: 1,
            transparent: false,
            alphaTest: 0,
            depthWrite: true,
            depthTest: true,
            side: 2,
            vertexColors: false,
            flatShading: false,
            fog: true,
            toneMapped: true,
            map: c1,
            disposed: false,
            userData: {},
            clone() { return { ...this, userData: {}, disposed: false, dispose() { this.disposed = true; } }; },
            dispose() { this.disposed = true; },
            ...overrides,
        };
    }

    const sharedMatA = matReg.getOrCreate(makeSrcMat(), (s) => s.clone(), 'instanced-opaque');
    const sharedMatB = matReg.getOrCreate(makeSrcMat(), (s) => s.clone(), 'instanced-opaque');
    const sharedMatDiffMap = matReg.getOrCreate(makeSrcMat({ map: cWrap }), (s) => s.clone(), 'instanced-opaque');
    assert.strictEqual(sharedMatA, sharedMatB);
    assert.notStrictEqual(sharedMatA, sharedMatDiffMap);
    assert.strictEqual(sharedMatA.userData.isSharedImmutableMaterial, true);

    // 4. Leak-free resource disposal: cartoonMaterialPairs WeakMap, PointLight shadow.map, AnimationMixer
    const cartoonMaterialPairs = new WeakMap();
    const activeAnimationGroups = new Set();
    let transparentUnregistered = 0;

    const toonMat = makeSrcMat({ type: 'MeshToonMaterial' });
    const smoothMat = makeSrcMat({ type: 'MeshLambertMaterial' });
    cartoonMaterialPairs.set(toonMat, { toon: toonMat, smooth: smoothMat });
    cartoonMaterialPairs.set(smoothMat, { toon: toonMat, smooth: smoothMat });

    const ownedGeo = { disposed: false, dispose() { this.disposed = true; } };
    const sharedGeo = { disposed: false, dispose() { this.disposed = true; } };
    const shadowMap = { disposed: false, dispose() { this.disposed = true; } };
    const light = { isLight: true, shadow: { map: shadowMap }, disposed: false, dispose() { this.disposed = true; } };
    let mixerStopped = false;
    let mixerUncached = false;

    const testGroup = {
        userData: {
            animationMixer: {
                stopAllAction() { mixerStopped = true; },
                uncacheRoot() { mixerUncached = true; },
            },
            catalogLights: [light],
            catalogOwnedShadowCameras: new Set(['cam']),
        },
        traverse(cb) {
            cb(this);
            cb({ isMesh: true, geometry: ownedGeo, material: toonMat, userData: {} });
            cb({ isMesh: true, geometry: sharedGeo, material: sharedMatA, userData: { sharedCustomAssetGeometry: true } });
            cb(light);
        },
    };
    activeAnimationGroups.add(testGroup);

    disposeObjectResources(testGroup, {
        cartoonMaterialPairs,
        activeAnimationGroups,
        unregisterTransparentSubtree: () => { transparentUnregistered++; },
    });

    assert.strictEqual(activeAnimationGroups.size, 0);
    assert.strictEqual(transparentUnregistered, 1);
    assert.strictEqual(mixerStopped, true);
    assert.strictEqual(mixerUncached, true);
    assert.strictEqual(ownedGeo.disposed, true);
    assert.strictEqual(sharedGeo.disposed, false, 'Shared custom asset geometry must not be disposed per object');
    assert.strictEqual(toonMat.disposed, true);
    assert.strictEqual(smoothMat.disposed, true, 'Inactive paired smooth material must also be disposed');
    assert.strictEqual(cartoonMaterialPairs.has(toonMat), false);
    assert.strictEqual(cartoonMaterialPairs.has(smoothMat), false);
    assert.strictEqual(sharedMatA.disposed, false, 'Shared immutable material must not be disposed per group');
    assert.strictEqual(shadowMap.disposed, true, 'PointLight shadow.map must be disposed');
    assert.strictEqual(light.shadow.map, null);
    assert.strictEqual(light.disposed, true);
    assert.strictEqual(testGroup.userData.catalogLights.length, 0);
    assert.strictEqual(testGroup.userData.catalogOwnedShadowCameras.size, 0);

    // 5. Static template shares material between unflipped & flipped variants + respects shared registry
    const gltfScene = {
        clone() {
            const geom = {
                attributes: { position: { itemSize: 3, count: 3, array: new Float32Array(9) } },
                boundingBox: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 }, clone() { return { ...this }; } },
                index: { array: new Uint16Array([0, 1, 2]), needsUpdate: false },
                getIndex() { return this.index; },
                clone() {
                    return {
                        ...this,
                        index: { array: new Uint16Array(this.index.array), needsUpdate: false },
                        getIndex() { return this.index; },
                        applyMatrix4() {},
                        computeBoundingBox() { this.boundingBox = { min: { x: -1, y: 0, z: 0 }, max: { x: 0, y: 1, z: 1 }, clone() { return { ...this }; } }; },
                        computeBoundingSphere() {},
                    };
                },
                computeBoundingBox() {},
            };
            const mesh = {
                isMesh: true,
                geometry: geom,
                material: makeSrcMat(),
                matrixWorld: { clone() { return { elements: new Float32Array(16) }; } },
            };
            return {
                scale: { multiplyScalar() {} },
                position: { x: 0, y: 0, z: 0 },
                updateMatrixWorld() {},
                traverse(fn) { fn(mesh); },
            };
        },
        traverse() {},
    };
    class Box3Mock {
        constructor() { this.min = { x: 0, y: 0, z: 0, set(x,y,z){this.x=x;this.y=y;this.z=z;} }; this.max = { x: 1, y: 1, z: 1, set(x,y,z){this.x=x;this.y=y;this.z=z;} }; }
        setFromObject() { return this; }
        isEmpty() { return false; }
        getCenter(v) { v.x = 0.5; v.y = 0.5; v.z = 0.5; return v; }
        clone() { return new Box3Mock(); }
    }
    class Vector3Mock { constructor(x=0,y=0,z=0){this.x=x;this.y=y;this.z=z;} }
    class Matrix4Mock { makeScale(){return this;} multiply(){return this;} }
    const fakeThreeForTpl = { Box3: Box3Mock, Vector3: Vector3Mock, Matrix4: Matrix4Mock };

    const tpl = extractStaticAssetTemplate(fakeThreeForTpl, { scene: gltfScene, animations: [] }, { id: 'wall', visual: { assetUrl: '/a.glb' } }, {
        getSharedMaterial: (s, f, e) => matReg.getOrCreate(s, f, e),
    });
    const unflippedVar = tpl.getVariant ? tpl.getVariant(false) : tpl.primitives[0].getVariant(false);
    const flippedVar = tpl.primitives[0].getVariant(true);
    assert.strictEqual(unflippedVar.material, flippedVar.material, 'Flipped and unflipped variants share the same material');
    tpl.dispose();
    assert.strictEqual(unflippedVar.material.disposed, false, 'Template disposal preserves shared registry material');

    console.log('✓ SharedTextureRegistry, KTX2 shared cache, SharedMaterialRegistry, WeakMap & shadow disposal, and template material sharing tests passed.');
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

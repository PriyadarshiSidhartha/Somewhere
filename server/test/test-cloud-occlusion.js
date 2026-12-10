const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

async function main() {
    const cloudOcclusion = await import(
        pathToFileURL(path.join(__dirname, '..', 'public', 'cloudOcclusion.mjs')).href
    );
    const staticInstancing = await import(
        pathToFileURL(path.join(__dirname, '..', 'public', 'staticInstancing.mjs')).href
    );

    const {
        CLOUD_TRANSMITTANCE_KNOTS,
        evaluateCloudOcclusionProfile,
        compositeTransparentOverCloud,
    } = cloudOcclusion;
    const { extractStaticAssetTemplate } = staticInstancing;

    // 1. Knot profile monotonicity & exact boundary continuity across 0..100u
    assert.deepStrictEqual(
        [...CLOUD_TRANSMITTANCE_KNOTS],
        [5, 11, 18, 26, 35, 43, 50, 75],
        'Transmittance knot distances must cover near glass range and 40-50u fade range'
    );

    // Cloud bank starting at d=18..43, with additional distant cloud 60..90
    const knots = [1.0, 1.0, 0.95, 0.55, 0.25, 0.08, 0.08, 0.02];
    const nearLight = [0.70, 0.72, 0.76];
    const fullColor = [0.80, 0.75, 0.72];
    const fullAlpha = 0.99;

    // In front of cloud (d=8): zero attenuation
    const pFront = evaluateCloudOcclusionProfile({ knots, nearLight, fullColor, fullAlpha, distance: 8 });
    assert(Math.abs(pFront.transmittance - 1.0) < 1e-6, 'Before cloud should have T=1');
    assert(pFront.light.every((v) => Math.abs(v) < 1e-6), 'Before cloud should have L=0');

    // Inside partial cloud (d=22): smooth partial transmittance and scaled near light
    const pInside = evaluateCloudOcclusionProfile({ knots, nearLight, fullColor, fullAlpha, distance: 22 });
    assert(Math.abs(pInside.transmittance - 0.75) < 1e-6, 'Mid-interval [18,26] should interpolate T=0.75');
    assert(Math.abs(pInside.light[0] - nearLight[0] * (0.25 / 0.92)) < 1e-6, 'Inside cloud light should scale by local near optical fraction');

    // Continuity across the d=50 nearLight boundary
    const p499 = evaluateCloudOcclusionProfile({ knots, nearLight, fullColor, fullAlpha, distance: 49.999 });
    const p500 = evaluateCloudOcclusionProfile({ knots, nearLight, fullColor, fullAlpha, distance: 50.0 });
    const p501 = evaluateCloudOcclusionProfile({ knots, nearLight, fullColor, fullAlpha, distance: 50.001 });
    for (let c = 0; c < 3; c++) {
        assert(Math.abs(p499.light[c] - p500.light[c]) < 1e-3, 'Near light must be continuous approaching d=50');
        assert(Math.abs(p501.light[c] - p500.light[c]) < 1e-3, 'Near light must be continuous past d=50');
    }

    // Far behind full cloud deck (d=100): matches full cloud (L_full, T_full)
    const pFull = evaluateCloudOcclusionProfile({ knots, nearLight, fullColor, fullAlpha, distance: 100 });
    assert(Math.abs(pFull.transmittance - (1 - fullAlpha)) < 1e-6);
    for (let c = 0; c < 3; c++) {
        assert(Math.abs(pFull.light[c] - fullColor[c] * fullAlpha) < 1e-6);
    }

    // 2. Inductive radiative transfer equivalence:
    // Ray setup:
    // - Sky background C_bg behind D_opaque
    // - Cloud 3 behind Glass B (d > 42): T3, L3
    // - Fading / Glass B at d=42 with (C_b, a_b)
    // - Cloud 2 BETWEEN Glass A and B (7 < d < 42): T2, L2
    // - Glass A at d=7 with (C_a, a_a)
    // - Cloud 1 IN FRONT OF Glass A (0 < d < 7): T1, L1
    const C_bg = [0.22, 0.38, 0.72];
    const T1 = 0.80, L1 = [0.16, 0.17, 0.19];
    const T2 = 0.35, L2 = [0.52, 0.48, 0.44];
    const T3 = 0.50, L3 = [0.35, 0.30, 0.25];
    const C_a = [0.85, 0.94, 1.0], a_a = 0.28; // clear/cool foreground glass
    const C_b = [0.75, 0.30, 0.15], a_b = 0.65; // distant fading / tinted surface

    // Exact physical forward integration (back-to-front ground truth):
    const R_behindB = [0, 1, 2].map((c) => T3 * C_bg[c] + L3[c]);
    const R_afterB = [0, 1, 2].map((c) => a_b * C_b[c] + (1 - a_b) * R_behindB[c]);
    const R_behindA = [0, 1, 2].map((c) => T2 * R_afterB[c] + L2[c]);
    const R_afterA = [0, 1, 2].map((c) => a_a * C_a[c] + (1 - a_a) * R_behindA[c]);
    const exactFinal = [0, 1, 2].map((c) => T1 * R_afterA[c] + L1[c]);

    // Pipeline state:
    // First post-cloud background buffer contains full [0, D_opaque] integration:
    const T_toB = T1 * T2;
    const L_toB = [0, 1, 2].map((c) => L1[c] + T1 * L2[c]);
    const fb0 = [0, 1, 2].map((c) => L_toB[c] + T_toB * R_behindB[c]);

    // Step 1: Render B (farther) using front-cloud (T_toB, L_toB)
    const fb1 = compositeTransparentOverCloud({
        dstColor: fb0,
        objColor: C_b,
        objAlpha: a_b,
        frontTransmittance: T_toB,
        frontLight: L_toB,
    });
    // Step 2: Render A (closer) using front-cloud (T1, L1)
    const fb2 = compositeTransparentOverCloud({
        dstColor: fb1,
        objColor: C_a,
        objAlpha: a_a,
        frontTransmittance: T1,
        frontLight: L1,
    });

    for (let c = 0; c < 3; c++) {
        assert(
            Math.abs(fb2[c] - exactFinal[c]) < 1e-12,
            `Multi-layer volumetric cloud composite must match exact radiative transfer (${fb2[c]} vs ${exactFinal[c]})`
        );
    }

    // Behind completely opaque cloud (T=0, L=C_cloud): fading object must be 100% hidden
    const cloudColor = [0.64, 0.62, 0.68];
    const hiddenResult = compositeTransparentOverCloud({
        dstColor: cloudColor,
        objColor: [1.0, 0.1, 0.1],
        objAlpha: 0.75,
        frontTransmittance: 0.0,
        frontLight: cloudColor,
    });
    for (let c = 0; c < 3; c++) {
        assert(Math.abs(hiddenResult[c] - cloudColor[c]) < 1e-12, 'Opaque cloud must completely hide fading/transparent geometry behind it');
    }

    // 3. Instancing eligibility check for permanently transparent alphaMode:BLEND assets (opacity=1, transparent=true)
    const makeMockThree = () => {
        class Vector3 {
            constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
        }
        class Box3 {
            constructor() { this.min = { x: -0.5, y: 0, z: -0.5 }; this.max = { x: 0.5, y: 1, z: 0.5 }; }
            isEmpty() { return false; }
            setFromObject() { return this; }
            getCenter(target = new Vector3()) { target.x = 0; target.y = 0.5; target.z = 0; return target; }
            clone() { return new Box3(); }
        }
        return { Box3, Vector3 };
    };
    const makeMockScene = (transparent, opacity) => {
        const ThreeMock = makeMockThree();
        const mat = { transparent, opacity, depthWrite: !transparent, fog: true, userData: {}, clone() { return { ...this, userData: {} }; } };
        const root = {
            scale: { multiplyScalar() {} },
            position: { x: 0, y: 0, z: 0 },
            updateMatrixWorld() {},
            traverse(fn) {
                fn({ isMesh: true, geometry: { boundingBox: new ThreeMock.Box3(), computeBoundingBox() {} }, material: mat, matrixWorld: { clone: () => ({}) } });
            },
            clone() { return root; },
        };
        return root;
    };

    const blendGlassTemplate = extractStaticAssetTemplate(
        makeMockThree(),
        { scene: makeMockScene(true, 1.0) },
        { id: 'glass_window', visual: { assetUrl: '/glass.glb' } }
    );
    assert.strictEqual(blendGlassTemplate, null, 'Permanently transparent alphaMode:BLEND mesh (transparent=true, opacity=1) must bypass opaque instancing');

    const opaqueTemplate = extractStaticAssetTemplate(
        makeMockThree(),
        { scene: makeMockScene(false, 1.0) },
        { id: 'wood_block', visual: { assetUrl: '/wood.glb' } }
    );
    assert(opaqueTemplate && opaqueTemplate.primitives.length === 1, 'Opaque asset must remain eligible for static instancing');

    // 4. Regression guards for WebGL framebuffer depth-texture resize sync & vendor cache invalidation
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const serverJs = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    assert(
        /setFlooredComposerSize[\s\S]*Math\.floor\(this\._width \* this\._pixelRatio\)[\s\S]*Math\.floor\(this\._height \* this\._pixelRatio\)/.test(indexHtml),
        'EffectComposer.setSize must floor pixel dimensions to match drawing buffer and avoid fractional RenderTarget sizes'
    );
    assert(
        /class SceneContourPass[\s\S]*depthTest:\s*false[\s\S]*depthWrite:\s*false[\s\S]*setSize\(width, height\)[\s\S]*Math\.floor\(width\)[\s\S]*depthTexture\.image\.width\s*=\s*targetW/.test(indexHtml),
        'SceneContourPass must disable contourMaterial depthTest/depthWrite and synchronize normalTarget.depthTexture.image on integer setSize'
    );
    assert(
        /CLOUD_TRANSPARENT_UNIFORMS\s*=\s*\{[\s\S]*uCloudSceneDepth:\s*\{\s*value:\s*DUMMY_CLOUD_FALLBACK_TEXTURE\s*\}/.test(indexHtml) &&
        /finally\s*\{[\s\S]*CLOUD_TRANSPARENT_UNIFORMS\.uCloudSceneDepth\.value\s*=\s*DUMMY_CLOUD_FALLBACK_TEXTURE/.test(indexHtml),
        'CLOUD_TRANSPARENT_UNIFORMS must keep uCloudSceneDepth on DUMMY_CLOUD_FALLBACK_TEXTURE outside TransparentFadingScenePass'
    );
    assert(
        /\/vendor\/fx-lab-clouds\/atmosphere\.js\?v=/.test(indexHtml) &&
        /\/vendor\/fx-lab-clouds\/clouds\.js\?v=/.test(indexHtml),
        'Vendor cloud shader modules must use cache-busting import query strings'
    );
    assert(
        /app\.use\("\/vendor"[\s\S]*\\.\(mjs\|js\|css\|json\)\$\/i\.test\(filePath\)[\s\S]*setHeader\("Cache-Control",\s*"no-cache"\)/.test(serverJs),
        'Server must set Cache-Control: no-cache for JS/CSS/JSON modules served under /vendor'
    );

    console.log('✓ Cloud occlusion transmittance profile, multi-layer radiative transfer, FBO depth resize sync, and vendor cache guards passed.');
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

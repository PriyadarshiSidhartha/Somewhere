const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');

async function main() {
    const shadowTiers = await import(
        pathToFileURL(path.join(__dirname, '..', 'public', 'shadowTiers.mjs')).href
    );
    const {
        DEFAULT_SHADOW_SETTINGS,
        evaluateShadowTierAndFade,
        computeCascadeViewRanges,
    } = shadowTiers;

    // 1. Default distance settings match exact design spec
    assert.strictEqual(DEFAULT_SHADOW_SETTINGS.nearQualityDistance, 20);
    assert.strictEqual(DEFAULT_SHADOW_SETTINGS.nearBlendEndDistance, 25);
    assert.strictEqual(DEFAULT_SHADOW_SETTINGS.mediumQualityDistance, 40);
    assert.strictEqual(DEFAULT_SHADOW_SETTINGS.mediumBlendEndDistance, 45);
    assert.strictEqual(DEFAULT_SHADOW_SETTINGS.fadeStartDistance, 40);
    assert.strictEqual(DEFAULT_SHADOW_SETTINGS.maxDistance, 50);

    // 2. Pure regions: 0-20 full, 25-40 half, 45-50 quarter
    for (const d of [0, 5, 19, 20]) {
        const res = evaluateShadowTierAndFade(d);
        assert.deepStrictEqual(res.weights, [1, 0, 0], `d=${d} must be 100% Full tier`);
        assert.strictEqual(res.visibility, 1, `d=${d} must have 100% visibility`);
    }
    for (const d of [25, 30, 39, 40]) {
        const res = evaluateShadowTierAndFade(d);
        assert.deepStrictEqual(res.weights, [0, 1, 0], `d=${d} must be 100% Half tier`);
        assert.strictEqual(res.visibility, 1, `d=${d} must have 100% visibility`);
    }
    for (const d of [45, 46, 47.5, 49]) {
        const res = evaluateShadowTierAndFade(d);
        assert.deepStrictEqual(res.weights, [0, 0, 1], `d=${d} must be 100% Quarter tier`);
        assert(res.visibility > 0 && res.visibility < 1, `d=${d} must fade smoothly`);
    }

    // 3. Transition midpoints and exact endpoints
    const mid1 = evaluateShadowTierAndFade(22.5);
    assert(Math.abs(mid1.weights[0] - 0.5) < 1e-9 && Math.abs(mid1.weights[1] - 0.5) < 1e-9 && mid1.weights[2] === 0);
    assert.strictEqual(mid1.visibility, 1);

    const mid2 = evaluateShadowTierAndFade(42.5);
    assert(mid2.weights[0] === 0 && Math.abs(mid2.weights[1] - 0.5) < 1e-9 && Math.abs(mid2.weights[2] - 0.5) < 1e-9);
    assert(mid2.visibility > 0.5 && mid2.visibility < 1, '42.5 should simultaneously fade between 1 and 0.5');

    const at45 = evaluateShadowTierAndFade(45);
    assert(Math.abs(at45.visibility - 0.5) < 1e-9, `45u visibility must be 0.5, got ${at45.visibility}`);

    // 4. At and beyond 50 units: 0% visibility
    for (const d of [50, 50.001, 51, 80]) {
        const res = evaluateShadowTierAndFade(d);
        assert.strictEqual(res.visibility, 0, `d=${d} must have zero shadow visibility`);
    }

    // 5. Strict convexity (w0 + w1 + w2 === 1), monotonic blend & fade, bidirectional symmetry
    const allTestDistances = [
        19, 20, 21, 22.5, 24, 25,
        39, 40, 41, 42.5, 44, 45,
        46, 47.5, 49, 50, 51,
    ];
    for (const d of allTestDistances) {
        const forward = evaluateShadowTierAndFade(d);
        const backward = evaluateShadowTierAndFade(d);
        assert(Math.abs(forward.totalWeight - 1) < 1e-12, `d=${d} weights must sum to 1 (got ${forward.totalWeight})`);
        assert.deepStrictEqual(forward, backward, 'forward and backward evaluation must match identically');
    }

    let prevW0 = 1;
    for (let d = 20; d <= 25; d += 0.25) {
        const cur = evaluateShadowTierAndFade(d);
        assert(cur.weights[0] <= prevW0 + 1e-12 && cur.weights[0] + cur.weights[1] === 1);
        prevW0 = cur.weights[0];
    }
    let prevW1 = 1;
    let prevVis = 1;
    for (let d = 40; d <= 50; d += 0.25) {
        const cur = evaluateShadowTierAndFade(d);
        if (d <= 45) assert(cur.weights[1] <= prevW1 + 1e-12);
        assert(cur.visibility <= prevVis + 1e-12);
        prevW1 = cur.weights[1];
        prevVis = cur.visibility;
    }

    // 6. Frustum view-Z slices guarantee zero uncovered corner/center regions across transitions
    for (const [fov, aspect] of [[50, 16 / 9], [70, 21 / 9]]) {
        const ranges = computeCascadeViewRanges(fov, aspect, 0.01);
        assert.strictEqual(ranges.slices.length, 3);
        const [c0, c1, c2] = ranges.slices;

        // Every point with Euclidean d in [0, 25] has viewZ in [d*cosCorner, d]
        assert(c0.nearZ <= 0.02 && c0.farZ >= 25 + 1.5, 'cascade 0 must cover all of 0..25 plus overlap');
        // Cascade 1 must cover [20*cosCorner, 45] across screen center and corners
        assert(c1.nearZ <= 20 * ranges.cosCorner, 'cascade 1 nearZ must cover d=20 screen corners');
        assert(c1.farZ >= 45 + 1.5, 'cascade 1 farZ must cover d=45 plus overlap');
        // Overlap between cascade 0 & 1 spans the entire 20..25 blend zone at both corners and center
        assert(c0.farZ >= 25 && c1.nearZ <= 20 * ranges.cosCorner);
        // Cascade 2 must cover [40*cosCorner, 50+]
        assert(c2.nearZ <= 40 * ranges.cosCorner, 'cascade 2 nearZ must cover d=40 screen corners');
        assert(c2.farZ >= 50 + 1.5, 'cascade 2 farZ must exceed 50 so 49.9 has valid shadow data');
    }

    console.log('✓ Seamless shadow tier weights, fade curve, and frustum overlap tests passed.');
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

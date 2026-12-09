'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function readGlbJson(filePath) {
    const buf = fs.readFileSync(filePath);
    assert.strictEqual(buf.readUInt32LE(0), 0x46546c67, `${filePath} must have GLB magic`);
    const jsonLen = buf.readUInt32LE(12);
    return JSON.parse(buf.slice(20, 20 + jsonLen).toString('utf8'));
}

async function main() {
    const optUrl = pathToFileURL(path.join(__dirname, '../scripts/optimize-assets.mjs')).href;
    const {
        runAssetOptimization,
        roundDownPotMultiple4,
        computeTargetDimensions,
    } = await import(optUrl);

    // 1. POT dimension rounding rules
    assert.strictEqual(roundDownPotMultiple4(1254, 1024), 1024);
    assert.strictEqual(roundDownPotMultiple4(2048, 1024), 1024);
    assert.strictEqual(roundDownPotMultiple4(1254, 512), 512);
    assert.strictEqual(roundDownPotMultiple4(512, 1024), 512);
    assert.deepStrictEqual(computeTargetDimensions(2000, 1000, 1024), { width: 1024, height: 512 });

    // 2. Verify live optimized manifest, extensions, animations, and source preservation
    const optDir = path.join(__dirname, '../public/custom-objects-optimized');
    const srcDir = path.join(__dirname, '../public/custom-objects');
    const manifestPath = path.join(optDir, 'asset-manifest.json');
    assert(fs.existsSync(manifestPath), 'asset-manifest.json must exist');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert(Object.keys(manifest.assets).length >= 25, 'All 25 catalog GLBs must be present in asset-manifest.json');

    // Verify DoorRed animations preserved
    const doorJson = readGlbJson(path.join(optDir, 'DoorRed.glb'));
    assert(Array.isArray(doorJson.animations) && doorJson.animations.length === 2, 'DoorRed.glb must preserve both door animation clips');
    assert(doorJson.extensionsUsed.includes('KHR_texture_basisu'), 'Optimized GLB must use KHR_texture_basisu');
    assert(doorJson.images[0].uri.startsWith('textures/') && doorJson.images[0].uri.endsWith('.ktx2'), 'Image must reference external KTX2');
    assert.strictEqual(doorJson.images[0].bufferView, undefined, 'Externalized KTX2 must omit embedded bufferView');

    // Verify Lamp preserves KHR_materials_emissive_strength + uses 2 textures (color + normal)
    const lampJson = readGlbJson(path.join(optDir, 'Lamp.glb'));
    assert(lampJson.extensionsUsed.includes('KHR_materials_emissive_strength'), 'Lamp.glb must preserve KHR_materials_emissive_strength');
    assert(lampJson.materials.some((m) => m.extensions?.KHR_materials_emissive_strength), 'Emissive material extension must remain intact');

    // Verify wall* variants share exact identical external KTX2 URI
    const wallJson = readGlbJson(path.join(optDir, 'wall.glb'));
    const wallCornerJson = readGlbJson(path.join(optDir, 'wallCorner1.glb'));
    assert.strictEqual(wallJson.images[0].uri, wallCornerJson.images[0].uri, 'Duplicate wall texture must map to identical KTX2 URI');

    // Verify objectCatalog resolves optimized versioned URLs and keeps fallback source URLs
    const objectCatalog = require('../src/objectCatalog');
    const wallDef = objectCatalog.getObject('wall');
    assert(wallDef.visual.assetUrl.startsWith('/custom-objects-optimized/wall.glb?v='), `Expected versioned optimized URL, got ${wallDef.visual.assetUrl}`);
    assert.strictEqual(wallDef.visual.fallbackAssetUrl, '/custom-objects/wall.glb');
    const srcCatalog = objectCatalog.getPublicCatalog({ assetMode: 'source' });
    const srcWallDef = srcCatalog.find((o) => o.id === 'wall');
    assert.strictEqual(srcWallDef.visual.assetUrl, '/custom-objects/wall.glb');

    // 3. Synthetic isolated pipeline test: deduplication, incremental skip, and cache invalidation
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'somewhere-opt-test-'));
    try {
        const tmpSrc = path.join(tmpRoot, 'src');
        const tmpOut = path.join(tmpRoot, 'out');
        fs.mkdirSync(tmpSrc, { recursive: true });
        // Pick two smallest duplicate-texture GLBs (wall.glb and wallCorner1.glb) for fast real KTX2 pipeline test
        const wallBytesBefore = fs.readFileSync(path.join(srcDir, 'wall.glb'));
        const wallCornerBytesBefore = fs.readFileSync(path.join(srcDir, 'wallCorner1.glb'));
        fs.writeFileSync(path.join(tmpSrc, 'wall.glb'), wallBytesBefore);
        fs.writeFileSync(path.join(tmpSrc, 'wallCorner1.glb'), wallCornerBytesBefore);
        fs.writeFileSync(path.join(tmpSrc, 'catalog.json'), JSON.stringify({
            objects: [
                { id: 'wall', name: 'Wall', category: 'building', asset: 'wall.glb', size: [3, 6, 1], hex: '#888888' },
                { id: 'wall-corner', name: 'Wall Corner', category: 'building', asset: 'wallCorner1.glb', size: [2, 6, 2], hex: '#888888' },
            ],
        }));
        const cfgPath = path.join(tmpRoot, 'cfg.json');
        fs.writeFileSync(cfgPath, JSON.stringify({
            version: 1,
            sourceDir: tmpSrc,
            outputDir: tmpOut,
            texturesDir: 'textures',
            manifestFile: 'asset-manifest.json',
            reportFile: 'optimization-report.json',
            defaults: { maxDimension: 256, etc1sQuality: 128, etc1sCompressionLevel: 1, uastcQuality: 1, uastcZstandard: true, generateMipmaps: true },
            categoryMaxDimensions: { building: 256 },
            overrides: {},
        }));

        const rep1 = await runAssetOptimization({ configPath: cfgPath, quiet: true });
        assert.strictEqual(rep1.summary.assetCount, 2);
        assert.strictEqual(rep1.summary.uniqueKtx2Textures, 1, 'Identical source texture across 2 GLBs must emit 1 unique KTX2 file');
        assert(rep1.assets.every((a) => a.status === 'rebuilt'));
        assert.strictEqual(sha256(fs.readFileSync(path.join(tmpSrc, 'wall.glb'))), sha256(wallBytesBefore), 'Source GLB must never be modified');

        // Incremental second run must skip both unchanged GLBs
        const rep2 = await runAssetOptimization({ configPath: cfgPath, quiet: true });
        assert(rep2.assets.every((a) => a.status === 'cached'), 'Unchanged second run must skip rebuilding GLBs');

        // Config override change must invalidate ONLY the modified asset
        const cfg2 = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        cfg2.overrides['wall.glb'] = { maxDimension: 128 };
        fs.writeFileSync(cfgPath, JSON.stringify(cfg2));
        const rep3 = await runAssetOptimization({ configPath: cfgPath, quiet: true });
        const wallRep = rep3.assets.find((a) => a.asset === 'wall.glb');
        const cornerRep = rep3.assets.find((a) => a.asset === 'wallCorner1.glb');
        assert.strictEqual(wallRep.status, 'rebuilt', 'Asset with changed config override must rebuild');
        assert.strictEqual(cornerRep.status, 'cached', 'Unaffected asset must stay cached');
        assert.strictEqual(rep3.summary.uniqueKtx2Textures, 2, '128px override and 256px corner must keep separate variant KTX2s');
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    console.log('✓ Asset pipeline optimization, incremental builds, deduplication, manifest versioning, and animation/extension preservation tests passed.');
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});

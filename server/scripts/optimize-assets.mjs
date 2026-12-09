#!/usr/bin/env node
/**
 * Somewhere — Offline Asset Optimization Pipeline (Phase 4B–4E)
 *
 * Preserves source GLBs in public/custom-objects/ and emits deduplicated,
 * POT-resized, BasisU KTX2 (ETC1S color / UASTC normal & data) runtime assets
 * into public/custom-objects-optimized/ along with asset-manifest.json and
 * optimization-report.json.
 *
 * Usage:
 *   npm run assets:optimize               # Incremental optimize all catalog GLBs
 *   npm run assets:optimize -- --force    # Reprocess all assets
 *   npm run assets:optimize -- --asset Wall.glb
 *   npm run assets:report                 # Show summary report without rebuilding
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRTextureBasisu } from '@gltf-transform/extensions';
import { KTX2Encoder } from '@babylonjs/ktx2encoder';
import BASIS from '@babylonjs/ktx2encoder/wasm/basis_encoder.js';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..');

function sha256Hex(buffer, len = 16) {
    return crypto.createHash('sha256').update(buffer).digest('hex').slice(0, len);
}

function parseCliArgs(argv) {
    const args = { force: false, reportOnly: false, assets: [], configPath: path.join(SERVER_ROOT, 'asset-pipeline.config.json') };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--force' || arg === '-f') args.force = true;
        else if (arg === '--report' || arg === '-r') args.reportOnly = true;
        else if (arg === '--asset' && argv[i + 1]) args.assets.push(argv[++i]);
        else if (arg.startsWith('--asset=')) args.assets.push(arg.slice('--asset='.length));
        else if (arg === '--config' && argv[i + 1]) args.configPath = path.resolve(argv[++i]);
    }
    return args;
}

export function roundDownPotMultiple4(dim, maxDim) {
    const capped = Math.min(dim, maxDim);
    let pot = 4;
    while (pot * 2 <= capped) pot *= 2;
    if (pot < 4) pot = 4;
    return pot;
}

export function computeTargetDimensions(srcW, srcH, maxDim) {
    const w = roundDownPotMultiple4(Math.max(4, srcW || maxDim), maxDim);
    const h = roundDownPotMultiple4(Math.max(4, srcH || maxDim), maxDim);
    return { width: w, height: h };
}

function classifyTextureSemantics(doc, targetTexture) {
    const semantics = new Set();
    for (const mat of doc.getRoot().listMaterials()) {
        if (mat.getBaseColorTexture() === targetTexture) semantics.add('baseColor');
        if (mat.getEmissiveTexture() === targetTexture) semantics.add('emissive');
        if (mat.getNormalTexture() === targetTexture) semantics.add('normal');
        if (mat.getMetallicRoughnessTexture() === targetTexture) semantics.add('metallicRoughness');
        if (mat.getOcclusionTexture() === targetTexture) semantics.add('occlusion');
    }
    if (semantics.has('normal')) return { usage: 'normal', semantics: [...semantics] };
    if (semantics.has('metallicRoughness') || semantics.has('occlusion')) return { usage: 'data', semantics: [...semantics] };
    return { usage: 'color', semantics: semantics.size ? [...semantics] : ['baseColor'] };
}

function resolveTextureMaxDim(config, category, assetName, texName) {
    const override = config.overrides?.[assetName];
    if (override?.textureMaxDimensions?.[texName] !== undefined) {
        return override.textureMaxDimensions[texName];
    }
    if (override?.maxDimension !== undefined) {
        return override.maxDimension;
    }
    if (config.categoryMaxDimensions?.[category] !== undefined) {
        return config.categoryMaxDimensions[category];
    }
    return config.defaults?.maxDimension ?? 512;
}

function injectExternalImageUrisInGlb(glbUint8Array, imageUriList) {
    const buf = Buffer.from(glbUint8Array);
    const magic = buf.readUInt32LE(0);
    if (magic !== 0x46546c67) throw new Error('Invalid GLB header');
    const jsonChunkLen = buf.readUInt32LE(12);
    const jsonChunkType = buf.readUInt32LE(16);
    if (jsonChunkType !== 0x4e4f534a) throw new Error('Expected JSON chunk at offset 12');

    const gltf = JSON.parse(buf.slice(20, 20 + jsonChunkLen).toString('utf8'));
    if (Array.isArray(gltf.images)) {
        for (let i = 0; i < gltf.images.length; i++) {
            if (!imageUriList[i]) continue;
            delete gltf.images[i].bufferView;
            gltf.images[i].uri = imageUriList[i];
            gltf.images[i].mimeType = 'image/ktx2';
        }
    }

    const rawJson = Buffer.from(JSON.stringify(gltf), 'utf8');
    const jsonPad = (4 - (rawJson.length % 4)) % 4;
    const paddedJson = Buffer.concat([rawJson, Buffer.alloc(jsonPad, 0x20)]);

    const tailOffset = 20 + jsonChunkLen;
    const binTail = buf.slice(tailOffset);
    const totalLength = 12 + 8 + paddedJson.length + binTail.length;

    const header = Buffer.alloc(20);
    header.writeUInt32LE(0x46546c67, 0);
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(totalLength, 8);
    header.writeUInt32LE(paddedJson.length, 12);
    header.writeUInt32LE(0x4e4f534a, 16);
    return Buffer.concat([header, paddedJson, binTail]);
}

function computeAssetGeometryStats(doc) {
    let vertices = 0;
    let triangles = 0;
    let primitives = 0;
    for (const mesh of doc.getRoot().listMeshes()) {
        for (const prim of mesh.listPrimitives()) {
            primitives++;
            const pos = prim.getAttribute('POSITION');
            if (pos) vertices += pos.getCount();
            const indices = prim.getIndices();
            if (indices) triangles += Math.floor(indices.getCount() / 3);
            else if (pos) triangles += Math.floor(pos.getCount() / 3);
        }
    }
    return {
        vertices,
        triangles,
        primitives,
        materials: doc.getRoot().listMaterials().length,
        animations: doc.getRoot().listAnimations().length,
    };
}

function estimateCompressedGpuBytes(width, height, format) {
    // 1x RGBA ASTC_4x4 / BC7 = 1 byte/pixel (+1/3 mipmap overhead); ETC1S->BC7 is 1 B/px (+1/3 mipmaps).
    const baseBytes = width * height; // 128 bits per 4x4 block = 1 byte per pixel
    return Math.round(baseBytes * 4 / 3);
}

async function createKtx2EncoderInstance() {
    const wasmPath = require.resolve('@babylonjs/ktx2encoder/wasm/basis_encoder.wasm', {
        paths: [path.join(SERVER_ROOT, 'node_modules')],
    });
    const wasmBytes = await fs.promises.readFile(wasmPath);
    KTX2Encoder.JSModule = BASIS;
    KTX2Encoder.WasmBinary = new Uint8Array(wasmBytes).buffer;
    return new KTX2Encoder();
}

export async function runAssetOptimization({
    configPath = path.join(SERVER_ROOT, 'asset-pipeline.config.json'),
    force = false,
    reportOnly = false,
    assetFilter = [],
    quiet = false,
} = {}) {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const sourceDir = path.resolve(SERVER_ROOT, config.sourceDir || 'public/custom-objects');
    const outputDir = path.resolve(SERVER_ROOT, config.outputDir || 'public/custom-objects-optimized');
    const texturesSubdir = config.texturesDir || 'textures';
    const texturesOutDir = path.join(outputDir, texturesSubdir);
    const manifestPath = path.join(outputDir, config.manifestFile || 'asset-manifest.json');
    const reportPath = path.join(outputDir, config.reportFile || 'optimization-report.json');

    const catalogPath = path.join(sourceDir, 'catalog.json');
    const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    const existingManifest = fs.existsSync(manifestPath)
        ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
        : { version: 1, assets: {}, textures: {} };

    if (reportOnly) {
        if (fs.existsSync(reportPath)) {
            const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
            if (!quiet) printReportSummary(report);
            return report;
        }
    }

    fs.mkdirSync(texturesOutDir, { recursive: true });
    const configHash = sha256Hex(Buffer.from(JSON.stringify(config)));
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
    let ktxEncoder = null;

    const filterSet = new Set(assetFilter.map((a) => path.basename(a).toLowerCase()));
    const entriesByAsset = new Map();
    for (const obj of catalog.objects || []) {
        if (!obj.asset) continue;
        if (!entriesByAsset.has(obj.asset)) entriesByAsset.set(obj.asset, []);
        entriesByAsset.get(obj.asset).push(obj);
    }

    // Also include AnchorStone if not duplicated
    const uniqueAssets = [...entriesByAsset.keys()];
    const nextManifest = {
        version: 1,
        generatedAt: new Date().toISOString(),
        pipelineConfigHash: configHash,
        outputBaseUrl: '/custom-objects-optimized',
        texturesDir: texturesSubdir,
        assets: { ...(existingManifest.assets || {}) },
        textures: { ...(existingManifest.textures || {}) },
    };

    const textureEncodeCache = new Map(); // variantKey -> manifest tex record
    const assetReports = [];
    const referencedTextureFiles = new Set();

    for (const assetName of uniqueAssets) {
        if (filterSet.size > 0 && !filterSet.has(assetName.toLowerCase())) {
            const prev = existingManifest.assets?.[assetName];
            if (prev) {
                for (const tUri of prev.textureUris || []) referencedTextureFiles.add(path.basename(tUri));
            }
            continue;
        }

        const srcPath = path.join(sourceDir, assetName);
        if (!fs.existsSync(srcPath)) continue;
        const srcBuf = fs.readFileSync(srcPath);
        const srcSha = sha256Hex(srcBuf, 16);
        const outGlbPath = path.join(outputDir, assetName);
        const catalogRefs = entriesByAsset.get(assetName) || [];
        const primaryEntry = catalogRefs[0];
        const category = primaryEntry?.category || 'custom';

        const assetConfigFingerprint = sha256Hex(Buffer.from(JSON.stringify({
            pipelineRev: 2,
            version: config.version || 1,
            defaults: config.defaults,
            categoryMax: config.categoryMaxDimensions?.[category],
            override: config.overrides?.[assetName] || null,
            category,
        })), 12);

        const prevEntry = existingManifest.assets?.[assetName];
        const canReuse = !force &&
            prevEntry &&
            prevEntry.sourceHash === srcSha &&
            prevEntry.configFingerprint === assetConfigFingerprint &&
            fs.existsSync(outGlbPath) &&
            (prevEntry.textureUris || []).every((uri) => fs.existsSync(path.join(outputDir, uri)));

        if (canReuse) {
            nextManifest.assets[assetName] = prevEntry;
            for (const uri of prevEntry.textureUris || []) {
                referencedTextureFiles.add(path.basename(uri));
            }
            assetReports.push({
                asset: assetName,
                ids: catalogRefs.map((e) => e.id),
                status: 'cached',
                sourceBytes: prevEntry.sourceBytes,
                optimizedGlbBytes: prevEntry.optimizedGlbBytes,
                textureUris: prevEntry.textureUris,
                geometry: prevEntry.geometry,
            });
            continue;
        }

        const doc = await io.read(srcPath);
        const geometry = computeAssetGeometryStats(doc);
        const textures = doc.getRoot().listTextures();
        const externalUris = [];

        if (textures.length > 0) {
            doc.createExtension(KHRTextureBasisu).setRequired(true);
        }

        for (let tIdx = 0; tIdx < textures.length; tIdx++) {
            const tex = textures[tIdx];
            const rawImg = tex.getImage();
            if (!rawImg || rawImg.byteLength === 0) {
                externalUris.push(null);
                continue;
            }
            const texName = tex.getName() || `tex${tIdx}`;
            const sourceImageHash = sha256Hex(Buffer.from(rawImg), 16);
            const { usage, semantics } = classifyTextureSemantics(doc, tex);
            const maxDim = resolveTextureMaxDim(config, category, assetName, texName);

            const meta = await sharp(rawImg).metadata();
            const srcW = meta.width || maxDim;
            const srcH = meta.height || maxDim;
            const { width, height } = computeTargetDimensions(srcW, srcH, maxDim);

            const codec = usage === 'color' ? 'etc1s' : 'uastc';
            const quality = usage === 'color'
                ? (config.defaults?.etc1sQuality ?? 200)
                : (config.defaults?.uastcQuality ?? 2);
            const compLevel = usage === 'color' ? (config.defaults?.etc1sCompressionLevel ?? 3) : 0;
            const useZstd = usage === 'color' ? false : (config.defaults?.uastcZstandard !== false);
            const generateMipmaps = config.defaults?.generateMipmaps !== false;

            const variantFingerprint = sha256Hex(Buffer.from(JSON.stringify({
                sourceImageHash,
                usage,
                width,
                height,
                codec,
                quality,
                compLevel,
                useZstd,
                generateMipmaps,
            })), 12);
            const ktxFilename = `${sourceImageHash}-${variantFingerprint}.ktx2`;
            const relUri = `${texturesSubdir}/${ktxFilename}`;
            const ktxOutPath = path.join(texturesOutDir, ktxFilename);

            if (!textureEncodeCache.has(ktxFilename)) {
                let encodedBuf;
                if (!force && fs.existsSync(ktxOutPath) && existingManifest.textures?.[relUri]) {
                    encodedBuf = fs.readFileSync(ktxOutPath);
                    textureEncodeCache.set(ktxFilename, existingManifest.textures[relUri]);
                } else {
                    if (!ktxEncoder) ktxEncoder = await createKtx2EncoderInstance();
                    const stats = await sharp(rawImg).stats();
                    const hasTranslucentAlpha = Boolean(meta.hasAlpha && stats.channels?.[3] && stats.channels[3].min < 255);
                    const resizedRgba = await sharp(rawImg)
                        .resize(width, height, { kernel: 'lanczos3', fit: 'fill' })
                        .ensureAlpha()
                        .raw()
                        .toBuffer();

                    const encodeOpts = usage === 'color'
                        ? {
                            usage: 'color',
                            etc1sQualityLevel: quality,
                            etc1sCompressionLevel: compLevel,
                            generateMipmaps,
                        }
                        : {
                            usage,
                            uastcQualityLevel: quality,
                            zstandard: useZstd,
                            generateMipmaps,
                        };

                    encodedBuf = Buffer.from(await ktxEncoder.encode(new Uint8Array(resizedRgba), width, height, encodeOpts));
                    fs.writeFileSync(ktxOutPath, encodedBuf);
                    const fileHash = sha256Hex(encodedBuf, 10);
                    textureEncodeCache.set(ktxFilename, {
                        uri: relUri,
                        hash: fileHash,
                        sourceImageHash,
                        sourceBytes: rawImg.byteLength,
                        sourceWidth: srcW,
                        sourceHeight: srcH,
                        width,
                        height,
                        bytes: encodedBuf.length,
                        usage,
                        semantics,
                        codec,
                        quality,
                        colorSpace: usage === 'color' ? 'srgb' : 'linear',
                        hasAlpha: hasTranslucentAlpha,
                        estimatedGpuBytes: estimateCompressedGpuBytes(width, height, codec),
                        estimatedPrevGpuBytes: Math.round(srcW * srcH * 4 * 4 / 3),
                    });
                }
            }

            nextManifest.textures[relUri] = textureEncodeCache.get(ktxFilename);
            referencedTextureFiles.add(ktxFilename);
            externalUris.push(relUri);
            tex.setMimeType('image/ktx2');
            tex.setImage(null);
        }

        const rawGlb = await io.writeBinary(doc);
        const finalGlb = injectExternalImageUrisInGlb(rawGlb, externalUris);
        fs.writeFileSync(outGlbPath, finalGlb);
        const outHash = sha256Hex(finalGlb, 10);

        const uniqueUris = [...new Set(externalUris.filter(Boolean))];
        const assetRecord = {
            asset: assetName,
            ids: catalogRefs.map((e) => e.id),
            category,
            hash: outHash,
            sourceHash: srcSha,
            configFingerprint: assetConfigFingerprint,
            sourceBytes: srcBuf.length,
            optimizedGlbBytes: finalGlb.length,
            textureUris: uniqueUris,
            geometry,
        };
        nextManifest.assets[assetName] = assetRecord;
        assetReports.push({ ...assetRecord, status: 'rebuilt' });
        if (!quiet) {
            console.log(
                `[optimize] ${assetName}: ${(srcBuf.length / 1024).toFixed(1)} KB -> ${(finalGlb.length / 1024).toFixed(1)} KB GLB + ${uniqueUris.length} KTX2 ref(s)`
            );
        }
    }

    // Collect totals across all active catalog manifest entries
    const activeTextures = new Map();
    let totalSourceBytes = 0;
    let totalOptimizedGlbBytes = 0;
    for (const assetName of uniqueAssets) {
        const rec = nextManifest.assets[assetName];
        if (!rec) continue;
        totalSourceBytes += rec.sourceBytes || 0;
        totalOptimizedGlbBytes += rec.optimizedGlbBytes || 0;
        for (const tUri of rec.textureUris || []) {
            if (nextManifest.textures[tUri]) activeTextures.set(tUri, nextManifest.textures[tUri]);
        }
    }

    // Also optimize standalone runtime skybox/celestial textures (preserving original source files).
    const standaloneSources = [
        {
            key: 'moonTexture',
            sourceRel: 'public/assets/moon-lroc-2k.jpg',
            fallbackUrl: '/assets/moon-lroc-2k.jpg',
            maxWidth: 1024,
            maxHeight: 512,
            etc1sQuality: 255,
            etc1sCompressionLevel: 4,
            flipY: true,
        },
    ];
    nextManifest.extras = { ...(existingManifest.extras || {}) };
    const extraTextures = [];
    for (const item of standaloneSources) {
        const srcAbs = path.join(SERVER_ROOT, item.sourceRel);
        if (!fs.existsSync(srcAbs)) continue;
        const rawBytes = fs.readFileSync(srcAbs);
        const sourceHash = sha256Hex(rawBytes, 16);
        const meta = await sharp(rawBytes).metadata();
        const srcW = meta.width || item.maxWidth;
        const srcH = meta.height || item.maxHeight;
        const targetW = roundDownPotMultiple4(srcW, item.maxWidth);
        const targetH = roundDownPotMultiple4(srcH, item.maxHeight);
        const fp = sha256Hex(Buffer.from(JSON.stringify({
            sourceHash, targetW, targetH, q: item.etc1sQuality, c: item.etc1sCompressionLevel, flipY: item.flipY,
        })), 12);
        const ktxFilename = `${path.basename(item.sourceRel, path.extname(item.sourceRel))}-${sourceHash}-${fp}.ktx2`;
        const relUri = `${texturesSubdir}/${ktxFilename}`;
        const ktxOutPath = path.join(texturesOutDir, ktxFilename);
        const prevExtra = existingManifest.extras?.[item.key];
        let extraRec;
        if (!force && prevExtra && prevExtra.uri === relUri && fs.existsSync(ktxOutPath)) {
            extraRec = prevExtra;
        } else {
            if (!ktxEncoder) ktxEncoder = await createKtx2EncoderInstance();
            const rgba = await sharp(rawBytes)
                .resize(targetW, targetH, { kernel: 'lanczos3', fit: 'fill' })
                .ensureAlpha()
                .raw()
                .toBuffer();
            const encodedBuf = Buffer.from(await ktxEncoder.encode(new Uint8Array(rgba), targetW, targetH, {
                usage: 'color',
                etc1sQualityLevel: item.etc1sQuality,
                etc1sCompressionLevel: item.etc1sCompressionLevel,
                generateMipmaps: true,
                flipY: item.flipY,
            }));
            fs.writeFileSync(ktxOutPath, encodedBuf);
            const fileHash = sha256Hex(encodedBuf, 10);
            extraRec = {
                uri: relUri,
                url: `/custom-objects-optimized/${relUri}?v=${fileHash}`,
                fallbackUrl: item.fallbackUrl,
                hash: fileHash,
                sourceHash,
                sourceBytes: rawBytes.length,
                bytes: encodedBuf.length,
                sourceWidth: srcW,
                sourceHeight: srcH,
                width: targetW,
                height: targetH,
                codec: 'etc1s',
                quality: item.etc1sQuality,
                colorSpace: 'srgb',
                estimatedPrevGpuBytes: Math.round(srcW * srcH * 4 * 4 / 3),
                estimatedGpuBytes: estimateCompressedGpuBytes(targetW, targetH, 'etc1s'),
            };
        }
        nextManifest.extras[item.key] = extraRec;
        referencedTextureFiles.add(ktxFilename);
        extraTextures.push(extraRec);
    }

    // Prune orphaned KTX2 files & manifest entries not referenced by any current asset
    if (filterSet.size === 0 && fs.existsSync(texturesOutDir)) {
        for (const file of fs.readdirSync(texturesOutDir)) {
            if (file.endsWith('.ktx2') && !referencedTextureFiles.has(file)) {
                fs.unlinkSync(path.join(texturesOutDir, file));
                delete nextManifest.textures[`${texturesSubdir}/${file}`];
            }
        }
    }

    let totalUniqueKtxBytes = 0;
    let totalEstimatedGpuBytes = 0;
    let totalPrevUniqueGpuBytes = 0;
    for (const t of activeTextures.values()) {
        totalUniqueKtxBytes += t.bytes || 0;
        totalEstimatedGpuBytes += t.estimatedGpuBytes || 0;
        totalPrevUniqueGpuBytes += t.estimatedPrevGpuBytes || 0;
    }

    const report = {
        generatedAt: nextManifest.generatedAt,
        summary: {
            assetCount: uniqueAssets.length,
            uniqueKtx2Textures: activeTextures.size,
            standaloneKtx2Textures: extraTextures.length,
            sourceTotalMB: +(totalSourceBytes / (1024 * 1024)).toFixed(2),
            optimizedGlbTotalMB: +(totalOptimizedGlbBytes / (1024 * 1024)).toFixed(2),
            optimizedKtx2TotalMB: +(totalUniqueKtxBytes / (1024 * 1024)).toFixed(2),
            optimizedCombinedMB: +((totalOptimizedGlbBytes + totalUniqueKtxBytes) / (1024 * 1024)).toFixed(2),
            reductionFactor: totalOptimizedGlbBytes + totalUniqueKtxBytes > 0
                ? +(totalSourceBytes / (totalOptimizedGlbBytes + totalUniqueKtxBytes)).toFixed(1)
                : 0,
            estimatedUniqueGpuBeforeMB: +(totalPrevUniqueGpuBytes / (1024 * 1024)).toFixed(2),
            estimatedUniqueGpuAfterMB: +(totalEstimatedGpuBytes / (1024 * 1024)).toFixed(2),
        },
        assets: assetReports,
        textures: [...activeTextures.values()],
        standaloneTextures: extraTextures,
    };

    fs.writeFileSync(manifestPath, JSON.stringify(nextManifest, null, 2));
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    if (!quiet) printReportSummary(report);
    return report;
}

function printReportSummary(report) {
    const s = report.summary;
    console.log('\n=== Somewhere Asset Optimization Report ===');
    console.log(`Catalog GLBs:          ${s.assetCount}`);
    console.log(`Source total:          ${s.sourceTotalMB} MB`);
    console.log(`Optimized GLB payload: ${s.optimizedGlbTotalMB} MB`);
    console.log(`Shared KTX2 textures:  ${s.optimizedKtx2TotalMB} MB (${s.uniqueKtx2Textures} unique files)`);
    console.log(`Combined runtime disk: ${s.optimizedCombinedMB} MB (${s.reductionFactor}x smaller)`);
    console.log(`Est. unique GPU VRAM:  ${s.estimatedUniqueGpuBeforeMB} MB -> ${s.estimatedUniqueGpuAfterMB} MB (with mipmaps)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    const cli = parseCliArgs(process.argv.slice(2));
    runAssetOptimization({
        configPath: cli.configPath,
        force: cli.force,
        reportOnly: cli.reportOnly,
        assetFilter: cli.assets,
    }).catch((err) => {
        console.error('[optimize-assets] Failed:', err);
        process.exit(1);
    });
}

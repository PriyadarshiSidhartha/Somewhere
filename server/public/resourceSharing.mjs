/**
 * Shared Texture, Material & Lifecycle Ownership Utilities (Phase 4C, 4F, 4G, 4J).
 */

export function normalizeTextureUrlKey(url) {
    if (typeof url !== 'string') return '';
    try {
        const parsed = new URL(url, 'http://localhost');
        return `${parsed.pathname}${parsed.search}`;
    } catch {
        return url;
    }
}

export function buildTextureSignature(texture) {
    if (!texture) return 'none';
    const srcKey = texture.userData?.sharedSourceUrl
        || texture.name
        || texture.image?.src
        || texture.source?.uuid
        || texture.uuid;
    const repX = texture.repeat?.x ?? 1;
    const repY = texture.repeat?.y ?? 1;
    const offX = texture.offset?.x ?? 0;
    const offY = texture.offset?.y ?? 0;
    const ctrX = texture.center?.x ?? 0;
    const ctrY = texture.center?.y ?? 0;
    return [
        srcKey,
        texture.colorSpace ?? '',
        texture.wrapS,
        texture.wrapT,
        texture.magFilter,
        texture.minFilter,
        texture.flipY ? 1 : 0,
        texture.anisotropy ?? 1,
        repX, repY,
        offX, offY,
        ctrX, ctrY,
        texture.rotation ?? 0,
        texture.mapping,
        texture.generateMipmaps ? 1 : 0,
    ].join('|');
}

export function describeTextureFormat(THREE, format) {
    if (!THREE || format === undefined || format === null) return 'UNKNOWN';
    if (format === THREE.RGBA_ASTC_4x4_Format || format === 37808) return 'ASTC_4x4';
    if (format === THREE.RGBA_BPTC_Format || format === 36492) return 'BC7';
    if (format === THREE.RGBA_ETC2_EAC_Format || format === 37496) return 'ETC2_RGBA';
    if (format === THREE.RGB_ETC2_Format || format === 37492) return 'ETC2_RGB';
    if (format === THREE.RGB_ETC1_Format || format === 36196) return 'ETC1';
    if (format === THREE.RGBA_S3TC_DXT5_Format || format === 33779) return 'BC3_DXT5';
    if (format === THREE.RGB_S3TC_DXT1_Format || format === 33776 || format === THREE.RGBA_S3TC_DXT1_Format || format === 33777) return 'BC1_DXT1';
    if (format === THREE.RGBAFormat) return 'RGBA8';
    return `FMT_${format}`;
}

export function estimateTextureGpuBytes(THREE, texture) {
    if (!texture) return 0;
    const mipmaps = Array.isArray(texture.mipmaps) ? texture.mipmaps : null;
    if (texture.isCompressedTexture && mipmaps && mipmaps.length > 0) {
        let sum = 0;
        for (let i = 0; i < mipmaps.length; i++) {
            const m = mipmaps[i];
            if (m?.data?.byteLength) sum += m.data.byteLength;
            else if (m?.width && m?.height) sum += Math.max(16, m.width * m.height);
        }
        if (sum > 0) return sum;
    }
    const w = texture.image?.width || texture.image?.videoWidth || mipmaps?.[0]?.width || 0;
    const h = texture.image?.height || texture.image?.videoHeight || mipmaps?.[0]?.height || 0;
    if (!w || !h) return 0;
    const mipMul = texture.generateMipmaps !== false ? 4 / 3 : 1;
    const bpp = texture.isCompressedTexture ? 1 : 4;
    return Math.round(w * h * bpp * mipMul);
}

export function estimateTexturesGpuMemoryBytes(THREE, texturesIterable) {
    const seenSources = new Set();
    let totalBytes = 0;
    let uniqueSources = 0;
    for (const tex of texturesIterable) {
        if (!tex) continue;
        const sourceId = tex.source?.uuid || tex.uuid;
        if (seenSources.has(sourceId)) continue;
        seenSources.add(sourceId);
        uniqueSources++;
        totalBytes += estimateTextureGpuBytes(THREE, tex);
    }
    return { uniqueSources, totalBytes };
}

export class SharedTextureRegistry {
    constructor(THREE) {
        this.THREE = THREE;
        this.texturesBySignature = new Map();
        this.stats = {
            canonicalCount: 0,
            deduplicatedRefs: 0,
        };
    }

    canonicalizeTexture(texture) {
        if (!texture) return null;
        const sig = buildTextureSignature(texture);
        const existing = this.texturesBySignature.get(sig);
        if (existing) {
            if (existing !== texture) {
                this.stats.deduplicatedRefs++;
                texture.dispose?.();
            }
            return existing;
        }
        texture.userData = texture.userData || {};
        texture.userData.sharedRuntimeTexture = true;
        texture.userData.sharedSignature = sig;
        this.texturesBySignature.set(sig, texture);
        this.stats.canonicalCount = this.texturesBySignature.size;
        return texture;
    }

    canonicalizeGltfScene(gltf) {
        if (!gltf?.scene) return gltf;
        const TEX_SLOTS = ['map', 'normalMap', 'emissiveMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'alphaMap'];
        gltf.scene.traverse((node) => {
            if (!node.isMesh || !node.material) return;
            const materials = Array.isArray(node.material) ? node.material : [node.material];
            for (const mat of materials) {
                if (!mat) continue;
                for (const slot of TEX_SLOTS) {
                    const tex = mat[slot];
                    if (!tex) continue;
                    mat[slot] = this.canonicalizeTexture(tex);
                }
            }
        });
        return gltf;
    }

    getEstimatedGpuBytes() {
        return estimateTexturesGpuMemoryBytes(this.THREE, this.texturesBySignature.values());
    }
}

export function wrapKtx2LoaderWithSharedCache(ktx2Loader, THREE) {
    if (!ktx2Loader || ktx2Loader.__sharedCacheWrapped) return ktx2Loader;
    const origLoad = ktx2Loader.load.bind(ktx2Loader);
    const cache = new Map();
    const stats = {
        requests: 0,
        deduplicatedHits: 0,
        transcodedCount: 0,
        totalTranscodeMs: 0,
        formatCounts: {},
    };

    ktx2Loader.load = function sharedCachedLoad(url, onLoad, onProgress, onError) {
        const key = normalizeTextureUrlKey(url);
        stats.requests++;
        let promise = cache.get(key);
        if (promise) {
            stats.deduplicatedHits++;
        } else {
            const t0 = performance.now();
            promise = new Promise((resolve, reject) => {
                origLoad(
                    url,
                    (tex) => {
                        const dt = Math.max(0, performance.now() - t0);
                        stats.transcodedCount++;
                        stats.totalTranscodeMs += dt;
                        const fmtName = describeTextureFormat(THREE, tex?.format);
                        stats.formatCounts[fmtName] = (stats.formatCounts[fmtName] || 0) + 1;
                        if (tex) {
                            tex.userData = tex.userData || {};
                            tex.userData.sharedSourceUrl = key;
                            tex.userData.sharedRuntimeTexture = true;
                        }
                        resolve(tex);
                    },
                    onProgress,
                    (err) => {
                        cache.delete(key);
                        reject(err);
                    }
                );
            });
            cache.set(key, promise);
        }

        promise.then((baseTex) => {
            if (!baseTex) {
                onLoad?.(baseTex);
                return;
            }
            const cloned = baseTex.clone();
            cloned.userData = { ...(baseTex.userData || {}), sharedSourceUrl: key, isClonedKtx2Wrapper: true };
            cloned.needsUpdate = false;
            onLoad?.(cloned);
        }).catch((err) => {
            onError?.(err);
        });
    };

    ktx2Loader.__sharedCacheWrapped = true;
    ktx2Loader.sharedStats = stats;
    ktx2Loader.sharedUrlCache = cache;
    return ktx2Loader;
}

export function buildImmutableMaterialKey(material, extra = '') {
    if (!material) return 'null';
    const texKey = (tex) => (tex ? buildTextureSignature(tex) : '');
    const vecHex = (c) => (c?.getHexString ? c.getHexString() : '');
    return [
        material.type || 'Material',
        vecHex(material.color),
        vecHex(material.emissive),
        material.emissiveIntensity ?? 1,
        material.roughness ?? '',
        material.metalness ?? '',
        material.opacity ?? 1,
        material.transparent ? 1 : 0,
        material.alphaTest ?? 0,
        material.depthWrite === false ? 0 : 1,
        material.depthTest === false ? 0 : 1,
        material.side ?? 0,
        material.vertexColors ? 1 : 0,
        material.flatShading ? 1 : 0,
        material.fog === false ? 0 : 1,
        material.toneMapped === false ? 0 : 1,
        texKey(material.map),
        texKey(material.normalMap),
        texKey(material.emissiveMap),
        texKey(material.roughnessMap),
        texKey(material.metalnessMap),
        texKey(material.aoMap),
        texKey(material.alphaMap),
        extra,
    ].join('#');
}

export class SharedMaterialRegistry {
    constructor() {
        this.materialsByKey = new Map();
        this.stats = {
            created: 0,
            reused: 0,
        };
    }

    getOrCreate(sourceMaterial, factory, extra = '') {
        const key = buildImmutableMaterialKey(sourceMaterial, extra);
        if (this.materialsByKey.has(key)) {
            this.stats.reused++;
            return this.materialsByKey.get(key);
        }
        const created = factory(sourceMaterial);
        created.userData = created.userData || {};
        created.userData.isSharedImmutableMaterial = true;
        created.userData.sharedMaterialKey = key;
        this.materialsByKey.set(key, created);
        this.stats.created++;
        return created;
    }

    disposeAll() {
        for (const mat of this.materialsByKey.values()) {
            mat?.dispose?.();
        }
        this.materialsByKey.clear();
    }
}

export function disposeManagedMaterial(material, cartoonMaterialPairs = null) {
    if (!material || material.userData?.isSharedImmutableMaterial) return false;
    const pair = cartoonMaterialPairs?.get(material);
    if (pair) {
        cartoonMaterialPairs.delete(pair.toon);
        cartoonMaterialPairs.delete(pair.smooth);
        if (pair.toon !== material) pair.toon?.dispose?.();
        if (pair.smooth !== material) pair.smooth?.dispose?.();
        material.dispose?.();
        return true;
    }
    material.dispose?.();
    return true;
}

export function disposeObjectResources(group, {
    cartoonMaterialPairs = null,
    activeAnimationGroups = null,
    unregisterTransparentSubtree = null,
} = {}) {
    if (!group) return;
    activeAnimationGroups?.delete?.(group);
    if (group.userData?.animationMixer) {
        group.userData.animationMixer.stopAllAction?.();
        group.userData.animationMixer.uncacheRoot?.(group);
        group.userData.animationMixer = null;
    }
    unregisterTransparentSubtree?.(group);

    group.traverse((node) => {
        if (node.isMesh) {
            if (!node.userData?.sharedCustomAssetGeometry) {
                node.geometry?.dispose?.();
            }
            const materials = Array.isArray(node.material) ? node.material : [node.material];
            for (const mat of materials) {
                disposeManagedMaterial(mat, cartoonMaterialPairs);
            }
        } else if (node.isLight) {
            if (node.shadow?.map) {
                node.shadow.map.dispose?.();
                node.shadow.map = null;
            }
            node.dispose?.();
        }
    });

    if (group.userData) {
        if (group.userData.catalogLights) group.userData.catalogLights.length = 0;
        group.userData.catalogOwnedShadowCameras?.clear?.();
    }
}

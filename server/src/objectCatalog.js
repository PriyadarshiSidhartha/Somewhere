// Canonical placeable-object definitions shared by the server and browser.
// Custom GLB assets are registered in public/custom-objects/catalog.json.

const fs = require('fs');
const path = require('path');

const GRID_CELL_SIZE = 0.5;
const HALF_CELL = GRID_CELL_SIZE / 2;
const EPSILON = 1e-8;
const ROTATED_OCCUPANCY_CACHE = new WeakMap();

function cellRange(min, max) {
    return [
        Math.floor((min + HALF_CELL + EPSILON) / GRID_CELL_SIZE),
        Math.ceil((max - HALF_CELL - EPSILON) / GRID_CELL_SIZE),
    ];
}

function voxelizeBox(center, size) {
    const min = center.map((value, index) => value - size[index] / 2);
    const max = center.map((value, index) => value + size[index] / 2);
    const ranges = min.map((value, index) => cellRange(value, max[index]));
    const cells = [];
    for (let x = ranges[0][0]; x <= ranges[0][1]; x++) {
        for (let y = ranges[1][0]; y <= ranges[1][1]; y++) {
            for (let z = ranges[2][0]; z <= ranges[2][1]; z++) {
                cells.push([x, y, z]);
            }
        }
    }
    return cells;
}

function normalizeRotation(rotation) {
    return Number.isInteger(rotation) && rotation >= 0 && rotation < 8 ? rotation : null;
}

function rotateHorizontalOffset([x, y, z], rotation = 0) {
    const mirrored = rotation >= 4;
    let rotatedX = mirrored ? -x : x;
    let rotatedZ = z;
    for (let turn = 0; turn < rotation % 4; turn++) {
        [rotatedX, rotatedZ] = [-rotatedZ, rotatedX];
    }
    return [rotatedX, y, rotatedZ];
}

function getRotatedOccupiedCells(definition, rotation = 0) {
    if (!definition?.occupiedCells) return [];
    rotation = normalizeRotation(rotation) ?? 0;
    if (!ROTATED_OCCUPANCY_CACHE.has(definition)) ROTATED_OCCUPANCY_CACHE.set(definition, new Map());
    const rotations = ROTATED_OCCUPANCY_CACHE.get(definition);
    if (!rotations.has(rotation)) {
        rotations.set(rotation, definition.occupiedCells.map((cell) => rotateHorizontalOffset(cell, rotation)));
    }
    return rotations.get(rotation);
}

const CUSTOM_OBJECTS_DIR = path.join(__dirname, '../public/custom-objects');
const CUSTOM_OBJECTS_MANIFEST = path.join(CUSTOM_OBJECTS_DIR, 'catalog.json');
const OPTIMIZED_OBJECTS_DIR = path.join(__dirname, '../public/custom-objects-optimized');
const OPTIMIZED_MANIFEST_PATH = path.join(OPTIMIZED_OBJECTS_DIR, 'asset-manifest.json');

function loadOptimizationManifest() {
    if (process.env.USE_OPTIMIZED_ASSETS === '0' || process.env.USE_OPTIMIZED_ASSETS === 'false') {
        return null;
    }
    if (!fs.existsSync(OPTIMIZED_MANIFEST_PATH)) return null;
    try {
        return JSON.parse(fs.readFileSync(OPTIMIZED_MANIFEST_PATH, 'utf8'));
    } catch {
        return null;
    }
}

const OPTIMIZATION_MANIFEST = loadOptimizationManifest();

function resolveCatalogAssetUrls(assetName, manifest = OPTIMIZATION_MANIFEST) {
    const encoded = encodeURIComponent(assetName);
    const sourceAssetUrl = `/custom-objects/${encoded}`;
    const entry = manifest?.assets?.[assetName];
    if (entry && entry.hash) {
        const optPath = path.resolve(OPTIMIZED_OBJECTS_DIR, assetName);
        if (optPath.startsWith(`${path.resolve(OPTIMIZED_OBJECTS_DIR)}${path.sep}`) && fs.existsSync(optPath)) {
            return {
                assetUrl: `/custom-objects-optimized/${encoded}?v=${entry.hash}`,
                fallbackAssetUrl: sourceAssetUrl,
                sourceAssetUrl,
                assetHash: entry.hash,
                assetMode: 'optimized',
                textureUris: Array.isArray(entry.textureUris) ? [...entry.textureUris] : [],
            };
        }
    }
    return {
        assetUrl: sourceAssetUrl,
        fallbackAssetUrl: sourceAssetUrl,
        sourceAssetUrl,
        assetHash: null,
        assetMode: 'source',
        textureUris: [],
    };
}

const ANCHOR_URLS = resolveCatalogAssetUrls('AnchorStone.glb');

const BUILTIN_OBJECTS = [
    {
        id: 'world_anchor',
        name: 'World Anchor',
        category: 'system',
        buildable: false,
        isAnchor: true,
        color: 0x667866,
        hex: '#667866',
        lights: [],
        visual: {
            kind: 'gltf',
            assetUrl: ANCHOR_URLS.assetUrl,
            fallbackAssetUrl: ANCHOR_URLS.fallbackAssetUrl,
            sourceAssetUrl: ANCHOR_URLS.sourceAssetUrl,
            assetHash: ANCHOR_URLS.assetHash,
            assetMode: ANCHOR_URLS.assetMode,
            modelScale: GRID_CELL_SIZE,
            centerModel: false, offset: [-HALF_CELL, -HALF_CELL, -HALF_CELL],
            center: [-HALF_CELL, 0, -HALF_CELL], size: [3, GRID_CELL_SIZE, 3],
        },
        occupiedCells: voxelizeBox([-HALF_CELL, 0, -HALF_CELL], [3, GRID_CELL_SIZE, 3]),
        colliders: [{ shape: 'box', center: [-HALF_CELL, 0, -HALF_CELL], halfExtents: [1.5, HALF_CELL, 1.5] }],
    },
];

function normalizeCatalogLights(lights, label) {
    if (lights === undefined) return [];
    if (!Array.isArray(lights)) throw new Error(`${label} lights must be an array.`);

    const vector = (value, fieldLabel) => {
        if (!Array.isArray(value) || value.length !== 3 || !value.every(Number.isFinite)) {
            throw new Error(`${fieldLabel} must contain three finite numbers.`);
        }
        return [...value];
    };

    return lights.map((light, index) => {
        const lightLabel = `${label} light #${index + 1}`;
        if (!light || typeof light !== 'object' || Array.isArray(light)) {
            throw new Error(`${lightLabel} must be an object.`);
        }
        const type = light.type ?? 'point';
        if (!['point', 'spot', 'area'].includes(type)) {
            throw new Error(`${lightLabel} has an unsupported type. Use point, spot, or area.`);
        }
        if (!Number.isFinite(light.intensity) || light.intensity < 0) {
            throw new Error(`${lightLabel} intensity must be a non-negative number.`);
        }
        const color = light.color;
        const validColor = (typeof color === 'string' && color.trim().length > 0 && color.length <= 32)
            || (Number.isInteger(color) && color >= 0 && color <= 0xffffff)
            || (Array.isArray(color) && color.length === 3 && color.every((component) =>
                Number.isFinite(component) && component >= 0 && component <= 1));
        if (!validColor) {
            throw new Error(`${lightLabel} color must be a CSS color, 24-bit integer, or RGB array in [0, 1].`);
        }

        const normalized = {
            type,
            intensity: light.intensity,
            color: Array.isArray(color) ? [...color] : color,
            position: vector(light.position, `${lightLabel} position`),
        };
        if (type === 'point' || type === 'spot') {
            normalized.distance = light.distance ?? 0;
            normalized.decay = light.decay ?? 2;
            if (!Number.isFinite(normalized.distance) || normalized.distance < 0 ||
                !Number.isFinite(normalized.decay) || normalized.decay < 0) {
                throw new Error(`${lightLabel} distance and decay must be non-negative numbers.`);
            }
        }
        if (type === 'spot') {
            normalized.angle = light.angle ?? Math.PI / 3;
            normalized.penumbra = light.penumbra ?? 0;
            if (!Number.isFinite(normalized.angle) || normalized.angle <= 0 || normalized.angle > Math.PI / 2 ||
                !Number.isFinite(normalized.penumbra) || normalized.penumbra < 0 || normalized.penumbra > 1) {
                throw new Error(`${lightLabel} spot angle must be in (0, PI/2] and penumbra in [0, 1].`);
            }
            if (light.target !== undefined) {
                normalized.target = vector(light.target, `${lightLabel} target`);
                if (normalized.target.every((coordinate, axis) => coordinate === normalized.position[axis])) {
                    throw new Error(`${lightLabel} target must differ from its position.`);
                }
            }
        }
        if (type === 'area') {
            normalized.width = light.width ?? 1;
            normalized.height = light.height ?? 1;
            if (!Number.isFinite(normalized.width) || normalized.width <= 0 ||
                !Number.isFinite(normalized.height) || normalized.height <= 0) {
                throw new Error(`${lightLabel} area width and height must be positive numbers.`);
            }
            if (light.direction !== undefined) {
                normalized.direction = vector(light.direction, `${lightLabel} direction`);
                if (normalized.direction.every((component) => component === 0)) {
                    throw new Error(`${lightLabel} direction must not be [0, 0, 0].`);
                }
            }
        }
        return normalized;
    });
}

function loadCustomObjects() {
    if (!fs.existsSync(CUSTOM_OBJECTS_MANIFEST)) return [];
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(CUSTOM_OBJECTS_MANIFEST, 'utf8'));
    } catch (error) {
        throw new Error(`Could not parse ${CUSTOM_OBJECTS_MANIFEST}: ${error.message}`);
    }

    if (!manifest || !Array.isArray(manifest.objects)) {
        throw new Error('Custom object catalog must have an "objects" array.');
    }

    const builtInIds = new Set(BUILTIN_OBJECTS.map(({ id }) => id));
    const customIds = new Set();
    return manifest.objects.map((entry, index) => {
        const label = `Custom object #${index + 1}`;
        if (!entry || typeof entry !== 'object') throw new Error(`${label} must be an object.`);
        const { id, name, category = 'custom', asset, size, image, centerModel, colliders: customColliders } = entry;
        const interaction = entry.interaction;
        const lights = normalizeCatalogLights(entry.lights, label);
        const modelScale = entry.modelScale ?? GRID_CELL_SIZE;
        if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]{1,47}$/.test(id)) {
            throw new Error(`${label} has an invalid id. Use 2–48 lowercase letters, numbers, _ or -.`);
        }
        if (builtInIds.has(id) || customIds.has(id)) throw new Error(`${label} id "${id}" is already used.`);
        if (typeof name !== 'string' || !name.trim() || name.length > 60) {
            throw new Error(`${label} needs a name between 1 and 60 characters.`);
        }
        if (typeof category !== 'string' || !/^[a-z0-9_-]{1,24}$/i.test(category)) {
            throw new Error(`${label} has an invalid category.`);
        }
        if (interaction !== undefined && (!interaction || typeof interaction !== 'object' || Array.isArray(interaction))) {
            throw new Error(`${label} interaction must be an object.`);
        }
        if (interaction?.promptOffset !== undefined &&
            (!Array.isArray(interaction.promptOffset) || interaction.promptOffset.length !== 3 || !interaction.promptOffset.every(Number.isFinite))) {
            throw new Error(`${label} interaction promptOffset must contain three finite numbers.`);
        }
        if (interaction?.behavior !== undefined &&
            (typeof interaction.behavior !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/i.test(interaction.behavior))) {
            throw new Error(`${label} interaction behavior must be a valid behavior name.`);
        }
        for (const actionKey of ['action', 'activeAction']) {
            if (interaction?.[actionKey] !== undefined &&
                (typeof interaction[actionKey] !== 'string' || !interaction[actionKey].trim() || interaction[actionKey].length > 32)) {
                throw new Error(`${label} interaction ${actionKey} must be a non-empty string of at most 32 characters.`);
            }
        }
        if (typeof asset !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.glb$/i.test(asset)) {
            throw new Error(`${label} asset must be a GLB filename stored beside catalog.json.`);
        }
        if (!Number.isFinite(modelScale) || modelScale <= 0) {
            throw new Error(`${label} modelScale must be a positive number.`);
        }
        const assetPath = path.resolve(CUSTOM_OBJECTS_DIR, asset);
        if (!assetPath.startsWith(`${path.resolve(CUSTOM_OBJECTS_DIR)}${path.sep}`) || !fs.existsSync(assetPath)) {
            throw new Error(`${label} asset file "${asset}" was not found in public/custom-objects/.`);
        }
        if (!Array.isArray(size) || size.length !== 3 || size.some((value) => !Number.isInteger(value) || value <= 0)) {
            throw new Error(`${label} size must be three positive whole grid-cell counts: [width, height, depth].`);
        }
        let imageUrl = null;
        if (image !== undefined) {
            if (typeof image !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.(png|jpe?g|webp)$/i.test(image)) {
                throw new Error(`${label} image must be a PNG, JPG, or WebP filename stored beside catalog.json.`);
            }
            const imagePath = path.resolve(CUSTOM_OBJECTS_DIR, image);
            if (!imagePath.startsWith(`${path.resolve(CUSTOM_OBJECTS_DIR)}${path.sep}`) || !fs.existsSync(imagePath)) {
                throw new Error(`${label} image file "${image}" was not found in public/custom-objects/.`);
            }
            imageUrl = `/custom-objects/${encodeURIComponent(image)}`;
        }
        const gridDimensions = [...size];
        if (gridDimensions.reduce((volume, cells) => volume * cells, 1) > 10000) {
            throw new Error(`${label} occupies too many grid cells (maximum 10,000).`);
        }
        const worldSize = gridDimensions.map((cells) => cells * GRID_CELL_SIZE);
        const preserveModelOrigin = entry.preserveModelOrigin === true;
        const offset = [
            gridDimensions[0] % 2 === 0 ? -HALF_CELL : 0,
            preserveModelOrigin ? 0 : -HALF_CELL,
            gridDimensions[2] % 2 === 0 ? -HALF_CELL : 0,
        ];
        const colorHex = typeof entry.hex === 'string' && /^#[0-9a-f]{6}$/i.test(entry.hex)
            ? entry.hex
            : '#b8a184';
        const center = [offset[0], offset[1] + worldSize[1] / 2, offset[2]];
        if (customColliders !== undefined && !Array.isArray(customColliders)) {
            throw new Error(`${label} colliders must be an array when provided.`);
        }
        const colliders = customColliders === undefined
            ? [{ shape: 'box', center, halfExtents: worldSize.map((value) => value / 2) }]
            : customColliders;
        for (const [colliderIndex, collider] of colliders.entries()) {
            if (!collider || !['box', 'sphere', 'cylinder', 'hingedBox'].includes(collider.shape)) {
                throw new Error(`${label} collider #${colliderIndex + 1} has an unsupported shape.`);
            }
            if (collider.shape === 'hingedBox') {
                if (![collider.hinge, collider.centerOffset, collider.halfExtents].every((value) =>
                    Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)) ||
                    !Number.isFinite(collider.openAngle)) {
                    throw new Error(`${label} hingedBox collider #${colliderIndex + 1} has invalid dimensions or angle.`);
                }
            } else if (!Array.isArray(collider.center) || collider.center.length !== 3 ||
                !collider.center.every(Number.isFinite) ||
                (collider.shape !== 'cylinder' && (!Array.isArray(collider.halfExtents) ||
                    collider.halfExtents.length !== 3 || !collider.halfExtents.every(Number.isFinite)))) {
                throw new Error(`${label} collider #${colliderIndex + 1} has invalid dimensions.`);
            }
        }
        customIds.add(id);
        return {
            id,
            name: name.trim(),
            category,
            buildable: entry.buildable !== false,
            isAnchor: false,
            color: Number.parseInt(colorHex.slice(1), 16),
            hex: colorHex,
            imageUrl,
            lights,
            interaction: interaction ? {
                behavior: interaction.behavior || null,
                action: interaction.action,
                activeAction: interaction.activeAction,
                promptOffset: interaction.promptOffset ? [...interaction.promptOffset] : [0, 1, 0],
            } : null,
            visual: {
                kind: 'gltf',
                ...resolveCatalogAssetUrls(asset),
                size: worldSize,
                modelScale,
                centerModel: centerModel !== false,
                preserveModelOrigin,
                offset,
            },
            occupiedCells: voxelizeBox(center, worldSize),
            colliders,
        };
    });
}

const OBJECT_CATALOG = [...BUILTIN_OBJECTS, ...loadCustomObjects()];

const OBJECT_MAP = new Map(OBJECT_CATALOG.map((object) => [object.id, object]));

// Optional thumbnails may be assigned to built-in or custom objects from the
// same catalog. This keeps image files local to the public custom-objects dir.
if (fs.existsSync(CUSTOM_OBJECTS_MANIFEST)) {
    const manifest = JSON.parse(fs.readFileSync(CUSTOM_OBJECTS_MANIFEST, 'utf8'));
    if (manifest.images !== undefined) {
        if (!manifest.images || typeof manifest.images !== 'object' || Array.isArray(manifest.images)) {
            throw new Error('Custom object catalog "images" must map object ids to image filenames.');
        }
        for (const [objectId, image] of Object.entries(manifest.images)) {
            const object = OBJECT_MAP.get(objectId);
            if (!object) throw new Error(`Thumbnail references unknown object "${objectId}".`);
            if (typeof image !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.(png|jpe?g|webp)$/i.test(image)) {
                throw new Error(`Thumbnail for "${objectId}" must be a PNG, JPG, or WebP filename.`);
            }
            const imagePath = path.resolve(CUSTOM_OBJECTS_DIR, image);
            if (!imagePath.startsWith(`${path.resolve(CUSTOM_OBJECTS_DIR)}${path.sep}`) || !fs.existsSync(imagePath)) {
                throw new Error(`Thumbnail file "${image}" was not found in public/custom-objects/.`);
            }
            object.imageUrl = `/custom-objects/${encodeURIComponent(image)}`;
        }
    }
}

function getObject(id) {
    return typeof id === 'string' ? OBJECT_MAP.get(id) || null : null;
}

function getPublicCatalog(options = {}) {
    const useSource = options?.assetMode === 'source';
    return OBJECT_CATALOG.map(({ id, name, category, buildable, isAnchor, color, hex, imageUrl, lights, interaction, visual, occupiedCells, colliders }) => ({
        id,
        name,
        category,
        buildable,
        isAnchor,
        color,
        hex,
        imageUrl,
        lights: lights || [],
        interaction,
        visual: useSource && visual?.sourceAssetUrl
            ? { ...visual, assetUrl: visual.sourceAssetUrl, assetMode: 'source' }
            : visual,
        occupiedCells,
        colliders,
    }));
}

function getOptimizationManifest() {
    return OPTIMIZATION_MANIFEST;
}

function getStandaloneAssets(options = {}) {
    const useSource = options?.assetMode === 'source';
    const moonExtra = OPTIMIZATION_MANIFEST?.extras?.moonTexture;
    const fallbackUrl = '/assets/moon-lroc-2k.jpg';
    if (!useSource && moonExtra?.uri && moonExtra?.url) {
        const ktxAbs = path.resolve(OPTIMIZED_OBJECTS_DIR, moonExtra.uri);
        if (ktxAbs.startsWith(`${path.resolve(OPTIMIZED_OBJECTS_DIR)}${path.sep}`) && fs.existsSync(ktxAbs)) {
            return {
                moonTexture: {
                    url: moonExtra.url,
                    fallbackUrl: moonExtra.fallbackUrl || fallbackUrl,
                    assetMode: 'optimized',
                    codec: moonExtra.codec || 'etc1s',
                    width: moonExtra.width,
                    height: moonExtra.height,
                    bytes: moonExtra.bytes,
                },
            };
        }
    }
    return {
        moonTexture: {
            url: fallbackUrl,
            fallbackUrl,
            assetMode: 'source',
            codec: 'jpg',
            width: 2048,
            height: 1024,
        },
    };
}

function getPlaceableObjects() {
    return OBJECT_CATALOG.filter((object) => object.buildable !== false);
}

module.exports = {
    GRID_CELL_SIZE,
    OBJECT_CATALOG,
    normalizeRotation,
    rotateHorizontalOffset,
    getRotatedOccupiedCells,
    getObject,
    getPublicCatalog,
    getOptimizationManifest,
    getStandaloneAssets,
    resolveCatalogAssetUrls,
    getPlaceableObjects,
};

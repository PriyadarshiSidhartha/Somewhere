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

function voxelizeSphere(center, radius) {
    const ranges = center.map((value) => cellRange(value - radius, value + radius));
    const cells = [];
    for (let x = ranges[0][0]; x <= ranges[0][1]; x++) {
        for (let y = ranges[1][0]; y <= ranges[1][1]; y++) {
            for (let z = ranges[2][0]; z <= ranges[2][1]; z++) {
                const c = [x, y, z].map((n) => n * GRID_CELL_SIZE);
                const closest = c.map((value, i) => Math.max(value - HALF_CELL,
                    Math.min(value + HALF_CELL, center[i])));
                const distanceSq = closest.reduce((sum, value, i) => sum + (value - center[i]) ** 2, 0);
                if (distanceSq <= radius * radius + EPSILON) cells.push([x, y, z]);
            }
        }
    }
    return cells;
}

function voxelizeVerticalCylinder(center, radius, minY, maxY) {
    const xRange = cellRange(center[0] - radius, center[0] + radius);
    const yRange = cellRange(minY, maxY);
    const zRange = cellRange(center[2] - radius, center[2] + radius);
    const cells = [];
    for (let x = xRange[0]; x <= xRange[1]; x++) {
        for (let y = yRange[0]; y <= yRange[1]; y++) {
            for (let z = zRange[0]; z <= zRange[1]; z++) {
                const cx = x * GRID_CELL_SIZE;
                const cz = z * GRID_CELL_SIZE;
                const closestX = Math.max(cx - HALF_CELL, Math.min(cx + HALF_CELL, center[0]));
                const closestZ = Math.max(cz - HALF_CELL, Math.min(cz + HALF_CELL, center[2]));
                const overlapsY = (y * GRID_CELL_SIZE + HALF_CELL) > minY + EPSILON &&
                    (y * GRID_CELL_SIZE - HALF_CELL) < maxY - EPSILON;
                if (overlapsY && (closestX - center[0]) ** 2 + (closestZ - center[2]) ** 2 <= radius * radius + EPSILON) {
                    cells.push([x, y, z]);
                }
            }
        }
    }
    return cells;
}

function uniqueCells(...groups) {
    const cells = new Map();
    for (const cell of groups.flat()) cells.set(cell.join(','), cell);
    return [...cells.values()];
}

function normalizeRotation(rotation) {
    return Number.isInteger(rotation) && rotation >= 0 && rotation < 4 ? rotation : null;
}

function rotateHorizontalOffset([x, y, z], rotation = 0) {
    let rotatedX = x;
    let rotatedZ = z;
    for (let turn = 0; turn < rotation; turn++) {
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

const BUILTIN_OBJECTS = [
    {
        id: 'world_anchor',
        name: 'World Anchor',
        category: 'system',
        buildable: false,
        isAnchor: true,
        color: 0x667866,
        hex: '#667866',
        // Ten-cell widths are offset by half a cell so the mesh occupies
        // exactly 10 x 2 x 10 cells on the centered 0.5-unit grid.
        visual: { kind: 'box', color: 0x667866, center: [-0.25, 0.25, -0.25], size: [5, 1, 5] },
        occupiedCells: voxelizeBox([-0.25, 0.25, -0.25], [5, 1, 5]),
        colliders: [{ shape: 'box', center: [-0.25, 0.25, -0.25], halfExtents: [2.5, 0.5, 2.5] }],
    },
    {
        id: 'sky_block',
        name: 'Sky Block',
        category: 'building',
        buildable: true,
        isAnchor: false,
        color: 0x897d6d,
        hex: '#897d6d',
        // These dimensions align to cell boundaries and occupy exactly
        // 5 x 2 x 5 cells on the centered 0.5-unit grid.
        visual: { kind: 'box', color: 0x897d6d, center: [0, 0.25, 0], size: [2.5, 1, 2.5] },
        occupiedCells: voxelizeBox([0, 0.25, 0], [2.5, 1, 2.5]),
        colliders: [{ shape: 'box', center: [0, 0.25, 0], halfExtents: [1.25, 0.5, 1.25] }],
    },
    {
        id: 'vase',
        name: 'Vase',
        category: 'decor',
        buildable: true,
        isAnchor: false,
        color: 0xb86f57,
        hex: '#b86f57',
        visual: { kind: 'vase', color: 0xb86f57, scale: 0.46 },
        occupiedCells: voxelizeBox([0, 0, 0], [0.46, 0.46, 0.46]),
        colliders: [{ shape: 'cylinder', center: [0, 0, 0], radius: 0.2, minY: -0.23, maxY: 0.23 }],
    },
    {
        id: 'bed',
        name: 'Bed',
        category: 'furniture',
        buildable: true,
        isAnchor: false,
        color: 0x8c5c79,
        hex: '#8c5c79',
        // A 3-by-4-cell bed, one cell high (12 occupied grid positions).
        visual: { kind: 'bed', color: 0x8c5c79, center: [0, 0, -0.25], size: [1.5, 0.5, 2] },
        occupiedCells: voxelizeBox([0, 0, -0.25], [1.5, 0.5, 2]),
        colliders: [{ shape: 'box', center: [0, 0, -0.25], halfExtents: [0.75, 0.25, 1] }],
    },
    {
        id: 'tree',
        name: 'Tree',
        category: 'nature',
        buildable: true,
        isAnchor: false,
        color: 0x477c4f,
        hex: '#477c4f',
        visual: { kind: 'tree', trunkColor: 0x76502f, leafColor: 0x477c4f, trunkRadius: 0.2, trunkHeight: 7, canopyCenterY: 5.6, canopyRadius: 1.4 },
        occupiedCells: uniqueCells(
            voxelizeVerticalCylinder([0, 0, 0], 0.2, -0.25, 6.75),
            voxelizeSphere([0, 5.6, 0], 1.4)
        ),
        colliders: [
            { shape: 'cylinder', center: [0, 0, 0], radius: 0.2, minY: -0.25, maxY: 6.75 },
            { shape: 'sphere', center: [0, 5.6, 0], radius: 1.4 },
        ],
    },
];

const CUSTOM_OBJECTS_DIR = path.join(__dirname, '../public/custom-objects');
const CUSTOM_OBJECTS_MANIFEST = path.join(CUSTOM_OBJECTS_DIR, 'catalog.json');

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
        if (typeof asset !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.glb$/i.test(asset)) {
            throw new Error(`${label} asset must be a GLB filename stored beside catalog.json.`);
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
        const offset = [
            gridDimensions[0] % 2 === 0 ? -HALF_CELL : 0,
            -HALF_CELL,
            gridDimensions[2] % 2 === 0 ? -HALF_CELL : 0,
        ];
        const colorHex = typeof entry.hex === 'string' && /^#[0-9a-f]{6}$/i.test(entry.hex)
            ? entry.hex
            : '#b8a184';
        const center = [offset[0], offset[1] + worldSize[1] / 2, offset[2]];
        const colliders = Array.isArray(customColliders) && customColliders.length
            ? customColliders
            : [{ shape: 'box', center, halfExtents: worldSize.map((value) => value / 2) }];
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
            visual: {
                kind: 'gltf',
                assetUrl: `/custom-objects/${encodeURIComponent(asset)}`,
                size: worldSize,
                modelScale: GRID_CELL_SIZE,
                centerModel: centerModel !== false,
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

function getPublicCatalog() {
    return OBJECT_CATALOG.map(({ id, name, category, buildable, isAnchor, color, hex, imageUrl, visual, occupiedCells, colliders }) => ({
        id, name, category, buildable, isAnchor, color, hex, imageUrl, visual, occupiedCells, colliders,
    }));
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
    getPlaceableObjects,
};

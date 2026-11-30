// Canonical placeable-object definitions shared by the server and browser.
// Occupancy cells are generated from each placeholder mesh's primitive parts:
// any 0.5-unit cell intersected by a part is reserved by the object.

const GRID_CELL_SIZE = 0.5;
const HALF_CELL = GRID_CELL_SIZE / 2;
const EPSILON = 1e-8;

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

const OBJECT_CATALOG = [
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

const OBJECT_MAP = new Map(OBJECT_CATALOG.map((object) => [object.id, object]));

function getObject(id) {
    return typeof id === 'string' ? OBJECT_MAP.get(id) || null : null;
}

function getPublicCatalog() {
    return OBJECT_CATALOG.map(({ id, name, category, buildable, isAnchor, color, hex, visual, occupiedCells, colliders }) => ({
        id, name, category, buildable, isAnchor, color, hex, visual, occupiedCells, colliders,
    }));
}

function getPlaceableObjects() {
    return OBJECT_CATALOG.filter((object) => object.buildable !== false);
}

module.exports = {
    GRID_CELL_SIZE,
    OBJECT_CATALOG,
    getObject,
    getPublicCatalog,
    getPlaceableObjects,
};

# Custom GLB objects

1. Put each exported `.glb` file in this folder.
2. Add one entry for it to `catalog.json`. Add an optional `image` filename to show a thumbnail for that object.
3. Restart the server with `npm start`; the server validates the manifest on startup.

To assign thumbnails to built-in objects or set an image for an existing object, add an `images` map to `catalog.json`, keyed by object id. Images must be PNG, JPG, or WebP files in this folder.

Example entry for a 3 × 6 × 1 world-unit door:

```json
{
  "objects": [
    {
      "id": "door",
      "name": "Door",
      "category": "building",
      "asset": "door.glb",
      "size": [3, 6, 1],
      "hex": "#4f7ba5"
    }
  ],
  "images": {
    "bed": "bed-preview.png",
    "door": "door-preview.jpg"
  }
}
```

`size` is `[width, height, depth]` in grid cells. Each grid cell is 0.5 Three.js world units, so `[3, 6, 1]` occupies 3 × 6 × 1 cells and measures 1.5 × 3 × 0.5 world units. Use whole positive numbers. Model the asset in Blender with dimensions matching those counts (for example, 3 × 6 × 1 Blender units); the game scales the imported model by 0.5 automatically. The loader centers the model's bounds horizontally and aligns its lowest point to the placement point, so the Blender origin does not need to be at the bottom. It derives the collider and occupancy footprint from `size`.

Use Blender's glTF Binary (`.glb`) export so images and materials are embedded in the asset. While the placement preview is active, press **R** to rotate any placeable object 90° clockwise; the chosen orientation is saved with the placed object and its footprint/collision turns with it. The browser loads the model asynchronously and shows a size-matched box until it is ready.

# FX Lab atmospheric shader

Adapted from `gamedevpl/fx-lab`, `docs/effects/clouds/atmosphere.js`.

Upstream: https://github.com/gamedevpl/fx-lab/tree/main/docs/effects/clouds
Revision reviewed: `b33b45fdc979ac1887db3a0f370e65d68570abee`
License: MIT. See `LICENSE`.

This project imports the upstream `CLOUDS_COMMON_GLSL` and uses its `evalPhysicalSky` function for the game sky. `clouds.js` adapts the upstream GPU Perlin-Worley noise bake, weather coverage field, curved cloud layers, Beer-Lambert light march, Henyey-Greenstein phase function, and multi-scattering integration to the game's Three.js camera and depth buffer. The demo's terrain and its educational eight-era controls are not included.

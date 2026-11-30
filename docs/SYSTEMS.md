# Deep Ocean Explorer — Systems Architecture & Design Contracts

This document explains **why** every major subsystem is architected the way it is, what invariants must be preserved, and how the GPU-driven visual pipeline works across desktop WebGPU/WebGL2 and mobile hardware.

Sections marked **`DO NOT CHANGE: <reason>`** define intentional contracts and numerical invariants that prevent regressions, floating-origin jitter, seam cracks, or thermal throttling.

---

## 1. Floating-Origin Coordinates & Geodetic Precision (`src/world/coords.ts`, `src/core/state.ts`)
- **Why**: Single-precision 32-bit floats (`highp float` in GLSL) lose millimeter precision past ~8 km from the origin. Deep Ocean Explorer spans the entire globe (12,742 km diameter).
- **How**: The camera stays at `(0, camH, 0)` horizontally on the GPU. Double-precision JS state tracks `(originLat, originLon)` plus `(camEast, camNorth)` in meters, rebasing whenever distance from origin exceeds `50,000 m`.
- **DO NOT CHANGE: `computeExactLattice()` split (`intX` + `fracX`) and horizontal camera `(0, camH, 0)` origin.** Moving world coordinates directly into GLSL `vec2` without splitting destroys terrain vertex stability far from the start coordinate.

---

## 2. Crack-Free GPU Geometry Clipmap Terrain (`src/terrain/clipmap.ts`, `src/terrain/heightfield.ts`, `src/terrain/proceduralTextures.ts`)
- **Why**: Rendering multi-kilometer bathymetry down to centimeter foreground detail at 60 fps requires nested LOD rings centered around the viewer without CPU geometry rebuilds every frame.
- **How**:
  - `N × N` grid per ring (`128`/`192`/`256` based on Quality Tier) split into **12 angular sectors** for frustum and photon-budget reach culling.
  - **2-cell inner hole overlap (`holeHalf = N/4 - 2`)**: Child ring `r-1` spans `[-N/2, +N/2] * cell_{r-1}`. Parent ring `r` snaps on `2 * cell_r = 4 * cell_{r-1}`, so the worst-case relative shift between ring `r` and `r-1` is `±2 * cell_{r-1}`. Shrinking the hole by 2 parent cells guarantees permanent overlap.
  - **All-edge vertical skirts**: Explicit drop-down skirt strips (`aSkirt = 1.0`) are emitted on outer ring edges, inner hole edges, AND all 12 sector boundaries so sector culling and LOD transitions never expose dark void pixels.
  - **Geomorphing Nyquist cutoff**: `effCell = mix(uCell, uCell * 2.0, morph)` blends out high-frequency terrain octaves smoothly toward the outer border so vertex heights match the coarser parent ring.
  - **Surface Detail Layering**: Multi-octave `fbm4` + `ridgedFbm3` rock strata, current-aligned directional sand ripples, and triplanar procedural normal/roughness/cavity maps (`uSandDetailMap`, `uRockDetailMap`, `uCoralDetailMap`).
- **DO NOT CHANGE: `holeOverlap = 2`, 2× cell snapping (`snapStep = cell * 2.0`), all-edge skirt emission, and `heightfield.ts` landmark functions.** Changing snap multiples or removing inner/sector skirts reintroduces inter-ring cracks and breaks deterministic SpawnWorker/CPU height parity.

---

## 3. Ocean Renderer & Smooth Surface Breach Transition (`src/ocean/oceanRenderer.ts`)
- **Why**: Abrupt `if (camY >= seaLevel)` branches in shaders create harsh visual pops when breaching waves (`-2 m` to `+2 m`), and uniformly spaced planes alias into noisy speckles at the horizon.
- **How**:
  - **Clipmap-density radial mesh**: Concentric non-linear warp packs high vertex density within `0–90 m` around the viewer and reaches `~7.5 km` horizontally while snapping on `10 m` world grid cells so waves do not swim.
  - **4 / 8 / 12 Gerstner Waves + Distance LOD Fade**: Each wave attenuates cleanly via `smoothstep(wavelength * 3.5, wavelength * 18.0 + 180.0, radialDist)` before Nyquist aliasing, complemented by procedural capillary micro-ripples in the fragment shader.
  - **Smooth Breach Band (`uBreachBlend`)**: Over `-2 m .. +2 m` around `uSeaLevel`, sky background, underwater scatter, Fresnel vs Snell's window (`sin(theta_c) = 1/1.333`), and fog blend continuously.
  - **Meniscus & Lens Droplets**: A screen-space waterline meniscus tracks wave height across the viewport when straddling `uSeaLevel`, paired with refracting droplets (`uBreachWetness`) that slide down and evaporate after surfacing.
  - **"Skybox-last" depth quad (`renderOrder = 100`, `depthFunc = LessEqualDepth`)**: Draws background water scatter / sky only on untouched far pixels, eliminating overdraw on tile-based mobile GPUs.
- **DO NOT CHANGE: Skybox-last depth trick (`gl_Position.z = 0.99999`, `LessEqualDepth`, `depthWrite = false`) and `uBreachBlend` smooth band.** Reverting to a foreground skybox wastes massive fill-rate; reverting to hard sea-level branching reintroduces popping.

---

## 4. Underwater Optics, Volumetric Lighting & Tone Mapping (`src/shaders/waterCommon.glsl.ts`)
- **Why**: Naive `col / (1.0 + col * 0.4)` brightness compression crushes contrast and makes sunlit reefs look flat and muddy.
- **How**:
  - **Beer-Lambert Spectral Absorption**: `exp(-uKd * distance)` removes red light first (`absorbR = 0.37`), then green (`0.082`), preserving deep blue scatter (`0.038`) plus depth-scaled sun color.
  - **Animated Cellular Caustics**: Dual-layer Voronoi/cellular caustic network projected along sun direction on shallow surfaces (`< 58 m`), modulated by `uCausticIntensity`.
  - **Volumetric Sun God Rays & Analytic Torch Beam**: Branchless ray-marched volumetric shafts (`sunGodRays`) and torch cone backscatter (`beamScatter`) using Henyey-Greenstein phase anisotropy and IGN per-pixel jitter.
  - **ACES Filmic Tone Mapping + Exposure**: Linear HDR lighting passes through ACES Filmic curve + `uExposure` + 8-bit IGN dithering.
- **DO NOT CHANGE: Single `finalizeWaterColor()` HDR gate (`uLinearHdrOutput`).** When `OceanPostPipeline` is active (`uLinearHdrOutput = 1.0`), shaders output linear HDR for `UnrealBloomPass` and tone-map once at the end; otherwise (`0.0`), shaders tone-map directly. Never apply ACES twice.

---

## 5. GPU Seabed Interaction & Sediment Plumes (`src/gpu/webgpuCompute.ts`, `src/gpu/seabedSimulation.ts`)
- **Why**: Diving close to sand or bottom-dwelling fauna should carve persistent wakes and raise swirling silt without heavy CPU particle/grid loops.
- **How**:
  - **WebGPU Compute + Zero-Copy WebGL2 Ping-Pong**: When `navigator.gpu` is available on hardware GPUs, `WebGPUComputeBackend` compiles and dispatches a WGSL `@compute @workgroup_size(8, 8, 1)` seabed disturbance kernel. Because core Three.js scene shaders run in `WebGLRenderer` (GLSL3), `SeabedDisturbanceSystem` simultaneously maintains a `256 × 256` (`128 m × 128 m`, `0.5 m/texel`) `UnsignedByteType` WebGL2 ping-pong FBO bound directly to `ClipmapTerrain` with zero CPU readback.
  - Channels store: `R` = carved trough depth (slowly settles), `G` = suspended silt discoloration (settles faster), `B` = displaced sand berm height.
  - **GPU-Animated Sediment Plumes**: Ring buffer attributes (`aOrigin`, `aMeta`, `aVel`) emit bursts only on disturbance events; particle advection and fading execute in the vertex shader.
- **DO NOT CHANGE: `UnsignedByteType` ping-pong targets and `0.5 m` world-snapped origin.** Switching ping-pong FBOs to float render targets breaks devices without `EXT_color_buffer_float`.

---

## 6. Quality-Gated HDR Post-Processing (`src/post/postPipeline.ts`)
- **Why**: Post-FX elevates realism (caustic bloom, subtle AO, lens aberration, breach droplets) on capable GPUs while needing zero cost on `Low` or software renderers.
- **How**:
  - Runs on `Medium` and `High` tiers on hardware GPUs (`HalfFloatType` target + `DepthTexture`).
  - `UnderwaterPostPass`: Depth-guided 4-tap AO with halo rejection, distance/peripheral DOF, radial chromatic aberration, and breach meniscus/droplet refraction.
  - `UnrealBloomPass` (half-res, high `0.88` threshold) + `FilmicOutputPass` (ACES + subtle vignette + gamma + IGN dither).
- **DO NOT CHANGE: Bypassing `OceanPostPipeline` on `isSoftwareGl`, `Low`, and `STATE.overlays.disablePost`.** Keeping `uLinearHdrOutput = 0.0` on bypass guarantees proper tone-mapped output without bloom/FBO overhead.

---

## 7. Layered Environmental Spawning & GPU Boids (`src/workers/spawnWorker.ts`, `src/life/lifeSystem.ts`)
- **Why**: A vivid reef needs foreground micro-detail, kelp forests, dense coral clusters, far-field silhouettes, and lively schooling fish without main-thread hitches.
- **How**:
  - **Off-thread `SpawnWorker`**: Deterministic PCG-hashed spawner emits 6 layers scaled by Quality Tier (`spawnScale`, `maxSpawnRadiusM` up to `380 m`):
    1. `rocks`, 2. `corals`, 3. `kelp` (shallow/coastal zones), 4. `small` (`< 68 m` foreground shells/fans/polyps), 5. `impostors` (`85 m .. maxSpawnRadiusM` distant reef mounds), 6. `fish` (schooling groups + benthic crawlers + solo cruisers).
  - **Zero-CPU Fish Kinematics**: `LifeSystem` uploads `aFishAnchor` and `aFishMeta` `InstancedBufferAttribute`s on worker updates; schooling swirl, heading yaw, camera avoidance, and spine swim wave compute purely on the GPU vertex shader. Nearby benthic fauna stamp silt trails into `SeabedDisturbanceSystem`.
- **DO NOT CHANGE: Species depth-range plausibility filtering in `spawnWorker.ts` and GPU-only per-frame fish kinematics.** Do not reintroduce per-frame JS matrix loops over `fishMesh`.

---

## 8. Performance Tiers & Thermal Governor (`src/core/gpuTier.ts`, `src/core/governor.ts`, `src/core/config.ts`)
- **Why**: Visual richness must scale gracefully from entry mobile GPUs (`Low`) to high-end mobile/desktop GPUs (`High`), while defending against sustained thermal throttling.
- **How**:
  - `detectGpuCapabilities()` inspects WebGL2 renderer strings, texture limits, memory, cores, and `navigator.gpu` to select an `Auto` tier (`Low`, `Medium`, `High`), overridable manually in **Menu -> SYSTEM** or **Debug -> Overlays**.
  - `DensityGovernor` tracks display `tickHz` (`60`/`90`/`120 Hz`), enforces divisor pacing, steps `renderScale` (`0.85 → 0.75 → 0.67 → 0.60`), and flags thermal throttling (`> 12%` frame-time creep over baseline).
- **DO NOT CHANGE: Photon-Budget Reach (`reach.ts`) and `afterDraw` software-WebGL pacing.**

---

## 9. Audio Engine & External Sound/Music Hooks (`src/audio/oceanAudio.ts`)
- **Why**: Procedural wind, breach thumps, depth-filtered abyssal ambience, sediment rustle, and sonar pings work out of the box with zero asset dependencies, while `OceanAudioHooks` allow plugging in custom generative audio or adaptive music stems cleanly.
- **Integration Example**:
  ```ts
  audio.registerHooks({
    onInit: (ctx, masterOut, musicBus) => { /* connect custom WebAudio graph */ },
    onDepthZoneChange: (zoneName, depthM, ctx) => { /* crossfade depth stems */ },
    onMusicStemUpdate: (telemetry, musicBus) => { /* modulate filter/gain from breachBlend/speedMs */ },
    onBreach: (enteringWater, ctx) => { /* trigger splash/exhale stem */ },
    onSonarPing: (ctx) => { /* trigger harmonic echo */ },
  });
  ```
- **DO NOT CHANGE: Automatic `visibilitychange` suspend/resume and gesture-unlocked `AudioContext` initialization.**

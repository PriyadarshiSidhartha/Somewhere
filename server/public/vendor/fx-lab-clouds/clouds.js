// Cloud field and raymarch adapted from gamedevpl/fx-lab
// docs/effects/clouds/{atmosphere.js,shaders.js}.
// The upstream MIT notice is in ./LICENSE; provenance is in ./README.md.

import { CLOUDS_COMMON_GLSL, NOISE_BAKE_FS, VOL_RES } from './atmosphere.js';

const FULLSCREEN_VERTEX_SHADER = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID & 1) * 2 - 1, ((gl_VertexID >> 1) & 1) * 2 - 1);
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(shader) || 'Unknown cloud noise shader error';
    gl.deleteShader(shader);
    throw new Error(`FX Lab cloud-noise shader failed: ${message}`);
  }
  return shader;
}

// Uses FX Lab's own GPU Perlin-Worley bake, then reads its 64 slices once so
// Three.js can own and sample the resulting Data3DTexture normally.
export function bakeCloudNoiseVolume(gl) {
  const previous = {
    framebuffer: gl.getParameter(gl.FRAMEBUFFER_BINDING),
    viewport: gl.getParameter(gl.VIEWPORT),
    program: gl.getParameter(gl.CURRENT_PROGRAM),
    vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING),
    activeTexture: gl.getParameter(gl.ACTIVE_TEXTURE),
    texture3D: gl.getParameter(gl.TEXTURE_BINDING_3D),
    depth: gl.isEnabled(gl.DEPTH_TEST),
    blend: gl.isEnabled(gl.BLEND),
    cull: gl.isEnabled(gl.CULL_FACE),
    scissor: gl.isEnabled(gl.SCISSOR_TEST),
  };
  const data = new Uint8Array(VOL_RES * VOL_RES * VOL_RES * 4);
  const slice = new Uint8Array(VOL_RES * VOL_RES * 4);
  let vertexShader;
  let fragmentShader;
  let program;
  let volume;
  let framebuffer;
  let vao;

  try {
    vertexShader = compileShader(gl, gl.VERTEX_SHADER, FULLSCREEN_VERTEX_SHADER);
    fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, NOISE_BAKE_FS);
    program = gl.createProgram();
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`FX Lab cloud-noise program failed: ${gl.getProgramInfoLog(program) || 'unknown link error'}`);
    }

    volume = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, volume);
    gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA8, VOL_RES, VOL_RES, VOL_RES);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.REPEAT);

    framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.viewport(0, 0, VOL_RES, VOL_RES);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.SCISSOR_TEST);
    gl.useProgram(program);
    gl.bindVertexArray(vao = gl.createVertexArray());
    const zLocation = gl.getUniformLocation(program, 'uZ');

    for (let z = 0; z < VOL_RES; z++) {
      gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, volume, 0, z);
      if (z === 0 && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error('FX Lab cloud-noise bake framebuffer is incomplete');
      }
      gl.uniform1f(zLocation, (z + 0.5) / VOL_RES);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.readPixels(0, 0, VOL_RES, VOL_RES, gl.RGBA, gl.UNSIGNED_BYTE, slice);
      data.set(slice, z * slice.length);
    }
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, previous.framebuffer);
    gl.viewport(...previous.viewport);
    gl.useProgram(previous.program);
    gl.bindVertexArray(previous.vao);
    gl.activeTexture(previous.activeTexture);
    gl.bindTexture(gl.TEXTURE_3D, previous.texture3D);
    if (previous.depth) gl.enable(gl.DEPTH_TEST); else gl.disable(gl.DEPTH_TEST);
    if (previous.blend) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
    if (previous.cull) gl.enable(gl.CULL_FACE); else gl.disable(gl.CULL_FACE);
    if (previous.scissor) gl.enable(gl.SCISSOR_TEST); else gl.disable(gl.SCISSOR_TEST);
    if (vao) gl.deleteVertexArray(vao);
    if (framebuffer) gl.deleteFramebuffer(framebuffer);
    if (volume) gl.deleteTexture(volume);
    if (program) gl.deleteProgram(program);
    if (vertexShader) gl.deleteShader(vertexShader);
    if (fragmentShader) gl.deleteShader(fragmentShader);
  }
  return data;
}

export function bakeCloudWeatherTextureData(size = 512) {
  const data = new Uint8Array(size * size * 4);
  const hashInt = (ix, iy, period, seed) => {
    const x = ((ix % period) + period) % period;
    const y = ((iy % period) + period) % period;
    let n = Math.imul(x + seed * 37, 374761393) + Math.imul(y + seed * 17, 668265263);
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
  };
  const tileNoise = (u, v, period, seed) => {
    const px = u * period;
    const py = v * period;
    const ix = Math.floor(px);
    const iy = Math.floor(py);
    let fx = px - ix;
    let fy = py - iy;
    fx = fx * fx * (3 - 2 * fx);
    fy = fy * fy * (3 - 2 * fy);
    const a = hashInt(ix, iy, period, seed);
    const b = hashInt(ix + 1, iy, period, seed);
    const c = hashInt(ix, iy + 1, period, seed);
    const d = hashInt(ix + 1, iy + 1, period, seed);
    const x0 = a + (b - a) * fx;
    const x1 = c + (d - c) * fx;
    return x0 + (x1 - x0) * fy;
  };
  const tileFbm = (u, v, basePeriod, seed) => (
    0.54 * tileNoise(u, v, basePeriod, seed)
    + 0.28 * tileNoise(u, v, basePeriod * 2, seed + 11)
    + 0.12 * tileNoise(u, v, basePeriod * 4, seed + 23)
    + 0.06 * tileNoise(u, v, basePeriod * 8, seed + 37)
  );
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const n0 = tileNoise(u, v, 32, 3);
      const fbmA = tileFbm(u, v, 32, 7);
      const n1 = tileNoise(u, v, 32, 19);
      const reg = 0.68 * tileFbm(u, v, 16, 29) + 0.32 * tileFbm(u, v, 32, 41);
      const idx = (y * size + x) * 4;
      data[idx] = Math.round(n0 * 255);
      data[idx + 1] = Math.round(fbmA * 255);
      data[idx + 2] = Math.round(n1 * 255);
      data[idx + 3] = Math.round(reg * 255);
    }
  }
  return { data, size };
}

// FX Lab's Perlin-Worley cloud field, multi-scale erosion, Beer shadows,
// Henyey-Greenstein silver lining, and energy-conserving multi-scatter march.
// The two altitude decks let the same cloud field surround the player's island.
export const CLOUDS_FRAGMENT_SHADER = `precision highp float;
precision highp sampler3D;

in vec2 vUv;
uniform sampler2D tDepth;
uniform sampler2D tWeatherTex;
uniform sampler3D tCloudTex3D;
uniform mat4 uInverseViewProjection;
uniform mat4 uViewProjection;
uniform vec3 uCameraPosition;
uniform vec3 uSunDirection;
uniform vec3 uMoonDirection;
uniform float uMoonVisibility;
uniform vec2 uLayerBase;
uniform vec2 uLayerHeight;
uniform float uCoverage;
uniform float uCloudThickness;
uniform float uCloudStepScale;
uniform float uTime;
layout(location = 0) out vec4 cloudOutput;
layout(location = 1) out vec4 cloudTransA;
layout(location = 2) out vec4 cloudTransB;
layout(location = 3) out vec4 cloudNearLight;

${CLOUDS_COMMON_GLSL}

float cloudHeightFrac(vec3 p, float base, float height) {
  // Keep the shell's horizon curvature subtle enough for the 2,400-unit view.
  float curv = dot(p.xz, p.xz) * 0.000005;
  return (p.y + curv - base) / height;
}

float sampleCloudRegionScale(vec2 drift) {
  // World-anchored broad weather mask sampled from seamless LUT (R=noise, G=fbm, B=noise2, A=region).
  vec2 regionUv = drift * (0.0016 / 16.0) + vec2(0.10, 0.30);
  float regionNoise = texture(tWeatherTex, regionUv).a;
  float cloudRegion = smoothstep(0.34, 0.72, regionNoise);
  return mix(0.90, 1.06, cloudRegion);
}

float sampleLocalCoverage(vec2 drift, int quality, float coverageBias) {
  float lodScale = exp2(-float(quality));
  vec2 wPos = vec2(drift.x * 0.0171, drift.y * 0.0223) * lodScale;
  float warp = 0.0;
  if (quality < 2) {
    vec2 warpUv = wPos * (1.4 / 32.0) + vec2(0.131, -0.053);
    warp = texture(tWeatherTex, warpUv).g - 0.5;
  }
  vec2 baseUv = (wPos + vec2(warp * 0.90, -warp * 0.58)) * (1.0 / 32.0) + vec2(0.10, 0.30);
  float wBase = quality >= 3
    ? texture(tWeatherTex, baseUv).r
    : texture(tWeatherTex, baseUv).g;
  float weather = wBase;
  if (quality < 2) {
    float wFine = texture(tWeatherTex, (wPos * 2.4 - vec2(1.4, 2.3)) * (1.0 / 32.0)).r;
    weather = mix(wBase, wFine, 0.14);
  }
  weather = weather * 1.06 - 0.03;
  return clamp(weather + coverageBias, 0.0, 1.0);
}

vec2 computeCloudWarpOffset(vec2 xz, vec2 windXZ) {
  vec2 warpDomain = xz + windXZ;
  vec2 uvA = (warpDomain * 0.008 + vec2(11.7, 3.2)) * (1.0 / 32.0);
  vec2 uvB = (warpDomain.yx * 0.009 + vec2(-4.6, 17.1)) * (1.0 / 32.0);
  vec2 broadWarp = vec2(
    texture(tWeatherTex, uvA).r,
    texture(tWeatherTex, uvB).b
  ) - 0.5;
  return broadWarp * 14.0;
}

float sampleCloudDensityWithOffset(vec3 p, float coverage, float base, float height, int quality,
                                   vec3 windOff, vec2 cloudOffset, float h) {
  if (h <= 0.0 || h >= 1.0 || coverage < 0.42) return 0.0;

  float maxH = clamp((coverage - 0.37) * 1.78, 0.36, 1.0);
  float hProf = smoothstep(0.0, 0.11, h) * smoothstep(maxH, maxH * 0.52, h);
  if (hProf < 0.002) return 0.0;

  float lodScale = exp2(-float(quality));
  vec3 basePos = (vec3((p.x + cloudOffset.x) * 0.0171, p.y * 0.0297,
    (p.z + cloudOffset.y) * 0.0206)
    + windOff + vec3(h * 0.14, 0.0, 0.0)) * lodScale;
  vec4 nMacro = texture(tCloudTex3D, basePos);
  float shape = nMacro.r;
  vec4 nMed = vec4(0.0);
  if (quality < 2) {
    vec3 medPos = (vec3((p.x + cloudOffset.x) * 0.057, p.y * 0.0655,
      (p.z + cloudOffset.y) * 0.057) + windOff * 1.8
      + vec3(nMacro.a - 0.5, (nMacro.r - 0.5) * 0.35, nMacro.b - 0.5) * 0.20) * lodScale;
    nMed = texture(tCloudTex3D, medPos);
    shape = nMacro.r * 0.66 + nMed.r * 0.20 + nMed.g * 0.14;
  }
  float threshold = mix(0.61, 0.33, clamp((coverage - 0.42) / 0.52, 0.0, 1.0)) + h * 0.13;
  float density = smoothstep(threshold, threshold + 0.16, shape) * hProf;

  if (quality == 0 && density > 0.0015) {
    vec3 finePos = p * 0.45 + windOff * 3.0 + vec3(nMed.a - 0.5) * 0.14;
    vec4 nFine = texture(tCloudTex3D, finePos);
    float fineWisps = nFine.b * 0.56 + nFine.r * 0.44;
    float erosion = (1.0 - fineWisps) * (0.38 * (1.0 - density * 0.58));
    density = max(0.0, density - erosion);
  }
  // Thickness scales optical density only; weather coverage and cloud shapes
  // remain controlled by uCoverage and the unchanged noise field above.
  return density * 3.75 * uCloudThickness;
}

float marchCloudLight(vec3 p, vec3 lightDirection, float coverage, float base, float height,
                      int quality, vec3 windOff, vec2 cloudOffset) {
  float opticalDepth = 0.0;
  const float distances[4] = float[4](0.24, 0.62, 1.32, 2.55);
  const float weights[4] = float[4](0.32, 0.46, 0.80, 1.25);
  int tapCount = quality == 0 ? 4 : (quality == 1 ? 2 : 1);
  for (int i = 0; i < 4; i++) {
    if (i >= tapCount) break;
    vec3 lightPoint = p + lightDirection * distances[i];
    float lh = cloudHeightFrac(lightPoint, base, height);
    if (lh > 1.0) break;
    opticalDepth += sampleCloudDensityWithOffset(
      lightPoint, coverage, base, height, quality, windOff, cloudOffset, lh
    ) * weights[i];
  }
  return opticalDepth;
}

struct CloudShellIntervals {
  vec2 nearPart;
  vec2 farPart;
};

CloudShellIntervals curvedShellIntervals(vec3 origin, vec3 direction, float base, float height,
                                         float maxDistance) {
  // Match cloudHeightFrac's parabolic horizon curvature when finding where
  // the ray enters and leaves the cloud deck. A flat Y-plane intersection
  // diverges from the curved density field at grazing view angles, exposing
  // a sharp horizontal cutoff.
  const float CURVATURE = 0.000005;
  float horizontalSpeedSq = dot(direction.xz, direction.xz);
  float quadratic = CURVATURE * horizontalSpeedSq;
  float linear = direction.y + 2.0 * CURVATURE * dot(origin.xz, direction.xz);
  float originCurve = origin.y + CURVATURE * dot(origin.xz, origin.xz);
  float roots[4];
  for (int i = 0; i < 4; i++) roots[i] = 0.0;
  int rootCount = 0;

  for (int boundary = 0; boundary < 2; boundary++) {
    float level = base + float(boundary) * height;
    float constant = originCurve - level;
    if (quadratic < 0.0000001) {
      if (abs(linear) > 0.0000001) {
        float root = -constant / linear;
        if (root > 0.0001 && root < maxDistance && rootCount < 4) {
          roots[rootCount] = root;
          rootCount++;
        }
      }
    } else {
      float discriminant = linear * linear - 4.0 * quadratic * constant;
      if (discriminant >= 0.0) {
        float rootOffset = sqrt(discriminant);
        float rootA = (-linear - rootOffset) / (2.0 * quadratic);
        float rootB = (-linear + rootOffset) / (2.0 * quadratic);
        if (rootA > 0.0001 && rootA < maxDistance && rootCount < 4) {
          roots[rootCount] = rootA;
          rootCount++;
        }
        if (rootB > 0.0001 && rootB < maxDistance && rootCount < 4) {
          roots[rootCount] = rootB;
          rootCount++;
        }
      }
    }
  }

  for (int i = 0; i < 4; i++) {
    for (int j = i + 1; j < 4; j++) {
      if (i < rootCount && j < rootCount && roots[j] < roots[i]) {
        float swapRoot = roots[i];
        roots[i] = roots[j];
        roots[j] = swapRoot;
      }
    }
  }

  CloudShellIntervals intervals;
  intervals.nearPart = vec2(-1.0);
  intervals.farPart = vec2(-1.0);
  float segmentStart = 0.0;
  for (int segment = 0; segment < 5; segment++) {
    float segmentEnd = maxDistance;
    if (segment < rootCount) segmentEnd = roots[segment];
    if (segmentEnd > segmentStart + 0.0001) {
      float midpoint = 0.5 * (segmentStart + segmentEnd);
      float curveHeight = cloudHeightFrac(origin + direction * midpoint, base, height);
      if (curveHeight >= 0.0 && curveHeight <= 1.0) {
        if (intervals.nearPart.x < 0.0) intervals.nearPart = vec2(segmentStart, segmentEnd);
        else intervals.farPart = vec2(segmentStart, segmentEnd);
      }
    }
    segmentStart = segmentEnd;
    if (segment >= rootCount) break;
  }
  return intervals;
}

// A stable screen-space phase offset breaks up visible marching bands while
// keeping the cloud image still between frames (no temporal accumulation).
float screenSpaceRayJitter() {
  vec2 pixel = floor(gl_FragCoord.xy);
  return fract(52.9829189 * fract(dot(pixel, vec2(0.06711056, 0.00583715))));
}

const float CLOUD_KNOT_DISTS[8] = float[8](5.0, 11.0, 18.0, 26.0, 35.0, 43.0, 50.0, 75.0);

void recordKnotsUpTo(float t0, float t1, float stepLen,
                     float trans0, float trans1,
                     vec3 light0, vec3 light1,
                     inout float transKnots[8], inout int nextKnot,
                     inout vec3 nearLight50, inout bool nearLightRecorded) {
  for (int k = 0; k < 8; k++) {
    if (k < nextKnot) continue;
    float kd = CLOUD_KNOT_DISTS[k];
    if (kd > t1) break;
    float frac = stepLen > 0.0001 ? clamp((kd - t0) / stepLen, 0.0, 1.0) : 1.0;
    transKnots[k] = mix(trans0, trans1, frac);
    if (k == 6 && !nearLightRecorded) {
      nearLight50 = mix(light0, light1, frac);
      nearLightRecorded = true;
    }
    nextKnot = k + 1;
  }
}

void marchDeck(vec3 origin, vec3 direction, vec2 interval, float base, float height,
               inout vec3 accumulatedLight, inout float transmittance,
               inout float transKnots[8], inout int nextKnot,
               inout vec3 nearLight50, inout bool nearLightRecorded) {
  if (interval.y <= interval.x || transmittance < 0.015) return;
  float start = interval.x;
  const float CLOUD_DRAW_DISTANCE = 1000.0;
  float end = min(interval.y, CLOUD_DRAW_DISTANCE);
  float fullQualityStep = (100.0 / 48.0) * max(uCloudStepScale, 0.75);
  float t = start;
  recordKnotsUpTo(t, t, 0.0, transmittance, transmittance,
                  accumulatedLight, accumulatedLight,
                  transKnots, nextKnot, nearLight50, nearLightRecorded);
  float rayJitter = screenSpaceRayJitter() - 0.5;
  float cosTheta = dot(direction, uSunDirection);
  float sunElevation = uSunDirection.y;
  float sunVisibility = smoothstep(-0.03, 0.01, sunElevation);
  vec3 sunColor = evalSunColor(sunElevation);
  float moonCosTheta = dot(direction, uMoonDirection);
  float moonAlignment = max(moonCosTheta, 0.0);
  float moonCloudFalloff = 0.6 + 0.2 * moonAlignment * moonAlignment;
  float moonVisibility = uMoonVisibility * smoothstep(-0.03, 0.01, uMoonDirection.y);
  float twilightLight = mix(0.10, 1.0, smoothstep(-0.309, -0.105, sunElevation));
  float day = smoothstep(0.02, 0.50, sunElevation);
  float phaseForward = min(hgPhase(cosTheta, 0.74), 1.35);
  float phaseBackward = hgPhase(cosTheta, -0.24);
  float p0 = mix(phaseBackward, phaseForward, 0.74) * 1.55;
  float p1 = mix(0.26, min(hgPhase(cosTheta, 0.35), 0.90) * 1.15, 0.55);
  vec3 skyTopAmbient = mix(vec3(0.10, 0.14, 0.28), vec3(0.18, 0.32, 0.58), day) * twilightLight;
  vec3 skyBottomAmbient = mix(vec3(0.06, 0.05, 0.09), vec3(0.07, 0.10, 0.17), day) * twilightLight;
  float moonP0 = 0.0;
  float moonP1 = 0.0;
  if (moonVisibility > 0.001) {
    float moonPhaseForward = min(hgPhase(moonCosTheta, 0.74), 1.35);
    float moonPhaseBackward = hgPhase(moonCosTheta, -0.24);
    moonP0 = mix(moonPhaseBackward, moonPhaseForward, 0.74) * 1.55;
    moonP1 = mix(0.26, min(hgPhase(moonCosTheta, 0.35), 0.90) * 1.15, 0.55);
  }
  vec3 windOff = vec3(uTime * 0.028, 0.0, uTime * 0.007);
  vec2 driftShift = vec2(uTime * 0.34, uTime * 0.08);
  float coverageBias = (uCoverage - 0.52) * 0.50;

  // Each distance band runs one detail level below its previous setting:
  // near clouds use half quality, stepping down to sixteenth quality at range.
  // Crossfade each quality level over 50 units; clouds still fade out by 1000.
  for (int i = 0; i < 148; i++) {
    if (t >= end) break;
    int quality = 1;
    int nextQuality = 1;
    float qualityBlend = 0.0;
    float tierStep = fullQualityStep * 2.0;
    float nextBoundary = 100.0;
    if (t >= 100.0 && t < 150.0) {
      quality = 1;
      nextQuality = 2;
      qualityBlend = smoothstep(100.0, 150.0, t);
      tierStep = mix(fullQualityStep * 2.0, fullQualityStep * 4.0, qualityBlend);
      nextBoundary = 150.0;
    } else if (t >= 150.0 && t < 200.0) {
      quality = 2;
      nextQuality = 2;
      tierStep = fullQualityStep * 4.0;
      nextBoundary = 200.0;
    } else if (t >= 200.0 && t < 250.0) {
      quality = 2;
      nextQuality = 3;
      qualityBlend = smoothstep(200.0, 250.0, t);
      tierStep = mix(fullQualityStep * 4.0, fullQualityStep * 8.0, qualityBlend);
      nextBoundary = 250.0;
    } else if (t >= 250.0 && t < 400.0) {
      quality = 3;
      nextQuality = 3;
      tierStep = fullQualityStep * 8.0;
      nextBoundary = 400.0;
    } else if (t >= 400.0 && t < 450.0) {
      quality = 3;
      nextQuality = 4;
      qualityBlend = smoothstep(400.0, 450.0, t);
      tierStep = mix(fullQualityStep * 8.0, fullQualityStep * 16.0, qualityBlend);
      nextBoundary = 450.0;
    } else if (t >= 450.0) {
      quality = 4;
      nextQuality = 4;
      tierStep = fullQualityStep * 16.0;
      nextBoundary = CLOUD_DRAW_DISTANCE;
    }
    float stepLength = min(min(tierStep, nextBoundary - t), end - t);
    float prevTrans = transmittance;
    vec3 prevLight = accumulatedLight;
    float sampleT = t + stepLength * (0.5 + rayJitter);
    vec3 p = origin + direction * sampleT;
    float h = cloudHeightFrac(p, base, height);
    if (h > 0.0 && h < 1.0) {
      vec2 drift = p.xz + driftShift;
      float localCovA = sampleLocalCoverage(drift, quality, coverageBias);
      float localCovB = qualityBlend > 0.005
        ? sampleLocalCoverage(drift, nextQuality, coverageBias)
        : localCovA;
      if (max(localCovA, localCovB) >= 0.3962) {
        float regionScale = sampleCloudRegionScale(drift);
        float coverage = clamp(localCovA * regionScale, 0.0, 1.0);
        float nextCoverage = clamp(localCovB * regionScale, 0.0, 1.0);
        if (coverage >= 0.42 || (qualityBlend > 0.005 && nextCoverage >= 0.42)) {
          vec2 cloudOffset = computeCloudWarpOffset(p.xz, windOff.xz);
          float density = coverage >= 0.42
            ? sampleCloudDensityWithOffset(p, coverage, base, height, quality, windOff, cloudOffset, h)
            : 0.0;
          if (qualityBlend > 0.005) {
            float nextDensity = nextCoverage >= 0.42
              ? sampleCloudDensityWithOffset(p, nextCoverage, base, height, nextQuality, windOff, cloudOffset, h)
              : 0.0;
            coverage = mix(coverage, nextCoverage, qualityBlend);
            density = mix(density, nextDensity, qualityBlend);
          }
          float rangeFade = 1.0 - smoothstep(400.0, CLOUD_DRAW_DISTANCE, sampleT);
          density *= rangeFade;
          if (density > 0.0015) {
            vec3 direct = vec3(0.0);
            if (sunVisibility > 0.001) {
              float lightDepth = marchCloudLight(
                p, uSunDirection, coverage, base, height, quality, windOff, cloudOffset
              );
              float beer = exp(-lightDepth * 1.85);
              float powder = 1.0 - exp(-lightDepth * 2.4);
              float ms0 = beer * mix(1.0, powder * 1.55, 0.44);
              float ms1 = exp(-lightDepth * 0.45) * 0.38;
              float ms2 = exp(-lightDepth * 0.16) * 0.18;
              direct = sunColor * sunVisibility * (ms0 * (0.30 + p0)
                + ms1 * p1 * vec3(1.08, 0.88, 0.72)
                + ms2 * 0.22 * vec3(1.16, 0.74, 0.54));
            }
            vec3 moonDirect = vec3(0.0);
            if (moonVisibility > 0.001) {
              float moonLightDepth = marchCloudLight(
                p, uMoonDirection, coverage, base, height, quality, windOff, cloudOffset
              );
              float moonBeer = exp(-moonLightDepth * 1.85);
              float moonPowder = 1.0 - exp(-moonLightDepth * 2.4);
              float moonMs0 = moonBeer * mix(1.0, moonPowder * 1.55, 0.44);
              float moonMs1 = exp(-moonLightDepth * 0.45) * 0.38;
              float moonMs2 = exp(-moonLightDepth * 0.16) * 0.18;
              moonDirect = vec3(0.34, 0.43, 0.68) * moonVisibility * moonCloudFalloff * 0.18
                * (moonMs0 * (0.30 + moonP0)
                  + moonMs1 * moonP1 * vec3(0.82, 0.90, 1.08)
                  + moonMs2 * 0.22 * vec3(0.78, 0.88, 1.12));
            }
            float depthAo = mix(0.34, 1.0, smoothstep(0.0, 0.62, h));
            vec3 ambient = mix(skyBottomAmbient * 1.10, skyTopAmbient * 1.10, h) * depthAo;
            vec3 scatter = direct + moonDirect + ambient;
            float stepTransmittance = exp(-density * stepLength * 1.48);
            accumulatedLight += transmittance * scatter * (1.0 - stepTransmittance);
            transmittance *= stepTransmittance;
            recordKnotsUpTo(t, t + stepLength, stepLength, prevTrans, transmittance,
                            prevLight, accumulatedLight,
                            transKnots, nextKnot, nearLight50, nearLightRecorded);
            if (transmittance < 0.015) break;
          }
        }
      }
    }
    recordKnotsUpTo(t, t + stepLength, stepLength, prevTrans, transmittance,
                    prevLight, accumulatedLight,
                    transKnots, nextKnot, nearLight50, nearLightRecorded);
    t += stepLength;
  }
}

void main() {
  if (uCoverage <= 0.001) {
    cloudOutput = vec4(0.0);
    cloudTransA = vec4(1.0);
    cloudTransB = vec4(1.0);
    cloudNearLight = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  vec2 ndc = vUv * 2.0 - 1.0;
  vec4 farPoint = uInverseViewProjection * vec4(ndc, 1.0, 1.0);
  farPoint.xyz /= (abs(farPoint.w) > 1e-5 ? farPoint.w : 1e-5);
  vec3 rayVec = farPoint.xyz - uCameraPosition;
  float rayLen = length(rayVec);
  vec3 rayDirection = rayLen > 1e-5 ? (rayVec / rayLen) : vec3(0.0, 0.0, -1.0);

  float sceneDistance = 1500.0;
  float depth = texture(tDepth, vUv).x;
  if (depth < 0.999999) {
    vec4 scenePoint = uInverseViewProjection * vec4(ndc, depth * 2.0 - 1.0, 1.0);
    scenePoint.xyz /= (abs(scenePoint.w) > 1e-5 ? scenePoint.w : 1e-5);
    sceneDistance = max(dot(scenePoint.xyz - uCameraPosition, rayDirection), 0.0);
  }

  const float CLOUD_DRAW_DISTANCE = 1000.0;
  float rayLimit = min(sceneDistance, CLOUD_DRAW_DISTANCE);
  CloudShellIntervals upper = curvedShellIntervals(uCameraPosition, rayDirection,
    uLayerBase.x, uLayerHeight.x, rayLimit);
  CloudShellIntervals lower = curvedShellIntervals(uCameraPosition, rayDirection,
    uLayerBase.y, uLayerHeight.y, rayLimit);

  vec2 intervals[4];
  int intervalDecks[4];
  for (int i = 0; i < 4; i++) {
    intervals[i] = vec2(-1.0);
    intervalDecks[i] = 0;
  }
  int intervalCount = 0;
  if (upper.nearPart.x >= 0.0) {
    intervals[intervalCount] = upper.nearPart;
    intervalDecks[intervalCount] = 0;
    intervalCount++;
  }
  if (upper.farPart.x >= 0.0) {
    intervals[intervalCount] = upper.farPart;
    intervalDecks[intervalCount] = 0;
    intervalCount++;
  }
  if (lower.nearPart.x >= 0.0) {
    intervals[intervalCount] = lower.nearPart;
    intervalDecks[intervalCount] = 1;
    intervalCount++;
  }
  if (lower.farPart.x >= 0.0) {
    intervals[intervalCount] = lower.farPart;
    intervalDecks[intervalCount] = 1;
    intervalCount++;
  }
  for (int i = 0; i < 4; i++) {
    for (int j = i + 1; j < 4; j++) {
      if (i < intervalCount && j < intervalCount && intervals[j].x < intervals[i].x) {
        vec2 swapInterval = intervals[i];
        int swapDeck = intervalDecks[i];
        intervals[i] = intervals[j];
        intervalDecks[i] = intervalDecks[j];
        intervals[j] = swapInterval;
        intervalDecks[j] = swapDeck;
      }
    }
  }

  vec3 light = vec3(0.0);
  float transmittance = 1.0;
  float transKnots[8];
  for (int k = 0; k < 8; k++) transKnots[k] = 1.0;
  int nextKnot = 0;
  vec3 nearLight50 = vec3(0.0);
  bool nearLightRecorded = false;
  for (int i = 0; i < 4; i++) {
    if (i >= intervalCount) break;
    if (intervalDecks[i] == 0) {
      marchDeck(uCameraPosition, rayDirection, intervals[i],
        uLayerBase.x, uLayerHeight.x, light, transmittance,
        transKnots, nextKnot, nearLight50, nearLightRecorded);
    } else {
      marchDeck(uCameraPosition, rayDirection, intervals[i],
        uLayerBase.y, uLayerHeight.y, light, transmittance,
        transKnots, nextKnot, nearLight50, nearLightRecorded);
    }
  }
  recordKnotsUpTo(1000.0, 1000.0, 0.0, transmittance, transmittance,
                  light, light, transKnots, nextKnot, nearLight50, nearLightRecorded);

  float alpha = 1.0 - transmittance;
  vec3 color = alpha > 0.001 ? light / alpha : vec3(0.0);
  cloudOutput = vec4(color, alpha);
  cloudTransA = vec4(transKnots[0], transKnots[1], transKnots[2], transKnots[3]);
  cloudTransB = vec4(transKnots[4], transKnots[5], transKnots[6], transKnots[7]);
  cloudNearLight = vec4(clamp(nearLight50, 0.0, 1.0), 1.0);
}`;

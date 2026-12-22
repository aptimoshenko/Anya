import * as THREE from 'three';
import {ATLAS_COLS, ATLAS_ROWS} from './glyphs';

/**
 * Monochrome ASCII post-process over a real 3D render.
 *  1. Scene pass: the stage is rendered offscreen.
 *  2. Cell pass: per ASCII cell a 3×3 brightness shape vector is matched on
 *     the GPU against precomputed glyph shape vectors (cosine + coverage),
 *     with ordered dithering to break gradients.
 *  3. Composite: the chosen glyph is drawn from the font atlas in white.
 * Adapted from orchestra-audio's shape-ascii pipeline; the source is now the
 * actual scene instead of a procedural aurora.
 */

const CELL_W = 7;
const CELL_H = 11;
const SHAPE_GLYPHS = " .,:;'~-=+*xX#/\\|_^".split('');
const GLYPHS = SHAPE_GLYPHS.filter((ch, i) => SHAPE_GLYPHS.indexOf(ch) === i);
const GLYPH_COUNT = GLYPHS.length;

const BAYER_GLSL = /* glsl */ `
float bayer2(vec2 a) {
  a = floor(a);
  return fract(a.x / 2.0 + a.y * a.y * 0.75);
}
float bayer4(vec2 a) {
  return bayer2(0.5 * a) * 0.25 + bayer2(a);
}
`;

const FULLSCREEN_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const CELL_FRAGMENT = /* glsl */ `
precision highp float;
#define GCOUNT ${GLYPH_COUNT}

uniform sampler2D uSource;
uniform sampler2D uDensityA;
uniform sampler2D uDensityB;
uniform sampler2D uDensityC;
uniform float uCodes[${GLYPH_COUNT}];
uniform vec2 uCells;
uniform vec2 uCellPx;
uniform vec2 uRes;
uniform float uDither;

varying vec2 vUv;

${BAYER_GLSL}

float sourceLum(vec2 uv) {
  vec4 s = texture2D(uSource, clamp(uv, 0.001, 0.999));
  return dot(s.rgb, vec3(0.299, 0.587, 0.114)) * s.a;
}

void main() {
  vec2 cell = floor(vUv * uCells);
  vec2 cellCenter = (cell + 0.5) / uCells;

  float s[9];
  float sum = 0.0;
  for (int r = 0; r < 3; r++) {
    for (int c = 0; c < 3; c++) {
      int k = r * 3 + c;
      vec2 off = vec2((float(c) + 0.5) / 3.0 - 0.5, 0.5 - (float(r) + 0.5) / 3.0) * uCellPx;
      vec2 suv = cellCenter + off / uRes;
      float v = sourceLum(suv);
      s[k] = v;
      sum += v;
    }
  }
  float mean = sum / 9.0;

  float dth = (bayer4(cell + 0.5) - 0.46875) * uDither;
  float targetCov = clamp(mean + dth * (0.35 + 0.65 * (1.0 - mean)), 0.0, 1.0);
  for (int k = 0; k < 9; k++)
    s[k] = clamp(s[k] + dth * 0.22 * (1.0 - s[k]), 0.0, 1.0);
  float lenS = 0.0;
  for (int k = 0; k < 9; k++) lenS += s[k] * s[k];
  lenS = sqrt(lenS);

  float bestScore = -1.0;
  float bestCode = 32.0;
  for (int g = 0; g < GCOUNT; g++) {
    vec4 da = texelFetch(uDensityA, ivec2(g, 0), 0);
    vec4 db = texelFetch(uDensityB, ivec2(g, 0), 0);
    vec4 dc = texelFetch(uDensityC, ivec2(g, 0), 0);
    float d[9];
    d[0] = da.x; d[1] = da.y; d[2] = da.z;
    d[3] = da.w; d[4] = db.x; d[5] = db.y;
    d[6] = db.z; d[7] = db.w; d[8] = dc.x;
    float cov = dc.y;
    float dotSD = 0.0;
    float lenD = 0.0;
    for (int k = 0; k < 9; k++) {
      dotSD += s[k] * d[k];
      lenD += d[k] * d[k];
    }
    lenD = sqrt(lenD);
    float cosine = dotSD / (lenS * lenD + 1e-5);
    float covScore = 1.0 - clamp(abs(cov - targetCov) * 1.75, 0.0, 1.0);
    float score = cosine * 0.66 + covScore * 0.34;
    if (cov < 0.001) score = mean < 0.055 ? 0.30 : -1.0;
    score -= abs(cov - targetCov) * 0.25;
    if (score > bestScore) {
      bestScore = score;
      bestCode = uCodes[g];
    }
  }

  float outAlpha = clamp(targetCov * 1.15 + 0.06, 0.0, 1.0) * smoothstep(0.015, 0.10, mean);
  gl_FragColor = vec4(bestCode / 255.0, outAlpha, 0.0, 1.0);
}
`;

const COMPOSITE_FRAGMENT = /* glsl */ `
precision highp float;

uniform sampler2D uAtlas;
uniform sampler2D uCellData;
uniform vec2 uCells;
uniform float uOpacity;
uniform float uGain;

varying vec2 vUv;

void main() {
  vec4 data = texture2D(uCellData, vUv);
  float code = floor(data.r * 255.0 + 0.5);
  float alpha = data.g * uOpacity;
  if (alpha < 0.01 || code < 33.0) discard;

  vec2 f = fract(vUv * uCells);
  float g = clamp(code, 32.0, 126.0) - 32.0;
  float col = mod(g, ${ATLAS_COLS}.0);
  float row = floor(g / ${ATLAS_COLS}.0);
  vec2 auv = vec2((col + f.x) / ${ATLAS_COLS}.0, 1.0 - (row + 1.0 - f.y) / ${ATLAS_ROWS}.0);
  float mask = texture2D(uAtlas, auv).a;
  if (mask < 0.02) discard;

  // strict monochrome: white glyphs, slightly hot at the core
  vec3 color = vec3(0.92, 0.94, 0.97) * uGain;
  if (alpha > 0.72) color = mix(color, vec3(1.0), (alpha - 0.72) * 0.5);
  gl_FragColor = vec4(color, mask * alpha);
}
`;

function drawShapeAtlas(): {a: Float32Array; b: Float32Array; c: Float32Array} {
  const cw = 24;
  const ch = 36;
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d', {willReadFrequently: true})!;
  const a = new Float32Array(GLYPH_COUNT * 4);
  const b = new Float32Array(GLYPH_COUNT * 4);
  const c = new Float32Array(GLYPH_COUNT * 4);
  for (let g = 0; g < GLYPH_COUNT; g++) {
    ctx.clearRect(0, 0, cw, ch);
    ctx.font = '700 27px "JetBrains Mono", "DejaVu Sans Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(GLYPHS[g], cw / 2, ch / 2 + 1, cw - 2);
    const img = ctx.getImageData(0, 0, cw, ch).data;
    const dens = new Float32Array(9);
    let covSum = 0;
    let covCount = 0;
    for (let r = 0; r < 3; r++) {
      for (let col = 0; col < 3; col++) {
        let sum = 0;
        let n = 0;
        const x0 = Math.floor((col * cw) / 3);
        const x1 = Math.ceil(((col + 1) * cw) / 3);
        const y0 = Math.floor((r * ch) / 3);
        const y1 = Math.ceil(((r + 1) * ch) / 3);
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            sum += img[(y * cw + x) * 4 + 3] / 255;
            n++;
          }
        }
        dens[r * 3 + col] = n > 0 ? sum / n : 0;
      }
    }
    for (let i = 0; i < img.length; i += 4) {
      covSum += img[i + 3] / 255;
      covCount++;
    }
    a[g * 4 + 0] = dens[0]; a[g * 4 + 1] = dens[1]; a[g * 4 + 2] = dens[2]; a[g * 4 + 3] = dens[3];
    b[g * 4 + 0] = dens[4]; b[g * 4 + 1] = dens[5]; b[g * 4 + 2] = dens[6]; b[g * 4 + 3] = dens[7];
    c[g * 4 + 0] = dens[8]; c[g * 4 + 1] = covSum / Math.max(1, covCount); c[g * 4 + 2] = 0; c[g * 4 + 3] = 0;
  }
  return {a, b, c};
}

function makeDataTexture(data: Float32Array, width: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(data as any, width, 1, THREE.RGBAFormat, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

export class AsciiPost {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly cellScene = new THREE.Scene();
  private readonly compositeScene = new THREE.Scene();
  private readonly cellMat: THREE.ShaderMaterial;
  private readonly compositeMat: THREE.ShaderMaterial;
  private sourceRT!: THREE.WebGLRenderTarget;
  private cellRT!: THREE.WebGLRenderTarget;
  private cols = 1;
  private rows = 1;
  private width = 1;
  private height = 1;
  /** When true the raw 3D render is shown instead of ASCII (debug toggle). */
  rawMode = false;

  constructor(renderer: THREE.WebGLRenderer, atlas: THREE.Texture) {
    this.renderer = renderer;
    const shapes = drawShapeAtlas();
    const texA = makeDataTexture(shapes.a, GLYPH_COUNT);
    const texB = makeDataTexture(shapes.b, GLYPH_COUNT);
    const texC = makeDataTexture(shapes.c, GLYPH_COUNT);

    this.cellMat = new THREE.ShaderMaterial({
      uniforms: {
        uSource: {value: null},
        uDensityA: {value: texA},
        uDensityB: {value: texB},
        uDensityC: {value: texC},
        uCodes: {value: GLYPHS.map(ch => ch.charCodeAt(0))},
        uCells: {value: new THREE.Vector2(1, 1)},
        uCellPx: {value: new THREE.Vector2(CELL_W, CELL_H)},
        uRes: {value: new THREE.Vector2(1, 1)},
        uDither: {value: 0.14},
      },
      vertexShader: FULLSCREEN_VERTEX,
      fragmentShader: CELL_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      toneMapped: false,
    });
    const cellMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.cellMat);
    cellMesh.frustumCulled = false;
    this.cellScene.add(cellMesh);

    this.compositeMat = new THREE.ShaderMaterial({
      uniforms: {
        uAtlas: {value: atlas},
        uCellData: {value: null},
        uCells: {value: new THREE.Vector2(1, 1)},
        uOpacity: {value: 1.0},
        uGain: {value: 1.45},
      },
      vertexShader: FULLSCREEN_VERTEX,
      fragmentShader: COMPOSITE_FRAGMENT,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
    });
    const compMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.compositeMat);
    compMesh.frustumCulled = false;
    this.compositeScene.add(compMesh);
    this.resize(1, 1);
  }

  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.cols = Math.max(1, Math.ceil(width / CELL_W));
    this.rows = Math.max(1, Math.ceil(height / CELL_H));
    this.sourceRT?.dispose();
    this.cellRT?.dispose();
    this.sourceRT = new THREE.WebGLRenderTarget(width, height, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      type: THREE.UnsignedByteType,
    });
    this.cellRT = new THREE.WebGLRenderTarget(this.cols, this.rows, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: false,
      stencilBuffer: false,
      type: THREE.UnsignedByteType,
    });
    this.cellMat.uniforms.uRes.value.set(width, height);
    this.cellMat.uniforms.uCells.value.set(this.cols, this.rows);
    this.cellMat.uniforms.uSource.value = this.sourceRT.texture;
    this.compositeMat.uniforms.uCellData.value = this.cellRT.texture;
    this.compositeMat.uniforms.uCells.value.set(this.cols, this.rows);
  }

  render(scene: THREE.Scene, camera: THREE.Camera, gain = 1): void {
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    r.setRenderTarget(this.sourceRT);
    r.setClearColor(0x000000, 1);
    r.clear(true, true, true);
    r.render(scene, camera);

    if (this.rawMode) {
      r.setRenderTarget(prevTarget);
      r.setClearColor(0x000000, 1);
      r.clear(true, true, true);
      // blit the source texture to the screen
      this.compositeMat.uniforms.uOpacity.value = 0;
      r.render(this.compositeScene, this.ortho);
      this.compositeMat.uniforms.uOpacity.value = 1.0;
      this.blitSource();
      return;
    }

    r.setRenderTarget(this.cellRT);
    r.setClearColor(0x000000, 1);
    r.clear(true, true, true);
    r.render(this.cellScene, this.ortho);

    r.setRenderTarget(prevTarget);
    r.setClearColor(0x010102, 1);
    r.clear(true, true, true);
    this.compositeMat.uniforms.uGain.value = gain;
    r.render(this.compositeScene, this.ortho);
  }

  private blitMat: THREE.ShaderMaterial | null = null;
  private blitScene: THREE.Scene | null = null;

  private blitSource(): void {
    if (!this.blitMat) {
      this.blitMat = new THREE.ShaderMaterial({
        uniforms: {uTex: {value: null}},
        vertexShader: FULLSCREEN_VERTEX,
        fragmentShader: /* glsl */ `
          precision highp float;
          uniform sampler2D uTex;
          varying vec2 vUv;
          void main() { gl_FragColor = vec4(texture2D(uTex, vUv).rgb, 1.0); }
        `,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      });
      this.blitScene = new THREE.Scene();
      const m = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.blitMat);
      m.frustumCulled = false;
      this.blitScene.add(m);
    }
    this.blitMat.uniforms.uTex.value = this.sourceRT.texture;
    this.renderer.render(this.blitScene!, this.ortho);
  }

  dispose(): void {
    this.sourceRT?.dispose();
    this.cellRT?.dispose();
    this.cellMat.dispose();
    this.compositeMat.dispose();
    this.blitMat?.dispose();
  }
}

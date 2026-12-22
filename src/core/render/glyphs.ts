import * as THREE from 'three';

export const ATLAS_COLS = 16;
export const ATLAS_ROWS = 8;
export const FIRST_CHAR = 32;
export const LAST_CHAR = 126;
export const CELL_W = 64;
export const CELL_H = 88;
/** Width / height ratio of one glyph cell. */
export const GLYPH_ASPECT = (CELL_W / CELL_H) * 0.86;

export type RGBA = [number, number, number, number];

/** Make a canvas texture atlas of printable ASCII (chars 32..126). */
export function createGlyphAtlas(renderer: THREE.WebGLRenderer): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = ATLAS_COLS * CELL_W;
  canvas.height = ATLAS_ROWS * CELL_H;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.font = '700 60px "JetBrains Mono", "DejaVu Sans Mono", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#ffffff';
  for (let code = FIRST_CHAR; code <= LAST_CHAR; code++) {
    const idx = code - FIRST_CHAR;
    const col = idx % ATLAS_COLS;
    const row = Math.floor(idx / ATLAS_COLS);
    const cx = col * CELL_W + CELL_W / 2;
    const cy = row * CELL_H + CELL_H / 2 + 2;
    ctx.fillText(String.fromCharCode(code), cx, cy, CELL_W - 8);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace;
  tex.flipY = true;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  tex.needsUpdate = true;
  return tex;
}

export interface GlyphUniforms {
  [uniform: string]: THREE.IUniform;
  uAtlas: {value: THREE.Texture};
  uCamRight: {value: THREE.Vector3};
  uTime: {value: number};
  uResolution: {value: THREE.Vector2};
}

const VERTEX = /* glsl */ `
attribute vec3 aPos;
attribute vec2 aSize;
attribute float aGlyph;
attribute vec4 aColor;

uniform vec3 uCamRight;

varying vec2 vAtlasUv;
varying vec4 vColor;

void main() {
  vec3 world = aPos
    + uCamRight * (position.x * aSize.x)
    + vec3(0.0, 1.0, 0.0) * (position.y * aSize.y);
  gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);

  float g = clamp(aGlyph, ${FIRST_CHAR}.0, ${LAST_CHAR}.0) - ${FIRST_CHAR}.0;
  float col = mod(g, ${ATLAS_COLS}.0);
  float row = floor(g / ${ATLAS_COLS}.0);
  vAtlasUv = vec2(
    (col + uv.x) / ${ATLAS_COLS}.0,
    1.0 - (row + 1.0 - uv.y) / ${ATLAS_ROWS}.0
  );
  vColor = aColor;
}
`;

const FRAGMENT = /* glsl */ `
uniform sampler2D uAtlas;

varying vec2 vAtlasUv;
varying vec4 vColor;

void main() {
  float mask = texture2D(uAtlas, vAtlasUv).a;
  float a = mask * vColor.a;
  if (a < 0.003) discard;
  gl_FragColor = vec4(vColor.rgb, a);
}
`;

/**
 * One instanced, additively blended draw call for every ASCII glyph in the
 * scene. Glyphs are vertical billboards anchored in world space.
 */
export class GlyphBatch {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly capacity: number;
  count = 0;

  private readonly positions: Float32Array;
  private readonly sizes: Float32Array;
  private readonly glyphs: Float32Array;
  private readonly colors: Float32Array;
  private readonly aPos: THREE.InstancedBufferAttribute;
  private readonly aSize: THREE.InstancedBufferAttribute;
  private readonly aGlyph: THREE.InstancedBufferAttribute;
  private readonly aColor: THREE.InstancedBufferAttribute;
  private readonly geometry: THREE.InstancedBufferGeometry;

  constructor(capacity: number, uniforms: GlyphUniforms) {
    this.capacity = capacity;
    this.positions = new Float32Array(capacity * 3);
    this.sizes = new Float32Array(capacity * 2);
    this.glyphs = new Float32Array(capacity);
    this.colors = new Float32Array(capacity * 4);

    this.geometry = new THREE.InstancedBufferGeometry();
    this.geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      -0.5, -0.5, 0,
      0.5, -0.5, 0,
      -0.5, 0.5, 0,
      0.5, 0.5, 0,
    ], 3));
    this.geometry.setAttribute('uv', new THREE.Float32BufferAttribute([
      0, 0,
      1, 0,
      0, 1,
      1, 1,
    ], 2));
    this.geometry.setIndex([0, 1, 2, 2, 1, 3]);

    this.aPos = new THREE.InstancedBufferAttribute(this.positions, 3);
    this.aSize = new THREE.InstancedBufferAttribute(this.sizes, 2);
    this.aGlyph = new THREE.InstancedBufferAttribute(this.glyphs, 1);
    this.aColor = new THREE.InstancedBufferAttribute(this.colors, 4);
    for (const attr of [this.aPos, this.aSize, this.aGlyph, this.aColor])
      attr.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('aPos', this.aPos);
    this.geometry.setAttribute('aSize', this.aSize);
    this.geometry.setAttribute('aGlyph', this.aGlyph);
    this.geometry.setAttribute('aColor', this.aColor);

    this.material = new THREE.ShaderMaterial({
      uniforms,
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
    this.mesh.matrixAutoUpdate = false;
    this.geometry.instanceCount = 0;
  }

  begin(): void {
    this.count = 0;
  }

  /** Add a glyph centred at x,y,z. Color channels are linear HDR values. */
  add(x: number, y: number, z: number, width: number, height: number, glyph: number, color: THREE.Color, alpha: number): void {
    if (this.count >= this.capacity || alpha <= 0.002)
      return;
    const i = this.count++;
    this.positions[i * 3] = x;
    this.positions[i * 3 + 1] = y;
    this.positions[i * 3 + 2] = z;
    this.sizes[i * 2] = width;
    this.sizes[i * 2 + 1] = height;
    this.glyphs[i] = glyph;
    this.colors[i * 4] = color.r;
    this.colors[i * 4 + 1] = color.g;
    this.colors[i * 4 + 2] = color.b;
    this.colors[i * 4 + 3] = alpha;
  }

  /** Add a glyph using a character. Height is in world units, width follows the aspect. */
  addChar(ch: string, x: number, y: number, z: number, height: number, color: THREE.Color, alpha: number, widthScale = 1): void {
    this.add(x, y, z, height * GLYPH_ASPECT * widthScale, height, ch.charCodeAt(0), color, alpha);
  }

  addCode(code: number, x: number, y: number, z: number, height: number, color: THREE.Color, alpha: number, widthScale = 1): void {
    this.add(x, y, z, height * GLYPH_ASPECT * widthScale, height, code, color, alpha);
  }

  end(): void {
    this.geometry.instanceCount = this.count;
    const n = this.count;
    if (n === 0)
      return;
    for (const attr of [this.aPos, this.aSize, this.aGlyph, this.aColor])
      attr.needsUpdate = true;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}

/** Normalised intensity ramp from sparse to dense ASCII. */
export const RAMP = ' .,:;-~=+*xX#%&@';

export function rampChar(t: number, ramp = RAMP): string {
  const i = Math.max(0, Math.min(ramp.length - 1, Math.floor(t * ramp.length)));
  return ramp[i];
}

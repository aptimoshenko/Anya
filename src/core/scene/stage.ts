import * as THREE from 'three';
import type {DisplayState} from '../state';
import {hullMaterial} from './body';

/**
 * Tangible monochrome stage: a low prism platform with rounded ends and a
 * visible contour, three spotlights with volumetric cones whose flicker and
 * light pools pump with the low frequencies (bass envelope + kick transient).
 */

const CONE_VERTEX = /* glsl */ `
varying vec3 vN;
varying vec3 vV;
varying float vY;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vN = normalMatrix * normal;
  vV = -mv.xyz;
  vY = uv.y;
  gl_Position = projectionMatrix * mv;
}
`;

const CONE_FRAGMENT = /* glsl */ `
precision highp float;
uniform float uIntensity;
uniform float uTime;
uniform float uShimmer;
varying vec3 vN;
varying vec3 vV;
varying float vY;
void main() {
  float edge = pow(abs(dot(normalize(vN), normalize(vV))), 1.6);
  float fall = smoothstep(0.0, 0.25, vY) * smoothstep(1.0, 0.55, vY);
  // shimmer gated by the highs (hats/bells register): the air sparkles with
  // them while the bass pumps the overall brightness and the light pools
  float flicker = 1.0 - 0.35 * uShimmer * (0.5 + 0.5 * sin(uTime * 13.0 + vY * 7.0));
  float a = edge * fall * uIntensity * flicker;
  gl_FragColor = vec4(vec3(0.75, 0.78, 0.82) * a, a);
}
`;

interface Spot {
  light: THREE.SpotLight;
  cone: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  base: THREE.Vector3;
  phase: number;
}

/** Key light setups: front wash, side cross, back rim for silhouette drama. */
const KEY_PRESETS = [
  new THREE.Vector3(0, 7.5, 4.2),
  new THREE.Vector3(-5.2, 6.6, 1.2),
  new THREE.Vector3(0.6, 6.8, -4.6),
];

const SHADOW_FRAGMENT = /* glsl */ `
precision highp float;
uniform float uOpacity;
varying vec2 vUv;
void main() {
  float r = length(vUv - 0.5) * 2.0;
  float a = pow(max(0.0, 1.0 - r), 2.0) * uOpacity;
  gl_FragColor = vec4(0.0, 0.0, 0.0, a);
}
`;

export class Stage {
  readonly group = new THREE.Group();
  private readonly spots: Spot[] = [];
  private readonly target = new THREE.Object3D();
  private readonly shadow: THREE.Mesh;
  private readonly shadowMat: THREE.ShaderMaterial;
  private keyIndex = 0;
  private lastMovement = 1;

  constructor() {
    // stage platform: rounded-rect prism, bevelled (rounded) ends, top at y=0
    const w = 7.6;
    const d = 5.6;
    const r = 1.4;
    const shape = new THREE.Shape();
    shape.moveTo(-w / 2 + r, -d / 2);
    shape.lineTo(w / 2 - r, -d / 2);
    shape.absarc(w / 2 - r, -d / 2 + r, r, -Math.PI / 2, 0, false);
    shape.lineTo(w / 2, d / 2 - r);
    shape.absarc(w / 2 - r, d / 2 - r, r, 0, Math.PI / 2, false);
    shape.lineTo(-w / 2 + r, d / 2);
    shape.absarc(-w / 2 + r, d / 2 - r, r, Math.PI / 2, Math.PI, false);
    shape.lineTo(-w / 2, -d / 2 + r);
    shape.absarc(-w / 2 + r, -d / 2 + r, r, Math.PI, Math.PI * 1.5, false);
    const depth = 0.5;
    const bevel = 0.07;
    const geom = new THREE.ExtrudeGeometry(shape, {
      depth,
      bevelEnabled: true,
      bevelThickness: bevel,
      bevelSize: bevel,
      bevelSegments: 3,
      curveSegments: 24,
    });
    geom.rotateX(-Math.PI / 2);
    geom.translate(0, -(depth + bevel), 0);
    const platform = new THREE.Mesh(
      geom,
      new THREE.MeshStandardMaterial({
        color: 0x191920,
        roughness: 0.8,
        metalness: 0.15,
        emissive: 0x08080a,
      }),
    );
    platform.add(new THREE.Mesh(geom, hullMaterial(0.05)));
    this.group.add(platform);
    this.group.add(this.target);

    const setups: {pos: THREE.Vector3; angle: number; intensity: number}[] = [
      {pos: new THREE.Vector3(0, 7.5, 4.2), angle: 0.3, intensity: 150},
      {pos: new THREE.Vector3(-4.6, 6.8, -1.6), angle: 0.26, intensity: 85},
      {pos: new THREE.Vector3(4.4, 6.4, -2.4), angle: 0.24, intensity: 65},
    ];
    setups.forEach((s, i) => {
      const light = new THREE.SpotLight(0xffffff, s.intensity, 30, s.angle, 0.65, 1.6);
      light.position.copy(s.pos);
      light.target = this.target;
      this.group.add(light);
      const height = s.pos.length();
      const radius = Math.tan(s.angle) * height;
      const geom = new THREE.ConeGeometry(radius, height, 28, 1, true);
      const mat = new THREE.ShaderMaterial({
        uniforms: {uIntensity: {value: 0.16}, uTime: {value: 0}, uShimmer: {value: 0}},
        vertexShader: CONE_VERTEX,
        fragmentShader: CONE_FRAGMENT,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
      });
      const cone = new THREE.Mesh(geom, mat);
      // cone apex at the lamp, base on the floor: orient apex→target
      cone.position.copy(s.pos).multiplyScalar(0.5);
      cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), s.pos.clone().normalize());
      this.group.add(cone);
      this.spots.push({light, cone, mat, base: s.pos.clone(), phase: i * 2.1});
    });

    const ambient = new THREE.AmbientLight(0xffffff, 0.16);
    this.group.add(ambient);

    // contact shadow grounds her on the empty floor
    this.shadowMat = new THREE.ShaderMaterial({
      uniforms: {uOpacity: {value: 0.5}},
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: SHADOW_FRAGMENT,
      transparent: true,
      depthWrite: false,
    });
    this.shadow = new THREE.Mesh(new THREE.CircleGeometry(0.6, 28), this.shadowMat);
    this.shadow.rotation.x = -Math.PI / 2;
    this.shadow.position.y = 0.012;
    this.group.add(this.shadow);
  }

  update(dt: number, time: number, state: DisplayState, focus: THREE.Vector3): void {
    this.target.position.copy(focus);
    this.shadow.position.set(focus.x, 0.012, focus.z);
    this.shadowMat.uniforms.uOpacity.value = 0.5 * (1 - 0.6 * state.idle);
    if (state.movement !== this.lastMovement) {
      this.lastMovement = state.movement;
      this.keyIndex = (this.keyIndex + 1) % KEY_PRESETS.length;
    }
    this.spots[0].base.lerp(KEY_PRESETS[this.keyIndex], 1 - Math.exp(-dt * 0.8));
    // bass pumps brightness and pools; highs (last register) shimmer the cones
    const pump = 0.35 * state.bass + 0.65 * state.kickPulse;
    const shimmer = 0.6 * state.roles[7] + 0.4 * state.glint;
    for (const s of this.spots) {
      const sway = 0.12 * Math.sin(time * 0.23 + s.phase);
      s.light.position.set(s.base.x + sway, s.base.y, s.base.z + sway * 0.6);
      s.cone.position.copy(s.light.position).multiplyScalar(0.5);
      s.cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), s.light.position.clone().normalize());
      s.cone.scale.setScalar(1 + 0.05 * state.kickPulse);
      const drive = 0.1 + 0.22 * pump + 0.1 * shimmer + 0.04 * state.rms;
      s.mat.uniforms.uIntensity.value = drive * (1 - 0.5 * state.idle);
      s.mat.uniforms.uTime.value = time;
      s.mat.uniforms.uShimmer.value = shimmer;
      s.light.intensity = (s.light.userData.base ??= s.light.intensity) * (0.5 + 1.1 * state.bass + 0.7 * state.kickPulse);
    }
    // downbeat lifts the back rim for silhouette drama
    this.spots[2].light.intensity *= 1 + 0.5 * state.downbeatPulse;
  }
}

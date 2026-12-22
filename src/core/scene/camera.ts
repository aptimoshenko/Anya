import * as THREE from 'three';
import type {DisplayState} from '../state';

interface Shot {
  r: number;
  h: number;
  look: number;
  fov: number;
  speed: number;
  roll: number;
}

/** Six setups: wide orbit, medium, close, low angle, crane, reverse. */
const SHOTS: Shot[] = [
  {r: 6.4, h: 1.5, look: 0.95, fov: 36, speed: 0.1, roll: 0},
  {r: 5.0, h: 1.5, look: 0.95, fov: 33, speed: 0.18, roll: 0},
  {r: 4.1, h: 1.9, look: 1.0, fov: 30, speed: 0.3, roll: 0.02},
  {r: 4.8, h: 0.6, look: 1.1, fov: 37, speed: 0.15, roll: -0.025},
  {r: 5.6, h: 4.6, look: 0.9, fov: 34, speed: -0.12, roll: 0.015},
  {r: 4.4, h: 1.8, look: 1.0, fov: 31, speed: -0.22, roll: -0.012},
];

/**
 * Camera director: slow orbits within a shot, cuts on musical structure
 * (novelty / movement changes), eased parameter transitions between shots.
 */
export class CameraDirector {
  readonly camera = new THREE.PerspectiveCamera(36, 16 / 9, 0.08, 90);
  private shotIndex = 0;
  private az = 0.6;
  private cur = {...SHOTS[0]};
  private shotClock = 0;
  private lastMovement = 1;
  private noveltyHold = 0;

  update(dt: number, state: DisplayState, focus: THREE.Vector3): void {
    this.shotClock += dt;
    this.noveltyHold = Math.max(0, this.noveltyHold - dt);
    const structureCut = state.movement !== this.lastMovement && this.noveltyHold <= 0;
    this.lastMovement = state.movement;
    const timeCut = this.shotClock > 14 + (this.shotIndex % 3) * 4;
    if ((structureCut || timeCut) && state.idle < 0.5) {
      this.shotIndex = (this.shotIndex + 1 + (Math.random() < 0.3 ? 1 : 0)) % SHOTS.length;
      this.shotClock = 0;
      this.noveltyHold = 3;
    }
    const target = SHOTS[this.shotIndex];
    const k = 1 - Math.exp(-dt * 1.4);
    this.cur.r += (target.r - this.cur.r) * k;
    this.cur.h += (target.h - this.cur.h) * k;
    this.cur.look += (target.look - this.cur.look) * k;
    this.cur.fov += (target.fov - this.cur.fov) * k;
    this.cur.speed += (target.speed - this.cur.speed) * k;
    this.cur.roll += (target.roll - this.cur.roll) * k;
    this.az += this.cur.speed * dt * (0.6 + 0.4 * (1 - state.idle));

    const breathe = 0.05 * Math.sin(state.elapsed * 0.4);
    this.camera.position.set(
      focus.x + Math.sin(this.az) * this.cur.r,
      this.cur.h + breathe,
      focus.z + Math.cos(this.az) * this.cur.r,
    );
    this.camera.lookAt(focus.x, this.cur.look, focus.z);
    this.camera.rotateZ(this.cur.roll);
    if (Math.abs(this.camera.fov - this.cur.fov) > 0.01) {
      this.camera.fov = this.cur.fov;
      this.camera.updateProjectionMatrix();
    }
  }

  resize(aspect: number): void {
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
  }
}

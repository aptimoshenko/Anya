import * as THREE from 'three';
import type {DisplayState} from '../state';
import {MotionLibrary} from '../choreo/library';
import {MotionPlayer} from '../choreo/player';
import {SpringSkeleton} from '../physics/skeleton';
import {FootLock} from '../physics/footik';
import {Secondary} from '../physics/secondary';
import {PlaceholderBody, type Body} from './body';
import {GltfBody, type BodyConfig} from './gltf-body';
import {Stage} from './stage';
import {CameraDirector} from './camera';
import {AsciiPost} from '../render/ascii';
import {createGlyphAtlas} from '../render/glyphs';

/**
 * The whole show: choreography → spring skeleton → foot lock → secondary
 * motion → contour body on an empty lit stage → monochrome ASCII post.
 */
export class StageApp {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  private readonly director = new CameraDirector();
  private readonly stage = new Stage();
  private readonly ascii: AsciiPost;
  private library: MotionLibrary | null = null;
  private player: MotionPlayer | null = null;
  private skeleton: SpringSkeleton | null = null;
  private footLock: FootLock | null = null;
  private secondary: Secondary | null = null;
  private body: Body | null = null;
  private readonly focus = new THREE.Vector3();
  private width = 1;
  private height = 1;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false,
      alpha: false,
      powerPreference: 'high-performance',
      stencil: false,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.renderer.setClearColor(0x000000, 1);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.scene.background = new THREE.Color(0x000000);
    this.scene.add(this.stage.group);
    this.ascii = new AsciiPost(this.renderer, createGlyphAtlas(this.renderer));
    if (new URLSearchParams(window.location.search).get('raw') === '1')
      this.ascii.rawMode = true;
    window.addEventListener('keydown', e => {
      if (e.key === 'Tab') {
        e.preventDefault();
        this.ascii.rawMode = !this.ascii.rawMode;
      }
    });
  }

  async init(): Promise<void> {
    try {
      this.library = await MotionLibrary.load('motions/');
    } catch {
      this.library = null; // idle-only mode until the motion library exists
    }
    if (this.library) {
      const rig = this.library.rig;
      this.skeleton = new SpringSkeleton(rig);
      this.footLock = new FootLock(this.skeleton);
      this.secondary = new Secondary(this.skeleton);
      this.body = await this.loadBody(rig);
      this.player = new MotionPlayer(this.library, rig);
      this.scene.add(this.body.group);
    }
  }

  /** ?model=url wins; otherwise optional public/model.json; else placeholder. */
  private async loadBody(rig: MotionLibrary['rig']): Promise<Body> {
    let config: BodyConfig | null = null;
    const fromQuery = new URLSearchParams(window.location.search).get('model');
    if (fromQuery)
      config = {url: fromQuery};
    else {
      try {
        const res = await fetch('model.json');
        if (res.ok)
          config = await res.json() as BodyConfig;
      } catch { /* no config: placeholder */ }
    }
    if (config?.url) {
      try {
        const body = await GltfBody.load(config, rig);
        if (body.hairAnchorNodes.length)
          this.secondary!.setHairAnchors(body.hairAnchorNodes);
        this.secondary!.dressEnabled = body.secondaryEnabled;
        return body;
      } catch (error) {
        console.warn('[anya] model failed, using placeholder:', (error as Error).message);
      }
    }
    return new PlaceholderBody(rig);
  }

  get genre(): string {
    return this.player?.genre ?? '—';
  }

  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.renderer.setSize(width, height, false);
    this.director.resize(width / Math.max(1, height));
    this.ascii.resize(
      Math.round(width * this.renderer.getPixelRatio()),
      Math.round(height * this.renderer.getPixelRatio()),
    );
  }

  frame(dt: number, state: DisplayState): void {
    if (this.player && this.skeleton && this.footLock && this.secondary && this.body) {
      this.player.update(dt, state);
      this.skeleton.update(dt, this.player.pose);
      this.footLock.update(dt);
      this.secondary.update(dt);
      this.body.update(this.skeleton, this.secondary);
      this.focus.copy(this.skeleton.rootPos);
      this.focus.y += 1.05;
    } else {
      this.focus.set(0, 1.05, 0);
    }
    this.stage.update(dt, state.elapsed, state, this.focus);
    this.director.update(dt, state, this.focus);
    this.ascii.render(this.scene, this.director.camera, 1 + 0.12 * state.beatPulse);
  }

  get size(): {width: number; height: number} {
    return {width: this.width, height: this.height};
  }
}

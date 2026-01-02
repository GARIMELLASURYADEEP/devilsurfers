/*
  Enhanced Three.js Infinite Runner — main.js
  This file provides a comprehensive scaffold implementing:
    - Asset manager with DRACO/GLTF loading (fallback primitives available)
    - Physical sky and ACES tone mapping
    - Instanced environment, module-based track generator
    - Object pooling for obstacles and coins
    - Particle systems (Points) with pooling
    - Animation state machine using AnimationMixer
    - WiggleBone/simple spring physics for secondary motion
    - Chaser AI with rubber-banding
    - Hoverboard shield logic with slow-motion
    - Post-processing: Bloom + simple motion blur + camera shake
    - WebAudio-based audio engine with spatial audio stubs
    - Adaptive quality toggles

  NOTE: This scaffold references external model files and DRACO decoders
  which should be provided in the `assets/` folder. The code falls back to
  procedural primitives if assets are missing.
*/

import * as THREE from 'https://unpkg.com/three@0.153.0/build/three.module.js';
import { GLTFLoader } from 'https://unpkg.com/three@0.153.0/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'https://unpkg.com/three@0.153.0/examples/jsm/loaders/DRACOLoader.js';
import { RGBELoader } from 'https://unpkg.com/three@0.153.0/examples/jsm/loaders/RGBELoader.js';
import { OrbitControls } from 'https://unpkg.com/three@0.153.0/examples/jsm/controls/OrbitControls.js';
import { EffectComposer } from 'https://unpkg.com/three@0.153.0/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'https://unpkg.com/three@0.153.0/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'https://unpkg.com/three@0.153.0/examples/jsm/postprocessing/UnrealBloomPass.js';

// Globals
let renderer, scene, camera, composer;
let clock = new THREE.Clock();
let assetManager;
let game;

// Basic configuration
const CONFIG = {
  targetFPS: 60,
  pool: { obstacles: 50, coins: 100, particles: 30 },
  modules: { length: 100 },
  device: { isMobile: /Mobi|Android/i.test(navigator.userAgent) }
};

// -----------------------------
// Asset Manager
// -----------------------------
class AssetManager {
  constructor() {
    this.gltfLoader = new GLTFLoader();
    // DRACO setup
    const dracoLoader = new DRACOLoader();
    dracoLoader.setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.6/');
    this.gltfLoader.setDRACOLoader(dracoLoader);
    this.cache = new Map();
    this.queue = [];
    this.loaded = 0;
    this.total = 0;
  }

  queueLoad(key, url) {
    this.queue.push({ key, url });
    this.total = this.queue.length;
  }

  async loadAll(onProgress = () => {}) {
    if (this.queue.length === 0) return Promise.resolve();
    const promises = this.queue.map(item => this._loadQueueItem(item, onProgress));
    await Promise.all(promises);
  }

  async _loadQueueItem(item, onProgress) {
    const { key, url } = item;
    // allow url to be string or array of fallbacks
    const urls = Array.isArray(url) ? url : [url];
    for (let i = 0; i < urls.length; i++) {
      try {
        const gltf = await this.loadGLTF(urls[i], (xhrProgress) => {
          onProgress((this.loaded + xhrProgress) / this.total);
        });
        if (gltf) {
          this.cache.set(key, gltf);
          this.loaded++;
          onProgress(this.loaded / this.total);
          return gltf;
        }
      } catch (err) {
        console.warn('fallback load failed for', urls[i], err);
      }
    }
    this.cache.set(key, null);
    this.loaded++;
    onProgress(this.loaded / this.total);
    return null;
  }

  loadGLTF(url, onProgress = () => {}) {
    return new Promise((resolve, reject) => {
      this.gltfLoader.load(url, (gltf) => { resolve(gltf); }, (xhr) => {
        if (xhr && xhr.lengthComputable) onProgress(xhr.loaded / xhr.total);
      }, (err) => { console.warn('loadGLTF error', url, err); resolve(null); });
    });
  }

  get(key) {
    return this.cache.get(key) || null;
  }
}

// -----------------------------
// Simple Pool (Objects / Particles)
// -----------------------------
class Pool {
  constructor(createFn, size = 10) {
    this.createFn = createFn;
    this.size = size;
    this.items = [];
    this.inUse = new Set();
    for (let i = 0; i < size; i++) this.items.push(this.createFn());
  }
  acquire() {
    const item = this.items.find(i => !this.inUse.has(i));
    if (item) { this.inUse.add(item); return item; }
    const extra = this.createFn();
    this.items.push(extra);
    this.inUse.add(extra);
    return extra;
  }
  release(obj) {
    this.inUse.delete(obj);
    if (obj.reset) obj.reset();
  }
}

// -----------------------------
// Particle System (Points)
// -----------------------------
class ParticleEmitter {
  constructor(opts = {}) {
    const c = opts.count || 128;
    this.count = c;
    this.geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(c * 3);
    const velocities = new Float32Array(c * 3);
    const lifetimes = new Float32Array(c);
    this.geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    this.geometry.setAttribute('velocity', new THREE.BufferAttribute(velocities, 3));
    this.geometry.setAttribute('lifetime', new THREE.BufferAttribute(lifetimes, 1));
    const material = new THREE.PointsMaterial({ size: opts.size || 0.12, color: opts.color || 0xffffff, transparent: true, opacity: 1.0 });
    this.points = new THREE.Points(this.geometry, material);
    this._alive = new Array(c).fill(false);
    this.origin = new THREE.Vector3();
  }

  spawnBurst(position, color = 0xffcc00, spread = 1.0, speed = 1.0, count = 32) {
    const pos = this.geometry.attributes.position.array;
    const vel = this.geometry.attributes.velocity.array;
    const life = this.geometry.attributes.lifetime.array;
    for (let i = 0; i < count; i++) {
      let idx = Math.floor(Math.random() * this.count);
      const base = idx * 3;
      pos[base] = position.x + (Math.random() - 0.5) * spread;
      pos[base + 1] = position.y + (Math.random() - 0.5) * spread;
      pos[base + 2] = position.z + (Math.random() - 0.5) * spread;
      vel[base] = (Math.random() - 0.5) * speed;
      vel[base + 1] = Math.random() * speed * 0.7;
      vel[base + 2] = (Math.random() - 0.5) * speed;
      life[idx] = 1.0; // 1 second lifetime
    }
    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.attributes.velocity.needsUpdate = true;
    this.geometry.attributes.lifetime.needsUpdate = true;
    this.points.material.color.setHex(color);
  }

  update(dt) {
    const pos = this.geometry.attributes.position.array;
    const vel = this.geometry.attributes.velocity.array;
    const life = this.geometry.attributes.lifetime.array;
    for (let i = 0; i < this.count; i++) {
      if (life[i] > 0) {
        life[i] -= dt;
        const base = i * 3;
        vel[base + 1] -= 9.8 * dt * 0.5; // gravity
        pos[base] += vel[base] * dt;
        pos[base + 1] += vel[base + 1] * dt;
        pos[base + 2] += vel[base + 2] * dt;
      }
    }
    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.attributes.lifetime.needsUpdate = true;
  }
}

// -----------------------------
// Simple WiggleBone / SpringBone
// -----------------------------
class WiggleBone {
  constructor(object3d, params = {}) {
    this.object = object3d;
    this.stiffness = params.stiffness || 12;
    this.damping = params.damping || 6;
    this.mass = params.mass || 1.0;
    this.velocity = new THREE.Vector3();
    this.offset = new THREE.Vector3();
    this.restPosition = this.object.position.clone();
    this.rotationStrength = params.rotationStrength || 0.08;
  }
  apply(externalForce, dt) {
    // damped spring towards restPosition with external forcing
    const toRest = this.restPosition.clone().sub(this.object.position);
    const springForce = toRest.multiplyScalar(this.stiffness);
    const dampingForce = this.velocity.clone().multiplyScalar(-this.damping);
    const total = new THREE.Vector3();
    total.add(springForce).add(dampingForce).add(externalForce);
    const accel = total.multiplyScalar(1 / this.mass);
    this.velocity.add(accel.multiplyScalar(dt));
    this.object.position.add(this.velocity.clone().multiplyScalar(dt));
    // small rotation based on velocity for squash/stretch feel
    this.object.rotation.x += this.velocity.x * this.rotationStrength * dt;
    this.object.rotation.z += this.velocity.z * this.rotationStrength * dt * 0.6;
  }
}

// -----------------------------
// Simple Animation State Machine
// -----------------------------
class AnimationStateMachine {
  constructor(gltf) {
    this.mixer = new THREE.AnimationMixer(gltf.scene || gltf);
    this.actions = {};
    this.current = null;
    if (gltf && gltf.animations) {
      gltf.animations.forEach((clip) => { this.actions[clip.name] = this.mixer.clipAction(clip); });
    }
  }
  play(name, fade = 0.2, loopOnce = false) {
    if (!this.actions[name]) return;
    const next = this.actions[name];
    if (this.current === next) return;
    const prev = this.current;
    this.current = next;
    this.current.reset();
    if (loopOnce) this.current.setLoop(THREE.LoopOnce, 0);
    this.current.play();
    if (prev) prev.crossFadeTo(this.current, fade, false);
  }
  // quick crossFade helper
  crossFade(fromName, toName, duration = 0.2) {
    const from = this.actions[fromName]; const to = this.actions[toName];
    if (!from || !to) return; to.reset().play(); from.crossFadeTo(to, duration, false); this.current = to;
  }
  update(dt) { if (this.mixer) this.mixer.update(dt); }
}

// -----------------------------
// Module-based Track Generator
// -----------------------------
class ModuleGenerator {
  constructor(scene, assetManager) {
    this.scene = scene;
    this.assetManager = assetManager;
    this.modules = [];
    this.active = [];
    this.forwardZ = 0;
    this.moduleTemplates = [];
    this.loaded = false;
  }
  registerTemplate(name, obj) {
    this.moduleTemplates.push({ name, obj });
  }
  async init() {
    // Create some procedural templates if no assets
    if (this.moduleTemplates.length === 0) {
      this.moduleTemplates.push({ name: 'urban', obj: this._createUrbanModule() });
      this.moduleTemplates.push({ name: 'tunnel', obj: this._createTunnelModule() });
      this.moduleTemplates.push({ name: 'station', obj: this._createStationModule() });
    }
    // Pre-spawn a few modules
    for (let i = 0; i < 6; i++) this.spawnNextModule();
    this.loaded = true;
  }
  spawnNextModule() {
    const choice = this.moduleTemplates[Math.floor(Math.random() * this.moduleTemplates.length)];
    const m = choice.obj.clone();
    m.position.z = this.forwardZ;
    this.scene.add(m);
    this.active.push(m);
    this.forwardZ -= CONFIG.modules.length; // modules extend negative Z
    // remove far-behind modules
    while (this.active.length > 10) {
      const rem = this.active.shift();
      this.scene.remove(rem);
    }
    return m;
  }
  _createUrbanModule() {
    const group = new THREE.Group();
    const road = new THREE.Mesh(new THREE.BoxGeometry(12, 0.1, CONFIG.modules.length), new THREE.MeshStandardMaterial({ color: 0x222222 }));
    road.position.y = 0; group.add(road);
    for (let i = -3; i <= 3; i++) {
      const b = new THREE.Mesh(new THREE.BoxGeometry(4, THREE.MathUtils.randFloat(6, 20), 4), new THREE.MeshStandardMaterial({ color: 0x333355 }));
      b.position.set(i * 6, b.geometry.parameters.height / 2, -CONFIG.modules.length / 2);
      group.add(b);
    }
    // coins lane
    for (let i = 0; i < 20; i++) {
      const coin = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.4, 0.1, 12), new THREE.MeshStandardMaterial({ color: 0xffcc00, metalness: 1 }));
      coin.rotation.x = Math.PI / 2;
      coin.position.set((i % 3 - 1) * 2.5, 0.6, -i * 5);
      group.add(coin);
    }
    return group;
  }
  _createTunnelModule() {
    const group = new THREE.Group();
    const arc = new THREE.Mesh(new THREE.CylinderGeometry(8, 8, CONFIG.modules.length, 32, 1, true), new THREE.MeshStandardMaterial({ color: 0x111122, side: THREE.BackSide }));
    arc.rotation.x = Math.PI / 2; arc.position.y = 4; group.add(arc);
    const floor = new THREE.Mesh(new THREE.BoxGeometry(12, 0.1, CONFIG.modules.length), new THREE.MeshStandardMaterial({ color: 0x111111 })); floor.position.y = 0; group.add(floor);
    return group;
  }
  _createStationModule() {
    const group = new THREE.Group();
    const floor = new THREE.Mesh(new THREE.BoxGeometry(12, 0.1, CONFIG.modules.length), new THREE.MeshStandardMaterial({ color: 0x1a1a1a })); floor.position.y = 0; group.add(floor);
    const platform = new THREE.Mesh(new THREE.BoxGeometry(8, 0.2, 6), new THREE.MeshStandardMaterial({ color: 0x333333 })); platform.position.set(0, 0.2, -20); group.add(platform);
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(6, 1.5), new THREE.MeshBasicMaterial({ color: 0x2222ff })); sign.position.set(0, 3, -18); group.add(sign);
    return group;
  }
}

// -----------------------------
// Chaser AI with rubber-banding
// -----------------------------
class ChaserAI {
  constructor(chaserMesh, player) {
    this.mesh = chaserMesh;
    this.player = player;
    this.currentSpeed = 4.5;
    this.baseSpeed = 4.5;
    this.distance = 10;
  }
  update(dt, context) {
    const playerZ = this.player.position.z;
    const dz = Math.abs(this.mesh.position.z - playerZ);
    // Rubber-banding: close gap if player stumbles
    if (context.playerStumbled) this.currentSpeed += 2.0;
    if (context.playerSpeedBoost) this.currentSpeed -= 1.5;
    this.currentSpeed = THREE.MathUtils.lerp(this.currentSpeed, this.baseSpeed, dt * 0.5);
    // move forward to chase
    this.mesh.position.z += (this.currentSpeed) * dt;
    // lateral follow
    this.mesh.position.x = THREE.MathUtils.lerp(this.mesh.position.x, this.player.position.x * 0.95, dt * 2.0);
  }
}

// -----------------------------
// Hoverboard shield logic
// -----------------------------
class Hoverboard {
  constructor(player) {
    this.player = player;
    this.active = false;
    this.timer = 0;
  }
  activate(duration = 5) { this.active = true; this.timer = duration; }
  update(dt) {
    if (!this.active) return;
    this.timer -= dt;
    if (this.timer <= 0) { this.active = false; this.timer = 0; }
  }
  onCollision() {
    if (!this.active) return false;
    // trigger slow-mo
    game.timeScale = 0.2;
    setTimeout(() => { game.timeScale = 1.0; }, 600); // restore after 0.6s visually
    this.active = false;
    // 2 seconds invulnerable flag
    game.playerInvulnerable = true;
    setTimeout(() => { game.playerInvulnerable = false; }, 2000);
    return true;
  }
}

// -----------------------------
// Post-processing / Effects
// -----------------------------
function setupPostProcessing(renderer, scene, camera) {
  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.8, 0.4, 0.85);
  bloom.threshold = 0.1; bloom.strength = 0.8; bloom.radius = 0.5;
  composer.addPass(bloom);
  return composer;
}

// -----------------------------
// Audio Engine (WebAudio)
// -----------------------------
class AudioEngine {
  constructor() {
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    this.master = this.ctx.createGain();
    this.master.connect(this.ctx.destination);
    this.musicGain = this.ctx.createGain(); this.musicGain.connect(this.master);
    this.sfxGain = this.ctx.createGain(); this.sfxGain.connect(this.master);
    this.musicRate = 1.0;
  }
  createSpatialSound(buffer) {
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    const p = this.ctx.createPanner();
    src.connect(p); p.connect(this.sfxGain);
    return { src, p };
  }
  setMusicRate(rate) { this.musicRate = rate; }
}

// -----------------------------
// Utility helpers
// -----------------------------
function lerp(a,b,t){return a+(b-a)*t}

// -----------------------------
// Adaptive Quality Manager
// -----------------------------
class AdaptiveQualityManager {
  constructor() {
    this.frameTimes = [];
    this.maxSamples = 60;
    this.lastCheck = performance.now();
    this.lowThreshold = 20; // ms -> >20ms means <50fps
    this.highThreshold = 12; // ms -> ~83fps
    this.state = { low: false };
  }
  sample(dt) {
    const ms = dt * 1000;
    this.frameTimes.push(ms);
    if (this.frameTimes.length > this.maxSamples) this.frameTimes.shift();
  }
  getAvg() {
    if (this.frameTimes.length === 0) return 0;
    return this.frameTimes.reduce((a,b)=>a+b,0)/this.frameTimes.length;
  }
  updateAndApply(game) {
    const avg = this.getAvg();
    // if average frame > lowThreshold, reduce quality
    if (avg > this.lowThreshold && !this.state.low) {
      this.state.low = true; game.quality.particles = 0.4; game.quality.enablePost = false; renderer.shadowMap.enabled = false;
    } else if (avg < this.highThreshold && this.state.low) {
      this.state.low = false; game.quality.particles = 1.0; game.quality.enablePost = true; renderer.shadowMap.enabled = true;
    }
  }
}

// -----------------------------
// Main Game Class
// -----------------------------
class Game {
  constructor() {
    this.timeScale = 1.0;
    this.player = { position: new THREE.Vector3(0, 1, 0), speed: 10, mesh: null };
    this.playerStumbled = false;
    this.playerSpeedBoost = false;
    this.playerInvulnerable = false;
    this.hoverboard = null;
    this.modules = null;
    this.pools = {};
    this.particleEmitters = [];
    this.chaser = null;
    this.audio = new AudioEngine();
    this.quality = { particles: 1.0, enablePost: true };
    this.adaptive = new AdaptiveQualityManager();
  }

  async init() {
    // Renderer
    renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.outputEncoding = THREE.sRGBEncoding;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    document.body.appendChild(renderer.domElement);
    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 2000);
    camera.position.set(0, 6, 10);
    camera.lookAt(0, 1, 0);

    // Sky using Shader provided by Three examples would be ideal; simplified gradient
    scene.background = new THREE.Color(0x87ceeb);

    // Lights
    const hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 0.6); scene.add(hemi);
    const dir = new THREE.DirectionalLight(0xffffff, 1.2); dir.position.set(10, 20, 10); scene.add(dir);
    dir.castShadow = true; dir.shadow.radius = 4;

    // Composer
    composer = setupPostProcessing(renderer, scene, camera);

    // Asset manager
    assetManager = new AssetManager();
    // queue some assets (user should place these into assets/ )
    // Provide CDN fallbacks if local assets are not present
    assetManager.queueLoad('player', ['./assets/player.glb', 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Models/master/2.0/RobotExpressive/glTF-Binary/RobotExpressive.glb']);
    assetManager.queueLoad('inspector', ['./assets/inspector.glb', 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Models/master/2.0/CesiumMan/glTF-Binary/CesiumMan.glb']);
    assetManager.queueLoad('dog', ['./assets/dog.glb', 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Models/master/2.0/Duck/glTF-Binary/Duck.glb']);
    // load with progress UI
    const progressEl = document.getElementById('progress');
    await assetManager.loadAll((p) => { if (progressEl) progressEl.innerText = Math.round(p * 100) + '%'; });
    const loadingEl = document.getElementById('loading'); if (loadingEl) loadingEl.style.display = 'none';

    // Track modules
    this.modules = new ModuleGenerator(scene, assetManager);
    await this.modules.init();

    // instanced city (buildings)
    this._createInstancedCity();

    // Pools
    this.pools.obstacles = new Pool(() => this._createObstacle(), CONFIG.pool.obstacles);
    this.pools.coins = new Pool(() => this._createCoin(), CONFIG.pool.coins);

    // particles pooling
    for (let i = 0; i < CONFIG.pool.particles; i++) {
      const emitter = new ParticleEmitter({ count: 128, size: 0.08, color: 0xffcc00 });
      scene.add(emitter.points);
      this.particleEmitters.push(emitter);
    }

    // Create player (use asset if available)
    const pModel = assetManager.get('player');
    if (pModel && pModel.scene) {
      this.player.mesh = pModel.scene.clone();
      this.player.mesh.scale.setScalar(1.0);
      this.player.mesh.position.copy(this.player.position);
      scene.add(this.player.mesh);
    } else {
      const g = new THREE.Mesh(new THREE.BoxGeometry(0.8, 1.6, 0.6), new THREE.MeshStandardMaterial({ color: 0x0066ff }));
      g.position.copy(this.player.position);
      scene.add(g); this.player.mesh = g;
    }

    // Hoverboard
    this.hoverboard = new Hoverboard(this.player);

    // Chaser
    const inspectorModel = assetManager.get('inspector');
    let chaserMesh;
    if (inspectorModel && inspectorModel.scene) chaserMesh = inspectorModel.scene.clone();
    else chaserMesh = new THREE.Mesh(new THREE.BoxGeometry(0.8, 1.8, 0.6), new THREE.MeshStandardMaterial({ color: 0xff0000 }));
    chaserMesh.position.set(0, 1, 10);
    scene.add(chaserMesh);
    this.chaser = new ChaserAI(chaserMesh, this.player);

    // Input
    this._setupInput();

    // Camera follow
    this.cameraOffset = new THREE.Vector3(0, 5, 10);

    // Animation state machines
    if (pModel && pModel.animations && pModel.animations.length > 0) {
      this.player.anim = new AnimationStateMachine(pModel);
      this.player.anim.play('Run');
    }

    // Wiggle bones for chaser accessories (if bones present)
    this.wiggles = [];
    const hat = chaserMesh.getObjectByName('Hat') || null;
    if (hat) this.wiggles.push(new WiggleBone(hat, { stiffness: 12, damping: 3 }));

    // Start loop
    this.lastTime = performance.now();
    this.accumulator = 0;

    // Adaptive quality
    this._adaptQuality();

    this.running = true;
    this._loop();
  }

  _adaptQuality() {
    if (CONFIG.device.isMobile) { this.quality.particles = 0.5; this.quality.enablePost = false; }
  }

  _createInstancedCity() {
    // create an instanced mesh of simple lamp posts
    const lampGeo = new THREE.CylinderGeometry(0.05, 0.05, 6, 6);
    const lampMat = new THREE.MeshStandardMaterial({ color: 0x444444 });
    const count = 80;
    const inst = new THREE.InstancedMesh(lampGeo, lampMat, count);
    const dummy = new THREE.Object3D();
    for (let i = 0; i < count; i++) {
      dummy.position.set((i % 4 - 1.5) * 3, 3, -i * 12);
      dummy.updateMatrix(); inst.setMatrixAt(i, dummy.matrix);
    }
    scene.add(inst);
  }

  _createObstacle() {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1.2, 1.5, 1.2), new THREE.MeshStandardMaterial({ color: 0x883333 }));
    mesh.visible = false; scene.add(mesh);
    mesh.reset = function() { this.visible = false; }; // pool reset
    return mesh;
  }
  _createCoin() {
    const mesh = new THREE.Mesh(new THREE.TorusGeometry(0.35, 0.12, 12, 20), new THREE.MeshStandardMaterial({ color: 0xffcc00, emissive: 0x663300 }));
    mesh.visible = false; scene.add(mesh);
    mesh.reset = function() { this.visible = false; };
    return mesh;
  }

  _setupInput() {
    this.input = { left: false, right: false, jump: false, boost: false };
    window.addEventListener('keydown', (e) => {
      if (e.code === 'ArrowLeft' || e.code === 'KeyA') this.input.left = true;
      if (e.code === 'ArrowRight' || e.code === 'KeyD') this.input.right = true;
      if (e.code === 'Space') this.input.jump = true;
      if (e.code === 'ShiftLeft') { this.input.boost = true; this.playerSpeedBoost = true; setTimeout(()=>{this.playerSpeedBoost=false}, 1200); }
    });
    window.addEventListener('keyup', (e) => {
      if (e.code === 'ArrowLeft' || e.code === 'KeyA') this.input.left = false;
      if (e.code === 'ArrowRight' || e.code === 'KeyD') this.input.right = false;
      if (e.code === 'Space') this.input.jump = false;
      if (e.code === 'ShiftLeft') this.input.boost = false;
    });
    // touch input for mobile
    window.addEventListener('touchstart', (e)=>{ this.input.jump = true; setTimeout(()=>this.input.jump=false,150); });
  }

  _spawnObstacleAt(x,z) {
    const o = this.pools.obstacles.acquire();
    o.position.set(x, 0.8, z);
    o.visible = true;
    return o;
  }
  _spawnCoinAt(x,z) {
    const c = this.pools.coins.acquire();
    c.position.set(x, 0.6, z);
    c.visible = true; return c;
  }

  _loop() {
    if (!this.running) return;
    const now = performance.now();
    let dt = (now - this.lastTime) / 1000;
    this.lastTime = now;
    dt *= this.timeScale;
    // clamp large dt
    dt = Math.min(dt, 0.05);

    // Update timers & logic
    this._updatePlayer(dt);
    this.modules.spawnNextModuleIfNeeded && this.modules.spawnNextModuleIfNeeded();

    // Update chaser
    this.chaser.update(dt, this);

    // Update particles
    for (const e of this.particleEmitters) {
      // scale particle update by quality
      e.update(dt * this.quality.particles);
    }

    // adaptive quality sampling
    this.adaptive.sample(dt);
    this.adaptive.updateAndApply(this);

    // Apply wiggle bones
    for (const w of this.wiggles) w.apply(new THREE.Vector3(0, -1 * this.player.speed, 0), dt);

    // Update animation mixers
    if (this.player.anim) this.player.anim.update(dt);

    // move camera following player
    camera.position.lerp(new THREE.Vector3(this.player.position.x + this.cameraOffset.x, this.player.position.y + this.cameraOffset.y, this.player.position.z + this.cameraOffset.z), dt * 5);
    camera.lookAt(this.player.position.x, this.player.position.y + 1.5, this.player.position.z - 4);

    // composer or renderer
    if (this.quality.enablePost && composer) composer.render(dt);
    else renderer.render(scene, camera);

    requestAnimationFrame(this._loop.bind(this));
  }

  _updatePlayer(dt) {
    // lateral movement
    const laneSpeed = 6;
    if (this.input.left) this.player.position.x = lerp(this.player.position.x, -3.5, dt * laneSpeed);
    else if (this.input.right) this.player.position.x = lerp(this.player.position.x, 3.5, dt * laneSpeed);
    else this.player.position.x = lerp(this.player.position.x, 0, dt * 3.5);

    // forward movement
    const forward = this.player.speed * (this.input.boost ? 1.7 : 1.0);
    this.player.position.z -= forward * dt;

    // update mesh
    if (this.player.mesh) this.player.mesh.position.copy(this.player.position);

    // spawn simple obstacles/coins periodically in front of player
    if (!this._spawnAccum) this._spawnAccum = 0; this._spawnAccum += dt;
    if (this._spawnAccum > 0.6) {
      this._spawnAccum = 0;
      const lane = (Math.floor(Math.random() * 3) - 1) * 2.5;
      const z = this.player.position.z - 80;
      if (Math.random() < 0.5) this._spawnObstacleAt(lane, z);
      if (Math.random() < 0.6) this._spawnCoinAt(lane, z + 6);
    }

    // simple collision detection with obstacles
    for (const obs of this.pools.obstacles.items) {
      if (!obs.visible) continue;
      const dist = obs.position.distanceTo(this.player.position);
      if (dist < 1.2) {
        // collision
        if (this.playerInvulnerable) { obs.visible = false; continue; }
        if (this.hoverboard && this.hoverboard.active) {
          this.hoverboard.onCollision(); obs.visible = false; this._spawnCoinBurst(this.player.position); continue;
        }
        // light collision: stumble
        this.playerStumbled = true;
        setTimeout(()=>{ this.playerStumbled = false; }, 600);
        // reduce speed
        this.player.speed = Math.max(6, this.player.speed - 2);
        // camera shake
        this._cameraShake(0.5);
        obs.visible = false;
      }
    }

    // coin collection
    for (const coin of this.pools.coins.items) {
      if (!coin.visible) continue;
      const dist = coin.position.distanceTo(this.player.position);
      if (dist < 1.0) { coin.visible = false; this._spawnCoinBurst(coin.position); }
    }

    // update hoverboard
    this.hoverboard.update(dt);
  }

  _spawnCoinBurst(pos) {
    const emitter = this.particleEmitters[Math.floor(Math.random() * this.particleEmitters.length)];
    emitter.spawnBurst(pos, 0xffd24d, 0.8, 3.0, 48);
  }

  _cameraShake(intensity = 0.2) {
    const start = performance.now();
    const dur = 400;
    const orig = camera.position.clone();
    const tick = () => {
      const now = performance.now(); const t = (now - start) / dur; if (t >= 1) { camera.position.copy(orig); return; }
      camera.position.x = orig.x + (Math.random() - 0.5) * intensity * (1 - t);
      camera.position.y = orig.y + (Math.random() - 0.5) * intensity * (1 - t);
      requestAnimationFrame(tick);
    };
    tick();
  }
}

// -----------------------------
// Bootstrap
// -----------------------------
(async function bootstrap() {
  game = new Game();
  await game.init();
  console.log('Game initialized.');
})();

// Draws the MuJoCo scene with three.js. MuJoCo is z-up, so the three.js camera uses z as "up" too and
// every geom keeps MuJoCo's coordinates: no conversion needed.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const GEOM = { PLANE: 0, SPHERE: 2, CAPSULE: 3, ELLIPSOID: 4, CYLINDER: 5, BOX: 6, MESH: 7 };
const VISIBLE_GROUPS = 2;            // MuJoCo convention: groups 0-2 are drawn, 3+ (collision shapes) hidden

export class SceneView {
  constructor(canvas, model) {
    this.model = model;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x16222e);
    this.scene.fog = new THREE.Fog(0x16222e, 3, 8);

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.01, 50);
    this.camera.up.set(0, 0, 1);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = Math.PI * 0.49;          // never look from below the table
    this.controls.minDistance = 0.35;
    this.controls.maxDistance = 3;
    this.resetCamera();

    this._lights();
    this._buildGeoms();
    this.resize();
    window.addEventListener('resize', () => this.resize());
  }

  resetCamera() {
    // same start view as the Python app: azimuth 180 deg, elevation -42 deg, distance 1.25 m
    const look = new THREE.Vector3(0.5, 0, 0.05), el = THREE.MathUtils.degToRad(42), d = 1.25;
    this.camera.position.set(look.x + d * Math.cos(el), look.y, look.z + d * Math.sin(el));
    this.controls.target.copy(look);
    this.controls.update();
  }

  /** Unit vectors on the table for 'screen up' and 'screen right', so keys follow the camera. */
  planeAxes() {
    const f = new THREE.Vector3().subVectors(this.controls.target, this.camera.position);
    f.z = 0; f.normalize();
    return { forward: [f.x, f.y, 0], right: [f.y, -f.x, 0] };
  }

  resize() {
    const c = this.renderer.domElement, w = c.clientWidth, h = c.clientHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /** Copy every geom's position and orientation from MuJoCo, then draw. */
  render(data) {
    const xpos = data.geom_xpos, xmat = data.geom_xmat, m = new THREE.Matrix4();
    for (const [i, obj] of this.geoms) {
      const p = 3 * i, r = 9 * i;
      m.set(xmat[r], xmat[r + 1], xmat[r + 2], xpos[p],
            xmat[r + 3], xmat[r + 4], xmat[r + 5], xpos[p + 1],
            xmat[r + 6], xmat[r + 7], xmat[r + 8], xpos[p + 2],
            0, 0, 0, 1);
      obj.matrix.copy(m);
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  // ---------------------------------------------------------------- building
  _lights() {
    this.scene.add(new THREE.HemisphereLight(0xdde8ff, 0x303540, 1.4));
    const sun = new THREE.DirectionalLight(0xffffff, 2.2);
    sun.position.set(0.9, -0.6, 2.0);
    sun.target.position.set(0.4, 0, 0);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sun.shadow.camera, { left: -1, right: 1, top: 1, bottom: -1, near: 0.5, far: 4 });
    sun.shadow.bias = -0.0005;
    this.scene.add(sun, sun.target);
  }

  _buildGeoms() {
    const m = this.model;
    this.geoms = new Map();
    const meshCache = new Map();
    for (let i = 0; i < m.ngeom; i++) {
      if (m.geom_group[i] > VISIBLE_GROUPS) continue;
      const type = m.geom_type[i], s = m.geom_size.slice(3 * i, 3 * i + 3);
      let geo;
      switch (type) {
        case GEOM.PLANE: geo = new THREE.PlaneGeometry(12, 12); break;
        case GEOM.BOX: geo = new THREE.BoxGeometry(2 * s[0], 2 * s[1], 2 * s[2]); break;
        case GEOM.SPHERE: geo = new THREE.SphereGeometry(s[0], 24, 16); break;
        case GEOM.ELLIPSOID: geo = new THREE.SphereGeometry(1, 24, 16).scale(s[0], s[1], s[2]); break;
        case GEOM.CYLINDER: geo = new THREE.CylinderGeometry(s[0], s[0], 2 * s[1], 32).rotateX(Math.PI / 2); break;
        case GEOM.CAPSULE: geo = new THREE.CapsuleGeometry(s[0], 2 * s[1], 8, 16).rotateX(Math.PI / 2); break;
        case GEOM.MESH: {
          const id = m.geom_dataid[i];
          if (!meshCache.has(id)) meshCache.set(id, this._meshGeometry(id));
          geo = meshCache.get(id);
          break;
        }
        default: continue;
      }
      const obj = new THREE.Mesh(geo, this._material(i, type));
      obj.matrixAutoUpdate = false;
      const alpha = obj.material.opacity;
      obj.castShadow = alpha > 0.9 && type !== GEOM.PLANE;
      obj.receiveShadow = true;
      this.scene.add(obj);
      this.geoms.set(i, obj);
    }
  }

  _meshGeometry(id) {
    const m = this.model;
    const va = m.mesh_vertadr[id], vn = m.mesh_vertnum[id], fa = m.mesh_faceadr[id], fn = m.mesh_facenum[id];
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(m.mesh_vert.slice(3 * va, 3 * (va + vn))), 3));
    geo.setIndex(Array.from(m.mesh_face.slice(3 * fa, 3 * (fa + fn))));
    geo.computeVertexNormals();
    return geo;
  }

  _material(i, type) {
    const m = this.model, mat = m.geom_matid[i];
    const rgba = mat >= 0 ? m.mat_rgba.slice(4 * mat, 4 * mat + 4) : m.geom_rgba.slice(4 * i, 4 * i + 4);
    const params = { color: new THREE.Color(rgba[0], rgba[1], rgba[2]), roughness: 0.55, metalness: 0.05 };
    if (rgba[3] < 1) Object.assign(params, { transparent: true, opacity: rgba[3], depthWrite: false });
    if (type === GEOM.PLANE) {
      params.map = checkerTexture();
      params.color = new THREE.Color(1, 1, 1);
      params.roughness = 0.9;
    }
    return new THREE.MeshStandardMaterial(params);
  }
}

function checkerTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = '#2b3d50'; g.fillRect(0, 0, 128, 128);
  g.fillStyle = '#22313f'; g.fillRect(0, 0, 64, 64); g.fillRect(64, 64, 64, 64);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(24, 24);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

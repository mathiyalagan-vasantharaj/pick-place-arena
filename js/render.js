// Draws the MuJoCo scene with three.js. MuJoCo is z-up, so the three.js camera uses z as "up" too and
// every geom keeps MuJoCo's coordinates: no conversion needed.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const GEOM = { PLANE: 0, SPHERE: 2, CAPSULE: 3, ELLIPSOID: 4, CYLINDER: 5, BOX: 6, MESH: 7 };
const VISIBLE_GROUPS = 2;            // MuJoCo convention: groups 0-2 are drawn, 3 (collision shapes) hidden
const MARKER_GROUP = 4;              // our helper markers (target sphere + shadow): drawn in the game only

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
    this.inset = { on: true, cam: new THREE.PerspectiveCamera(70, 4 / 3, 0.01, 10) };
    this._mjCameras();
    this._helpers();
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

  /** Jump the main view to one of the scene cameras ('cam_front', 'cam_top', 'cam_side'). */
  viewFrom(name) {
    const c = this.cams[name];
    if (!c) return;
    this.camera.position.set(...c.pos);
    // look along the camera's -z axis; put the orbit centre where that ray meets the table area (z = 0.05)
    const dir = new THREE.Vector3(-c.mat[2], -c.mat[5], -c.mat[8]);
    const k = (0.05 - c.pos[2]) / (dir.z || -1);
    this.controls.target.set(c.pos[0] + dir.x * k, c.pos[1] + dir.y * k, 0.05);
    if (name === 'cam_top') this.camera.position.x += 0.001;   // avoid looking exactly straight down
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

  // ---------------------------------------------------------------- game helpers (not part of the MuJoCo scene)
  _helpers() {
    // vertical line from the target sphere down to the table: makes the height easy to judge
    const g = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
    this.dropLine = new THREE.Line(g, new THREE.LineDashedMaterial({ color: 0xffa640, dashSize: 0.01, gapSize: 0.008,
      transparent: true, opacity: 0.8 }));
    this.dropLine.frustumCulled = false;
    this.scene.add(this.dropLine);
    this.shadowGeom = this.geoms.get(this.geomOfBody('target_shadow'));
    this.shadowColor = this.shadowGeom?.material.color.clone();
    this.labels = {};                                      // colour -> number sprite above its zone
  }

  /** Target marker: line to the table, and the shadow disc turns green when the gripper can grab a cube. */
  setTargetHelpers(target, ready) {
    const pos = this.dropLine.geometry.attributes.position;
    pos.setXYZ(0, target[0], target[1], target[2]); pos.setXYZ(1, target[0], target[1], 0.001);
    pos.needsUpdate = true;
    this.dropLine.computeLineDistances();
    if (this.shadowGeom) {
      this.shadowGeom.material.color.set(ready ? 0x3ddc84 : this.shadowColor);
      this.shadowGeom.material.opacity = ready ? 0.85 : 0.45;
    }
  }

  /** Numbers 1-2-3 floating above the zones (sequence task). items: [{ color, text, pos, state }] or []. */
  setZoneLabels(items) {
    const seen = new Set();
    for (const it of items) {
      seen.add(it.color);
      const key = `${it.text}|${it.state}`;
      let sp = this.labels[it.color];
      if (!sp || sp.userData.key !== key) {
        if (sp) { this.scene.remove(sp); sp.material.map.dispose(); sp.material.dispose(); }
        sp = labelSprite(it.text, it.color, it.state);
        sp.userData.key = key;
        this.labels[it.color] = sp;
        this.scene.add(sp);
      }
      const bob = it.state === 'next' ? 0.012 * Math.sin(performance.now() / 220) : 0;
      sp.position.set(it.pos[0], it.pos[1], (it.z ?? 0.11) + bob);
    }
    for (const [c, sp] of Object.entries(this.labels)) {
      if (!seen.has(c)) { this.scene.remove(sp); sp.material.map.dispose(); sp.material.dispose(); delete this.labels[c]; }
    }
  }

  /** Stacking game: a glowing outline cube where the next cube belongs. pos = centre or null (hidden). */
  setGhost(pos, color) {
    if (!this.ghost) {
      const box = new THREE.BoxGeometry(0.042, 0.042, 0.042);
      this.ghost = new THREE.Group();
      this.ghost.add(new THREE.Mesh(box, new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.18, depthWrite: false })));
      this.ghost.add(new THREE.LineSegments(new THREE.EdgesGeometry(box), new THREE.LineBasicMaterial({ transparent: true, opacity: 0.95 })));
      this.ghost.renderOrder = 5;
      this.scene.add(this.ghost);
    }
    this.ghost.visible = Boolean(pos);
    if (!pos) return;
    const col = new THREE.Color(LABEL_COLORS[color] ?? '#ffffff');
    const pulse = 0.5 + 0.5 * Math.sin(performance.now() / 260);
    this.ghost.children[0].material.color.copy(col); this.ghost.children[0].material.opacity = 0.1 + 0.15 * pulse;
    this.ghost.children[1].material.color.copy(col).lerp(new THREE.Color('#ffffff'), 0.35);
    this.ghost.position.set(...pos);
  }

  geomOfBody(name) {
    const m = this.model;
    for (let b = 0; b < m.nbody; b++) if (this.mjName(m.name_bodyadr[b]) === name) return m.body_geomadr[b];
    return -1;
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
    const r = this.renderer, size = r.getSize(new THREE.Vector2());
    r.setScissorTest(false);
    r.setViewport(0, 0, size.x, size.y);
    r.render(this.scene, this.camera);
    if (this.inset.on && this.cams.cam_wrist) this._renderInset(data, size);
  }

  /** Small picture-in-picture from the camera on the gripper: makes grasping much easier. */
  _renderInset(data, size) {
    const id = this.cams.cam_wrist.id, p = data.cam_xpos, x = data.cam_xmat, r = this.renderer;
    const cam = this.inset.cam;
    cam.matrixAutoUpdate = false;
    cam.matrix.set(x[9 * id], x[9 * id + 1], x[9 * id + 2], p[3 * id],
                   x[9 * id + 3], x[9 * id + 4], x[9 * id + 5], p[3 * id + 1],
                   x[9 * id + 6], x[9 * id + 7], x[9 * id + 8], p[3 * id + 2], 0, 0, 0, 1);
    cam.matrixWorldNeedsUpdate = true;
    cam.updateMatrixWorld(true);
    const w = Math.round(Math.min(320, size.x * 0.24)), h = Math.round(w * 0.75);
    const left = Math.round((size.x - w) / 2), bottom = 12;
    this.insetRect = { left, bottom, w, h };
    r.setScissorTest(true);
    r.setScissor(left, bottom, w, h);
    r.setViewport(left, bottom, w, h);
    // the floating numbers are for the main view only: up close they would fill the whole gripper camera
    const labels = Object.values(this.labels);
    labels.forEach((sp) => { sp.visible = false; });
    r.render(this.scene, cam);
    labels.forEach((sp) => { sp.visible = true; });
    r.setScissorTest(false);
    r.setViewport(0, 0, size.x, size.y);
  }

  _mjCameras() {
    const m = this.model;
    this.cams = {};
    for (let i = 0; i < m.ncam; i++) {
      const name = this.mjName(m.name_camadr[i]);
      this.cams[name] = { id: i, pos: Array.from(m.cam_pos.slice(3 * i, 3 * i + 3)), mat: Array.from(m.cam_mat0.slice(9 * i, 9 * i + 9)),
                          fovy: m.cam_fovy[i] };
    }
    if (this.cams.cam_wrist) this.inset.cam.fov = this.cams.cam_wrist.fovy;
  }

  mjName(adr) {
    const bytes = this.model.names; let end = adr;
    while (bytes[end] !== 0) end++;
    return new TextDecoder().decode(bytes.slice(adr, end));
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
      if (m.geom_group[i] > VISIBLE_GROUPS && m.geom_group[i] !== MARKER_GROUP) continue;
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

const LABEL_COLORS = { red: '#d63b2f', green: '#24a148', blue: '#2f6fe0' };
function labelSprite(text, color, state) {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  g.beginPath(); g.arc(64, 64, 52, 0, 2 * Math.PI);
  g.fillStyle = state === 'done' ? '#2e3b47' : LABEL_COLORS[color];
  g.fill();
  g.lineWidth = state === 'next' ? 10 : 5;
  g.strokeStyle = state === 'next' ? '#ffffff' : 'rgba(255,255,255,0.55)';
  g.stroke();
  g.fillStyle = '#fff'; g.font = 'bold 64px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(state === 'done' ? '✓' : text, 64, 68);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, depthTest: false, transparent: true }));
  sp.scale.set(0.055, 0.055, 1);
  sp.renderOrder = 10;
  return sp;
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

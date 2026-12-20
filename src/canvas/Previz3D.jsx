// Prévis 3D (Three.js) — Workbench-like blockout studio: neutral grey set, limbless striped pin
// stand-ins, label props, camera shot list (roll, shake, dolly zoom, pin keyframes, background keys)
// and a deterministic lossless PNG → H.264 MP4 export (ffmpeg on the local server, no Blender).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { Play, Pause, Plus, Trash2, Copy, RotateCcw, Download, Square, ChevronLeft, ChevronRight, Loader2, ClipboardCopy, Check, Film } from 'lucide-react';
import { Modal } from '../ui.jsx';
import { API } from '../api.js';
import { confirmDialog, toast } from '../store.js';
import {
  PIN_COLORS, PROP_COLORS, PREVIZ_RATIOS, PREVIZ_TEMPLATES, PREVIZ_EASES, PREVIZ_TONES, PREVIZ_BG,
  MAX_PINS, MAX_PROPS, MAX_BLOCKS, normalizeSpec, starterSpec, previzDuration, shotStartTime,
  cameraAtTime, pinPoseAt, backgroundAtTime, dollyZoomState, lensToFov, templateBlocks, previzShotList,
} from '../shared/previz.js';

const BG = PREVIZ_BG;
const GROUND = '#b4b4b0';
const clone = (o) => JSON.parse(JSON.stringify(o));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// Studio matcap approximating Blender Workbench STUDIO lighting: soft key from top-left, fill from
// the camera side, cool bottom bounce. Generated locally (no Blender on the VPS).
function studioMatcap() {
  const size = 256;
  const c = document.createElement('canvas'); c.width = c.height = size;
  const g = c.getContext('2d');
  const img = g.createImageData(size, size);
  const norm = (v) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); };
  const L1 = norm([-0.48, 0.78, 0.4]);
  const L2 = norm([0.55, 0.15, 0.82]);
  const L3 = norm([0.2, -0.55, 0.8]);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = ((x + 0.5) / size) * 2 - 1;
      const ny = 1 - ((y + 0.5) / size) * 2;
      const r2 = nx * nx + ny * ny;
      let b;
      if (r2 >= 1) b = 0.42;
      else {
        const nz = Math.sqrt(1 - r2);
        const d1 = Math.max(0, nx * L1[0] + ny * L1[1] + nz * L1[2]);
        const d2 = Math.max(0, nx * L2[0] + ny * L2[1] + nz * L2[2]);
        const d3 = Math.max(0, nx * L3[0] + ny * L3[1] + nz * L3[2]);
        b = Math.min(1, 0.46 + 0.42 * d1 + 0.22 * d2 + 0.08 * d3);
      }
      const v = Math.round(Math.max(0, Math.min(1, b)) * 255);
      const i = (y * size + x) * 4;
      img.data[i] = v; img.data[i + 1] = v; img.data[i + 2] = Math.round(v * 0.996); img.data[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearFilter; t.generateMipmaps = false;
  return t;
}

// Crisp striped texture for the pin head (nearest filtering, no mipmaps → no blur like Workbench material stripes).
function stripeHeadTexture(hex) {
  const c = document.createElement('canvas'); c.width = 32; c.height = 256;
  const g = c.getContext('2d');
  g.fillStyle = '#1c1c1c'; g.fillRect(0, 0, 32, 256);
  g.fillStyle = /^#[0-9a-f]{6}$/i.test(hex) ? hex : '#d94236';
  const bands = 16;
  for (let i = 0; i < bands; i += 2) g.fillRect(0, (i / bands) * 256, 32, 256 / bands);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.magFilter = THREE.NearestFilter; t.minFilter = THREE.NearestFilter; t.generateMipmaps = false;
  t.wrapS = THREE.RepeatWrapping; t.wrapT = THREE.RepeatWrapping;
  return t;
}

function buildWorld(spec) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(BG);
  const matcap = studioMatcap();
  const mat = (color, opts = {}) => new THREE.MeshMatcapMaterial({ color, matcap, ...opts });

  const idMaterials = [];
  const idObjects = [];
  let nextId = 1;
  const makeIdMat = (id) => {
    const m = new THREE.MeshBasicMaterial({ toneMapped: false, fog: false });
    m.color.setRGB((id & 255) / 255, ((id >> 8) & 255) / 255, 0, THREE.LinearSRGBColorSpace);
    idMaterials.push(m);
    return m;
  };
  const addIdMesh = (mesh, idMat) => { idObjects.push({ mesh, baseMat: mesh.material, idMat }); return mesh; };

  // Ground has no ID → no outline along the horizon.
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(1800, 1800), mat(GROUND));
  ground.rotation.x = -Math.PI / 2; ground.position.y = 0; scene.add(ground);

  const addBox = (x, y, z, w, h, d, tone, rot = 0) => {
    const geom = new THREE.BoxGeometry(w, h, d);
    const mesh = new THREE.Mesh(geom, mat(PREVIZ_TONES[tone] || PREVIZ_TONES.light));
    mesh.position.set(x, y + h / 2, z); mesh.rotation.y = (rot || 0) * Math.PI / 180;
    addIdMesh(mesh, makeIdMat(nextId++));
    scene.add(mesh);
  };

  for (const b of templateBlocks(spec.template)) addBox(b.x, b.y, b.z, b.w, b.h, b.d, b.tone, b.rot);
  for (const b of spec.blocks) addBox(b.x, b.y, b.z, b.w, b.h, b.d, b.tone, b.rot);

  // Label blocks and product pills: one flat label colour, real size, no detail.
  for (const p of spec.props) {
    let mesh;
    if (p.shape === 'pill') {
      const r = Math.min(p.w, p.d) / 2;
      const h = Math.max(p.h, r * 2 + 0.01);
      mesh = new THREE.Mesh(new THREE.CapsuleGeometry(r, Math.max(0.01, h - r * 2), 6, 16), mat(p.color));
    } else {
      mesh = new THREE.Mesh(new THREE.BoxGeometry(p.w, p.h, p.d), mat(p.color));
    }
    mesh.position.set(p.x, p.y + p.h / 2, p.z);
    mesh.rotation.y = (p.rot || 0) * Math.PI / 180;
    addIdMesh(mesh, makeIdMat(nextId++));
    scene.add(mesh);
  }

  // Limbless striped stand-in pins: ringed body (crisp material bands), small striped head, white dot at
  // eye height, front +Z. All parts of one pin share the same outline ID.
  const pins = [];
  const BANDS = 16;
  for (const pin of spec.pins) {
    const group = new THREE.Group();
    group.rotation.order = 'YXZ';
    const pinIdMat = makeIdMat(nextId++);
    const colorMat = mat(pin.color);
    const darkMat = mat('#1c1c1c');
    const headR = 0.145;
    const bodyH = Math.max(0.2, pin.height - headR * 2);
    const ringH = bodyH / BANDS;
    for (let k = 0; k < BANDS; k++) {
      const body = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, ringH, 20, 1, false), k % 2 === 0 ? colorMat : darkMat);
      body.position.y = (k + 0.5) * ringH;
      addIdMesh(body, pinIdMat);
      group.add(body);
    }
    const headTex = stripeHeadTexture(pin.color);
    const head = new THREE.Mesh(new THREE.SphereGeometry(headR, 20, 14), mat('#ffffff', { map: headTex }));
    head.position.y = bodyH + headR; addIdMesh(head, pinIdMat); group.add(head);
    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.048, 14, 10), new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }));
    eye.position.set(0, bodyH + headR * 0.95, headR * 0.93); addIdMesh(eye, pinIdMat); group.add(eye);
    group.position.set(pin.x, 0, pin.z);
    group.rotation.y = (pin.yaw * Math.PI) / 180;
    scene.add(group);
    pins.push({ pin, group });
  }

  const camera = new THREE.PerspectiveCamera(35, 16 / 9, 0.05, 2500);
  const dispose = () => {
    const seen = new Set();
    const sweepMat = (m) => {
      if (!m || seen.has(m)) return;
      seen.add(m);
      for (const k of ['map', 'matcap', 'alphaMap']) if (m[k] && !seen.has(m[k])) { seen.add(m[k]); m[k].dispose(); }
      m.dispose();
    };
    scene.traverse((o) => {
      if (o.geometry && !seen.has(o.geometry)) { seen.add(o.geometry); o.geometry.dispose(); }
      sweepMat(o.material);
    });
    for (const m of idMaterials) sweepMat(m);
    scene.clear();
  };
  return { scene, camera, pins, idObjects, idMaterials, ground, dispose };
}

// Post-process: 1 px object outline from an ID + depth pass, linear→sRGB Workbench Standard output.
// (Color and ID passes render into linear targets; the canvas receives the encoded result.)
const POST_VERT = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
const POST_FRAG = `
precision highp float;
uniform sampler2D tColor;
uniform sampler2D tId;
uniform sampler2D tDepth;
uniform vec2 resolution;
uniform vec3 outlineColor;
varying vec2 vUv;
bool sameId(vec4 a, vec4 b) { return all(lessThan(abs(a.rgb - b.rgb), vec3(0.002))); }
float edgePair(vec4 idc, float dc, vec4 idn, float dn) {
  if (sameId(idc, idn)) return 0.0;
  if (dc < dn - 1e-6) return 1.0;
  if (abs(dc - dn) <= 1e-6 && idc.r > idn.r + 0.002) return 1.0;
  return 0.0;
}
vec3 linearToSrgb(vec3 c) {
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), c));
}
void main() {
  vec2 px = 1.0 / resolution;
  vec4 col = texture2D(tColor, vUv);
  vec4 idc = texture2D(tId, vUv);
  float dc = texture2D(tDepth, vUv).r;
  vec4 idr = texture2D(tId, vUv + vec2(px.x, 0.0)); float dr = texture2D(tDepth, vUv + vec2(px.x, 0.0)).r;
  vec4 idl = texture2D(tId, vUv - vec2(px.x, 0.0)); float dl = texture2D(tDepth, vUv - vec2(px.x, 0.0)).r;
  vec4 idu = texture2D(tId, vUv + vec2(0.0, px.y)); float du = texture2D(tDepth, vUv + vec2(0.0, px.y)).r;
  vec4 idd = texture2D(tId, vUv - vec2(0.0, px.y)); float dd = texture2D(tDepth, vUv - vec2(0.0, px.y)).r;
  float e = max(max(edgePair(idc, dc, idr, dr), edgePair(idc, dc, idl, dl)), max(edgePair(idc, dc, idu, du), edgePair(idc, dc, idd, dd)));
  vec3 c = mix(col.rgb, outlineColor, e * 0.88);
  gl_FragColor = vec4(linearToSrgb(c), 1.0);
}`;

function createPostPipeline(width, height) {
  const colorRT = new THREE.WebGLRenderTarget(width, height, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: true, stencilBuffer: false });
  const depthTexture = new THREE.DepthTexture(width, height, THREE.UnsignedIntType);
  depthTexture.minFilter = THREE.NearestFilter; depthTexture.magFilter = THREE.NearestFilter;
  colorRT.depthTexture = depthTexture;
  const idRT = new THREE.WebGLRenderTarget(width, height, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: true, stencilBuffer: false });
  const material = new THREE.ShaderMaterial({
    uniforms: {
      tColor: { value: colorRT.texture }, tId: { value: idRT.texture }, tDepth: { value: depthTexture },
      resolution: { value: new THREE.Vector2(width, height) }, outlineColor: { value: new THREE.Color('#262624') },
    },
    vertexShader: POST_VERT, fragmentShader: POST_FRAG, depthTest: false, depthWrite: false, toneMapped: false,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  const scene = new THREE.Scene(); scene.add(quad);
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  return {
    colorRT, idRT, material, scene, camera, width, height,
    dispose() { colorRT.dispose(); depthTexture.dispose(); idRT.dispose(); material.dispose(); quad.geometry.dispose(); },
  };
}

// Controlled text/number inputs that keep what the user is typing while the spec is normalised.
function TextInput({ value, onChange, ...rest }) {
  const [txt, setTxt] = useState(String(value ?? ''));
  const focused = useRef(false);
  useEffect(() => { if (!focused.current) setTxt(String(value ?? '')); }, [value]);
  return (
    <input {...rest} className={`pv-input ${rest.className || ''}`} value={txt}
      onFocus={(e) => { focused.current = true; rest.onFocus?.(e); }}
      onBlur={(e) => { focused.current = false; setTxt(String(value ?? '')); rest.onBlur?.(e); }}
      onChange={(e) => { setTxt(e.target.value); onChange(e.target.value); }} />
  );
}

function NumInput({ label, value, onChange, step = 0.1, min, max, title }) {
  const [txt, setTxt] = useState(String(value ?? ''));
  const focused = useRef(false);
  useEffect(() => { if (!focused.current) setTxt(String(value ?? '')); }, [value]);
  const parse = (s) => {
    const v = Number(String(s).replace(',', '.'));
    if (String(s).trim() === '' || !Number.isFinite(v)) return null;
    if (min !== undefined && v < min) return null;
    if (max !== undefined && v > max) return null;
    return v;
  };
  return (
    <label className="pv-field" title={title || label}>
      <span>{label}</span>
      <input className="pv-input pv-num" type="text" inputMode="decimal" value={txt}
        onFocus={() => { focused.current = true; }}
        onBlur={() => { focused.current = false; const v = parse(txt); if (v === null) setTxt(String(value ?? '')); else setTxt(String(Number(v.toFixed(3)))); }}
        onChange={(e) => { const raw = e.target.value; setTxt(raw); const v = parse(raw); if (v !== null) onChange(v); }} />
    </label>
  );
}

const ColorSelect = ({ value, onChange, palette }) => {
  const options = palette.map((c) => ({ hex: c.hex, label: c.label }));
  if (!options.some((o) => o.hex === value)) options.push({ hex: value, label: 'Personnalisé' });
  return (
    <span className="pv-color-wrap" title="Couleur du pin">
      <span className="pv-swatch" style={{ background: value }} />
      <select className="pv-select pv-color-sel" value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => <option key={o.hex} value={o.hex}>{o.label}</option>)}
      </select>
    </span>
  );
};

export default function Previz3D({ initialSpec, canvasId, onClose, onDone }) {
  const [spec, setSpec] = useState(() => normalizeSpec(initialSpec || starterSpec()));
  const [tab, setTab] = useState('scenes');
  const [shotIdx, setShotIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [glError, setGlError] = useState(null);
  const [exporting, setExporting] = useState(false);
  const [exportPhase, setExportPhase] = useState('frames');
  const [progress, setProgress] = useState(0);
  const [jsonDraft, setJsonDraft] = useState('');
  const [jsonErr, setJsonErr] = useState('');
  const [copied, setCopied] = useState(false);

  const canvasRef = useRef(null);
  const rendererRef = useRef(null);
  const worldRef = useRef(null);
  const postRef = useRef(null);
  const specRef = useRef(spec); specRef.current = spec;
  const timeRef = useRef(0);
  const cancelRef = useRef(false);

  const duration = previzDuration(spec);
  const [width, height] = [PREVIZ_RATIOS[spec.ratio].width, PREVIZ_RATIOS[spec.ratio].height];
  const totalFrames = Math.max(1, Math.round(duration * spec.fps));
  const camNow = cameraAtTime(spec, time);
  const activeShot = camNow.shot || spec.shots[0];
  const safeShotIdx = clamp(shotIdx, 0, spec.shots.length - 1);
  const shot = spec.shots[safeShotIdx];

  const renderAt = useCallback((t) => {
    const r = rendererRef.current; const w = worldRef.current; const sp = specRef.current;
    if (!r || !w) return;
    const dim = PREVIZ_RATIOS[sp.ratio] || PREVIZ_RATIOS['16:9'];
    if (r.domElement.width !== dim.width || r.domElement.height !== dim.height) r.setSize(dim.width, dim.height, false);
    if (!postRef.current || postRef.current.width !== dim.width || postRef.current.height !== dim.height) {
      postRef.current?.dispose?.();
      postRef.current = createPostPipeline(dim.width, dim.height);
    }
    const aspect = dim.width / dim.height;
    const cam = cameraAtTime(sp, t);
    w.camera.aspect = aspect;
    w.camera.fov = (lensToFov(cam.lens, aspect) * 180) / Math.PI; // Three.js fov is in degrees
    w.camera.position.set(cam.pos[0], cam.pos[1], cam.pos[2]);
    w.camera.up.set(0, 1, 0);
    w.camera.updateProjectionMatrix();
    w.camera.lookAt(cam.target[0], cam.target[1], cam.target[2]);
    if (cam.roll) w.camera.rotateZ(THREE.MathUtils.degToRad(cam.roll));
    const dur = previzDuration(sp);
    for (const item of w.pins) {
      const pose = pinPoseAt(item.pin, t, dur);
      item.group.position.set(pose.x, pose.y || 0, pose.z);
      item.group.rotation.set(THREE.MathUtils.degToRad(pose.tilt || 0), THREE.MathUtils.degToRad(pose.yaw), 0);
      item.group.scale.set(1, pose.crouch || 1, 1);
      // An over-the-shoulder/POV camera inside its own pin hides that pin.
      const inside = Math.hypot(cam.pos[0] - pose.x, cam.pos[2] - pose.z) < 0.3
        && cam.pos[1] > 0 && cam.pos[1] < item.pin.height * (pose.crouch || 1) + 0.15;
      item.group.visible = !inside;
    }
    const bg = backgroundAtTime(sp, t) || BG;
    const post = postRef.current;
    // 1) ID + depth pass (ground and background have ID 0 → no outline on the horizon).
    const prevBg = w.scene.background;
    w.scene.background = null;
    w.ground.visible = false;
    for (const o of w.idObjects) o.mesh.material = o.idMat;
    r.setRenderTarget(post.idRT);
    r.setClearColor(0x000000, 1);
    r.clear(true, true, true);
    r.render(w.scene, w.camera);
    for (const o of w.idObjects) o.mesh.material = o.baseMat;
    w.ground.visible = true;
    w.scene.background = prevBg;
    // 2) Linear color pass.
    w.scene.background.set(bg);
    r.setRenderTarget(post.colorRT);
    r.setClearColor(bg, 1);
    r.clear(true, true, true);
    r.render(w.scene, w.camera);
    // 3) Outline + Standard sRGB pass to the canvas.
    r.setRenderTarget(null);
    r.render(post.scene, post.camera);
  }, []);

  // Renderer (mount once). Antialiasing is intentionally off, like Workbench render_aa='OFF'.
  useEffect(() => {
    const canvas = canvasRef.current; if (!canvas) return undefined;
    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.NoToneMapping;
      renderer.setPixelRatio(1);
      renderer.setClearColor(BG, 1);
    } catch {
      setGlError('WebGL n’est pas disponible dans ce navigateur : le prévis 3D ne peut pas s’afficher.');
      return undefined;
    }
    rendererRef.current = renderer;
    const lost = (e) => { e.preventDefault(); setGlError('Contexte WebGL perdu : ferme et rouvre le prévis 3D.'); };
    canvas.addEventListener('webglcontextlost', lost);
    return () => {
      canvas.removeEventListener('webglcontextlost', lost);
      postRef.current?.dispose?.(); postRef.current = null;
      rendererRef.current = null;
      try { renderer.dispose(); } catch { /* already gone */ }
    };
  }, []);

  // Scene rebuild on spec change.
  useEffect(() => {
    const w = buildWorld(spec);
    worldRef.current = w;
    const d = previzDuration(spec);
    if (timeRef.current > d) { timeRef.current = d; setTime(d); }
    renderAt(timeRef.current);
    return () => { if (worldRef.current === w) worldRef.current = null; w.dispose(); };
  }, [spec, renderAt]);

  // Clamp shot selection when shots are removed/replaced.
  useEffect(() => {
    if (shotIdx > spec.shots.length - 1) setShotIdx(Math.max(0, spec.shots.length - 1));
  }, [spec.shots.length, shotIdx]);

  // Playback loop.
  useEffect(() => {
    if (!playing) return undefined;
    let raf; let last = performance.now(); let lastUi = 0;
    const tick = (now) => {
      const dt = Math.min(0.5, Math.max(0, (now - last) / 1000)); last = now; // real-time even on slow GPUs
      const d = previzDuration(specRef.current);
      let t = timeRef.current + dt;
      if (t >= d) { t = d; timeRef.current = t; renderAt(t); setTime(t); setPlaying(false); return; }
      timeRef.current = t; renderAt(t);
      if (now - lastUi > 60) { lastUi = now; setTime(t); }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, renderAt]);

  const updateSpec = (updater) => setSpec((prev) => normalizeSpec(typeof updater === 'function' ? updater(clone(prev)) : updater));

  const seek = (t, { keepPlaying = false } = {}) => {
    const v = clamp(Number(t) || 0, 0, previzDuration(specRef.current));
    if (!keepPlaying) setPlaying(false);
    timeRef.current = v; setTime(v); renderAt(v);
  };
  const togglePlay = () => {
    if (playing) { setPlaying(false); return; }
    if (timeRef.current >= previzDuration(specRef.current) - 0.001) { timeRef.current = 0; setTime(0); renderAt(0); }
    setPlaying(true);
  };
  const jumpShot = (i) => {
    const idx = clamp(i, 0, spec.shots.length - 1);
    setShotIdx(idx);
    seek(shotStartTime(spec, idx));
  };
  const stepShot = (dir) => jumpShot(safeShotIdx + dir);

  // ----- shot editing
  const updateShot = (patch) => updateSpec((s) => {
    const i = clamp(safeShotIdx, 0, s.shots.length - 1);
    s.shots[i] = { ...s.shots[i], ...patch };
    return s;
  });
  const updateCam = (which, patch) => updateShot({ [which]: { ...shot[which], ...patch } });
  const updateVec = (which, field, axis, value) => {
    const arr = [...shot[which][field]]; arr[axis] = value;
    updateShot({ [which]: { ...shot[which], [field]: arr } });
  };
  const addShot = () => {
    if (spec.shots.length >= 40) return;
    let newIdx = 0;
    updateSpec((s) => {
      const last = s.shots[s.shots.length - 1];
      const st = last ? last.to : ({ pos: [0, 1.7, 8], target: [0, 1.1, 0], lens: 35 });
      s.shots.push({ name: `Plan ${s.shots.length + 1}`, duration: 2.5, from: { ...clone(st), pos: [...st.pos], target: [...st.target] }, to: clone(st), ease: 'smooth' });
      newIdx = s.shots.length - 1;
      return s;
    });
    setTimeout(() => { setShotIdx(newIdx); seek(shotStartTime(specRef.current, newIdx)); }, 0);
  };
  const duplicateShot = () => {
    let newIdx = safeShotIdx;
    updateSpec((s) => {
      const src = clone(s.shots[safeShotIdx]);
      src.name = `${src.name} (copie)`.slice(0, 60);
      s.shots.splice(safeShotIdx + 1, 0, src);
      newIdx = safeShotIdx + 1;
      return s;
    });
    setTimeout(() => { setShotIdx(newIdx); seek(shotStartTime(specRef.current, newIdx)); }, 0);
  };
  const deleteShot = () => {
    if (spec.shots.length <= 1) return;
    updateSpec((s) => { s.shots.splice(safeShotIdx, 1); return s; });
    const next = clamp(safeShotIdx, 0, spec.shots.length - 2);
    setShotIdx(next);
    setTimeout(() => seek(shotStartTime(specRef.current, next)), 0);
  };
  const applyPreset = (kind) => {
    const from = clone(shot.from);
    const pos = from.pos, tgt = from.target;
    const dx = tgt[0] - pos[0], dz = tgt[2] - pos[2];
    const hlen = Math.hypot(dx, dz);
    const ux = hlen > 0.01 ? dx / hlen : 0, uz = hlen > 0.01 ? dz / hlen : -1;
    const rx = -uz, rz = ux;
    const r2 = (v) => Math.round(v * 100) / 100;
    let to;
    switch (kind) {
      case 'static': to = clone(from); break;
      case 'dollyIn': { const d = Math.min(Math.max(hlen * 0.45, 0.8), 4.5); to = { ...clone(from), pos: [r2(pos[0] + ux * d), pos[1], r2(pos[2] + uz * d)] }; break; }
      case 'dollyOut': to = { ...clone(from), pos: [r2(pos[0] - ux * 2.5), pos[1], r2(pos[2] - uz * 2.5)] }; break;
      case 'orbitPlus': case 'orbitMinus': {
        const ang = (kind === 'orbitPlus' ? 60 : -60) * Math.PI / 180;
        const ox = pos[0] - tgt[0], oz = pos[2] - tgt[2];
        const nx = ox * Math.cos(ang) - oz * Math.sin(ang);
        const nz = ox * Math.sin(ang) + oz * Math.cos(ang);
        to = { ...clone(from), pos: [r2(tgt[0] + nx), pos[1], r2(tgt[2] + nz)] };
        break;
      }
      case 'crane': to = { ...clone(from), pos: [pos[0], r2(Math.min(40, pos[1] + 2)), pos[2]] }; break;
      case 'zoom': to = { ...clone(from), lens: r2(Math.min(200, Math.max(from.lens * 1.6, from.lens + 10))) }; break;
      case 'pan': to = { ...clone(from), target: [r2(tgt[0] + rx * 2.5), tgt[1], r2(tgt[2] + rz * 2.5)] }; break;
      case 'truck': to = { ...clone(from), pos: [r2(pos[0] + rx * 3), pos[1], r2(pos[2] + rz * 3)] }; break;
      case 'dollyZoom': {
        // Keep the subject size constant: lens and camera-to-target distance change by the same ratio.
        const lensTo = from.lens >= 70 ? Math.max(18, from.lens / 2) : Math.min(200, from.lens * 1.8);
        to = dollyZoomState(from, lensTo);
        break;
      }
      default: to = clone(shot.to);
    }
    updateShot({ to });
  };

  // ----- pins / props / blocks
  const addPin = () => {
    if (spec.pins.length >= MAX_PINS) { toast(`Maximum ${MAX_PINS} pins.`, 'info'); return; }
    updateSpec((s) => {
      const n = s.pins.length;
      s.pins.push({ name: `Figurant ${n + 1}`, color: PIN_COLORS[n % PIN_COLORS.length].hex, height: 1.75, x: (n % 2 ? -1 : 1) * (1.2 + n * 0.35), z: 1.4 + Math.floor(n / 2), yaw: 0 });
      return s;
    });
  };
  const updatePin = (i, patch) => updateSpec((s) => { s.pins[i] = { ...s.pins[i], ...patch }; return s; });
  const removePin = (i) => updateSpec((s) => { s.pins.splice(i, 1); return s; });
  const togglePinMove = (i, on) => updateSpec((s) => {
    const p = s.pins[i];
    if (on) p.to = { x: Math.round((p.x + 2) * 100) / 100, z: p.z, yaw: p.yaw };
    else delete p.to;
    return s;
  });
  const updatePinTo = (i, patch) => updateSpec((s) => { const p = s.pins[i]; if (p.to) p.to = { ...p.to, ...patch }; return s; });
  const pinBaseKey = (p, t = 0) => ({ t, x: p.x, z: p.z, yaw: p.yaw, y: 0, crouch: 1, tilt: 0 });
  const addPinKey = (i) => updateSpec((s) => {
    const p = s.pins[i]; const dur = previzDuration(s);
    if (!Array.isArray(p.keys) || !p.keys.length) {
      if (p.to) {
        p.keys = [{ ...pinBaseKey(p, 0) }, { ...pinBaseKey(p, dur), x: p.to.x, z: p.to.z, yaw: p.to.yaw }];
        delete p.to;
      } else {
        const cur = Math.round(clamp(timeRef.current, 0, dur) * 100) / 100;
        const secondT = cur > 0.05 ? cur : Math.min(dur, 2);
        p.keys = [pinBaseKey(p, 0), pinBaseKey(p, secondT)];
      }
    } else {
      const last = p.keys[p.keys.length - 1];
      const cur = Math.round(clamp(timeRef.current, 0, dur) * 100) / 100;
      const t = cur > last.t + 0.05 ? cur : Math.min(dur, last.t + 1);
      p.keys.push({ ...last, t });
    }
    return s;
  });
  const updatePinKey = (i, j, patch) => updateSpec((s) => { const p = s.pins[i]; if (p.keys?.[j]) p.keys[j] = { ...p.keys[j], ...patch }; return s; });
  const removePinKey = (i, j) => updateSpec((s) => {
    const p = s.pins[i]; if (!p.keys) return s;
    p.keys.splice(j, 1); if (!p.keys.length) delete p.keys;
    return s;
  });
  const clearPinKeys = (i) => updateSpec((s) => { delete s.pins[i].keys; return s; });

  const addProp = () => {
    if (spec.props.length >= MAX_PROPS) { toast(`Maximum ${MAX_PROPS} objets.`, 'info'); return; }
    updateSpec((s) => {
      const n = s.props.length;
      s.props.push({ name: `Objet ${n + 1}`, color: PROP_COLORS[n % PROP_COLORS.length], shape: 'box', x: Math.round((-1.8 + (n % 4) * 1.1) * 10) / 10, y: 0, z: 2 + Math.floor(n / 4) * 0.8, w: 0.6, h: 0.55, d: 0.6, rot: 0 });
      return s;
    });
  };
  const updateProp = (i, patch) => updateSpec((s) => { s.props[i] = { ...s.props[i], ...patch }; return s; });
  const removeProp = (i) => updateSpec((s) => { s.props.splice(i, 1); return s; });

  const addBlock = () => {
    if (spec.blocks.length >= MAX_BLOCKS) { toast(`Maximum ${MAX_BLOCKS} blocs.`, 'info'); return; }
    updateSpec((s) => { s.blocks.push({ x: 0, y: 0, z: 3, w: 2, h: 2, d: 2, rot: 0, tone: 'light' }); return s; });
  };
  const updateBlock = (i, patch) => updateSpec((s) => { s.blocks[i] = { ...s.blocks[i], ...patch }; return s; });
  const removeBlock = (i) => updateSpec((s) => { s.blocks.splice(i, 1); return s; });

  // Background color keys (cut to black = #000000 key; linear interpolation between keys).
  const addBgKey = () => updateSpec((s) => {
    s.background = Array.isArray(s.background) ? s.background : [];
    const t = Math.round(clamp(timeRef.current, 0, previzDuration(s)) * 100) / 100;
    s.background.push({ t, color: '#000000' });
    return s;
  });
  const updateBgKey = (i, patch) => updateSpec((s) => { if (s.background?.[i]) s.background[i] = { ...s.background[i], ...patch }; return s; });
  const removeBgKey = (i) => updateSpec((s) => { if (s.background) s.background.splice(i, 1); return s; });

  // ----- JSON tab
  useEffect(() => {
    if (tab === 'json') { setJsonDraft(JSON.stringify(spec, null, 2)); setJsonErr(''); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);
  const applyJson = () => {
    try {
      const parsed = JSON.parse(jsonDraft);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('un objet JSON est attendu');
      const norm = normalizeSpec(parsed);
      setSpec(norm);
      setShotIdx(0);
      const d = previzDuration(norm);
      const t = Math.min(timeRef.current, d);
      timeRef.current = t; setTime(t);
      setJsonErr('');
      toast('Scène mise à jour depuis le JSON.', 'success');
    } catch (e) { setJsonErr(`JSON invalide : ${e.message}`); }
  };

  const reset = async () => {
    const ok = await confirmDialog({
      title: 'Réinitialiser le prévis ?',
      message: 'La scène, les pins, les objets et les plans actuels seront remplacés par l’exemple de départ.',
      confirmLabel: 'Réinitialiser', danger: true, initialFocus: 'cancel',
    });
    if (!ok) return;
    setPlaying(false);
    setSpec(starterSpec());
    setShotIdx(0);
    timeRef.current = 0; setTime(0);
  };

  const copyShotList = async () => {
    try {
      await navigator.clipboard.writeText(previzShotList(spec));
      setCopied(true); setTimeout(() => setCopied(false), 1800);
      toast('Découpage des plans copié.', 'success');
    } catch { toast('Copie impossible dans ce contexte.', 'error'); }
  };

  const guardClose = () => {
    if (exporting) { toast('Export en cours : annule-le d’abord avec le bouton Annuler.', 'info'); return; }
    onClose?.();
  };

  // ----- MP4 export (lossless PNG frames streamed to ffmpeg on the server, no JPEG double compression)
  const exportMp4 = async () => {
    if (exporting) return;
    if (glError || !rendererRef.current || !worldRef.current) { toast('Le rendu 3D n’est pas disponible.', 'error'); return; }
    const sp = spec;
    const dim = PREVIZ_RATIOS[sp.ratio];
    const dur = previzDuration(sp);
    const frames = Math.max(1, Math.round(dur * sp.fps));
    if (frames > 3600) { toast('Prévis trop long : 3600 images maximum (150 s à 24 i/s).', 'error'); return; }
    setPlaying(false);
    cancelRef.current = false;
    setExporting(true); setExportPhase('frames'); setProgress(0);
    let sess = null;
    try {
      renderAt(0);
      sess = await API.previzStart({ width: dim.width, height: dim.height, fps: sp.fps, canvasId, name: sp.title, format: 'png' });
      for (let i = 0; i < frames; i++) {
        if (cancelRef.current) throw new Error('__cancel__');
        const t = Math.min(dur, i / sp.fps);
        renderAt(t);
        const blob = await new Promise((resolve, reject) => rendererRef.current.domElement.toBlob((b) => (b ? resolve(b) : reject(new Error('Capture d’image impossible.'))), 'image/png'));
        if (cancelRef.current) throw new Error('__cancel__');
        await API.previzFrame(sess.id, blob);
        if (i % 2 === 0 || i === frames - 1) {
          setProgress((i + 1) / frames);
          timeRef.current = t; setTime(t);
        }
      }
      setExportPhase('encode');
      const asset = await API.previzFinish(sess.id);
      sess = null;
      setExporting(false); setProgress(0);
      renderAt(timeRef.current);
      toast(`Prévis 3D exporté en MP4 (${dim.width}×${dim.height}, ${sp.fps} i/s).`, 'success');
      onDone?.(asset, sp);
    } catch (e) {
      const cancelled = e?.message === '__cancel__';
      if (sess) { try { await API.previzCancel(sess.id); } catch { /* session already gone */ } }
      setExporting(false); setProgress(0);
      renderAt(timeRef.current);
      if (!cancelled) toast(e?.message || 'Export du prévis impossible.', 'error');
      else toast('Export annulé.', 'info');
    }
  };

  const camGroup = (which, title) => (
    <div className="pv-cam-block">
      <div className="pv-subhead">{title}</div>
      <div className="pv-cam-row">
        <span className="pv-axis">Position</span>
        {['X', 'Y', 'Z'].map((ax, k) => (
          <NumInput key={ax} label={ax} value={shot[which].pos[k]} step={0.1} onChange={(v) => updateVec(which, 'pos', k, v)} />
        ))}
        <NumInput label="Focale mm" value={shot[which].lens} step={1} min={12} max={200} onChange={(v) => updateCam(which, { lens: v })} />
      </div>
      <div className="pv-cam-row">
        <span className="pv-axis">Cible</span>
        {['X', 'Y', 'Z'].map((ax, k) => (
          <NumInput key={ax} label={ax} value={shot[which].target[k]} step={0.1} onChange={(v) => updateVec(which, 'target', k, v)} />
        ))}
        <NumInput label="Roulis °" value={shot[which].roll ?? 0} step={5} min={-3600} max={3600} onChange={(v) => updateCam(which, { roll: v })} title="Roulis / angle hollandais ; 0→360 pour un tonneau complet" />
      </div>
    </div>
  );

  return (
    <Modal open onClose={guardClose} title="Prévis 3D — Three.js" width={1420} className="previz-modal"
      subtitle="Blockout Workbench-like · pins rayés · roulis, shake, dolly zoom, keyframes · export PNG→MP4 24 i/s"
      headerExtra={<span className="previz-tag">Three.js</span>} bodyClass="flush">
      <div className="pv-wrap">
        <div className="pv-main">
          <div className="pv-stage">
            <canvas ref={canvasRef} className="pv-canvas" />
            {glError && <div className="pv-gl-error">{glError}</div>}
            {!glError && (
              <div className="pv-hud">
                <span className="pv-hud-shot">{activeShot?.name || 'Plan'}</span>
                <span>{camNow.lens} mm · {time.toFixed(1)} s</span>
              </div>
            )}
            <div className="pv-stage-tools">
              <button type="button" className="pv-icon" title="Plan précédent" onClick={() => stepShot(-1)} disabled={safeShotIdx <= 0}><ChevronLeft size={16} /></button>
              <button type="button" className="pv-icon" title="Plan suivant" onClick={() => stepShot(1)} disabled={safeShotIdx >= spec.shots.length - 1}><ChevronRight size={16} /></button>
            </div>
          </div>

          <div className="pv-transport">
            <button type="button" className="pv-play" onClick={togglePlay} disabled={exporting} title={playing ? 'Pause' : 'Lecture'} aria-label={playing ? 'Pause' : 'Lecture'}>
              {playing ? <Pause size={17} /> : <Play size={17} />}
            </button>
            <span className="pv-time">{time.toFixed(1)}<small> / {duration.toFixed(1)} s</small></span>
            <input className="pv-range" type="range" min={0} max={Math.max(0.1, duration)} step={0.01} value={Math.min(time, duration)} disabled={exporting}
              aria-label="Position dans le prévis"
              onChange={(e) => { const v = Number(e.target.value); setPlaying(false); timeRef.current = v; setTime(v); setShotIdx(cameraAtTime(spec, v).index); renderAt(v); }} />
            <span className="pv-time-right">{spec.fps} i/s · {width}×{height}</span>
          </div>

          <div className="pv-shots-strip">
            {spec.shots.map((s, i) => (
              <button key={i} type="button" className={`pv-shot-chip${i === safeShotIdx ? ' on' : ''}`} onClick={() => jumpShot(i)} title={`${s.name} — ${s.duration.toFixed(1)} s`}>
                <span className="pv-shot-num">{i + 1}</span>
                <span className="ellipsis">{s.name}</span>
                <span className="pv-shot-dur">{s.duration.toFixed(1)} s</span>
              </button>
            ))}
            <button type="button" className="pv-shot-add" onClick={addShot} title="Ajouter un plan" aria-label="Ajouter un plan"><Plus size={15} /></button>
          </div>

          {exporting && (
            <div className="pv-progress">
              <div className="pv-progress-bar"><span style={{ width: `${Math.round((exportPhase === 'encode' ? 1 : progress) * 100)}%` }} /></div>
              <div className="row between gap8">
                <span className="tiny muted">{exportPhase === 'encode' ? 'Encodage MP4 (ffmpeg)…' : `Rendu des images ${Math.round(progress * 100)} % — ${Math.round(progress * totalFrames)} / ${totalFrames}`}</span>
                {exportPhase === 'frames' && <button type="button" className="btn ghost small" onClick={() => { cancelRef.current = true; }}><Square size={12} />Annuler</button>}
              </div>
            </div>
          )}
        </div>

        <aside className="pv-side">
          <div className="pv-tabs" role="tablist">
            <button type="button" className={`pv-tab${tab === 'scenes' ? ' on' : ''}`} onClick={() => setTab('scenes')}>Scène</button>
            <button type="button" className={`pv-tab${tab === 'shots' ? ' on' : ''}`} onClick={() => setTab('shots')}>Plans ({spec.shots.length})</button>
            <button type="button" className={`pv-tab${tab === 'json' ? ' on' : ''}`} onClick={() => setTab('json')}>JSON</button>
          </div>

          <div className="pv-side-body">
            {tab === 'scenes' && (
              <>
                <div className="pv-section">
                  <div className="pv-row2">
                    <label className="pv-field grow"><span>Titre du prévis</span>
                      <TextInput value={spec.title} maxLength={80} onChange={(v) => updateSpec((s) => { s.title = v || 'Prévis 3D'; return s; })} />
                    </label>
                    <div className="pv-field"><span>Format</span>
                      <div className="pv-seg">
                        {['16:9', '9:16'].map((r) => <button key={r} type="button" className={spec.ratio === r ? 'on' : ''} onClick={() => updateSpec((s) => { s.ratio = r; return s; })}>{r}</button>)}
                      </div>
                    </div>
                    <label className="pv-field pv-fps"><span>Images/s</span>
                      <select className="pv-select" value={spec.fps} onChange={(e) => updateSpec((s) => { s.fps = Number(e.target.value); return s; })}>
                        <option value={24}>24</option><option value={12}>12</option><option value={30}>30</option>
                      </select>
                    </label>
                  </div>
                  <label className="pv-field"><span>Décor de base (blocs gris neutres)</span>
                    <select className="pv-select" value={spec.template} onChange={(e) => updateSpec((s) => { s.template = e.target.value; return s; })}>
                      {PREVIZ_TEMPLATES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                    </select>
                  </label>
                  <p className="pv-hint">Rendu Workbench-like sans Blender : matcap studio, contours d’objet 1 px, fond gris neutre #d7d7d5, sans anticrénelage ni texte. Les couleurs n’existent que sur les pins et les objets-étiquettes.</p>
                </div>

                <div className="pv-section">
                  <div className="pv-sec-head"><h4>Fond / coupe au noir</h4><button type="button" className="btn ghost small" onClick={addBgKey}><Plus size={13} />Clé fond</button></div>
                  {(!spec.background || !spec.background.length) && <p className="pv-empty">Fond gris Workbench par défaut. Ajoute une clé au temps courant (noir #000000 pour une coupe au noir) ; les couleurs s’interpolent linéairement entre les clés.</p>}
                  {(spec.background || []).map((k, i) => (
                    <div className="pv-card" key={i}>
                      <div className="pv-card-top">
                        <span className="pv-card-label">Fond {i + 1}</span>
                        <input className="pv-color-input" type="color" value={/^#[0-9a-f]{6}$/i.test(k.color) ? k.color : '#000000'} onChange={(e) => updateBgKey(i, { color: e.target.value })} title="Couleur de fond" />
                        <button type="button" className="pv-icon danger" title="Supprimer cette clé de fond" onClick={() => removeBgKey(i)}><Trash2 size={14} /></button>
                      </div>
                      <div className="pv-grid3">
                        <NumInput label="Temps s" value={k.t} step={0.1} min={0} max={120} onChange={(v) => updateBgKey(i, { t: v })} />
                        <span className="pv-hint" style={{ alignSelf: 'end', gridColumn: 'span 2' }}>Deux clés rapprochées (ex. 4,9 s gris / 5,0 s noir) donnent une coupe franche.</span>
                      </div>
                    </div>
                  ))}
                </div>

                <div className="pv-section">
                  <div className="pv-sec-head"><h4>Pins — personnages</h4><button type="button" className="btn ghost small" onClick={addPin} disabled={spec.pins.length >= MAX_PINS}><Plus size={13} />Pin</button></div>
                  {spec.pins.length === 0 && <p className="pv-empty">Aucun pin : parcours « plate » (caméra seule). Ajoute un pin si la place, la taille ou l’orientation d’un personnage compte.</p>}
                  {spec.pins.map((p, i) => (
                    <div className="pv-card" key={i}>
                      <div className="pv-card-top">
                        <ColorSelect value={p.color} palette={PIN_COLORS} onChange={(hex) => updatePin(i, { color: hex })} />
                        <TextInput className="grow" value={p.name} maxLength={40} onChange={(v) => updatePin(i, { name: v })} placeholder={`Personnage ${i + 1}`} />
                        <button type="button" className="pv-icon danger" title="Supprimer ce pin" onClick={() => removePin(i)}><Trash2 size={14} /></button>
                      </div>
                      {(!p.keys || !p.keys.length) ? (
                        <>
                          <div className="pv-grid4">
                            <NumInput label="Taille m" value={p.height} step={0.05} min={1.0} max={2.4} onChange={(v) => updatePin(i, { height: v })} />
                            <NumInput label="X" value={p.x} step={0.1} onChange={(v) => updatePin(i, { x: v })} />
                            <NumInput label="Z" value={p.z} step={0.1} onChange={(v) => updatePin(i, { z: v })} />
                            <NumInput label="Angle °" value={p.yaw} step={5} onChange={(v) => updatePin(i, { yaw: v })} />
                          </div>
                          <label className="pv-check"><input type="checkbox" checked={!!p.to} onChange={(e) => togglePinMove(i, e.target.checked)} /> Déplacement sur toute la durée</label>
                          {p.to && (
                            <div className="pv-grid3">
                              <NumInput label="Vers X" value={p.to.x} step={0.1} onChange={(v) => updatePinTo(i, { x: v })} />
                              <NumInput label="Vers Z" value={p.to.z} step={0.1} onChange={(v) => updatePinTo(i, { z: v })} />
                              <NumInput label="Vers angle °" value={p.to.yaw} step={5} onChange={(v) => updatePinTo(i, { yaw: v })} />
                            </div>
                          )}
                          <button type="button" className="btn ghost small" onClick={() => addPinKey(i)}><Plus size={13} />Keyframes (trajet, saut, chute, accroupi)</button>
                        </>
                      ) : (
                        <>
                          <div className="pv-grid4">
                            <NumInput label="Taille m" value={p.height} step={0.05} min={1.0} max={2.4} onChange={(v) => updatePin(i, { height: v })} />
                            <span className="pv-hint" style={{ alignSelf: 'end', gridColumn: 'span 3' }}>Positions, sauts et chutes sont portés par les keyframes ci-dessous.</span>
                          </div>
                          <div className="pv-keys-head">
                            <span className="pv-subhead">Keyframes ({p.keys.length})</span>
                            <span className="row gap6">
                              <button type="button" className="btn ghost small" onClick={() => addPinKey(i)} title="Ajoute une clé au temps courant du prévis (ou juste après la dernière)"><Plus size={12} />Clé</button>
                              <button type="button" className="btn ghost small danger-text" onClick={() => clearPinKeys(i)}><Trash2 size={12} />Retirer</button>
                            </span>
                          </div>
                          {p.keys.map((k, j) => (
                            <div className="pv-key" key={j}>
                              <div className="pv-card-top">
                                <span className="pv-card-label">Clé {j + 1} — {k.t.toFixed(1)} s</span>
                                <button type="button" className="pv-icon danger" title="Supprimer la clé" onClick={() => removePinKey(i, j)}><Trash2 size={13} /></button>
                              </div>
                              <div className="pv-grid4">
                                <NumInput label="Temps s" value={k.t} step={0.25} min={0} max={120} onChange={(v) => updatePinKey(i, j, { t: v })} />
                                <NumInput label="X" value={k.x} step={0.1} onChange={(v) => updatePinKey(i, j, { x: v })} />
                                <NumInput label="Z" value={k.z} step={0.1} onChange={(v) => updatePinKey(i, j, { z: v })} />
                                <NumInput label="Angle °" value={k.yaw} step={5} onChange={(v) => updatePinKey(i, j, { yaw: v })} />
                              </div>
                              <div className="pv-grid3">
                                <NumInput label="Hauteur Y (saut)" value={k.y} step={0.05} min={0} max={50} onChange={(v) => updatePinKey(i, j, { y: v })} />
                                <NumInput label="Taille (accroupi)" value={k.crouch} step={0.05} min={0.2} max={1.5} onChange={(v) => updatePinKey(i, j, { crouch: v })} title="1 = debout ; 0,6 = accroupi (le pin se raccourcit sans se plier)" />
                                <NumInput label="Inclinaison ° (chute)" value={k.tilt} step={5} min={-360} max={360} onChange={(v) => updatePinKey(i, j, { tilt: v })} />
                              </div>
                            </div>
                          ))}
                          <p className="pv-hint">Temps en secondes sur tout le clip. Taille &lt; 1 = accroupi, Hauteur Y = saut, Inclinaison = chute (rotation racine).</p>
                        </>
                      )}
                    </div>
                  ))}
                </div>

                <div className="pv-section">
                  <div className="pv-sec-head"><h4>Blocs-étiquettes — objets</h4><button type="button" className="btn ghost small" onClick={addProp} disabled={spec.props.length >= MAX_PROPS}><Plus size={13} />Objet</button></div>
                  {spec.props.length === 0 && <p className="pv-empty">Aucun objet. Un objet qui agit (valise, téléphone, produit) est un bloc-étiquette : une seule couleur, sa taille réelle, aucun détail.</p>}
                  {spec.props.map((p, i) => (
                    <div className="pv-card" key={i}>
                      <div className="pv-card-top">
                        <input className="pv-color-input" type="color" value={/^#[0-9a-f]{6}$/i.test(p.color) ? p.color : '#dfa52a'} onChange={(e) => updateProp(i, { color: e.target.value })} title="Couleur de l’objet" />
                        <TextInput className="grow" value={p.name} maxLength={40} onChange={(v) => updateProp(i, { name: v })} placeholder={`Objet ${i + 1}`} />
                        <select className="pv-select pv-shape-sel" value={p.shape} onChange={(e) => updateProp(i, { shape: e.target.value })} title="Forme">
                          <option value="box">Bloc</option><option value="pill">Pilule</option>
                        </select>
                        <button type="button" className="pv-icon danger" title="Supprimer cet objet" onClick={() => removeProp(i)}><Trash2 size={14} /></button>
                      </div>
                      <div className="pv-grid3">
                        <NumInput label="X" value={p.x} step={0.1} onChange={(v) => updateProp(i, { x: v })} />
                        <NumInput label="Z" value={p.z} step={0.1} onChange={(v) => updateProp(i, { z: v })} />
                        <NumInput label="Rotation °" value={p.rot} step={5} onChange={(v) => updateProp(i, { rot: v })} />
                      </div>
                      <div className="pv-grid3">
                        <NumInput label="Largeur" value={p.w} step={0.05} min={0.05} max={30} onChange={(v) => updateProp(i, { w: v })} />
                        <NumInput label="Hauteur" value={p.h} step={0.05} min={0.05} max={30} onChange={(v) => updateProp(i, { h: v })} />
                        <NumInput label="Profondeur" value={p.d} step={0.05} min={0.05} max={30} onChange={(v) => updateProp(i, { d: v })} />
                      </div>
                    </div>
                  ))}
                </div>

                <div className="pv-section">
                  <div className="pv-sec-head"><h4>Blocs décor personnalisés</h4><button type="button" className="btn ghost small" onClick={addBlock} disabled={spec.blocks.length >= MAX_BLOCKS}><Plus size={13} />Bloc</button></div>
                  {spec.blocks.length === 0 && <p className="pv-empty">Ajoute des blocs gris pour adapter le décor (murs, comptoir, véhicule…). Reste grossier : rien de détaillé ne doit pouvoir être copié.</p>}
                  {spec.blocks.map((b, i) => (
                    <div className="pv-card" key={i}>
                      <div className="pv-card-top">
                        <span className="pv-card-label">Bloc {i + 1}</span>
                        <select className="pv-select pv-shape-sel" value={b.tone} onChange={(e) => updateBlock(i, { tone: e.target.value })} title="Teinte">
                          {Object.keys(PREVIZ_TONES).map((t) => <option key={t} value={t}>{t === 'light' ? 'Clair' : t === 'mid' ? 'Moyen' : t === 'dark' ? 'Sombre' : 'Route'}</option>)}
                        </select>
                        <button type="button" className="pv-icon danger" title="Supprimer ce bloc" onClick={() => removeBlock(i)}><Trash2 size={14} /></button>
                      </div>
                      <div className="pv-grid4">
                        <NumInput label="X" value={b.x} step={0.1} onChange={(v) => updateBlock(i, { x: v })} />
                        <NumInput label="Z" value={b.z} step={0.1} onChange={(v) => updateBlock(i, { z: v })} />
                        <NumInput label="Rotation °" value={b.rot} step={5} onChange={(v) => updateBlock(i, { rot: v })} />
                        <NumInput label="Élévation" value={b.y} step={0.1} min={0} onChange={(v) => updateBlock(i, { y: v })} />
                      </div>
                      <div className="pv-grid3">
                        <NumInput label="Largeur" value={b.w} step={0.1} min={0.05} max={200} onChange={(v) => updateBlock(i, { w: v })} />
                        <NumInput label="Hauteur" value={b.h} step={0.1} min={0.05} max={200} onChange={(v) => updateBlock(i, { h: v })} />
                        <NumInput label="Profondeur" value={b.d} step={0.1} min={0.05} max={200} onChange={(v) => updateBlock(i, { d: v })} />
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}

            {tab === 'shots' && shot && (
              <>
                <div className="pv-shot-list">
                  {spec.shots.map((s, i) => (
                    <button key={i} type="button" className={`pv-shot-row${i === safeShotIdx ? ' on' : ''}`} onClick={() => jumpShot(i)}>
                      <span className="pv-shot-num">{i + 1}</span>
                      <span className="grow ellipsis">{s.name}</span>
                      <span className="pv-shot-dur">{s.duration.toFixed(1)} s</span>
                    </button>
                  ))}
                </div>
                <div className="pv-row-btns">
                  <button type="button" className="btn ghost small" onClick={addShot}><Plus size={13} />Nouveau plan</button>
                  <button type="button" className="btn ghost small" onClick={duplicateShot}><Copy size={13} />Dupliquer</button>
                  <button type="button" className="btn ghost small danger-text" onClick={deleteShot} disabled={spec.shots.length <= 1}><Trash2 size={13} />Supprimer</button>
                </div>
                <div className="pv-section">
                  <div className="pv-row2">
                    <label className="pv-field grow"><span>Nom du plan {safeShotIdx + 1}</span>
                      <TextInput value={shot.name} maxLength={60} onChange={(v) => updateShot({ name: v || `Plan ${safeShotIdx + 1}` })} />
                    </label>
                    <NumInput label="Durée s" value={shot.duration} step={0.5} min={0.5} max={20} onChange={(v) => updateShot({ duration: v })} />
                    <label className="pv-field pv-ease-sel"><span>Courbe</span>
                      <select className="pv-select" value={shot.ease} onChange={(e) => updateShot({ ease: e.target.value })} title={PREVIZ_EASES.find((x) => x.id === shot.ease)?.label}>
                        {PREVIZ_EASES.map((x) => <option key={x.id} value={x.id}>{x.id === 'smooth' ? 'Doux' : x.id === 'linear' ? 'Linéaire' : x.id === 'in' ? 'Accélère' : 'Ralentit'}</option>)}
                      </select>
                    </label>
                  </div>
                  <div className="pv-row2">
                    <NumInput label="Shake impact (0–2)" value={shot.shake ?? 0} step={0.25} min={0} max={2} onChange={(v) => updateShot({ shake: v })} title="Secousse procédurale en début de plan (décroît en ~0,5 s)" />
                    <p className="pv-hint" style={{ alignSelf: 'flex-end', flex: '1 1 170px' }}>Secousse déterministe en début de plan : 0 = aucun, 0,5 = impact léger, 1 = impact fort (décroît en ~0,5 s).</p>
                  </div>
                  <div className="pv-presets">
                    {[
                      ['static', 'Fixe'], ['dollyIn', 'Travelling avant'], ['dollyOut', 'Travelling arrière'],
                      ['orbitPlus', 'Orbite +60°'], ['orbitMinus', 'Orbite −60°'], ['crane', 'Grue +2 m'],
                      ['zoom', 'Zoom avant'], ['pan', 'Panoramique'], ['truck', 'Latéral +3 m'], ['dollyZoom', 'Dolly zoom'],
                    ].map(([id, label]) => <button key={id} type="button" className="pv-preset" onClick={() => applyPreset(id)} title={id === 'dollyZoom' ? 'Focale et distance varient du même rapport : le sujet garde la même taille dans le cadre' : 'Règle l’arrivée du plan à partir du départ'}>{label}</button>)}
                  </div>
                  {camGroup('from', 'Départ — ouverture du plan')}
                  {camGroup('to', 'Arrivée — fin du plan')}
                  <p className="pv-hint">Chaque plan est un raccord par saut de temps : le plan suivant redémarre à sa propre position de départ. Une caméra doit bouger dans chaque clip envoyé à Seedance (un plan fixe isolé redevient rigide).</p>
                </div>
              </>
            )}

            {tab === 'json' && (
              <div className="pv-section">
                <p className="pv-hint">Scène complète au format JSON (mêmes données que les onglets Scène et Plans). Utile pour les réglages fins ou pour préparer une scène avec l’agent (<code>open_previz</code>).</p>
                <textarea className="pv-json" spellCheck={false} value={jsonDraft} onChange={(e) => setJsonDraft(e.target.value)} aria-label="Scène JSON" />
                {jsonErr && <div className="pv-json-err">{jsonErr}</div>}
                <div className="pv-row-btns">
                  <button type="button" className="btn primary small" onClick={applyJson}>Appliquer le JSON</button>
                  <button type="button" className="btn ghost small" onClick={() => { setJsonDraft(JSON.stringify(spec, null, 2)); setJsonErr(''); }}><RotateCcw size={13} />Recharger</button>
                </div>
              </div>
            )}
          </div>

          <div className="pv-side-foot">
            <div className="pv-foot-top">
              <button type="button" className="btn ghost small" onClick={copyShotList} title="Copier le tableau des plans en Markdown">
                {copied ? <Check size={13} /> : <ClipboardCopy size={13} />}{copied ? 'Copié' : 'Copier le découpage'}
              </button>
              <button type="button" className="btn ghost small" onClick={reset} disabled={exporting}><RotateCcw size={13} />Réinitialiser</button>
            </div>
            <div className="pv-export-info"><Film size={13} /> {duration.toFixed(1)} s · {totalFrames} images · {width}×{height} · {spec.fps} i/s · PNG→H.264 sans perte</div>
            <button type="button" className="btn primary wide" disabled={exporting || !!glError} onClick={exportMp4}>
              {exporting ? <Loader2 size={16} className="spin" /> : <Download size={16} />}
              {exporting ? (exportPhase === 'encode' ? 'Encodage MP4…' : 'Export en cours…') : 'Exporter en MP4 vers le canevas'}
            </button>
            <p className="pv-hint pv-foot-hint">Le MP4 est ajouté au canevas comme nœud vidéo (sans texte ni calque), prêt à servir de référence <b>@Video1</b> pour Seedance avec les images de personnages et de décor.</p>
          </div>
        </aside>
      </div>
    </Modal>
  );
}

// Préviz 3D (Three.js) — scene spec shared by the studio UI, the agent tool and the tests.
// World: metres, Y up, ground at y=0. Block/prop `y` = base elevation (bottom), camera pos = eye height,
// lens = focal length in mm on a 36 mm wide sensor, yaw = degrees (0 looks toward +Z).

export const PREVIZ_RATIOS = { '16:9': { width: 1280, height: 720 }, '9:16': { width: 720, height: 1280 } };
// Blender Workbench world.color = (0.68, 0.68, 0.67) linear, Standard view transform → sRGB ≈ #d7d7d5.
export const PREVIZ_BG = '#d7d7d5';
export const PREVIZ_TEMPLATES = [
  { id: 'street', label: 'Rue (blockout)' },
  { id: 'room', label: 'Pièce (4 murs sans plafond)' },
  { id: 'studio', label: 'Studio (fond cyclone)' },
  { id: 'empty', label: 'Plate vide (sol seul)' },
];
export const PIN_COLORS = [
  { id: 'red', hex: '#d94236', label: 'Rouge' },
  { id: 'yellow', hex: '#dfb52f', label: 'Jaune' },
  { id: 'green', hex: '#3da65f', label: 'Vert' },
  { id: 'blue', hex: '#3f7fd6', label: 'Bleu' },
  { id: 'orange', hex: '#e27e2d', label: 'Orange' },
  { id: 'magenta', hex: '#c94aa8', label: 'Magenta' },
  { id: 'cyan', hex: '#2fa9b8', label: 'Cyan' },
  { id: 'white', hex: '#eeeeea', label: 'Blanc' },
];
export const PROP_COLORS = ['#dfa52a', '#3f8fd8', '#46a55c', '#cf5591', '#8a6bd6', '#e06f2a', '#c9c9c4'];
export const PREVIZ_TONES = { light: '#cbcbc7', mid: '#bdbdb9', dark: '#a0a09c', road: '#8f8f8a' };
export const PREVIZ_EASES = [
  { id: 'smooth', label: 'Doux (départ/arrivée)' },
  { id: 'linear', label: 'Linéaire' },
  { id: 'in', label: 'Accélère' },
  { id: 'out', label: 'Ralentit' },
];
export const MAX_PINS = 12;
export const MAX_PROPS = 40;
export const MAX_BLOCKS = 120;
export const MAX_SHOTS = 40;
export const MAX_TOTAL_SECONDS = 90;

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const num = (v, def) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : def);
const clipStr = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const round3 = (v) => Math.round(v * 1000) / 1000;

function normHex(input, fallback) {
  const s = String(input || '').trim();
  const pal = PIN_COLORS.find((c) => c.id === s.toLowerCase());
  if (pal) return pal.hex;
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(s)) return `#${s.slice(1).split('').map((c) => c + c).join('')}`.toLowerCase();
  return fallback;
}

function normVec(v, fallback, min, max) {
  const a = Array.isArray(v) ? v : fallback;
  return [0, 1, 2].map((i) => round3(clamp(num(a[i], fallback[i]), min[i], max[i])));
}

function normCamera(cam, fallback) {
  const c = cam && typeof cam === 'object' ? cam : {};
  return {
    pos: normVec(c.pos, fallback.pos, [-500, 0.05, -500], [500, 200, 500]),
    target: normVec(c.target, fallback.target, [-500, 0.02, -500], [500, 200, 500]),
    lens: round3(clamp(num(c.lens, fallback.lens), 12, 200)),
    roll: round3(clamp(num(c.roll, fallback.roll ?? 0), -3600, 3600)),
  };
}

const defaultCam = (template) => {
  if (template === 'room') return { pos: [0, 1.6, 3.2], target: [0, 1.1, -1], lens: 28, roll: 0 };
  if (template === 'studio') return { pos: [0, 1.6, 7], target: [0, 1.2, 0], lens: 35, roll: 0 };
  return { pos: [0, 1.7, 8], target: [0, 1.1, 0], lens: 35, roll: 0 };
};

// Dolly zoom: keeping the subject at frame_target the same size means lens / distance = constant,
// so moving the camera along the target axis by lensTo / lensFrom preserves the subject's size.
export function dollyZoomState(from, lensTo) {
  const cam = normCamera(from, defaultCam('street'));
  const lens = round3(clamp(num(lensTo, cam.lens * 1.8), 12, 200));
  const k = lens / Math.max(1, cam.lens);
  const pos = [0, 1, 2].map((i) => round3(clamp(cam.target[i] + (cam.pos[i] - cam.target[i]) * k, -500, 500)));
  pos[1] = round3(clamp(pos[1], 0.05, 200));
  return { pos, target: [...cam.target], lens, roll: cam.roll };
}

export function normalizeSpec(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const template = ['empty', 'street', 'room', 'studio'].includes(r.template) ? r.template : 'street';
  const ratio = r.ratio === '9:16' ? '9:16' : '16:9';
  const fps = [12, 24, 30].includes(Number(r.fps)) ? Number(r.fps) : 24;
  const title = clipStr(r.title || 'Prévis 3D', 80) || 'Prévis 3D';

  const pins = (Array.isArray(r.pins) ? r.pins : []).slice(0, MAX_PINS).map((p, i) => {
    const src = p && typeof p === 'object' ? p : {};
    const pin = {
      name: clipStr(src.name || `Figurant ${i + 1}`, 40) || `Figurant ${i + 1}`,
      color: normHex(src.color, PIN_COLORS[i % PIN_COLORS.length].hex),
      height: round3(clamp(num(src.height, 1.75), 1.0, 2.4)),
      x: round3(clamp(num(src.x, 0), -500, 500)),
      z: round3(clamp(num(src.z, 0), -500, 500)),
      yaw: round3(num(src.yaw, 0)),
    };
    const to = src.to && typeof src.to === 'object' ? src.to : null;
    if (to && ['x', 'z', 'yaw'].some((k) => to[k] !== undefined && to[k] !== null && Number.isFinite(Number(to[k])))) {
      pin.to = {
        x: round3(clamp(num(to.x, pin.x), -500, 500)),
        z: round3(clamp(num(to.z, pin.z), -500, 500)),
        yaw: round3(num(to.yaw, pin.yaw)),
      };
    }
    // Root-only keyframes: position, height (jump), crouch = vertical scale, tilt = fall/pitch degrees.
    const rawKeys = Array.isArray(src.keys) ? src.keys.slice(0, 60) : [];
    if (rawKeys.length) {
      // Sort chronologically first, then inherit omitted fields from the previous key in time order.
      let lastT = 0;
      const staged = rawKeys.map((raw, j) => {
        const k = raw && typeof raw === 'object' ? raw : {};
        const t = round3(clamp(num(k.t, j === 0 ? 0 : lastT + 0.5), 0, MAX_TOTAL_SECONDS));
        lastT = t;
        return { k, t };
      }).sort((a, b) => a.t - b.t);
      let prev = { x: pin.x, z: pin.z, yaw: pin.yaw, y: 0, crouch: 1, tilt: 0 };
      pin.keys = staged.map(({ k, t }) => {
        const key = {
          t,
          x: round3(clamp(num(k.x, prev.x), -500, 500)),
          z: round3(clamp(num(k.z, prev.z), -500, 500)),
          yaw: round3(num(k.yaw, prev.yaw)),
          y: round3(clamp(num(k.y, prev.y), 0, 50)),
          crouch: round3(clamp(num(k.crouch, prev.crouch), 0.2, 1.5)),
          tilt: round3(clamp(num(k.tilt, prev.tilt), -360, 360)),
        };
        prev = key;
        return key;
      });
    }
    return pin;
  });

  const props = (Array.isArray(r.props) ? r.props : []).slice(0, MAX_PROPS).map((p, i) => {
    const src = p && typeof p === 'object' ? p : {};
    return {
      name: clipStr(src.name || `Objet ${i + 1}`, 40) || `Objet ${i + 1}`,
      color: normHex(src.color, PROP_COLORS[i % PROP_COLORS.length]),
      shape: src.shape === 'pill' ? 'pill' : 'box',
      x: round3(clamp(num(src.x, 0), -500, 500)),
      y: round3(clamp(num(src.y, 0), 0, 200)),
      z: round3(clamp(num(src.z, 0), -500, 500)),
      w: round3(clamp(num(src.w, 0.55), 0.05, 30)),
      h: round3(clamp(num(src.h, 0.5), 0.05, 30)),
      d: round3(clamp(num(src.d, 0.55), 0.05, 30)),
      rot: round3(num(src.rot, 0)),
    };
  });

  const blocks = (Array.isArray(r.blocks) ? r.blocks : []).slice(0, MAX_BLOCKS).map((b) => {
    const src = b && typeof b === 'object' ? b : {};
    return {
      x: round3(clamp(num(src.x, 0), -500, 500)),
      y: round3(clamp(num(src.y, 0), 0, 200)),
      z: round3(clamp(num(src.z, 0), -500, 500)),
      w: round3(clamp(num(src.w, 2), 0.05, 200)),
      h: round3(clamp(num(src.h, 2), 0.05, 200)),
      d: round3(clamp(num(src.d, 2), 0.05, 200)),
      rot: round3(num(src.rot, 0)),
      tone: ['light', 'mid', 'dark', 'road'].includes(src.tone) ? src.tone : 'light',
    };
  });

  const rawShots = Array.isArray(r.shots) ? r.shots.slice(0, MAX_SHOTS) : [];
  let fallback = defaultCam(template);
  const sourceShots = rawShots.length ? rawShots : [{ name: 'Plan 1', duration: 3, from: fallback, to: fallback }];
  const shots = [];
  let total = 0;
  for (let i = 0; i < sourceShots.length; i++) {
    const src = sourceShots[i] && typeof sourceShots[i] === 'object' ? sourceShots[i] : {};
    const remaining = MAX_TOTAL_SECONDS - total;
    if (remaining < 0.5) break;
    const duration = round3(clamp(num(src.duration, 2.5), 0.5, 20));
    const dur = round3(clamp(Math.min(duration, remaining), 0.5, 20));
    const from = normCamera(src.from, fallback);
    const to = normCamera(src.to, from);
    shots.push({
      name: clipStr(src.name || `Plan ${i + 1}`, 60) || `Plan ${i + 1}`,
      duration: dur,
      from,
      to,
      ease: ['smooth', 'linear', 'in', 'out'].includes(src.ease) ? src.ease : 'smooth',
      shake: round3(clamp(num(src.shake, 0), 0, 2)),
    });
    total += dur;
    fallback = to;
  }
  const background = (Array.isArray(r.background) ? r.background : []).slice(0, 60).map((k) => {
    const src = k && typeof k === 'object' ? k : {};
    return { t: round3(clamp(num(src.t, 0), 0, MAX_TOTAL_SECONDS)), color: normHex(src.color, '#000000') };
  }).sort((a, b) => a.t - b.t);
  return { title, template, ratio, fps, pins, props, blocks, background, shots };
}

export function previzDuration(spec) {
  return (spec?.shots || []).reduce((s, sh) => s + (Number(sh.duration) || 0), 0);
}

export function shotStartTime(spec, index) {
  return (spec?.shots || []).slice(0, Math.max(0, index)).reduce((s, sh) => s + (Number(sh.duration) || 0), 0);
}

export function easeFn(ease, u) {
  const x = clamp(u, 0, 1);
  if (ease === 'linear') return x;
  if (ease === 'in') return x * x;
  if (ease === 'out') return 1 - (1 - x) * (1 - x);
  return x * x * (3 - 2 * x);
}

const lerp = (a, b, k) => a + (b - a) * k;
const lerpVec = (a, b, k) => [round3(lerp(a[0], b[0], k)), round3(lerp(a[1], b[1], k)), round3(lerp(a[2], b[2], k))];

// Camera state at time t: active shot, local time, interpolated position/target/lens/roll plus
// deterministic impact shake (local to each shot, decaying exponentially like the skill's formula).
export function cameraAtTime(spec, t) {
  const shots = spec?.shots || [];
  if (!shots.length) {
    const c = defaultCam(spec?.template || 'street');
    return { index: 0, shot: null, local: 0, u: 0, ...c };
  }
  const time = clamp(Number(t) || 0, 0, previzDuration(spec));
  let acc = 0; let idx = shots.length - 1;
  for (let i = 0; i < shots.length; i++) {
    if (time < acc + shots[i].duration || i === shots.length - 1) { idx = i; break; }
    acc += shots[i].duration;
  }
  const shot = shots[idx];
  const local = clamp(time - acc, 0, shot.duration);
  const u = shot.duration > 0 ? local / shot.duration : 0;
  const e = easeFn(shot.ease, u);
  const target = lerpVec(shot.from.target, shot.to.target, e);
  let pos = lerpVec(shot.from.pos, shot.to.pos, e);
  let roll = round3(lerp(shot.from.roll ?? 0, shot.to.roll ?? 0, e));
  const shake = clamp(Number(shot.shake) || 0, 0, 2);
  if (shake > 0) {
    const amp = 0.07 * shake;
    const decay = Math.exp(-local / 0.22);
    const dx = amp * decay * Math.sin(97 * local);
    const dy = amp * decay * Math.sin(131 * local + 1);
    const dz = amp * decay * 0.4 * Math.sin(113 * local + 2);
    const rx = target[0] - pos[0], ry = target[1] - pos[1], rz = target[2] - pos[2];
    const fl = Math.hypot(rx, ry, rz) || 1;
    const fx = rx / fl, fy = ry / fl, fz = rz / fl;
    let ux = -fz, uz = fx; const ul = Math.hypot(ux, uz) || 1; ux /= ul; uz /= ul;
    const upx = -uz * fy, upy = uz * fx - ux * fz, upz = ux * fy;
    pos = [
      round3(pos[0] + ux * dx + upx * dy + fx * dz),
      round3(pos[1] + upy * dy + fy * dz),
      round3(pos[2] + uz * dx + upz * dy + fz * dz),
    ];
    roll = round3(roll + 4 * shake * decay * Math.sin(89 * local));
  }
  return {
    index: idx, shot, local, u,
    pos, target,
    lens: round3(lerp(shot.from.lens, shot.to.lens, e)),
    roll,
  };
}

const pinKeyPose = (k) => ({
  x: round3(k.x ?? 0), y: round3(k.y ?? 0), z: round3(k.z ?? 0), yaw: round3(k.yaw ?? 0),
  crouch: round3(k.crouch ?? 1), tilt: round3(k.tilt ?? 0),
});

// Pin root pose at time t: keyframes (walk, jump, crouch, tilt/fall) take precedence, then the simple
// `to` movement across the whole clip, else the static position.
export function pinPoseAt(pin, t, duration) {
  const time = Math.max(0, Number(t) || 0);
  const keys = Array.isArray(pin?.keys) ? pin.keys : [];
  if (keys.length) {
    if (keys.length === 1 || time <= keys[0].t) return pinKeyPose(keys[0]);
    const last = keys[keys.length - 1];
    if (time >= last.t) return pinKeyPose(last);
    for (let i = 1; i < keys.length; i++) {
      if (time <= keys[i].t) {
        const a = keys[i - 1]; const b = keys[i];
        const u = b.t > a.t ? (time - a.t) / (b.t - a.t) : 1;
        const e = easeFn('smooth', u);
        const delta = ((b.yaw - a.yaw + 540) % 360) - 180;
        const yaw = ((a.yaw + delta * e) % 360 + 360) % 360;
        return {
          x: round3(lerp(a.x, b.x, e)), y: round3(lerp(a.y ?? 0, b.y ?? 0, e)), z: round3(lerp(a.z, b.z, e)),
          yaw: round3(yaw),
          crouch: round3(lerp(a.crouch ?? 1, b.crouch ?? 1, e)),
          tilt: round3(lerp(a.tilt ?? 0, b.tilt ?? 0, e)),
        };
      }
    }
    return pinKeyPose(last);
  }
  if (!pin?.to) return { x: pin?.x ?? 0, y: 0, z: pin?.z ?? 0, yaw: pin?.yaw ?? 0, crouch: 1, tilt: 0 };
  const e = easeFn('smooth', duration > 0 ? clamp(time / duration, 0, 1) : 1);
  const delta = ((pin.to.yaw - pin.yaw + 540) % 360) - 180;
  const yaw = ((pin.yaw + delta * e) % 360 + 360) % 360;
  return {
    x: round3(lerp(pin.x, pin.to.x, e)),
    y: 0, z: round3(lerp(pin.z, pin.to.z, e)),
    yaw: round3(yaw), crouch: 1, tilt: 0,
  };
}

// World background at time t (linear interpolation between keys; null = default Workbench grey).
export function backgroundAtTime(spec, t) {
  const keys = Array.isArray(spec?.background) ? spec.background : [];
  if (!keys.length) return null;
  const time = Math.max(0, Number(t) || 0);
  if (time <= keys[0].t) return keys[0].color;
  const last = keys[keys.length - 1];
  if (time >= last.t) return last.color;
  const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  for (let i = 1; i < keys.length; i++) {
    if (time <= keys[i].t) {
      const a = keys[i - 1]; const b = keys[i];
      if (a.color === b.color) return a.color;
      const u = b.t > a.t ? (time - a.t) / (b.t - a.t) : 1;
      const ca = hex(a.color); const cb = hex(b.color);
      const c = ca.map((v, k) => Math.round(lerp(v, cb[k], u)));
      return `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
    }
  }
  return last.color;
}

// Vertical FOV (radians) for a focal length in mm on a 36 mm wide sensor and a given aspect ratio.
export function lensToFov(lens, aspect) {
  const vSensor = 36 / Math.max(0.1, aspect);
  return 2 * Math.atan(vSensor / (2 * Math.max(1, lens)));
}

// Grey blockout set implied by each template (plain boxes only; no chequered floors or floor marks).
export function templateBlocks(template) {
  const out = [];
  const add = (x, y, z, w, h, d, tone = 'mid', rot = 0) => out.push({ x, y, z, w, h, d, tone, rot });
  if (template === 'street') {
    add(0, 0, 0, 7.2, 0.06, 130, 'road');
    add(-4.9, 0, 0, 3.2, 0.14, 130, 'mid');
    add(4.9, 0, 0, 3.2, 0.14, 130, 'mid');
    for (let s = -1; s <= 1; s += 2) {
      for (let i = 0; i < 9; i++) {
        const z = -48 + i * 12 + (s > 0 ? 2 : -1);
        const w = 6.5 + ((i + (s > 0 ? 1 : 0)) % 3) * 1.6;
        const h = 7 + ((i * 5 + (s > 0 ? 2 : 0)) % 6) * 1.7;
        const d = 8.5 + (i % 2) * 2.2;
        add(s * (9.4 + w / 2 + (i % 2) * 0.7), 0, z, w, h, d, i % 2 ? 'light' : 'mid');
      }
      for (let i = 0; i < 2; i++) add(s * 10.5, 0, s * (56 + i * 9), 9, 12 + i * 4, 9, 'dark'); // skyline caps
    }
    return out;
  }
  if (template === 'room') {
    add(0, 0, -4.3, 11.2, 3.2, 0.25, 'light');
    add(-5.55, 0, 0, 0.25, 3.2, 9, 'light');
    add(5.55, 0, 0, 0.25, 3.2, 9, 'light');
    add(0, 0, 4.3, 11.2, 3.2, 0.25, 'mid');
    add(-2.2, 0, -1.4, 1.7, 0.78, 0.85, 'dark'); // table block
    add(2.5, 0, -2.9, 2.4, 1.9, 0.7, 'mid'); // shelf block
    add(3.7, 0, 1.8, 0.9, 0.62, 1.5, 'mid'); // bench block
    return out;
  }
  if (template === 'studio') {
    add(0, 0, -4.2, 26, 5.2, 0.35, 'light');
    add(-7.2, 0, 0, 3.2, 0.5, 9, 'mid');
    add(7.2, 0, 0, 3.2, 0.5, 9, 'mid');
    return out;
  }
  return out;
}

export function starterSpec() {
  return normalizeSpec({
    title: 'Prévis 3D',
    template: 'street',
    ratio: '16:9',
    fps: 24,
    pins: [{ name: 'Personnage A', color: 'red', height: 1.75, x: 0, z: 0.6, yaw: 0 }],
    props: [{ name: 'Produit', color: '#dfa52a', x: 1.7, z: 1.9, w: 0.55, h: 0.7, d: 0.55, shape: 'box' }],
    shots: [
      { name: 'Plan large — travelling avant', duration: 3, from: { pos: [0, 1.85, 11], target: [0, 1.15, 0.4], lens: 32 }, to: { pos: [0, 1.55, 5.6], target: [0, 1.15, 0.4], lens: 35 }, ease: 'smooth' },
      { name: 'Orbite — présentation produit', duration: 3, from: { pos: [-4.2, 1.7, 2.8], target: [0.9, 1.0, 1.3], lens: 40 }, to: { pos: [4.2, 1.7, 2.8], target: [0.9, 1.0, 1.3], lens: 40 }, ease: 'smooth' },
    ],
  });
}

// Plain-text shot list + Seedance-ready summary for the side panel / clipboard.
export function previzShotList(spec) {
  const lines = [`# ${spec.title} — préviz 3D (${spec.ratio}, ${spec.fps} i/s, ${previzDuration(spec).toFixed(1)} s)`, ''];
  let acc = 0;
  spec.shots.forEach((sh, i) => {
    const fmt = (x) => `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, '0')}`;
    const move = sh.from.pos.every((v, k) => Math.abs(v - sh.to.pos[k]) < 0.01) && sh.from.lens === sh.to.lens && sh.from.target.every((v, k) => Math.abs(v - sh.to.target[k]) < 0.01) && Math.abs((sh.from.roll ?? 0) - (sh.to.roll ?? 0)) < 0.01
      ? `fixe, ${sh.from.lens} mm`
      : `mouvement caméra ${sh.from.pos.map((v) => v.toFixed(1)).join(', ')} → ${sh.to.pos.map((v) => v.toFixed(1)).join(', ')} (objectif ${sh.from.lens}→${sh.to.lens} mm${Math.abs((sh.from.roll ?? 0) - (sh.to.roll ?? 0)) > 0.01 ? `, roulis ${sh.from.roll ?? 0}→${sh.to.roll ?? 0}°` : ''})`;
    lines.push(`${i + 1}. **${sh.name}** — ${fmt(acc)}–${fmt(acc + sh.duration)} (${sh.duration.toFixed(1)} s) — ${move}${sh.shake ? ` — shake ${sh.shake}` : ''}`);
    acc += sh.duration;
  });
  if (spec.pins.length) lines.push('', `Pins : ${spec.pins.map((p) => `${p.name} (${p.color}${p.keys?.length ? `, ${p.keys.length} keyframes` : p.to ? ', en mouvement' : ''})`).join(' · ')}`);
  if (spec.props.length) lines.push(`Objets : ${spec.props.map((p) => p.name).join(' · ')}`);
  if (spec.background?.length) lines.push(`Fond : ${spec.background.map((k) => `${k.t.toFixed(1)} s ${k.color}`).join(' · ')}`);
  return lines.join('\n');
}

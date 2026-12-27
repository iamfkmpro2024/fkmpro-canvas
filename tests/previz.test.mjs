// Préviz 3D: shared scene spec (camera interpolation, roll, shake, dolly zoom, pin keyframes,
// background keys, lenses) and the server-side lossless PNG-frames → ffmpeg MP4 export pipeline.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'fkm-previz-test-'));
process.env.FKM_DATA = DATA;
const shared = await import('../src/shared/previz.js');
const previz = await import('../server/previz.mjs');
const store = await import('../server/store.mjs');

after(() => fs.rmSync(DATA, { recursive: true, force: true }));

const hasFfmpeg = spawnSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' }).status === 0;

function makePng(color, x) {
  const r = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', `color=c=${color}:s=480x270`, '-vf', `drawbox=x=${x}:y=60:w=60:h=120:color=white:t=fill`,
    '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
  ], { maxBuffer: 8 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr?.toString());
  return r.stdout;
}

test('scene spec: normalisation, timing, cameras, pins and lenses', () => {
  const spec = shared.starterSpec();
  assert.equal(spec.shots.length, 2);
  assert.equal(spec.pins[0].color, '#d94236');
  assert.equal(shared.previzDuration(spec), 6);
  const bad = shared.normalizeSpec({ template: 'nope', ratio: '4:3', fps: 99, pins: [{ name: 'A', height: 99, color: 'blue' }], shots: [{ duration: 500 }] });
  assert.equal(bad.template, 'street');
  assert.equal(bad.ratio, '16:9');
  assert.equal(bad.fps, 24);
  assert.equal(bad.pins[0].height, 2.4);
  assert.equal(bad.pins[0].color, '#3f7fd6');
  assert.equal(bad.shots[0].duration, 20);
  assert.equal(bad.shots[0].to.lens, bad.shots[0].from.lens);

  // camera interpolation between two shots + hard cut at the shot boundary
  const sp = shared.normalizeSpec({
    shots: [
      { name: 'A', duration: 2, ease: 'linear', from: { pos: [0, 2, 10], target: [0, 1, 0], lens: 35 }, to: { pos: [0, 2, 4], target: [0, 1, 0], lens: 50 } },
      { name: 'B', duration: 2, ease: 'smooth', from: { pos: [5, 2, 0], target: [0, 1, 0], lens: 28 }, to: { pos: [5, 2, 0], target: [0, 1, 0], lens: 28 } },
    ],
  });
  assert.equal(shared.previzDuration(sp), 4);
  const mid = shared.cameraAtTime(sp, 1);
  assert.equal(mid.index, 0);
  assert.deepEqual(mid.pos, [0, 2, 7]);
  assert.equal(mid.lens, 42.5);
  const cut = shared.cameraAtTime(sp, 2);
  assert.equal(cut.index, 1);
  assert.deepEqual(cut.pos, [5, 2, 0]);
  assert.equal(cut.lens, 28);
  assert.equal(shared.shotStartTime(sp, 1), 2);

  // pins: smooth walk across the clip, shortest yaw path
  const pin = { x: 0, z: 0, yaw: 350, to: { x: 4, z: 0, yaw: 10 } };
  const p0 = shared.pinPoseAt(pin, 0, 4);
  const pMid = shared.pinPoseAt(pin, 2, 4);
  const pEnd = shared.pinPoseAt(pin, 4, 4);
  assert.deepEqual(p0, { x: 0, y: 0, z: 0, yaw: 350, crouch: 1, tilt: 0 });
  assert.equal(pMid.x, 2);
  assert.equal(pMid.yaw, 0);
  assert.deepEqual(pEnd, { x: 4, y: 0, z: 0, yaw: 10, crouch: 1, tilt: 0 });
  assert.deepEqual(shared.pinPoseAt({ x: 1, z: 2, yaw: 30 }, 5, 4), { x: 1, y: 0, z: 2, yaw: 30, crouch: 1, tilt: 0 });

  // 36 mm sensor: 35 mm lens on 16:9 → ~32.3° vertical FOV; portrait keeps the same horizontal
  // field of view, so its vertical FOV is wider; a longer lens narrows the FOV.
  const fov35 = shared.lensToFov(35, 16 / 9);
  assert.ok(Math.abs((fov35 * 180) / Math.PI - 32.26) < 0.05, String((fov35 * 180) / Math.PI));
  assert.ok(shared.lensToFov(35, 9 / 16) > fov35);
  assert.ok(shared.lensToFov(70, 16 / 9) < fov35);

  // grey templates stay plain boxes; street has road + buildings; empty has none
  assert.equal(shared.templateBlocks('empty').length, 0);
  assert.ok(shared.templateBlocks('street').length > 10);
  assert.ok(shared.templateBlocks('room').length >= 6);
  assert.ok(shared.templateBlocks('street').every((b) => b.w > 0 && b.h > 0 && b.d > 0));
});

test('previz: roll/barrel roll, deterministic impact shake, dolly zoom and background keys', () => {
  // Roll interpolation (including a full 0→360 barrel roll, no shortest-path wrap)
  const roll = shared.normalizeSpec({
    shots: [{ duration: 2, ease: 'linear', from: { pos: [0, 2, 10], target: [0, 1, 0], lens: 35, roll: 0 }, to: { pos: [0, 2, 10], target: [0, 1, 0], lens: 35, roll: 360 } }],
  });
  assert.equal(shared.cameraAtTime(roll, 0).roll, 0);
  assert.equal(shared.cameraAtTime(roll, 1).roll, 180);
  assert.equal(shared.cameraAtTime(roll, 2).roll, 360);
  const dutch = shared.normalizeSpec({ shots: [{ duration: 1, from: { pos: [0, 2, 10], target: [0, 1, 0], roll: 12 }, to: { target: [0, 1, 0] } }] });
  assert.equal(dutch.shots[0].from.roll, 12);
  assert.equal(dutch.shots[0].to.roll, 12); // arrival inherits roll from departure when omitted

  // Impact shake: deterministic, decays, zero when shake = 0
  const calm = shared.normalizeSpec({ shots: [{ duration: 2, from: { pos: [0, 2, 10], target: [0, 1, 0], lens: 35 }, to: { pos: [0, 2, 10], target: [0, 1, 0], lens: 35 } }] });
  const shaken = shared.normalizeSpec({ shots: [{ duration: 2, shake: 1, from: { pos: [0, 2, 10], target: [0, 1, 0], lens: 35 }, to: { pos: [0, 2, 10], target: [0, 1, 0], lens: 35 } }] });
  assert.equal(calm.shots[0].shake, 0);
  const s1 = shared.cameraAtTime(shaken, 0.25);
  const s2 = shared.cameraAtTime(shaken, 0.25);
  assert.deepEqual(s1, s2, 'shake must be deterministic');
  assert.notDeepEqual(s1.pos, shared.cameraAtTime(calm, 0.25).pos);
  const early = shared.cameraAtTime(shaken, 0.05);
  const late = shared.cameraAtTime(shaken, 1.2);
  const base = shared.cameraAtTime(calm, 0.05).pos;
  const baseLate = shared.cameraAtTime(calm, 1.2).pos;
  const dEarly = Math.hypot(early.pos[0] - base[0], early.pos[1] - base[1], early.pos[2] - base[2]);
  const dLate = Math.hypot(late.pos[0] - baseLate[0], late.pos[1] - baseLate[1], late.pos[2] - baseLate[2]);
  assert.ok(dEarly > dLate * 2, `shake should decay (${dEarly} vs ${dLate})`);
  assert.ok(Math.abs(early.roll) > 0.01);

  // Dolly zoom: lens / distance to target stays constant → subject size preserved
  const from = { pos: [0, 1.7, 10], target: [0, 1, 0], lens: 35, roll: 10 };
  const to = shared.dollyZoomState(from, 70);
  assert.equal(to.lens, 70);
  assert.deepEqual(to.target, from.target);
  assert.equal(to.roll, 10);
  const dist = (c) => Math.hypot(c.pos[0] - c.target[0], c.pos[1] - c.target[1], c.pos[2] - c.target[2]);
  assert.ok(Math.abs(to.lens / dist(to) - from.lens / dist(from)) < 1e-3);
  const dzSpec = shared.normalizeSpec({ shots: [{ duration: 2, ease: 'linear', from, to }] });
  const midDz = shared.cameraAtTime(dzSpec, 1);
  assert.ok(Math.abs(midDz.lens / dist(midDz) - from.lens / dist(from)) < 1e-3);
  assert.ok(Math.abs(midDz.lens - 52.5) < 0.01);

  // Background keys: sorted, linear interpolation, cut to black, default null without keys
  const bgSpec = shared.normalizeSpec({ background: [{ t: 2, color: '#000000' }, { t: 0, color: '#ffffff' }] });
  assert.deepEqual(bgSpec.background, [{ t: 0, color: '#ffffff' }, { t: 2, color: '#000000' }]);
  assert.equal(shared.backgroundAtTime(bgSpec, 0), '#ffffff');
  assert.equal(shared.backgroundAtTime(bgSpec, 1), '#808080');
  assert.equal(shared.backgroundAtTime(bgSpec, 3), '#000000');
  assert.equal(shared.backgroundAtTime(shared.starterSpec(), 1), null);
});

test('pin keyframes: carry-forward fields, sorting, walk/jump/crouch/fall root poses', () => {
  const spec = shared.normalizeSpec({
    pins: [{
      name: 'Sam', x: 0, z: 0, yaw: 350, height: 1.8,
      keys: [
        { t: 2, x: 2, z: 2, yaw: 10, y: 1, crouch: 0.6, tilt: 45 },
        { t: 0, x: 0, z: 0, yaw: 350 },
      ],
    }],
  });
  const pin = spec.pins[0];
  assert.equal(pin.keys.length, 2);
  assert.deepEqual(pin.keys[0], { t: 0, x: 0, z: 0, yaw: 350, y: 0, crouch: 1, tilt: 0 });
  assert.deepEqual(pin.keys[1], { t: 2, x: 2, z: 2, yaw: 10, y: 1, crouch: 0.6, tilt: 45 });
  const mid = shared.pinPoseAt(pin, 1, 4);
  assert.equal(mid.x, 1);
  assert.equal(mid.z, 1);
  assert.equal(mid.yaw, 0); // shortest path 350 → 10 crosses 0
  assert.equal(mid.y, 0.5);
  assert.equal(mid.crouch, 0.8);
  assert.equal(mid.tilt, 22.5);
  const { t: _t0, ...pose0 } = pin.keys[0];
  const { t: _t1, ...pose1 } = pin.keys[1];
  assert.deepEqual(shared.pinPoseAt(pin, 0, 4), pose0);
  assert.deepEqual(shared.pinPoseAt(pin, 5, 4), pose1);
  // invalid values are clamped, missing fields inherit from the previous key
  const raw = shared.normalizeSpec({ pins: [{ keys: [{ t: 0, x: 1, yaw: 45 }, { t: 1, crouch: 9, y: -5 }] }] }).pins[0];
  assert.equal(raw.keys[1].x, 1);
  assert.equal(raw.keys[1].yaw, 45);
  assert.equal(raw.keys[1].crouch, 1.5);
  assert.equal(raw.keys[1].y, 0);
});

test('previz export streams lossless PNG frames to ffmpeg and stores an MP4 video asset', { skip: !hasFfmpeg && 'ffmpeg absent' }, async () => {
  const start = previz.previzStart({ width: 480, height: 270, fps: 24, name: 'Test prévis', canvasId: 'cv_previz123456', format: 'png' });
  assert.match(start.id, /^[a-f0-9]{16}$/);
  assert.equal(start.width, 480); assert.equal(start.height, 270);
  assert.equal(start.format, 'png');
  await assert.rejects(() => previz.previzFrame(start.id, Buffer.from('not a png')), /PNG/);
  await assert.rejects(() => previz.previzFrame('0000000000000000', makePng('0xbbbbbb', 10)), /introuvable/);
  await previz.previzFrame(start.id, makePng('0xbcbcb8', 10));
  await previz.previzFrame(start.id, makePng('0x8e8e8a', 120));
  await previz.previzFrame(start.id, makePng('0xd94236', 240));
  await previz.previzFrame(start.id, makePng('0x3f7fd6', 360));
  const asset = await previz.previzFinish(start.id);
  assert.equal(asset.kind, 'video');
  assert.equal(asset.mime, 'video/mp4');
  assert.equal(asset.name, 'Test prévis.mp4');
  assert.equal(asset.canvasId, 'cv_previz123456');
  assert.equal(asset.width, 480);
  assert.equal(asset.height, 270);
  assert.ok(Math.abs(asset.duration - 4 / 24) < 0.08, `duration ${asset.duration}`);
  const stored = store.getAsset(asset.id);
  const buf = fs.readFileSync(store.assetPath(stored));
  assert.equal(buf.toString('ascii', 4, 8), 'ftyp');
  assert.ok(buf.length > 500);
  // temp export session cleaned up
  assert.equal(fs.existsSync(path.join(DATA, 'previz', `${start.id}.mp4`)), false);
  // finishing twice / after cancel fails cleanly
  await assert.rejects(() => previz.previzFinish(start.id), /introuvable/);
  assert.deepEqual(previz.previzCancel('aaaaaaaaaaaaaaaa'), { ok: true });
});

test('agent exposes the open_previz client tool and the editor wires it to the studio', async () => {
  const agent = await import('../server/agent.mjs');
  const t = agent.TOOLS.open_previz;
  assert.equal(t.side, 'client');
  assert.ok(t.parameters.properties.spec);
  assert.deepEqual(t.parameters.required, ['spec']);
  assert.ok(agent.toolSchemas().some((s) => s.function.name === 'open_previz'));
  const editor = fs.readFileSync(new URL('../src/canvas/Editor.jsx', import.meta.url), 'utf8');
  const tools = fs.readFileSync(new URL('../src/canvas/useCanvasAgentTools.js', import.meta.url), 'utf8');
  assert.ok(tools.includes('open_previz: (a) =>'));
  assert.ok(tools.includes("setPreviz({ key: uid('pv'), spec: sp })"));
  assert.ok(editor.includes('useCanvasAgentTools'));
  assert.ok(editor.includes('Previz3D'));
  const shared = await import('../src/shared/skills.js');
  const tpl = shared.SKILL_TEMPLATES.find((s) => s.slug === '3d-previz');
  assert.ok(tpl, 'modèle de skill 3d-previz présent');
  assert.deepEqual(shared.checkSkill(tpl).errors, []);
  assert.match(tpl.body, /open_previz/);
  assert.match(tpl.body, /@Video1/);
});

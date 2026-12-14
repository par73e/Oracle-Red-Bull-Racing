import assert from 'node:assert/strict';
import { encodeSnapshot, decodeSnapshot, createExperiment } from '../src/experiments.js';

const toHash = obj => '#aero=' + btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

const sample = {
  state: {
    model: 'rb19',
    groundSpeed: 260,
    windAngle: -45,
    steer: 12,
    drs: 1,
    environment: 'silverstone',
    view: 'front',
    freeMode: true,
    flow: true,
    flowDensity: 125,
  },
  studioExt: {
    flowStyle: 'smoke',
    smokeRakeX: -0.35,
    sliceEnabled: true,
    sliceAxis: 'z',
    slicePosition: -1.2,
    sliceMetric: 'vorticity',
  },
  cameraPose: {
    position: [4.25, 1.85, 5.1],
    target: [0, 0.55, -0.2],
  },
  probe: {
    point: [0.68, 0.42, 0.35],
    normal: [0.98, 0.19, 0],
    viewDir: [0.8, 0.4, 0.4],
    allowMarch: true,
  },
};

const hash = encodeSnapshot(sample);
assert(hash.startsWith('#aero='), 'Encoded snapshot must start with #aero=');
const decoded = decodeSnapshot(hash);
assert.deepEqual(decoded, sample);

const strippedHash = encodeSnapshot({
  state: { ...sample.state, ambientWindMps: 12, drsCurrent: 0.4, injected: 'bad' },
  studioExt: { ...sample.studioExt, photoWatermark: false, extra: 1 },
  cameraPose: { ...sample.cameraPose, environment: 'wind' },
  probe: { point: [0.1, 0.48, 0.2], allowMarch: false, extraKey: 99 },
});
const strippedDecoded = decodeSnapshot(strippedHash);
assert.deepEqual(strippedDecoded.state, sample.state);
assert.deepEqual(strippedDecoded.studioExt, sample.studioExt);
assert.deepEqual(strippedDecoded.cameraPose, sample.cameraPose);
assert.deepEqual(strippedDecoded.probe, { point: [0.1, 0.48, 0.2], allowMarch: false });

const ySliceHash = encodeSnapshot({
  state: { model: 'rb16b', groundSpeed: 180, windAngle: 0, steer: 0, drs: 0 },
  studioExt: { sliceEnabled: true, sliceAxis: 'y', slicePosition: 0.18, sliceMetric: 'speed' },
  cameraPose: null,
  probe: null,
});
const ySliceDecoded = decodeSnapshot(ySliceHash);
assert.equal(ySliceDecoded.studioExt.sliceAxis, 'y');
assert.equal(ySliceDecoded.studioExt.slicePosition, 0.18);
assert.equal(ySliceDecoded.cameraPose, null);
assert.equal(ySliceDecoded.probe, null);

const badInputs = [
  null,
  undefined,
  123,
  '',
  '#other=abc',
  '#aero=',
  '#aero=!!!not-base64!!!',
  '#aero=' + 'a'.repeat(5000),
  toHash({ v: 2, state: { model: 'rb16b' } }),
  toHash({ v: 0, state: { model: 'rb16b' } }),
  toHash({ v: 1, state: { model: 'rb20' } }),
  toHash({ v: 1, state: { groundSpeed: 183 } }),
  toHash({ v: 1, state: { groundSpeed: 400 } }),
  toHash({ v: 1, state: { windAngle: 7 } }),
  toHash({ v: 1, state: { windAngle: -95 } }),
  toHash({ v: 1, state: { steer: 19 } }),
  toHash({ v: 1, state: { steer: 1.5 } }),
  toHash({ v: 1, state: { drs: 0.5 } }),
  toHash({ v: 1, state: { environment: 'raidillon' } }),
  toHash({ v: 1, state: { view: 'cockpit' } }),
  toHash({ v: 1, state: { flowDensity: 155 } }),
  toHash({ v: 1, state: { flowDensity: 12 } }),
  toHash({ v: 1, state: { unknown: true } }),
  toHash({ v: 1, studioExt: { flowStyle: 'ribbon' } }),
  toHash({ v: 1, studioExt: { smokeRakeX: 0.03 } }),
  toHash({ v: 1, studioExt: { smokeRakeX: 1.2 } }),
  toHash({ v: 1, studioExt: { sliceAxis: 'w' } }),
  toHash({ v: 1, studioExt: { sliceAxis: 'x', slicePosition: 2.5 } }),
  toHash({ v: 1, studioExt: { sliceMetric: 'pressure' } }),
  toHash({ v: 1, cameraPose: { position: [0, 0, 0], target: [0, 0, 0] } }),
  toHash({ v: 1, cameraPose: { position: [1, 2], target: [0, 0, 0] } }),
  toHash({ v: 1, probe: { point: [0, 0.5, 0] } }),
  toHash({ v: 1, probe: { point: [50, 0.5, 0], allowMarch: true } }),
  toHash({ v: 1, extraTop: 1 }),
];

for (const bad of badInputs) {
  assert.equal(decodeSnapshot(bad), null, `Expected null for malformed snapshot: ${String(bad).slice(0, 80)}`);
}

for (const axis of ['speed', 'yaw', 'drs', 'steer']) {
  const patches = [];
  const activeLog = [];
  const exp = createExperiment({
    apply: patch => patches.push(patch),
    onActive: flag => activeLog.push(flag),
    stepMs: 5,
  });
  assert.equal(exp.active, false);
  assert.equal(exp.start(axis), true);
  assert.equal(exp.active, true);
  await wait(160);
  assert.equal(exp.active, false, `${axis} experiment must auto-stop in finite time`);
  assert.deepEqual(activeLog, [true, false]);
  assert(patches.length >= 3, `${axis} experiment must emit discrete steps`);
  for (const patch of patches) {
    const keys = Object.keys(patch);
    assert.equal(keys.length, 1);
    const [k] = keys;
    const v = patch[k];
    if (axis === 'speed') {
      assert.equal(k, 'groundSpeed');
      assert(v >= 0 && v <= 350 && v % 5 === 0);
    } else if (axis === 'yaw') {
      assert.equal(k, 'windAngle');
      assert(v >= -90 && v <= 90 && v % 5 === 0);
    } else if (axis === 'drs') {
      assert.equal(k, 'drs');
      assert(v === 0 || v === 1);
    } else if (axis === 'steer') {
      assert.equal(k, 'steer');
      assert(Number.isInteger(v) && v >= -18 && v <= 18);
    }
  }
}

{
  const patches = [];
  const activeLog = [];
  const exp = createExperiment({
    apply: patch => patches.push(patch),
    onActive: flag => activeLog.push(flag),
    stepMs: 25,
  });
  assert.equal(exp.start('unknown'), false);
  assert.equal(exp.active, false);

  assert.equal(exp.start('speed'), true);
  await wait(10);
  assert.equal(exp.start('drs'), true);
  await wait(10);
  exp.stop();
  const countAtStop = patches.length;
  assert.equal(exp.active, false);
  await wait(120);
  assert.equal(patches.length, countAtStop, 'No lingering callbacks after stop()');
  assert.deepEqual(activeLog, [true, false]);
  exp.stop();
  assert.deepEqual(activeLog, [true, false]);
}

console.log('Experiment snapshot roundtrip, strict validation, 4-axis sweeps, repeat start, and stop cancellation passed');

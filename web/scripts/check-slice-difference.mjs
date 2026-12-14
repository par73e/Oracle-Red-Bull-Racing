import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import * as T from 'three';
import { computeBoundsTree, acceleratedRaycast } from 'three-mesh-bvh';
import { loadGeometry } from './geometry-loader.mjs';
import { bindRig, applyRig } from '../src/rig.js';
import { describeModel, snapshotRig } from '../src/flow-worker-protocol.js';
import { captureCondition } from '../src/flow-condition.js';
import { readCatalog } from '../src/flow-catalog.js';
import { FlowSlice } from '../src/flow-slice.js';
import { differenceSlice, DELTA_RANGE_MPS } from '../src/slice-difference.js';
import { createSliceCoordinator } from '../src/slice-coordinator.js';

T.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
T.Mesh.prototype.raycast = acceleratedRaycast;

function makeDeltaSlice({
  axis = 'x',
  position = 0,
  width = 5,
  height = 1,
  bounds = { uMin: -2, uMax: 2, vMin: 0, vMax: 1 },
  samples,
  validMask,
  pairKey = 'pair-1',
  metric = 'delta',
}) {
  return {
    axis,
    position,
    metric,
    width,
    height,
    bounds,
    samples: Float32Array.from(samples),
    validMask: Uint8Array.from(validMask ?? samples.map(() => 1)),
    pairKey,
  };
}

function pixelAt(rgba, idx) {
  const o = idx * 4;
  return [rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]];
}

{
  const main = makeDeltaSlice({ width: 7, height: 1, samples: [70, 60, 50, 40, 30, 85, 15] });
  const peer = makeDeltaSlice({ width: 7, height: 1, samples: [50, 50, 50, 50, 50, 50, 50] });
  const diff = differenceSlice(main, peer);
  assert(diff && diff.rgba instanceof Uint8Array);
  assert.equal(diff.metric, 'delta');
  assert.equal(diff.pairKey, 'pair-1');
  assert.equal(diff.rangeMps, DELTA_RANGE_MPS);

  const pPos20 = pixelAt(diff.rgba, 0);
  const pPos10 = pixelAt(diff.rgba, 1);
  const pZero = pixelAt(diff.rgba, 2);
  const pNeg10 = pixelAt(diff.rgba, 3);
  const pNeg20 = pixelAt(diff.rgba, 4);
  const pPos35 = pixelAt(diff.rgba, 5);
  const pNeg35 = pixelAt(diff.rgba, 6);

  assert(pPos20[0] > pPos20[2] + 150 && pPos20[3] >= 220, '+20 m/s must be strong red');
  assert(pPos10[0] > pPos10[2] + 60 && pPos10[3] > pZero[3], '+10 m/s must be red and more opaque than zero');
  assert(Math.abs(pZero[0] - pZero[2]) <= 10 && pZero[3] <= 40, '0 m/s must be neutral and low alpha');
  assert(pNeg10[2] > pNeg10[0] + 60 && pNeg10[3] > pZero[3], '-10 m/s must be blue and more opaque than zero');
  assert(pNeg20[2] > pNeg20[0] + 150 && pNeg20[3] >= 220, '-20 m/s must be strong blue');
  assert.deepEqual(pPos35, pPos20, '+35 m/s must clamp to +20 m/s');
  assert.deepEqual(pNeg35, pNeg20, '-35 m/s must clamp to -20 m/s');
}

{
  const mainW = 5, mainH = 3;
  const mainSamples = [];
  for (let iv = 0; iv < mainH; iv++) {
    for (let iu = 0; iu < mainW; iu++) {
      const u = -2 + iu;
      mainSamples.push(30 + u * 4);
    }
  }
  const peerW = 9, peerH = 5;
  const peerSamples = [];
  for (let iv = 0; iv < peerH; iv++) {
    for (let iu = 0; iu < peerW; iu++) {
      const u = -1 + (iu / (peerW - 1)) * 4;
      peerSamples.push(20 + u * 4);
    }
  }
  const main = makeDeltaSlice({
    width: mainW, height: mainH,
    bounds: { uMin: -2, uMax: 2, vMin: 0, vMax: 2 },
    samples: mainSamples,
  });
  const peer = makeDeltaSlice({
    width: peerW, height: peerH,
    bounds: { uMin: -1, uMax: 3, vMin: 0, vMax: 2 },
    samples: peerSamples,
  });
  const diff = differenceSlice(main, peer);
  assert(diff);
  assert.equal(pixelAt(diff.rgba, 0)[3], 0, 'Pixel at u=-2 outside peer bounds must be transparent');
  const overlapA = pixelAt(diff.rgba, 1);
  const overlapB = pixelAt(diff.rgba, 4);
  assert(overlapA[0] > overlapA[2] + 60 && overlapA[3] > 100, 'Overlap pixel at u=-1 must reflect +10 m/s red');
  assert.deepEqual(overlapA, overlapB, 'Uniform +10 m/s physical difference across heterogeneous grids must match');
}

{
  const main = makeDeltaSlice({
    width: 4, height: 1,
    samples: [60, 60, 60, 60],
    validMask: [1, 1, 0, 0],
  });
  const peer = makeDeltaSlice({
    width: 4, height: 1,
    samples: [40, 40, 40, 40],
    validMask: [1, 0, 1, 0],
  });
  const diff = differenceSlice(main, peer);
  assert(diff);
  assert(pixelAt(diff.rgba, 0)[3] > 200, 'Valid in both must be visible');
  assert.equal(pixelAt(diff.rgba, 1)[3], 0, 'Valid only in main must be masked out');
  assert.equal(pixelAt(diff.rgba, 2)[3], 0, 'Valid only in peer must be masked out');
  assert.equal(pixelAt(diff.rgba, 3)[3], 0, 'Invalid in both must be masked out');
}

{
  const a = makeDeltaSlice({ width: 3, height: 1, samples: [50, 50, 50], pairKey: 'k1' });
  const b = makeDeltaSlice({ width: 3, height: 1, samples: [40, 40, 40], pairKey: 'k2' });
  assert.equal(differenceSlice(a, b), null, 'Mismatched pairKey must be rejected');
  assert.equal(differenceSlice(makeDeltaSlice({ width: 3, height: 1, samples: [50, 50, 50], pairKey: null }), a), null, 'Null pairKey must be rejected');
  assert.equal(differenceSlice(a, makeDeltaSlice({ width: 3, height: 1, samples: [40, 40, 40], pairKey: 'k1', axis: 'z' })), null, 'Mismatched axis must be rejected');
  assert.equal(differenceSlice(a, makeDeltaSlice({ width: 3, height: 1, samples: [40, 40, 40], pairKey: 'k1', position: 0.25 })), null, 'Mismatched position must be rejected');
  assert.equal(differenceSlice(a, makeDeltaSlice({ width: 3, height: 1, samples: [40, 40, 40], pairKey: 'k1', bounds: { uMin: 5, uMax: 8, vMin: 0, vMax: 1 } })), null, 'Non-overlapping bounds must be rejected');
  assert.equal(differenceSlice(a, makeDeltaSlice({ width: 3, height: 1, samples: [40, 40, 40], pairKey: 'k1', metric: 'speed' })), null, 'Non-delta metric must be rejected');
}

const publicFile = file => new URL(`../public${file}`, import.meta.url);

async function bootWorkerForCar(car) {
  const catalog = readCatalog(JSON.parse(await fs.readFile(publicFile(`/flow/${car}/display/manifest.json`), 'utf8')), car);
  const baseNode = catalog.byId.get('base');
  const [raw, mask] = await Promise.all([fs.readFile(publicFile(baseNode.file)), fs.readFile(publicFile(baseNode.mask))]);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const field = {
    id: baseNode.id,
    velocity: Float32Array.from({ length: raw.byteLength / 2 }, (_, i) => view.getInt16(i * 2, true) * baseNode.scale),
    mask: new Uint8Array(mask),
  };
  const { model, config } = await loadGeometry(car);
  const rig = bindRig(model, config);
  model.traverse(item => { if (item.isMesh) { item.geometry.computeBoundsTree(); item.material.side = T.DoubleSide; } });
  applyRig(rig, { steer: 0, drs: 0, spin: 0 });
  model.updateMatrixWorld(true);

  const worker = new Worker(new URL('./flow-worker-node.mjs', import.meta.url));
  const request = message => new Promise((resolve, reject) => {
    const fail = err => { worker.off('message', done); reject(err); };
    const done = reply => {
      worker.off('error', fail);
      if (reply.type === 'error') reject(new Error(reply.message));
      else resolve(reply);
    };
    worker.once('message', done);
    worker.once('error', fail);
    worker.postMessage(message);
  });

  const { meshes, description } = describeModel(rig);
  const versions = meshes.map(m => m.geometry.attributes.position.version);
  await request({ type: 'init', car, meshes: description });

  const condition = captureCondition({ model: car, groundSpeed: 180, windAngle: 0, steer: 0, drs: 0, drsCurrent: 0, flowDensity: 100 });
  const initRes = await request({
    type: 'compute',
    id: 1,
    key: `${car}-base`,
    condition,
    grid: catalog.grids[baseNode.grid],
    sources: [{ id: baseNode.id, weight: 1 }],
    deltas: [],
    fields: [field],
    smoke: false,
    slice: { axis: 'x', position: 0, metric: 'speed', refSpeedMps: 50 },
    rig: snapshotRig(rig, meshes, versions),
  });

  return { worker, request, initRes };
}

const [w19, w16] = await Promise.all([bootWorkerForCar('rb19'), bootWorkerForCar('rb16b')]);
try {
  assert(w19.initRes.slice?.rgba instanceof Uint8Array);
  assert.equal(w19.initRes.slice.samples, undefined, 'Regular speed slice must not allocate raw samples');
  assert.equal(w19.initRes.slice.validMask, undefined, 'Regular speed slice must not allocate validMask');

  const pairKey = 'rb19-vs-rb16b:180:x:0';
  const [d19, d16] = await Promise.all([
    w19.request({ type: 'slice', id: 2, slice: { axis: 'x', position: 0, metric: 'delta', refSpeedMps: 50, pairKey } }),
    w16.request({ type: 'slice', id: 2, slice: { axis: 'x', position: 0, metric: 'delta', refSpeedMps: 50, pairKey } }),
  ]);

  for (const res of [d19, d16]) {
    assert.equal(res.slice.metric, 'delta');
    assert.equal(res.slice.pairKey, pairKey);
    assert(res.slice.samples instanceof Float32Array);
    assert(res.slice.validMask instanceof Uint8Array);
    assert.equal(res.slice.rgba, undefined, 'Delta worker slice must return raw samples without RGBA');
  }

  const diff = differenceSlice(d19.slice, d16.slice);
  assert(diff && diff.rgba instanceof Uint8Array);
  let visible = 0, cutout = 0, red = 0, blue = 0;
  for (let i = 0; i < diff.rgba.length; i += 4) {
    const r = diff.rgba[i], b = diff.rgba[i + 2], a = diff.rgba[i + 3];
    if (a === 0) { cutout++; continue; }
    visible++;
    if (r > b + 20) red++;
    else if (b > r + 20) blue++;
  }
  assert(visible > 1500 && cutout > 30, `Expected fluid (${visible}) and cutout (${cutout}) pixels`);
  assert(red > 20 && blue > 20, `Expected both positive red (${red}) and negative blue (${blue}) speed deltas between RB19 and RB16B`);

  const group = new T.Group();
  const flowSlice = new FlowSlice(group);
  flowSlice.applyResult(diff);
  assert.equal(flowSlice.hasData, true);
  assert.equal(flowSlice.group.visible, true);
  assert.equal(flowSlice.lastMetric, 'delta');
  assert.equal(flowSlice.lastPairKey, pairKey);
  flowSlice.dispose();

  const edgeReply = await w19.request({
    type: 'slice',
    id: 4,
    slice: { axis: 'x', position: 1.5, metric: 'speed', refSpeedMps: 50 },
  });
  assert.equal(edgeReply.slice.requestedPosition, 1.5);
  assert(Number.isFinite(edgeReply.slice.position) && edgeReply.slice.position <= 1.5);
  assert.equal(d19.slice.requestedPosition, 0);

  console.log(`Slice difference checks passed: visible=${visible}, cutout=${cutout}, red=${red}, blue=${blue}, grid=${diff.width}x${diff.height}`);
} finally {
  await Promise.all([w19.worker.terminate(), w16.worker.terminate()]);
}

{
  function makeMockSlice() {
    return {
      hasData: false,
      visible: false,
      lastMetric: null,
      lastPairKey: null,
      lastAxis: null,
      lastPosition: null,
      applyResult(res) {
        this.hasData = Boolean(res);
        this.visible = Boolean(res);
        this.lastMetric = res?.metric ?? null;
        this.lastPairKey = res?.pairKey ?? null;
        this.lastAxis = res?.axis ?? null;
        this.lastPosition = res?.position ?? null;
      },
      clear() {
        this.hasData = false;
        this.visible = false;
        this.lastMetric = null;
        this.lastPairKey = null;
        this.lastAxis = null;
        this.lastPosition = null;
      },
      setVisible(flag) {
        this.visible = Boolean(flag && this.hasData);
      },
    };
  }

  function makeMockSession(carId, condition) {
    const slice = makeMockSlice();
    const requests = [];
    return {
      carId,
      publishedCondition: condition,
      slice,
      requests,
      requestSlice(req) {
        requests.push(req);
        return true;
      },
      setSliceVisible(flag) {
        slice.setVisible(flag);
      },
    };
  }

  function makeNormalSlice({ axis = 'x', position = 0, requestedPosition, metric = 'speed', fillByte = 180 }) {
    const slice = {
      axis,
      position,
      metric,
      width: 2,
      height: 1,
      bounds: { uMin: -1, uMax: 1, vMin: 0, vMax: 1 },
      rgba: Uint8Array.from([fillByte, 120, 90, 220, fillByte, 120, 90, 220]),
    };
    if (requestedPosition !== undefined) slice.requestedPosition = requestedPosition;
    return slice;
  }

  const studioExt = {
    sliceEnabled: true,
    sliceAxis: 'x',
    slicePosition: 0,
    sliceMetric: 'speed',
  };
  const condMain180 = captureCondition({ model: 'rb16b', groundSpeed: 180, windAngle: 0, steer: 0, drs: 0, drsCurrent: 0, flowDensity: 100 });
  const condPeer180 = captureCondition({ model: 'rb19', groundSpeed: 180, windAngle: 0, steer: 0, drs: 0, drsCurrent: 0, flowDensity: 100 });
  const condPeer240 = captureCondition({ model: 'rb19', groundSpeed: 240, windAngle: 0, steer: 0, drs: 0, drsCurrent: 0, flowDensity: 100 });

  const mainSession = makeMockSession('rb16b', condMain180);
  let peerSession = makeMockSession('rb19', condPeer180);
  let curtainActive = true;
  let mainStill = false;
  let peerStill = false;
  const legendEl = { hidden: true };
  const metricEvents = [];

  const coordinator = createSliceCoordinator({
    studioExt,
    getMainSession: () => mainSession,
    getPeerSession: () => peerSession,
    getMainSpeedKmh: () => (mainStill ? 0 : mainSession.publishedCondition.speed),
    getPeerSpeedKmh: () => (peerStill ? 0 : peerSession?.publishedCondition.speed ?? 0),
    isCurtainActive: () => curtainActive,
    isMainStill: () => mainStill,
    isPeerStill: () => peerStill,
    legendEl,
    onMetricChange: nextMetric => metricEvents.push(nextMetric),
  });

  const failures = [];
  const checkCase = (caseName, runner) => {
    try {
      runner();
    } catch (error) {
      failures.push(`${caseName}: ${error.message}`);
    }
  };

  assert.equal(coordinator.setMetric('delta'), true);
  const pairKeyInitial = mainSession.requests.at(-1)?.pairKey;
  assert(pairKeyInitial);
  const deltaMain1 = makeDeltaSlice({ axis: 'x', position: 0, width: 4, height: 1, samples: [65, 60, 55, 50], pairKey: pairKeyInitial });
  const deltaPeer1 = makeDeltaSlice({ axis: 'x', position: 0, width: 4, height: 1, samples: [50, 50, 50, 50], pairKey: pairKeyInitial });
  coordinator.onSliceResult(false, deltaMain1);
  coordinator.onSliceResult(true, deltaPeer1);
  assert.equal(mainSession.slice.hasData, true);
  assert.equal(peerSession.slice.hasData, true);
  assert.equal(coordinator.getDiagnostics().deltaReady, true);

  checkCase('delta-position-change-clears-stale-slice', () => {
    studioExt.slicePosition = 0.4;
    coordinator.requestAll();
    const pairKeyMoved = mainSession.requests.at(-1)?.pairKey;
    assert.notEqual(pairKeyMoved, pairKeyInitial);
    assert.equal(mainSession.slice.hasData, false, 'Main slice must clear stale delta before new position pair arrives');
    assert.equal(peerSession.slice.hasData, false, 'Peer slice must clear stale delta before new position pair arrives');
    coordinator.onSliceResult(false, makeDeltaSlice({ axis: 'x', position: 0.4, width: 4, height: 1, samples: [62, 58, 54, 50], pairKey: pairKeyMoved }));
    coordinator.onSliceResult(true, makeDeltaSlice({ axis: 'x', position: 0.4, width: 4, height: 1, samples: [50, 50, 50, 50], pairKey: pairKeyMoved }));
    assert.equal(mainSession.slice.hasData, true);
    assert.equal(coordinator.getDiagnostics().deltaReady, true);
  });

  checkCase('delta-condition-change-clears-stale-slice', () => {
    const prevKey = coordinator.getDiagnostics().deltaPairKey;
    peerSession.publishedCondition = condPeer240;
    coordinator.onFieldUpdated(true);
    const nextKey = mainSession.requests.at(-1)?.pairKey;
    assert.notEqual(nextKey, prevKey);
    assert.equal(mainSession.slice.hasData, false, 'Main slice must clear stale delta when peer publishedCondition changes');
    assert.equal(peerSession.slice.hasData, false, 'Peer slice must clear stale delta when peer publishedCondition changes');
    coordinator.onSliceResult(false, makeDeltaSlice({ axis: 'x', position: 0.4, width: 4, height: 1, samples: [70, 65, 60, 55], pairKey: nextKey }));
    coordinator.onSliceResult(true, makeDeltaSlice({ axis: 'x', position: 0.4, width: 4, height: 1, samples: [50, 50, 50, 50], pairKey: nextKey }));
    assert.equal(coordinator.getDiagnostics().deltaReady, true);
  });

  checkCase('stale-delta-reply-must-not-clear-speed-slice', () => {
    const staleDeltaKey = coordinator.getDiagnostics().deltaPairKey;
    coordinator.setMetric('speed');
    coordinator.onSliceResult(false, makeNormalSlice({ axis: 'x', position: 0.4, metric: 'speed', fillByte: 200 }));
    coordinator.onSliceResult(true, makeNormalSlice({ axis: 'x', position: 0.4, metric: 'speed', fillByte: 190 }));
    assert.equal(mainSession.slice.hasData, true);
    assert.equal(mainSession.slice.lastMetric, 'speed');
    coordinator.onSliceResult(false, makeDeltaSlice({ axis: 'x', position: 0.4, width: 4, height: 1, samples: [60, 60, 60, 60], pairKey: staleDeltaKey }));
    assert.equal(mainSession.slice.hasData, true, 'Late stale delta reply must not wipe fresh speed slice on main');
    assert.equal(peerSession.slice.hasData, true, 'Late stale delta reply must not wipe fresh speed slice on peer');
    assert.equal(mainSession.slice.lastMetric, 'speed');
  });

  checkCase('stale-normal-axis-position-metric-ignored', () => {
    coordinator.setMetric('speed');
    studioExt.sliceAxis = 'x';
    studioExt.slicePosition = 0.4;
    coordinator.onSliceResult(false, makeNormalSlice({ axis: 'x', position: 0.4, metric: 'speed', fillByte: 210 }));
    assert.equal(mainSession.slice.lastAxis, 'x');
    assert.equal(mainSession.slice.lastPosition, 0.4);
    assert.equal(mainSession.slice.lastMetric, 'speed');

    coordinator.onSliceResult(false, makeNormalSlice({ axis: 'z', position: 0.4, metric: 'speed', fillByte: 10 }));
    assert.equal(mainSession.slice.lastAxis, 'x', 'Stale slice with old axis must be ignored');

    coordinator.onSliceResult(false, makeNormalSlice({ axis: 'x', position: -0.5, metric: 'speed', fillByte: 20 }));
    assert.equal(mainSession.slice.lastPosition, 0.4, 'Stale slice with old position must be ignored');

    coordinator.onSliceResult(false, makeNormalSlice({ axis: 'x', position: 0.4, metric: 'vorticity', fillByte: 30 }));
    assert.equal(mainSession.slice.lastMetric, 'speed', 'Stale slice with old metric must be ignored');
  });

  checkCase('edge-clamped-accepted-adjacent-stale-rejected', () => {
    coordinator.setMetric('speed');
    studioExt.sliceAxis = 'x';
    studioExt.slicePosition = 1.5;
    coordinator.onSliceResult(false, makeNormalSlice({ axis: 'x', position: 1.42, requestedPosition: 1.5, metric: 'speed', fillByte: 215 }));
    assert.equal(mainSession.slice.lastPosition, 1.42, 'Legitimate clamped edge slice must be accepted with real clamped position');

    coordinator.onSliceResult(false, makeNormalSlice({ axis: 'x', position: 1.45, requestedPosition: 1.45, metric: 'speed', fillByte: 40 }));
    assert.equal(mainSession.slice.lastPosition, 1.42, 'Adjacent edge stale slice (1.45 vs 1.50) must be rejected');

    coordinator.onSliceResult(false, makeNormalSlice({ axis: 'x', position: 1.45, metric: 'speed', fillByte: 45 }));
    assert.equal(mainSession.slice.lastPosition, 1.42, 'Legacy format stale slice without requestedPosition must be rejected');

    studioExt.slicePosition = 0.4;
  });

  checkCase('still-and-curtain-exit-recovery', () => {
    coordinator.setMetric('delta');
    const keyBeforeStill = mainSession.requests.at(-1)?.pairKey;
    coordinator.onSliceResult(false, makeDeltaSlice({ axis: 'x', position: 0.4, width: 4, height: 1, samples: [64, 60, 56, 52], pairKey: keyBeforeStill }));
    coordinator.onSliceResult(true, makeDeltaSlice({ axis: 'x', position: 0.4, width: 4, height: 1, samples: [50, 50, 50, 50], pairKey: keyBeforeStill }));
    assert.equal(coordinator.getDiagnostics().deltaReady, true);

    mainStill = true;
    coordinator.onStill(false);
    assert.equal(mainSession.slice.hasData, false);
    assert.equal(peerSession.slice.hasData, false);
    assert.equal(coordinator.getDiagnostics().deltaReady, false);

    mainStill = false;
    coordinator.onFieldUpdated(false);
    const keyAfterStill = mainSession.requests.at(-1)?.pairKey;
    assert(keyAfterStill);
    coordinator.onSliceResult(false, makeDeltaSlice({ axis: 'x', position: 0.4, width: 4, height: 1, samples: [64, 60, 56, 52], pairKey: keyAfterStill }));
    coordinator.onSliceResult(true, makeDeltaSlice({ axis: 'x', position: 0.4, width: 4, height: 1, samples: [50, 50, 50, 50], pairKey: keyAfterStill }));
    assert.equal(coordinator.getDiagnostics().deltaReady, true);

    const beforeExitRequests = mainSession.requests.length;
    curtainActive = false;
    peerSession = null;
    coordinator.onCurtainExit();
    assert.equal(studioExt.sliceMetric, 'speed');
    assert.equal(legendEl.hidden, true);
    assert.equal(mainSession.slice.hasData, false);
    assert.equal(mainSession.requests.length, beforeExitRequests + 1);
    assert.equal(mainSession.requests.at(-1)?.metric, 'speed');
    coordinator.onSliceResult(false, makeNormalSlice({ axis: 'x', position: 0.4, metric: 'speed', fillByte: 220 }));
    assert.equal(mainSession.slice.hasData, true);
    assert.equal(mainSession.slice.lastMetric, 'speed');
  });

  if (failures.length) {
    throw new Error(`SliceCoordinator regressions detected (${failures.length}):\n- ${failures.join('\n- ')}`);
  }
  console.log('SliceCoordinator deterministic regressions passed');
}

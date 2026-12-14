import assert from 'node:assert/strict';
import * as T from 'three';
import { FlowJobs } from '../src/flow-jobs.js';
import { captureCondition, conditionKey, resolveRelativeWind } from '../src/flow-condition.js';

class TestWorker {
  messages = [];
  terminate() { this.terminated = true; }
  postMessage(message) { this.messages.push(message); }
  emit(data) { this.onmessage({ data }); }
  get job() { return this.messages.findLast(message => message.type === 'compute'); }
}
globalThis.Worker = TestWorker;
const initial = { model: 'rb19', groundSpeed: 10, ambientWindMps: 0, windAngle: 0, steer: 0,
  drs: 0, drsCurrent: 0, flow: true, flowDensity: 100 };
assert.equal(resolveRelativeWind({ groundSpeed: 180, ambientWindMps: 0, windAngle: 90 }).effWindAngleDeg, 90);
assert.equal(resolveRelativeWind({ groundSpeed: 180, ambientWindMps: 15, windAngle: 90 }).effWindAngleDeg, 90);
assert.equal(resolveRelativeWind({ groundSpeed: 350, ambientWindMps: 15 }).relSpeedKmh, 404);
assert.equal(conditionKey(captureCondition(initial)), conditionKey(captureCondition({ ...initial, drs: 1 })));
assert.notEqual(conditionKey(captureCondition(initial)), conditionKey(captureCondition({ ...initial, windAngle: -45 })));

const makeLayer = () => ({ group: {}, lines: {}, geometry: new T.BufferGeometry() });
const layers = { whole: makeLayer(), bottom: makeLayer(), side: makeLayer() };
const state = { ...initial };
const rig = { model: new T.Group(), config: { id: 'rb19' }, wheels: {} };
let status, mode = 'exact';
const catalog = { car: 'rb19', select() { return mode !== 'exact' ? { mode } : {
  mode, sources: [{ node: { id: 'test' }, weight: 1 }], fields: [], forces: { drag: 12 },
}; } };
const jobs = new FlowJobs(catalog, layers, value => status = value);
const update = (at, patch) => { Object.assign(state, patch); jobs.update(state, rig, at); };
function complete(worker, job) {
  const reply = { lines: 1, attributes: { position: new Float32Array([job.condition.drs, 0, 0]) } };
  worker.emit({ type: 'result', id: job.id, key: job.key, cachedKeys: ['test'], layers: { whole: reply, bottom: reply, side: reply } });
}
const visible = count => assert.equal(Object.values(layers).filter(layer => layer.group.visible).length, count);
update(100);
const firstWorker = jobs.worker;
visible(0);
firstWorker.emit({ type: 'ready' });
update(120);
complete(firstWorker, firstWorker.job);
update(140);
assert.equal(status, '已求解 CFD 工况');
visible(3);
const first = firstWorker.job;
update(160, { drs: 1 });
assert.equal(firstWorker.job, first, 'Target command with fixed actual DRS does not retrace');
update(180, { drsCurrent: .25 });
const intermediate = firstWorker.job;
assert.match(status, /上一工况/);
visible(3);
update(200, { drsCurrent: .75 });
assert.equal(firstWorker.job, intermediate);
complete(firstWorker, intermediate);
update(220, { drsCurrent: 1 });
assert.equal(jobs.presented.condition.drs, 0, 'An outdated intermediate job cannot replace the currently presented result');
assert.equal(firstWorker.job.condition.drs, 1);
complete(firstWorker, firstWorker.job);
update(230, { drsCurrent: .96 });
assert.equal(jobs.presented.condition.drs, 1, 'A nearby completed trace replaces the more distant preview');
assert.match(status, /上一工况/);
visible(3);
complete(firstWorker, firstWorker.job);
update(240, { drsCurrent: 1 });
assert.equal(jobs.presented.condition.drs, 1);
assert(Object.values(layers).every(layer => layer.geometry.getAttribute('position').array[0] === 1));
mode = 'loading';
update(260, { groundSpeed: 15 });
visible(3);
update(580, { groundSpeed: 20 });
visible(3);
update(800, { groundSpeed: 25 });
visible(0);
mode = 'unsupported';
update(820);
visible(0);
assert.match(status, /暂无 CFD 覆盖/);
mode = 'error';
update(840);
assert.match(status, /请重试/);
mode = 'exact';
update(860);
const orphan = firstWorker.job;
jobs.reset();
complete(firstWorker, orphan);
update(880, { model: 'rb16b' });
assert(firstWorker.terminated);
visible(0);
assert.equal(jobs.result, null);
assert.equal(jobs.presented, null);

// Live multi-axis drag: intermediate speed, steer, and density traces publish immediately
// without discarding, and uncached yaw sweeps activate instant preview with fetch deferral.
const previewCalls = [];
const mockPreview = {
  visible: false,
  hide() { this.visible = false; },
  update(cond) { this.visible = true; previewCalls.push(cond.effWindAngle); },
};
let deferFlags = [];
let dragMode = 'exact';
const dragCatalog = {
  car: 'rb19',
  prewarmed: 0,
  prewarmCore() { this.prewarmed++; },
  select(cond, opts = {}) {
    deferFlags.push(Boolean(opts.deferFetch));
    return dragMode !== 'exact' ? { mode: dragMode } : {
      mode: dragMode, sources: [{ node: { id: 'test' }, weight: 1 }], fields: [], forces: { drag: 12 },
    };
  },
};
const dragLayers = { whole: makeLayer(), bottom: makeLayer(), side: makeLayer() };
let dragStatus = '';
const dragJobs = new FlowJobs(dragCatalog, dragLayers, v => dragStatus = v, mockPreview);
const dragState = { ...initial, groundSpeed: 180 };
const dragUpdate = (at, patch = {}) => { Object.assign(dragState, patch); dragJobs.update(dragState, rig, at); };
dragUpdate(1000);
const w2 = dragJobs.worker;
w2.emit({ type: 'ready' });
dragUpdate(1010);
complete(w2, w2.job);
dragUpdate(1020);
assert.equal(dragJobs.presented.condition.speed, 180);
assert.equal(mockPreview.visible, false);
assert(dragCatalog.prewarmed >= 1, 'Core prewarm triggers once baseline frame settles');

// Continuous speed drag: 180 -> 210 (job starts) -> 240 (210 finishes and MUST publish live!)
dragUpdate(1040, { groundSpeed: 210 });
const speedMidJob = w2.job;
assert.equal(speedMidJob.condition.speed, 210);
complete(w2, speedMidJob);
dragUpdate(1060, { groundSpeed: 240 });
assert.equal(dragJobs.presented.condition.speed, 210, 'Intermediate speed trace publishes live while dragging');
assert.equal(dragLayers.whole.group.visible, true);
assert.equal(mockPreview.visible, false);

// Continuous steer drag: 0 -> 8 (job starts) -> 16 (8 finishes and MUST publish live!)
complete(w2, w2.job);
dragUpdate(1080, { groundSpeed: 240 });
dragUpdate(1100, { steer: 8 });
const steerMidJob = w2.job;
complete(w2, steerMidJob);
dragUpdate(1120, { steer: 16 });
assert.equal(dragJobs.presented.condition.steer, 8, 'Intermediate steer trace publishes live while dragging');

// Continuous density drag: 100 -> 60 (job starts) -> 30 (60 finishes and MUST publish live!)
complete(w2, w2.job);
dragUpdate(1140, { steer: 16 });
dragUpdate(1160, { flowDensity: 60 });
const densityMidJob = w2.job;
complete(w2, densityMidJob);
dragUpdate(1180, { flowDensity: 30 });
assert.equal(dragJobs.presented.condition.flowDensity, 60, 'Intermediate density trace publishes live while dragging');
complete(w2, w2.job);
dragUpdate(1200, { flowDensity: 30 });

// Uncached yaw sweep: immediately shows 60-FPS preview, defers fetch during fast sweep, hides preview when CFD arrives.
dragMode = 'loading';
deferFlags = [];
dragUpdate(1220, { windAngle: 25 });
assert.equal(mockPreview.visible, true, 'Yaw divergence shows instant direction preview');
assert.equal(dragLayers.whole.group.visible, false, 'Stale 0-deg CFD hides while yaw preview leads');
assert.equal(deferFlags.at(-1), true, 'Rapid yaw tick defers uncached network fetch');
assert.match(dragStatus, /实时方向预览/);
dragUpdate(1250, { windAngle: 45 });
assert.equal(previewCalls.at(-1), 45);
assert.equal(deferFlags.at(-1), true);
dragUpdate(1360, { windAngle: 45 });
assert.equal(deferFlags.at(-1), false, 'Settled yaw releases network fetch after settle window');
dragMode = 'exact';
dragUpdate(1380, { windAngle: 45 });
complete(w2, w2.job);
dragUpdate(1400, { windAngle: 45 });
assert.equal(mockPreview.visible, false, 'Preview hides as soon as real yaw CFD renders');
assert.equal(dragLayers.whole.group.visible, true);
assert.equal(dragJobs.presented.condition.effWindAngle, 45);
dragJobs.reset();

// === New regression coverage: tone, density=0, 180->0->180 probe refresh, smoke drag/preview, bounds, steady-state & catalog.dispose ===
import { FlowCatalog } from '../src/flow-catalog.js';
import { FlowSmoke } from '../src/flow-smoke.js';

const smokeGroup = new T.Group();
const smokeLayer = new FlowSmoke(smokeGroup);
const smokeLayers = { whole: makeLayer(), bottom: makeLayer(), side: makeLayer() };
const smokePreview = {
  visible: false,
  calls: 0,
  hide() { this.visible = false; },
  update() { this.visible = true; this.calls++; },
};
let styleMode = 'lines', rakeX = 0, stillCalls = 0, fieldUpdatedCalls = 0;
let lastMsg = '', lastTone = '', selectCalls = 0;
const fakeCatalogObj = { car: 'rb19' };
const extCatalog = {
  car: 'rb19',
  catalog: fakeCatalogObj,
  select() {
    selectCalls++;
    return { mode: 'exact', sources: [{ node: { id: 'base' }, weight: 1 }], fields: [] };
  },
};
const extJobs = new FlowJobs(extCatalog, smokeLayers, (msg, tone) => { lastMsg = msg; lastTone = tone; }, smokePreview);
extJobs.setExtras({
  smokeLayer,
  getStyle: () => styleMode,
  getSmokeRakeX: () => rakeX,
  onStill: () => { stillCalls++; },
  onFieldUpdated: () => { fieldUpdatedCalls++; },
});
const extState = { ...initial, groundSpeed: 180 };
const extUpdate = (at, patch = {}) => { Object.assign(extState, patch); extJobs.update(extState, rig, at); };

// 1. density=0 must emit idle tone (never green ready)
extUpdate(2000, { flow: true, flowDensity: 0 });
assert.equal(lastMsg, '流线已隐藏');
assert.equal(lastTone, 'idle', 'flowDensity=0 must emit idle tone');

// 2. Settle at 180 km/h, verify steady-state skips redundant select()
extUpdate(2010, { flowDensity: 100 });
const w3 = extJobs.worker;
w3.emit({ type: 'ready' });
extUpdate(2020);
complete(w3, w3.job);
extUpdate(2030);
assert.equal(lastTone, 'ready');
assert.equal(fieldUpdatedCalls, 1);
const selectsAfterSettle = selectCalls;
extUpdate(2040);
extUpdate(2050);
assert.equal(selectCalls, selectsAfterSettle, 'Steady-state frames must skip redundant catalog.select()');

// 3. 180 -> 0 -> same 180 must fire onFieldUpdated ONCE on recovery
extUpdate(2060, { groundSpeed: 0 });
assert.equal(lastTone, 'idle');
assert.equal(stillCalls, 1);
extUpdate(2070, { groundSpeed: 180 });
assert.equal(fieldUpdatedCalls, 2, 'Returning 180->0->same 180 must fire onFieldUpdated to refresh pinned probes');
assert.equal(lastTone, 'ready');
extUpdate(2080, { groundSpeed: 180 });
assert.equal(fieldUpdatedCalls, 2, 'Subsequent steady frames must not re-fire onFieldUpdated');

// 4. Switch to smoke mode while smokeLayer is empty -> continuous preview (no blank gap)
styleMode = 'smoke';
smokeLayer.clear();
extUpdate(2090);
assert.equal(smokePreview.visible, true, 'Switching to smoke before first smoke frame arrives must show preview');
assert.equal(lastTone, 'loading');
const smokeJob1 = w3.job;
assert.equal(smokeJob1.smoke, true);
const makeSmokeReply = (lines = 3) => ({
  lines,
  rakeOrigin: [rakeX, 0.1, 1.0, 3.5],
  attributes: {
    position: new Float32Array(9),
    sideDir: new Float32Array(9),
    uv: new Float32Array(6),
    lineAlpha: new Float32Array(3),
  },
});
const lineReply = { lines: 1, attributes: { position: new Float32Array([0, 0, 0]) } };
w3.emit({
  type: 'result', id: smokeJob1.id, key: smokeJob1.key, cachedKeys: ['base'],
  layers: { whole: lineReply, bottom: lineReply, side: lineReply },
  smoke: makeSmokeReply(5),
});
extUpdate(2100);
assert.equal(smokePreview.visible, false);
assert.equal(smokeLayer.group.visible, true, 'Smoke displays once worker finishes');

// 5. Dragging in smoke mode must keep previous smoke visible (not go blank!)
rakeX = 0.25;
extUpdate(2110);
assert.equal(smokeLayer.group.visible, true, 'Dragging smokeRakeX must keep existing smoke visible');
assert.equal(smokePreview.visible, false);

// 6. Re-clearing smoke at same key must not stay permanently blank
const smokeJob2 = w3.job;
w3.emit({
  type: 'result', id: smokeJob2.id, key: smokeJob2.key, cachedKeys: ['base'],
  layers: { whole: lineReply, bottom: lineReply, side: lineReply },
  smoke: makeSmokeReply(5),
});
extUpdate(2120);
assert.equal(smokeLayer.group.visible, true);
smokeLayer.clear();
extUpdate(2130);
assert.equal(smokePreview.visible, true, 'Cleared smoke at same key must fall back to preview and re-dispatch');
assert(w3.job.id > smokeJob2.id, 'Cleared smoke at same key must dispatch a fresh compute job');

// 7. Out-of-bounds / mismatched smoke & layer attributes are rejected safely
smokeLayer.applyResult({ lines: 2, attributes: { position: new Float32Array(5), sideDir: new Float32Array(5), uv: new Float32Array(2), lineAlpha: new Float32Array(1) } }, 'bad');
assert.equal(smokeLayer.count, 0, 'Malformed smoke buffer must be rejected');
assert.equal(smokeLayer.geometry.drawRange.count, 0);
extJobs.reset();

// 8. FlowCatalog.dispose() aborts in-flight controller & peerControllers
const cat = new FlowCatalog();
const prevFetch = globalThis.fetch;
let mainSignal = null, peerSignal = null;
globalThis.fetch = (url, opts = {}) => new Promise((_, reject) => {
  if (String(url).includes('rb19')) mainSignal = opts.signal;
  else peerSignal = opts.signal;
  opts.signal?.addEventListener('abort', () => reject(new Error('aborted')));
});
cat.load('rb19');
const peerPromise = cat.loadPeerManifest('rb16b');
cat.dispose();
assert.equal(mainSignal?.aborted, true, 'FlowCatalog.dispose() must abort primary manifest/field requests');
assert.equal(peerSignal?.aborted, true, 'FlowCatalog.dispose() must abort peer manifest requests');
assert.equal(await peerPromise, null);
globalThis.fetch = prevFetch;

const probeEvents = [];
const bufLayers = { whole: makeLayer(), bottom: makeLayer(), side: makeLayer() };
const bufSmoke = new FlowSmoke(new T.Group());
const bufCatalog = {
  car: 'rb19',
  catalog: { car: 'rb19' },
  select() { return { mode: 'exact', sources: [{ node: { id: 'base' }, weight: 1 }], fields: [] }; },
};
const bufJobs = new FlowJobs(bufCatalog, bufLayers, () => {});
bufJobs.setExtras({
  smokeLayer: bufSmoke,
  getStyle: () => 'lines',
  onProbeResult: (probe, slot) => probeEvents.push({ probe, slot }),
});
const bufState = { ...initial, groundSpeed: 180 };
bufJobs.update(bufState, rig, 3000);
const bufWorker = bufJobs.worker;
bufWorker.emit({ type: 'ready' });
bufJobs.update(bufState, rig, 3010);

assert.equal(bufJobs.requestProbe({ point: [0, 0.5, 1] }), true);
const probeIdA1 = bufWorker.messages.at(-1).id;
assert.equal(bufJobs.requestProbe({ point: [0, 0.5, 2] }, 'B'), true);
const probeIdB1 = bufWorker.messages.at(-1).id;
assert.equal(bufJobs.requestProbe({ point: [0, 0.5, 3] }, 'A'), true);
const probeIdA2 = bufWorker.messages.at(-1).id;

bufWorker.emit({ type: 'probeResult', id: probeIdA1, probe: { valid: true, tag: 'stale-A1' } });
bufWorker.emit({ type: 'probeResult', id: probeIdB1, probe: { valid: true, tag: 'fresh-B1' } });
bufWorker.emit({ type: 'probeResult', id: probeIdA2, probe: { valid: true, tag: 'fresh-A2' } });
assert.deepEqual(probeEvents, [
  { probe: { valid: true, tag: 'fresh-B1' }, slot: 'B' },
  { probe: { valid: true, tag: 'fresh-A2' }, slot: 'A' },
]);

const makeLayerReply = (vertexCount, fillVal) => ({
  lines: vertexCount > 0 ? 2 : 0,
  peakMps: 50,
  attributes: {
    position: new Float32Array(vertexCount * 3).fill(fillVal),
    color: new Float32Array(vertexCount * 3).fill(0.5),
    flight: new Float32Array(vertexCount).fill(1),
    lineAlpha: new Float32Array(vertexCount).fill(0.8),
  },
});
const makeSmokeData = (vertexCount, fillVal) => ({
  lines: vertexCount > 0 ? 3 : 0,
  rakeOrigin: [0, 0.1, 1.0, 3.5],
  attributes: {
    position: new Float32Array(vertexCount * 3).fill(fillVal),
    sideDir: new Float32Array(vertexCount * 3).fill(0.02),
    uv: new Float32Array(vertexCount * 2).fill(0.5),
    lineAlpha: new Float32Array(vertexCount).fill(0.7),
  },
});

const jobInit = bufWorker.job;
bufWorker.emit({
  type: 'result', id: jobInit.id, key: jobInit.key, cachedKeys: ['base'],
  layers: { whole: makeLayerReply(40, 1), bottom: makeLayerReply(20, 1), side: makeLayerReply(20, 1) },
  smoke: makeSmokeData(30, 1),
});
bufJobs.update(bufState, rig, 3020);
const initialWholeGeom = bufLayers.whole.geometry;
const initialSmokeGeom = bufSmoke.geometry;
assert.equal(initialWholeGeom.drawRange.count, 40);
assert.equal(bufLayers.whole.vertexCount, 40);
assert.equal(initialSmokeGeom.drawRange.count, 30);
assert.equal(bufSmoke.vertexCount, 30);

bufState.groundSpeed = 200;
bufJobs.update(bufState, rig, 3030);
const jobShorten = bufWorker.job;
bufWorker.emit({
  type: 'result', id: jobShorten.id, key: jobShorten.key, cachedKeys: ['base'],
  layers: { whole: makeLayerReply(12, 2), bottom: makeLayerReply(10, 2), side: makeLayerReply(10, 2) },
  smoke: makeSmokeData(12, 2),
});
bufJobs.update(bufState, rig, 3040);
assert.equal(bufLayers.whole.geometry, initialWholeGeom);
assert.equal(bufLayers.whole.geometry.drawRange.count, 12);
assert.equal(bufLayers.whole.vertexCount, 12);
assert.equal(bufLayers.whole.geometry.getAttribute('position').updateRanges.at(-1)?.count, 36);
assert.equal(bufSmoke.geometry, initialSmokeGeom);
assert.equal(bufSmoke.geometry.drawRange.count, 12);
assert.equal(bufSmoke.vertexCount, 12);
assert.equal(bufSmoke.geometry.getAttribute('position').updateRanges.at(-1)?.count, 36);

bufState.groundSpeed = 220;
bufJobs.update(bufState, rig, 3050);
const jobGrow = bufWorker.job;
bufWorker.emit({
  type: 'result', id: jobGrow.id, key: jobGrow.key, cachedKeys: ['base'],
  layers: { whole: makeLayerReply(200, 3), bottom: makeLayerReply(20, 3), side: makeLayerReply(20, 3) },
  smoke: makeSmokeData(180, 3),
});
bufJobs.update(bufState, rig, 3060);
assert.notEqual(bufLayers.whole.geometry, initialWholeGeom);
assert.equal(bufLayers.whole.geometry.drawRange.count, 200);
assert.equal(bufLayers.whole.vertexCount, 200);
assert.notEqual(bufSmoke.geometry, initialSmokeGeom);
assert.equal(bufSmoke.geometry.drawRange.count, 180);
assert.equal(bufSmoke.vertexCount, 180);

bufState.groundSpeed = 240;
bufJobs.update(bufState, rig, 3070);
const jobEmpty = bufWorker.job;
bufWorker.emit({
  type: 'result', id: jobEmpty.id, key: jobEmpty.key, cachedKeys: ['base'],
  layers: { whole: makeLayerReply(0, 0), bottom: makeLayerReply(0, 0), side: makeLayerReply(0, 0) },
  smoke: makeSmokeData(0, 0),
});
bufJobs.update(bufState, rig, 3080);
assert.equal(bufLayers.whole.geometry.drawRange.count, 0);
assert.equal(bufLayers.whole.count, 0);
assert.equal(bufLayers.whole.vertexCount, 0);
assert.equal(bufSmoke.geometry.drawRange.count, 0);
assert.equal(bufSmoke.count, 0);
assert.equal(bufSmoke.vertexCount, 0);

bufJobs.reset();
assert.equal(bufLayers.whole.geometry.drawRange.count, 0);
assert.equal(bufLayers.whole.vertexCount, 0);

const readyCalls = [];
const abortCatalog = new FlowCatalog(loaded => readyCalls.push(loaded.car));
const preAborted = new AbortController();
preAborted.abort();
assert.equal(await abortCatalog.load('rb19', preAborted.signal), null);
assert.equal(readyCalls.length, 0);

const midAbort = new AbortController();
const savedFetch = globalThis.fetch;
globalThis.fetch = (url, opts = {}) => new Promise((_, reject) => {
  opts.signal?.addEventListener('abort', () => reject(new Error('aborted')));
});
const midPromise = abortCatalog.load('rb19', midAbort.signal);
midAbort.abort();
assert.equal(await midPromise, null);
assert.equal(readyCalls.length, 0);

const sampleManifest = {
  version: 1,
  car: 'rb19',
  grids: { headwind: { shape: [2, 2, 2], min: [0, 0, 0], max: [1, 1, 1] } },
  nodes: [{
    id: 'base',
    at: [50, 50, 0, 0, 0],
    grid: 'headwind',
    file: '/flow/rb19/display/base.bin',
    mask: '/flow/rb19/display/base.mask',
    scale: 0.01,
    sha256: 'a'.repeat(64),
    maskSha256: 'b'.repeat(64),
  }],
  segments: [],
};
globalThis.fetch = async () => new Response(JSON.stringify(sampleManifest), { status: 200 });
const loadedCatalog = await abortCatalog.load('rb19');
assert.equal(loadedCatalog?.car, 'rb19');
assert.deepEqual(readyCalls, ['rb19']);
globalThis.fetch = savedFetch;
abortCatalog.dispose();

console.log('Relative-wind vector, frozen DRS, atomic results, live multi-axis drags, yaw preview, stale pose rejection, missing data, car isolation, zero-speed recovery, smoke continuity, catalog dispose, load abort promise, dual-slot probes, and GPU buffer reuse passed');

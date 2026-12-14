import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { FlowCatalog, readCatalog, rawForcesFromCatalog } from '../src/flow-catalog.js';
import { captureCondition } from '../src/flow-condition.js';
import { computeCalibratedForces, F1_REF_180, rawForcesFromCatalog as rawFromCalc } from '../src/aero-forces-calc.js';
import { AeroCompare } from '../src/aero-compare.js';

const load = async car => readCatalog(
  JSON.parse(await fs.readFile(new URL(`../public/flow/${car}/display/manifest.json`, import.meta.url), 'utf8')),
  car,
);

const [c16, c19] = await Promise.all([load('rb16b'), load('rb19')]);

// 0. Unified rawForcesFromCatalog entry matches FlowCatalog.forcesAt
assert.equal(rawForcesFromCatalog, rawFromCalc, 'aero-forces-calc must re-export unified rawForcesFromCatalog');
const fc19 = new FlowCatalog();
fc19.catalog = c19;
const condCheck = captureCondition({ model: 'rb19', groundSpeed: 180, windAngle: 45, steer: 6, drs: 1, drsCurrent: 1 });
assert.deepEqual(fc19.forcesAt(condCheck), rawForcesFromCatalog(c19, condCheck));

// 180 km/h exact anchors must match locked F1_REF_180 engineering calibration
const f16Base = computeCalibratedForces(c16, captureCondition({ model: 'rb16b', groundSpeed: 180, windAngle: 0, steer: 0, drs: 0, drsCurrent: 0 }));
const f19Base = computeCalibratedForces(c19, captureCondition({ model: 'rb19', groundSpeed: 180, windAngle: 0, steer: 0, drs: 0, drsCurrent: 0 }));
assert.equal(Math.round(f16Base.downforceN), F1_REF_180.rb16b.downforce);
assert.equal(Math.round(f16Base.dragN), F1_REF_180.rb16b.drag);
assert.equal(Math.round(f19Base.downforceN), F1_REF_180.rb19.downforce);
assert.equal(Math.round(f19Base.dragN), F1_REF_180.rb19.drag);

// DRS open reduces drag on both cars
const f16Open = computeCalibratedForces(c16, captureCondition({ model: 'rb16b', groundSpeed: 180, windAngle: 0, steer: 0, drs: 1, drsCurrent: 1 }));
const f19Open = computeCalibratedForces(c19, captureCondition({ model: 'rb19', groundSpeed: 180, windAngle: 0, steer: 0, drs: 1, drsCurrent: 1 }));
assert(f16Open.dragN < f16Base.dragN, 'RB16B DRS open must reduce drag');
assert(f19Open.dragN < f19Base.dragN, 'RB19 DRS open must reduce drag');

// Speed sweep & yaw sweep stay finite across entire range for both cars
for (const v of [0, 50, 120, 180, 260, 350]) {
  for (const [car, cat] of [['rb16b', c16], ['rb19', c19]]) {
    const f = computeCalibratedForces(cat, captureCondition({ model: car, groundSpeed: v, windAngle: 0, steer: 0, drs: 0, drsCurrent: 0 }));
    assert(Number.isFinite(f.downforceN) && Number.isFinite(f.dragN), `${car} speed ${v} forces finite`);
  }
}
for (const yaw of [-90, -45, -15, 0, 15, 45, 90]) {
  for (const [car, cat] of [['rb16b', c16], ['rb19', c19]]) {
    const f = computeCalibratedForces(cat, captureCondition({ model: car, groundSpeed: 180, windAngle: yaw, steer: 0, drs: 0, drsCurrent: 0 }));
    assert(Number.isFinite(f.downforceN) && Number.isFinite(f.dragN), `${car} yaw ${yaw} forces finite`);
  }
}

// Helper to parse all (x, y) coords from SVG <path d="...">
function pathYs(svg) {
  const ys = [];
  for (const m of svg.matchAll(/<path d="([^"]+)"/g)) {
    for (const seg of m[1].split(/[ML]/).filter(Boolean)) {
      const y = Number(seg.split(',')[1]);
      assert(Number.isFinite(y), `SVG y coordinate must be finite: ${seg}`);
      ys.push(y);
    }
  }
  return ys;
}

// 1. Large yaw speed chart: no negative clipping, no drag out-of-bounds (y in [10, 114])
const comp = new AeroCompare({});
for (const yaw of [60, 90, -75]) {
  const st = { model: 'rb19', groundSpeed: 350, ambientWindMps: 0, windAngle: yaw, steer: 0, drs: 0, drsCurrent: 0, flowDensity: 100 };
  const svg = comp.buildSpeedSvg(c16, c19, st);
  const ys = pathYs(svg);
  assert(ys.length > 0);
  for (const y of ys) {
    assert(y >= 10 - 0.1 && y <= 114 + 0.1, `Speed SVG at yaw=${yaw} has out-of-bounds y=${y}`);
  }
  // Ensure RB19 negative downforce at yaw=60/90 is plotted below the 0 baseline (not clipped flat to 0)
  const zeroLineMatch = svg.match(/y1="([^"]+)"[^>]*class="p-grid p-zero"/);
  assert(zeroLineMatch, `Speed SVG at yaw=${yaw} must draw 0 baseline when negative values exist`);
  const zeroY = Number(zeroLineMatch[1]);
  const dot19Match = svg.match(/data-cursor-dot="19"[^>]*cy="([^"]+)"/);
  assert(dot19Match && Number(dot19Match[1]) > zeroY, `RB19 negative downforce dot must sit below zero line (zeroY=${zeroY}, dotY=${dot19Match?.[1]})`);
}

// 2. Yaw chart uses actual speed including 0 km/h and 20 km/h
for (const speed of [0, 20, 180]) {
  const st = { model: 'rb16b', groundSpeed: speed, ambientWindMps: 0, windAngle: 15, steer: 0, drs: 0, drsCurrent: 0, flowDensity: 100 };
  const svg = comp.buildYawSvg(c16, c19, st);
  assert(svg.includes(`0° (${speed} km/h)`), `Yaw chart must display actual speed ${speed} km/h`);
  for (const y of pathYs(svg)) {
    assert(y >= 10 - 0.1 && y <= 114 + 0.1, `Yaw SVG at speed=${speed} has out-of-bounds y=${y}`);
  }
}

// 3. DRS curve, cursor semantics & labels
const closedSvg = comp.buildSpeedSvg(c16, c19, { model: 'rb19', groundSpeed: 180, windAngle: 0, steer: 0, drs: 0, drsCurrent: 0 });
assert(closedSvg.includes('DRS 关') && closedSvg.includes('RB19 DRS 开'));
const openSvg = comp.buildSpeedSvg(c16, c19, { model: 'rb19', groundSpeed: 180, windAngle: 0, steer: 0, drs: 1, drsCurrent: 1 });
assert(openSvg.includes('DRS 开') && openSvg.includes('RB19 DRS 关'));

// 4. Interactive chart (click/drag/keyboard) + curve caching (in-place cursor patch without innerHTML rebuild)
const listeners = new Map();
const attrs = { line: {}, halo16: {}, dot16: {}, halo19: {}, dot19: {}, svg: {} };
const makeAttrNode = store => ({ setAttribute(k, v) { store[k] = v; }, dataset: {} });
const svgNode = {
  setAttribute(k, v) { attrs.svg[k] = v; },
  focus() {},
  matches: sel => sel === 'svg.polar-svg',
  closest: sel => (sel === 'svg.polar-svg' ? svgNode : null),
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 280, height: 136 }),
  querySelector: sel => ({
    '[data-cursor-line]': makeAttrNode(attrs.line),
    '[data-cursor-halo="16"]': makeAttrNode(attrs.halo16),
    '[data-cursor-dot="16"]': makeAttrNode(attrs.dot16),
    '[data-cursor-halo="19"]': makeAttrNode(attrs.halo19),
    '[data-cursor-dot="19"]': makeAttrNode(attrs.dot19),
  }[sel] || null),
};
let chartHtmlSets = 0, lastChartHtml = '';
const mockChartEl = {
  addEventListener(type, fn) { listeners.set(type, fn); },
  querySelector(sel) {
    if (sel === 'svg.polar-svg') return lastChartHtml ? svgNode : null;
    return makeAttrNode({});
  },
  set innerHTML(v) { chartHtmlSets++; lastChartHtml = v; },
  get innerHTML() { return lastChartHtml; },
};
let lastTableHtml = '';
const mockTableEl = { set innerHTML(v) { lastTableHtml = v; }, get innerHTML() { return lastTableHtml; } };
const selected = [];
const interactiveComp = new AeroCompare({
  tableEl: mockTableEl,
  chartEl: mockChartEl,
  onSelect: (axis, value) => selected.push([axis, value]),
});
const mockFlowCatalog = { getCatalog: car => (car === 'rb16b' ? c16 : c19) };
interactiveComp.render(mockFlowCatalog, { model: 'rb16b', groundSpeed: 180, windAngle: 0, steer: 0, drs: 0, drsCurrent: 0 });
assert.equal(chartHtmlSets, 1, 'Initial render builds SVG once');
assert(lastTableHtml.includes('data-source="exact"') && lastTableHtml.includes('原始阻力'), 'Table must disclose per-car force source and raw drag');
assert(lastChartHtml.includes('data-legend-src="16"') && lastChartHtml.includes('data-legend-src="19"'), 'Legend must disclose per-car force source');

// Changing speed only must patch cursor in-place without rebuilding SVG DOM
interactiveComp.render(mockFlowCatalog, { model: 'rb16b', groundSpeed: 240, windAngle: 0, steer: 0, drs: 0, drsCurrent: 0 });
assert.equal(chartHtmlSets, 1, 'Speed change with same curveKey must reuse cached SVG and patch cursor only');
assert.equal(attrs.svg['aria-valuenow'], '240');

// Click & drag on speed chart
listeners.get('pointerdown')({ button: 0, target: svgNode, clientX: 34 + 238 * 0.5, pointerId: 1 });
listeners.get('pointermove')({ target: svgNode, clientX: 34 + 238, pointerId: 1 });
listeners.get('pointerup')({ pointerId: 1 });
assert.deepEqual(selected.slice(0, 2), [['speed', 175], ['speed', 350]]);
assert.equal(attrs.svg['aria-valuenow'], '350');
assert.equal(attrs.svg['aria-valuetext'], '350 km/h');

selected.length = 0;
interactiveComp.render(mockFlowCatalog, { model: 'rb16b', groundSpeed: 180, windAngle: 0, steer: 0, drs: 0, drsCurrent: 0 });
listeners.get('keydown')({ key: 'ArrowRight', shiftKey: false });
listeners.get('keydown')({ key: 'ArrowRight', shiftKey: false });
listeners.get('keydown')({ key: 'ArrowLeft', shiftKey: false });
assert.deepEqual(selected, [['speed', 185], ['speed', 190], ['speed', 185]]);
assert.equal(attrs.svg['aria-valuenow'], '185');
assert.equal(attrs.svg['aria-valuetext'], '185 km/h');

selected.length = 0;
listeners.get('pointerdown')({ button: 0, target: svgNode, clientX: 34 + 238 * (175 / 350), pointerId: 2 });
listeners.get('pointerup')({ pointerId: 2 });
listeners.get('keydown')({ key: 'ArrowRight', shiftKey: false });
listeners.get('keydown')({ key: 'ArrowLeft', shiftKey: true });
listeners.get('keydown')({ key: 'Home', shiftKey: false });
assert.deepEqual(selected, [['speed', 175], ['speed', 180], ['speed', 160], ['speed', 0]]);
assert.equal(attrs.svg['aria-valuenow'], '0');

selected.length = 0;
interactiveComp.render(mockFlowCatalog, { model: 'rb16b', groundSpeed: 300, windAngle: 0, steer: 0, drs: 0, drsCurrent: 0 });
listeners.get('keydown')({ key: 'ArrowRight', shiftKey: false });
assert.deepEqual(selected, [['speed', 305]]);

selected.length = 0;
interactiveComp.setAxis('yaw');
interactiveComp.render(mockFlowCatalog, { model: 'rb16b', groundSpeed: 180, windAngle: 0, steer: 0, drs: 0, drsCurrent: 0 });
listeners.get('keydown')({ key: 'ArrowRight', shiftKey: false });
listeners.get('keydown')({ key: 'ArrowRight', shiftKey: false });
listeners.get('pointerdown')({ button: 0, target: svgNode, clientX: 34 + 238 * ((45 + 90) / 180), pointerId: 3 });
listeners.get('pointerup')({ pointerId: 3 });
listeners.get('keydown')({ key: 'ArrowLeft', shiftKey: true });
listeners.get('keydown')({ key: 'End', shiftKey: false });
assert.deepEqual(selected, [['yaw', 5], ['yaw', 10], ['yaw', 45], ['yaw', 30], ['yaw', 90]]);
assert.equal(attrs.svg['aria-valuenow'], '90');
assert.equal(attrs.svg['aria-valuetext'], '+90°');

console.log('Dual-car calibrated comparison, DRS delta, speed/yaw polar bounds, actual-speed zero yaw, source disclosure, interactive chart, same-frame keyboard/pointer continuity, and curve cache checks passed');

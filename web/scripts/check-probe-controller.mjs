import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createProbeController } from '../src/probe-controller.js';

function createMockElement(width = 1200, height = 800) {
  const listeners = new Map();
  const attrs = {};
  return {
    clientWidth: width,
    clientHeight: height,
    offsetWidth: 190,
    offsetHeight: 64,
    hidden: true,
    innerHTML: '',
    style: { transform: '' },
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
    setAttribute(name, value) { attrs[name] = value; },
    getAttribute(name) { return attrs[name]; },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler);
    },
    emit(type, event) {
      for (const handler of listeners.get(type) ?? []) handler(event);
    },
  };
}

function createSession(carId) {
  const requests = [];
  return {
    carId,
    isStill: false,
    requests,
    jobs: {
      requestProbe(req, slot) {
        requests.push({ req, slot });
        return true;
      },
    },
  };
}

const parent = new THREE.Group();
const camera = new THREE.PerspectiveCamera(45, 1200 / 800, 0.1, 100);
camera.position.set(0, 3, 6);
camera.lookAt(0, 0.48, 0);
camera.updateMatrixWorld(true);
camera.updateProjectionMatrix();

const viewport = createMockElement(1200, 800);
const domElement = createMockElement(1200, 800);
const primaryOverlay = createMockElement(190, 64);
const secondaryOverlay = createMockElement(190, 64);
const slotButton = createMockElement(80, 28);
const comparisonEl = createMockElement(240, 100);

const mainSession = createSession('rb16b');
const peerSession = createSession('rb19');
const dummyRig = { model: new THREE.Group() };

let curtainActive = false;
let changeCount = 0;
let collapseCount = 0;

const controller = createProbeController({
  parent,
  viewport,
  camera,
  domElement,
  primaryOverlay,
  secondaryOverlay,
  slotButton,
  comparisonEl,
  resolveTarget(clientX) {
    if (curtainActive && clientX < 600) {
      return { isPeer: true, session: peerSession, rig: dummyRig, slice: null };
    }
    return { isPeer: false, session: mainSession, rig: dummyRig, slice: null };
  },
  onChange() { changeCount++; },
  collapsePanel() { collapseCount++; },
});

controller.setEnabled(true, { autoCollapse: true });
assert.equal(controller.enabled, true);
assert.equal(controller.activeSlot, 'A');
assert.equal(collapseCount, 1);

viewport.emit('pointermove', { clientX: 600, clientY: 400, buttons: 0 });
await new Promise(resolve => setTimeout(resolve, 20));
assert.equal(mainSession.requests.length, 1);
assert.equal(mainSession.requests[0].slot, 'A');

const validProbeA = { valid: true, point: [0, 0.48, 0], velocity: [0, 0, -50], speedMps: 50, speedKmh: 180, yawDeg: 0 };
assert.equal(controller.onResult(peerSession, 'A', validProbeA, 50, 'RB19'), false);
assert.equal(controller.primary.lastResult, null);
assert.equal(controller.onResult(mainSession, 'A', validProbeA, 50, 'RB16B'), true);
assert.equal(controller.primary.lastResult?.speedKmh, 180);

viewport.emit('pointerdown', { clientX: 600, clientY: 400, button: 0 });
viewport.emit('pointerup', { clientX: 600, clientY: 400, button: 0 });
assert.equal(controller.primary.pinned, true);
assert.equal(mainSession.requests.length, 2);

assert.equal(controller.onResult(mainSession, 'A', { valid: false, point: [0, 0.48, 0] }, 50, 'RB16B'), true);
assert.equal(controller.primary.lastResult, null);
assert.equal(controller.primary.group.visible, false);
assert.equal(controller.primary.pinned, true);

assert.equal(controller.onResult(mainSession, 'A', validProbeA, 50, 'RB16B'), true);
assert.equal(controller.primary.lastResult?.speedKmh, 180);

slotButton.emit('click', {});
assert.equal(controller.activeSlot, 'B');
assert.equal(slotButton.getAttribute('aria-pressed'), 'true');
assert.equal(collapseCount, 2);

curtainActive = true;
viewport.emit('pointerdown', { clientX: 300, clientY: 400, button: 0 });
viewport.emit('pointerup', { clientX: 300, clientY: 400, button: 0 });
assert.equal(controller.secondary.pinned, true);
assert.equal(peerSession.requests.length, 1);
assert.equal(peerSession.requests[0].slot, 'B');

const validProbeB1 = { valid: true, point: [0, 0.48, 0], velocity: [0, 0, -60], speedMps: 60, speedKmh: 216, yawDeg: 2 };
assert.equal(controller.onResult(peerSession, 'B', validProbeB1, 50, 'RB19'), true);
assert.equal(comparisonEl.hidden, false);
assert(comparisonEl.innerHTML.includes('+36.0 km/h'));
assert(comparisonEl.innerHTML.includes('1.20×'));
assert.equal(controller.history.length, 1);

const validProbeB2 = { valid: true, point: [0, 0.48, 0], velocity: [0, 0, -70], speedMps: 70, speedKmh: 252, yawDeg: 4 };
assert.equal(controller.onResult(peerSession, 'B', validProbeB2, 50, 'RB19'), true);
assert.equal(controller.history.length, 2);
assert(comparisonEl.innerHTML.includes('probe-spark-line'));

assert.equal(controller.onResult(peerSession, 'B', { valid: false, point: [0, 0.48, 0] }, 50, 'RB19'), true);
assert.equal(controller.history.length, 2);
assert.equal(comparisonEl.hidden, true);
assert.equal(controller.onResult(peerSession, 'B', validProbeB2, 50, 'RB19'), true);
assert.equal(comparisonEl.hidden, false);

controller.updateOverlay();
const matchA = primaryOverlay.style.transform.match(/translate3d\(([-\d]+)px,\s*([-\d]+)px/);
const matchB = secondaryOverlay.style.transform.match(/translate3d\(([-\d]+)px,\s*([-\d]+)px/);
assert(matchA && matchB);
const rectA = { left: Number(matchA[1]), top: Number(matchA[2]), right: Number(matchA[1]) + 190, bottom: Number(matchA[2]) + 64 };
const rectB = { left: Number(matchB[1]), top: Number(matchB[2]), right: Number(matchB[1]) + 190, bottom: Number(matchB[2]) + 64 };
const separated = rectB.left >= rectA.right || rectB.right <= rectA.left || rectB.top >= rectA.bottom || rectB.bottom <= rectA.top;
assert.equal(separated, true, 'Dual probe overlays must not overlap when projected to the same point');

controller.clearSession(mainSession, false);
assert.equal(controller.primary.lastResult, null);
assert.equal(controller.primary.pinned, true);
assert.equal(comparisonEl.hidden, true);
const beforeRefresh = mainSession.requests.length;
assert.equal(controller.refresh(mainSession), 1);
assert.equal(mainSession.requests.length, beforeRefresh + 1);
assert.equal(controller.onResult(mainSession, 'A', validProbeA, 50, 'RB16B'), true);
assert.equal(comparisonEl.hidden, false);

viewport.emit('pointerdown', { clientX: 310, clientY: 400, button: 0 });
viewport.emit('pointerup', { clientX: 310, clientY: 400, button: 0 });
assert.equal(controller.history.length, 0);

slotButton.emit('click', {});
assert.equal(controller.activeSlot, 'A');
assert.equal(slotButton.getAttribute('aria-pressed'), 'false');

controller.clearSession(peerSession, true);
assert.equal(controller.secondary.pinned, false);
assert.equal(controller.onResult(peerSession, 'B', validProbeB2, 50, 'RB19'), false);

controller.setEnabled(false);
assert.equal(controller.enabled, false);
assert.equal(controller.primary.pinned, false);
assert.equal(controller.secondary.pinned, false);
assert.equal(comparisonEl.hidden, true);

const restored = controller.restore(mainSession, { point: [0.2, 0.5, 1.0], allowMarch: false });
assert.equal(restored, true);
assert.equal(controller.enabled, true);
assert.equal(controller.primary.pinned, true);
assert.deepEqual(controller.primary.pinnedRequest, { point: [0.2, 0.5, 1.0], allowMarch: false });

controller.dispose();
assert(changeCount > 0);
console.log('Dual probe controller, session isolation, still recovery, comparison sparkline, non-overlapping overlays, and restore checks passed');

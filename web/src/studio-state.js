import * as THREE from 'three';
import { captureCondition } from './flow-condition.js';
import { computeCalibratedForces } from './aero-forces-calc.js';

export const DEFAULT_GROUND_SPEED = 180;
export const STORAGE_KEY = 'aero-studio:config:v3';
export const VALID_ENVS = new Set(['studio', 'wind', 'eau-rouge', 'monza', 'silverstone', 'monaco']);
export const VALID_VIEWS = new Set(['hero', 'front', 'side', 'drs', 'floor']);

export const drsEndpoint = value => (Number.isFinite(value) && value >= 0.5 ? 1 : 0);

export const DEFAULT_CONFIG = Object.freeze({
  model: 'rb16b',
  environment: 'wind',
  view: 'hero',
  freeMode: false,
  drs: 0,
  drsCurrent: 0,
  steer: 0,
  ambientWindMps: 0,
  speed: DEFAULT_GROUND_SPEED,
  windAngle: 0,
  effWindAngle: 0,
  spin: 0,
  groundSpeed: DEFAULT_GROUND_SPEED,
  wheelRpm: 0,
  wheelSpeedMps: DEFAULT_GROUND_SPEED / 3.6,
  flow: true,
  flowDensity: 100,
  autoHide: false,
});

export function createStudioState() {
  return {
    ...DEFAULT_CONFIG,
    panel: null,
    autoHidden: false,
    manualHidden: false,
  };
}

export function applyOperatingDefaults(state, { includeFlow = false } = {}) {
  Object.assign(state, {
    drs: DEFAULT_CONFIG.drs,
    drsCurrent: DEFAULT_CONFIG.drsCurrent,
    steer: DEFAULT_CONFIG.steer,
    ambientWindMps: 0,
    speed: DEFAULT_CONFIG.speed,
    windAngle: DEFAULT_CONFIG.windAngle,
    effWindAngle: DEFAULT_CONFIG.effWindAngle,
    spin: DEFAULT_CONFIG.spin,
    groundSpeed: DEFAULT_CONFIG.groundSpeed,
    wheelRpm: DEFAULT_CONFIG.wheelRpm,
    wheelSpeedMps: DEFAULT_CONFIG.wheelSpeedMps,
    flowDensity: DEFAULT_CONFIG.flowDensity,
    ...(includeFlow ? { flow: DEFAULT_CONFIG.flow } : {}),
  });
}

function isVec3(v) {
  return Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
}

export function hydrateSavedState(state) {
  let savedCameraPose = null;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (!saved || typeof saved !== 'object') return null;
    if (typeof saved.model === 'string' && saved.model) state.model = saved.model;
    if (VALID_ENVS.has(saved.environment)) state.environment = saved.environment;
    if (VALID_VIEWS.has(saved.view)) state.view = saved.view;
    if (typeof saved.freeMode === 'boolean') state.freeMode = saved.freeMode;
    state.ambientWindMps = 0;
    if (Number.isFinite(saved.windAngle)) state.windAngle = THREE.MathUtils.clamp(saved.windAngle, -90, 90);
    if (Number.isFinite(saved.groundSpeed)) state.groundSpeed = THREE.MathUtils.clamp(saved.groundSpeed, 0, 350);
    state.drs = drsEndpoint(saved.drs);
    if (Number.isFinite(saved.steer)) state.steer = THREE.MathUtils.clamp(saved.steer, -18, 18);
    if (typeof saved.flow === 'boolean') state.flow = saved.flow;
    if (Number.isFinite(saved.flowDensity)) state.flowDensity = THREE.MathUtils.clamp(saved.flowDensity, 0, 150);
    if (typeof saved.autoHide === 'boolean') state.autoHide = saved.autoHide;
    state.drsCurrent = state.drs;
    state.wheelSpeedMps = state.groundSpeed / 3.6;
    const cp = saved.cameraPose;
    if (cp && cp.environment === state.environment && isVec3(cp.position) && isVec3(cp.target)) {
      const dist = Math.hypot(
        cp.position[0] - cp.target[0],
        cp.position[1] - cp.target[1],
        cp.position[2] - cp.target[2],
      );
      if (dist > 0.25 && dist < 200) {
        savedCameraPose = {
          environment: cp.environment,
          position: cp.position.slice(),
          target: cp.target.slice(),
        };
      }
    }
  } catch {}
  return savedCameraPose;
}

export function persistStudioState(state, savedCameraPose) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      model: state.model,
      environment: state.environment,
      view: state.view,
      freeMode: state.freeMode,
      windAngle: state.windAngle,
      groundSpeed: state.groundSpeed,
      drs: state.drs,
      steer: state.steer,
      flow: state.flow,
      flowDensity: state.flowDensity,
      autoHide: state.autoHide,
      cameraPose: savedCameraPose && savedCameraPose.environment === state.environment ? savedCameraPose : null,
    }));
  } catch {}
}

export function createForcesMemo() {
  let lastKey = '';
  let lastCatalogRef = null;
  let lastResult = null;
  return {
    invalidate() {
      lastKey = '';
      lastCatalogRef = null;
      lastResult = null;
    },
    read(flowCatalog, stateLike) {
      const catalog = flowCatalog?.catalog ?? null;
      const loading = Boolean(flowCatalog?.loadingCatalog);
      const key = [
        stateLike.model,
        stateLike.groundSpeed,
        stateLike.speed,
        stateLike.effWindAngle,
        stateLike.steer,
        Math.round((stateLike.drsCurrent ?? stateLike.drs ?? 0) * 1000),
        loading ? 1 : 0,
      ].join('|');
      if (lastResult && key === lastKey && catalog === lastCatalogRef) {
        return lastResult;
      }
      const condition = captureCondition(stateLike);
      const result = computeCalibratedForces(catalog, condition, loading);
      lastKey = key;
      lastCatalogRef = catalog;
      lastResult = result;
      return result;
    },
  };
}

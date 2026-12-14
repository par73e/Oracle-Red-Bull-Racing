const HASH_PREFIX = '#aero=';
const SNAPSHOT_VERSION = 1;
const MAX_HASH_LENGTH = 4096;

const MODELS = new Set(['rb16b', 'rb19']);
const ENVS = new Set(['wind', 'studio', 'eau-rouge', 'monza', 'silverstone', 'monaco']);
const VIEWS = new Set(['hero', 'front', 'side', 'drs', 'floor']);
const FLOW_STYLES = new Set(['lines', 'smoke']);
const SLICE_AXES = new Set(['x', 'y', 'z']);
const SLICE_METRICS = new Set(['speed', 'vorticity']);
const SLICE_RANGES = {
  x: { min: -1.5, max: 1.5, step: 0.05 },
  z: { min: -3.8, max: 2.8, step: 0.1 },
  y: { min: 0.06, max: 1.45, step: 0.03 },
};

const TOP_KEYS = new Set(['v', 'state', 'studioExt', 'cameraPose', 'probe']);
const STATE_KEYS = new Set(['model', 'groundSpeed', 'windAngle', 'steer', 'drs', 'environment', 'view', 'freeMode', 'flow', 'flowDensity']);
const EXT_KEYS = new Set(['flowStyle', 'smokeRakeX', 'sliceEnabled', 'sliceAxis', 'slicePosition', 'sliceMetric']);
const CAMERA_KEYS = new Set(['position', 'target']);
const PROBE_KEYS = new Set(['point', 'normal', 'viewDir', 'allowMarch']);

const EXPERIMENT_PLANS = {
  speed: { key: 'groundSpeed', values: [50, 100, 150, 180, 220, 260, 300, 350, 180], stepMs: 900 },
  yaw: { key: 'windAngle', values: [0, 15, 30, 45, 60, 90, 45, 0, -15, -30, -45, -60, -90, -45, 0], stepMs: 850 },
  drs: { key: 'drs', values: [0, 1, 0], stepMs: 1400 },
  steer: { key: 'steer', values: [0, 6, 12, 18, 12, 6, 0, -6, -12, -18, -12, -6, 0], stepMs: 650 },
};

const isPlainObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const hasOnlyKeys = (obj, allowed) => Object.keys(obj).every(k => allowed.has(k));
const roundTo = (v, digits = 4) => {
  const f = 10 ** digits;
  const r = Math.round(v * f) / f;
  return Object.is(r, -0) ? 0 : r;
};
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const snapStep = (v, min, max, step) => {
  const clamped = clamp(v, min, max);
  const snapped = min + Math.round((clamped - min) / step) * step;
  return roundTo(clamp(snapped, min, max), 4);
};
const isStepValue = (v, min, max, step) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  if (v < min - 1e-6 || v > max + 1e-6) return false;
  if (Math.abs(v - max) < 1e-4) return true;
  const steps = (v - min) / step;
  return Math.abs(steps - Math.round(steps)) < 1e-4;
};
const isVec3 = (v, bound = 500) => (
  Array.isArray(v) && v.length === 3 && v.every(n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= bound)
);

function normalizeStateForEncode(raw) {
  if (!isPlainObject(raw)) return {};
  const out = {};
  if (MODELS.has(raw.model)) out.model = raw.model;
  if (typeof raw.groundSpeed === 'number' && Number.isFinite(raw.groundSpeed)) {
    out.groundSpeed = snapStep(raw.groundSpeed, 0, 350, 5);
  }
  if (typeof raw.windAngle === 'number' && Number.isFinite(raw.windAngle)) {
    out.windAngle = snapStep(raw.windAngle, -90, 90, 5);
  }
  if (typeof raw.steer === 'number' && Number.isFinite(raw.steer)) {
    out.steer = snapStep(raw.steer, -18, 18, 1);
  }
  if (typeof raw.drs === 'number' && Number.isFinite(raw.drs)) {
    out.drs = raw.drs >= 0.5 ? 1 : 0;
  }
  if (ENVS.has(raw.environment)) out.environment = raw.environment;
  if (VIEWS.has(raw.view)) out.view = raw.view;
  if (typeof raw.freeMode === 'boolean') out.freeMode = raw.freeMode;
  if (typeof raw.flow === 'boolean') out.flow = raw.flow;
  if (typeof raw.flowDensity === 'number' && Number.isFinite(raw.flowDensity)) {
    out.flowDensity = snapStep(raw.flowDensity, 0, 150, 5);
  }
  return out;
}

function validateStateForDecode(raw) {
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, STATE_KEYS)) return null;
  const out = {};
  if ('model' in raw) {
    if (!MODELS.has(raw.model)) return null;
    out.model = raw.model;
  }
  if ('groundSpeed' in raw) {
    if (!isStepValue(raw.groundSpeed, 0, 350, 5)) return null;
    out.groundSpeed = roundTo(raw.groundSpeed, 0);
  }
  if ('windAngle' in raw) {
    if (!isStepValue(raw.windAngle, -90, 90, 5)) return null;
    out.windAngle = roundTo(raw.windAngle, 0);
  }
  if ('steer' in raw) {
    if (!isStepValue(raw.steer, -18, 18, 1)) return null;
    out.steer = roundTo(raw.steer, 0);
  }
  if ('drs' in raw) {
    if (raw.drs !== 0 && raw.drs !== 1) return null;
    out.drs = raw.drs;
  }
  if ('environment' in raw) {
    if (!ENVS.has(raw.environment)) return null;
    out.environment = raw.environment;
  }
  if ('view' in raw) {
    if (!VIEWS.has(raw.view)) return null;
    out.view = raw.view;
  }
  if ('freeMode' in raw) {
    if (typeof raw.freeMode !== 'boolean') return null;
    out.freeMode = raw.freeMode;
  }
  if ('flow' in raw) {
    if (typeof raw.flow !== 'boolean') return null;
    out.flow = raw.flow;
  }
  if ('flowDensity' in raw) {
    if (!isStepValue(raw.flowDensity, 0, 150, 5)) return null;
    out.flowDensity = roundTo(raw.flowDensity, 0);
  }
  return out;
}

function normalizeExtForEncode(raw) {
  if (!isPlainObject(raw)) return {};
  const out = {};
  if (FLOW_STYLES.has(raw.flowStyle)) out.flowStyle = raw.flowStyle;
  if (typeof raw.smokeRakeX === 'number' && Number.isFinite(raw.smokeRakeX)) {
    out.smokeRakeX = snapStep(raw.smokeRakeX, -0.85, 0.85, 0.05);
  }
  if (typeof raw.sliceEnabled === 'boolean') out.sliceEnabled = raw.sliceEnabled;
  const axis = SLICE_AXES.has(raw.sliceAxis) ? raw.sliceAxis : null;
  if (axis) out.sliceAxis = axis;
  if (typeof raw.slicePosition === 'number' && Number.isFinite(raw.slicePosition)) {
    const r = SLICE_RANGES[axis || 'x'];
    out.slicePosition = snapStep(raw.slicePosition, r.min, r.max, r.step);
  }
  if (SLICE_METRICS.has(raw.sliceMetric)) out.sliceMetric = raw.sliceMetric;
  return out;
}

function validateExtForDecode(raw) {
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, EXT_KEYS)) return null;
  const out = {};
  if ('flowStyle' in raw) {
    if (!FLOW_STYLES.has(raw.flowStyle)) return null;
    out.flowStyle = raw.flowStyle;
  }
  if ('smokeRakeX' in raw) {
    if (!isStepValue(raw.smokeRakeX, -0.85, 0.85, 0.05)) return null;
    out.smokeRakeX = roundTo(raw.smokeRakeX, 2);
  }
  if ('sliceEnabled' in raw) {
    if (typeof raw.sliceEnabled !== 'boolean') return null;
    out.sliceEnabled = raw.sliceEnabled;
  }
  if ('sliceAxis' in raw) {
    if (!SLICE_AXES.has(raw.sliceAxis)) return null;
    out.sliceAxis = raw.sliceAxis;
  }
  if ('slicePosition' in raw) {
    const r = SLICE_RANGES[out.sliceAxis || 'x'];
    if (!isStepValue(raw.slicePosition, r.min, r.max, r.step)) return null;
    out.slicePosition = roundTo(raw.slicePosition, 2);
  }
  if ('sliceMetric' in raw) {
    if (!SLICE_METRICS.has(raw.sliceMetric)) return null;
    out.sliceMetric = raw.sliceMetric;
  }
  return out;
}

function normalizeCameraPose(raw, strict = false) {
  if (raw == null) return null;
  if (!isPlainObject(raw)) return strict ? undefined : null;
  if (strict && !hasOnlyKeys(raw, CAMERA_KEYS)) return undefined;
  if (!isVec3(raw.position, 500) || !isVec3(raw.target, 500)) return strict ? undefined : null;
  const dist = Math.hypot(
    raw.position[0] - raw.target[0],
    raw.position[1] - raw.target[1],
    raw.position[2] - raw.target[2],
  );
  if (!(dist > 0.25 && dist < 200)) return strict ? undefined : null;
  return {
    position: raw.position.map(n => roundTo(n, 3)),
    target: raw.target.map(n => roundTo(n, 3)),
  };
}

function normalizeProbe(raw, strict = false) {
  if (raw == null) return null;
  if (!isPlainObject(raw)) return strict ? undefined : null;
  if (strict && !hasOnlyKeys(raw, PROBE_KEYS)) return undefined;
  if (!isVec3(raw.point, 20)) return strict ? undefined : null;
  const [px, py, pz] = raw.point;
  if (Math.abs(px) > 10 || py < -2 || py > 10 || pz < -15 || pz > 15) return strict ? undefined : null;
  if (typeof raw.allowMarch !== 'boolean') return strict ? undefined : null;
  const out = {
    point: raw.point.map(n => roundTo(n, 4)),
    allowMarch: raw.allowMarch,
  };
  if ('normal' in raw && raw.normal !== undefined) {
    if (!isVec3(raw.normal, 2)) return strict ? undefined : null;
    out.normal = raw.normal.map(n => roundTo(n, 4));
  }
  if ('viewDir' in raw && raw.viewDir !== undefined) {
    if (!isVec3(raw.viewDir, 2)) return strict ? undefined : null;
    out.viewDir = raw.viewDir.map(n => roundTo(n, 4));
  }
  return out;
}

function toBase64Url(text) {
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(encoded) {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (encoded.length % 4)) % 4);
  try {
    return atob(padded);
  } catch {
    return null;
  }
}

export function encodeSnapshot({ state = {}, studioExt = {}, cameraPose = null, probe = null } = {}) {
  const payload = {
    v: SNAPSHOT_VERSION,
    state: normalizeStateForEncode(state),
    studioExt: normalizeExtForEncode(studioExt),
    cameraPose: normalizeCameraPose(cameraPose, false),
    probe: normalizeProbe(probe, false),
  };
  return HASH_PREFIX + toBase64Url(JSON.stringify(payload));
}

export function decodeSnapshot(hash) {
  if (typeof hash !== 'string') return null;
  const trimmed = hash.trim();
  if (!trimmed || trimmed.length > MAX_HASH_LENGTH) return null;
  let encoded = null;
  if (trimmed.startsWith(HASH_PREFIX)) encoded = trimmed.slice(HASH_PREFIX.length);
  else if (trimmed.startsWith('aero=')) encoded = trimmed.slice('aero='.length);
  else return null;
  if (!encoded) return null;
  const jsonText = fromBase64Url(encoded);
  if (!jsonText) return null;
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || !hasOnlyKeys(parsed, TOP_KEYS)) return null;
  if (parsed.v !== SNAPSHOT_VERSION) return null;
  const state = validateStateForDecode(parsed.state ?? {});
  if (!state) return null;
  const studioExt = validateExtForDecode(parsed.studioExt ?? {});
  if (!studioExt) return null;
  const cameraPose = normalizeCameraPose(parsed.cameraPose ?? null, true);
  if (cameraPose === undefined) return null;
  const probe = normalizeProbe(parsed.probe ?? null, true);
  if (probe === undefined) return null;
  return { state, studioExt, cameraPose, probe };
}

export function createExperiment({ apply, onActive, stepMs = null } = {}) {
  let active = false;
  let timer = null;
  let token = 0;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const stop = () => {
    token += 1;
    clearTimer();
    if (!active) return;
    active = false;
    onActive?.(false);
  };

  const start = axis => {
    const plan = EXPERIMENT_PLANS[axis];
    if (!plan) return false;
    const wasActive = active;
    token += 1;
    clearTimer();
    const runToken = token;
    active = true;
    if (!wasActive) onActive?.(true);
    const delay = typeof stepMs === 'number' && Number.isFinite(stepMs) && stepMs >= 0 ? stepMs : plan.stepMs;
    let index = 0;

    const tick = () => {
      if (runToken !== token) return;
      const value = plan.values[index];
      index += 1;
      apply?.({ [plan.key]: value });
      if (runToken !== token) return;
      if (index >= plan.values.length) {
        timer = setTimeout(() => {
          if (runToken !== token) return;
          timer = null;
          active = false;
          onActive?.(false);
        }, delay);
        return;
      }
      timer = setTimeout(tick, delay);
    };

    tick();
    return true;
  };

  return {
    start,
    stop,
    get active() { return active; },
  };
}

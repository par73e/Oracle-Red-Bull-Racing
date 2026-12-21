import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { hasCachedAsset } from './asset-cache.js';
import { applyRig, inspectRig } from './rig.js';
import { makeFlowMaterial } from './flow-tracing.js';
import { selectCoverage } from './flow-catalog.js';
import { captureCondition, resolveRelativeWind } from './flow-condition.js';
import { createProbeController } from './probe-controller.js';
import { createSliceCoordinator } from './slice-coordinator.js';
import { AeroCompare, CurtainCompare } from './aero-compare.js';
import { F1_SCENARIOS } from './scenarios.js';
import { ShowroomTour } from './showroom-tour.js';
import { capturePhoto2K, getPhotoOptions, resolvePhotoDimensions } from './photo-capture.js';
import { AeroAudio } from './aero-audio.js';
import { AeroHotspots } from './hotspots.js';
import { createAeroEnvelope } from './aero-envelope.js';
import { createSurfacePressureOverlay } from './surface-pressure.js';
import { VortexCoreOverlay } from './vortex-core.js';
import { Environments, isTrackEnvironment } from './environments.js';
import { createSpaShadowGeometry } from './spa-scene.js';
import { createMonzaShadowGeometry } from './monza-scene.js';
import { createSilverstoneShadowGeometry } from './silverstone-scene.js';
import { createMonacoShadowGeometry } from './monaco-scene.js';
import {
  DEFAULT_CONFIG, VALID_ENVS, drsEndpoint,
  createStudioState, applyOperatingDefaults, hydrateSavedState, persistStudioState, createForcesMemo,
} from './studio-state.js';
import { bakeCustomPmrem, createIndoorContactShadow } from './materials.js';
import { getModelUrl, disposeModel, parsePreparedCarModel } from './model-loader.js';
import { VehicleSession } from './vehicle-session.js';
import { decodeSnapshot } from './experiments.js';
import {
  createBaselineSnapshot,
  formatBaselineLabel,
  formatCurrentLabel,
  applyCurtainLabels,
  createExperimentController,
} from './experiment-controller.js';
import { computeBoundsTree, acceleratedRaycast } from 'three-mesh-bvh';
THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

const $ = id => document.getElementById(id);
const viewport = $('viewport');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const state = createStudioState();
let persistenceReady = false;
let persistenceSuppressed = false;
let savedCameraPose = hydrateSavedState(state);
let cameraSaveTimer = 0;

const initialHashSnapshot = decodeSnapshot(window.location.hash);
if (initialHashSnapshot) {
  persistenceSuppressed = true;
  Object.assign(state, initialHashSnapshot.state);
  state.ambientWindMps = 0;
  state.drsCurrent = state.drs;
  state.wheelSpeedMps = state.groundSpeed / 3.6;
  if (initialHashSnapshot.cameraPose) {
    savedCameraPose = {
      environment: state.environment,
      position: initialHashSnapshot.cameraPose.position.slice(),
      target: initialHashSnapshot.cameraPose.target.slice(),
    };
  } else {
    savedCameraPose = null;
  }
}

function releasePersistenceGuard() {
  persistenceSuppressed = false;
}

function saveState() {
  if (!persistenceReady || persistenceSuppressed) return;
  persistStudioState(state, savedCameraPose);
}

function captureCameraPose() {
  savedCameraPose = {
    environment: state.environment,
    position: camera.position.toArray(),
    target: orbit.target.toArray(),
  };
}

function clearSavedCameraPose() {
  savedCameraPose = null;
  clearTimeout(cameraSaveTimer);
  cameraSaveTimer = 0;
}

function scheduleCameraPoseSave() {
  if (!persistenceReady) return;
  clearTimeout(cameraSaveTimer);
  cameraSaveTimer = setTimeout(() => {
    cameraSaveTimer = 0;
    captureCameraPose();
    saveState();
  }, 220);
}

let mainSession = null, peerSession = null, configs, loadSerial = 0, transition = null;
let mainLoadAbort = null, peerLoadAbort = null, lastFailedModelId = null;
const getMainRig = () => mainSession?.rig ?? null;
const getMainModel = () => mainSession?.model ?? null;
const getMainCatalog = () => mainSession?.catalog ?? null;
const isStillCondition = () => state.speed <= 0 && state.wheelSpeedMps <= 0;
let lastTime = performance.now(), statsTime = lastTime, frameCount = 0, fps = 0;
let wasNarrow = innerWidth <= 620;

const loader = new GLTFLoader();
loader.setMeshoptDecoder(MeshoptDecoder);
const scene = new THREE.Scene();
scene.background = new THREE.Color('#11161d');
const camera = new THREE.PerspectiveCamera(34, 1, .025, 700);
let surfacePressure = null;
let vortexCore = null;
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, innerWidth < 620 ? 1.25 : 1.5));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.shadowMap.autoUpdate = false;
renderer.shadowMap.needsUpdate = true;
viewport.appendChild(renderer.domElement);
renderer.domElement.setAttribute('aria-label', '赛车三维自由观察视图：拖动以自身视角转向，右键平移，滚轮进退，WASD与QE移动，双击车身聚焦');

const pmrem = new THREE.PMREMGenerator(renderer);
const studioEnvTarget = bakeCustomPmrem(pmrem, 'studio');
const windEnvTarget = bakeCustomPmrem(pmrem, 'wind');
scene.environment = windEnvTarget.texture;
scene.environmentIntensity = .90;
pmrem.dispose();

const worlds = new Environments(renderer, {
  studio: studioEnvTarget.texture,
  wind: windEnvTarget.texture,
});
const VALID_STATUS_TONES = new Set(['ready', 'approx', 'idle', 'loading', 'error']);
let lastFlowStatusMessage = '';
let lastFlowStatusTone = 'idle';

function updateFlowDetail(message = lastFlowStatusMessage, tone = lastFlowStatusTone) {
  const detailEl = $('flow-detail');
  if (!detailEl) return;
  if (isStillCondition()) {
    detailEl.textContent = '静止 · 来流与车轮均为 0 · 当前无流场求解';
    return;
  }
  if (!state.flow || state.flowDensity <= 0) {
    detailEl.textContent = '流线已隐藏 · 当前未渲染流场';
    return;
  }
  if (tone === 'loading') {
    detailEl.textContent = `${message || '正在加载或计算流场…'} · ${state.model.toUpperCase()}`;
    return;
  }
  if (tone === 'error') {
    detailEl.textContent = `${message || '流场数据异常'} · 请重试`;
    return;
  }
  const presented = mainSession?.jobs?.presented;
  const catalog = mainSession?.catalog?.catalog;
  if (!presented || !catalog || presented.condition?.model !== state.model) {
    detailEl.textContent = '流场尚未就绪';
    return;
  }
  const srcNodes = (presented.sources || []).map(s => catalog.byId.get(s.id)).filter(Boolean);
  const allRefined = srcNodes.length > 0 && srcNodes.every(n => Boolean(n.refined));
  const anyRefined = srcNodes.some(n => Boolean(n.refined));
  const hasNodeForces = srcNodes.length > 0 && srcNodes.every(n => Boolean(n.forces));
  const flowTier = presented.mode === 'exact'
    ? (allRefined ? '精算主干实算' : '普通实算节点')
    : presented.mode === 'interpolated'
      ? (allRefined ? '精算区间插值' : anyRefined ? '混合区间插值' : '普通实算插值')
      : presented.mode === 'synthesized'
        ? (anyRefined ? '精算基底+多轴合成' : '粗网格+多轴合成')
        : '未知来源';
  const forces = readForces();
  const forceTier = forces.downforceN !== null
    ? (hasNodeForces && forces.rawDownforceN !== null ? 'F1 工程校准（含节点原始积分）' : 'F1 工程校准（合成/无单点积分）')
    : '力值未就绪';
  const nodeIds = srcNodes.map(n => n.id).join('+');
  const lines = presented.lines ?? mainSession?.layers?.whole?.count ?? 0;
  detailEl.textContent = `${state.model.toUpperCase()} · ${flowTier}${nodeIds ? ` [${nodeIds}]` : ''} · ${forceTier} · ${Math.round(state.speed)} km/h / ${state.windAngle > 0 ? '+' : ''}${state.windAngle}° / DRS ${Math.round(state.drsCurrent * 100)}%${lines ? ` · ${lines} 线` : ''}`;
}

function updateFlowStatus(message, tone) {
  const resolvedTone = VALID_STATUS_TONES.has(tone) ? tone : 'idle';
  lastFlowStatusMessage = message;
  lastFlowStatusTone = resolvedTone;
  const statusEl = $('flow-status');
  if (statusEl && statusEl.textContent !== message) statusEl.textContent = message;
  const retryEl = $('flow-retry');
  if (retryEl) {
    const showRetry = resolvedTone === 'error';
    if (retryEl.hidden === showRetry) retryEl.hidden = !showRetry;
  }
  const dotEl = $('flow-dot');
  if (dotEl && dotEl.dataset.tone !== resolvedTone) {
    dotEl.dataset.tone = resolvedTone;
  }
  updateFlowDetail(message, resolvedTone);
}

const carTurntable = new THREE.Group();
carTurntable.name = 'CAR_TURNTABLE';
scene.add(carTurntable);

const flowMaterial = makeFlowMaterial();
surfacePressure = createSurfacePressureOverlay({
  parent: carTurntable,
  detailEl: $('surface-pressure-detail'),
});
vortexCore = new VortexCoreOverlay({
  parent: carTurntable,
  detailEl: $('vortex-detail'),
});
const aeroAudio = new AeroAudio();
const studioExt = {
  flowStyle: 'lines',
  smokeRakeX: 0,
  sliceEnabled: false,
  sliceAxis: 'x',
  slicePosition: 0,
  sliceMetric: 'speed',
  photoWatermark: true,
};
const mainForcesMemo = createForcesMemo();
const peerForcesMemo = createForcesMemo();
let primaryProbeIsPeer = false;
let baselineState = null;
let baselineSpin = 0;
let pendingSnapshotProbe = null;
let aeroEnvelope = null;
const CAMERA_TRANSITION_MS = 760;

function isPeerStillCondition() {
  if (baselineState) return baselineState.speed <= 0 && baselineState.wheelSpeedMps <= 0;
  return isStillCondition();
}

function getPeerEffectiveState() {
  if (baselineState) {
    return { ...baselineState, flow: state.flow, flowDensity: state.flowDensity };
  }
  return { ...state, model: peerSession?.carId };
}

function syncSliceMetricButtons(activeMetric) {
  document.querySelectorAll('[data-slice-metric]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.sliceMetric === activeMetric));
  });
}

const sliceCoord = createSliceCoordinator({
  studioExt,
  getMainSession: () => mainSession,
  getPeerSession: () => peerSession,
  getMainSpeedKmh: () => state.speed,
  getPeerSpeedKmh: () => (baselineState ? baselineState.speed : state.speed),
  isCurtainActive: () => Boolean(curtainCompare?.active),
  isMainStill: () => isStillCondition(),
  isPeerStill: () => isPeerStillCondition(),
  legendEl: $('slice-delta-legend'),
  onMetricChange: metric => syncSliceMetricButtons(metric),
});

function syncProbeUi() {
  const isEnabled = Boolean(probeCtrl?.enabled);
  $('probe-toggle')?.setAttribute('aria-checked', String(isEnabled));
  $('app')?.classList.toggle('is-probe-mode', isEnabled);
  if (!isEnabled) primaryProbeIsPeer = false;
}

const probeCtrl = createProbeController({
  parent: carTurntable,
  viewport,
  camera,
  domElement: renderer.domElement,
  resolveTarget: clientX => resolveProbeTarget(clientX),
  isStill: target => (target?.isPeer ? isPeerStillCondition() : isStillCondition()),
  onChange: () => {
    syncProbeUi();
    updateActiveToolIndicators?.();
  },
  collapsePanel: () => setPanel(null),
});

function createVehicleSession(carId, role) {
  const isPeer = role === 'peer';
  const session = new VehicleSession({
    carId,
    role,
    parent: carTurntable,
    flowMaterial,
    smokeOpacity: state.environment === 'wind' ? 0.48 : 0.40,
    onCatalogChange: changedSession => {
      if (isPeer) {
        peerForcesMemo.invalidate();
      } else if (changedSession === mainSession) {
        mainForcesMemo.invalidate();
        updateCoverageGuidance();
        updateForcesDisplay();
        if (isForcesPopoverOpen()) aeroCompare.render(changedSession.catalog, state);
      }
    },
    onStatus: (msg, tone) => {
      if (!isPeer && session === mainSession) updateFlowStatus(msg, tone);
    },
  });
  session.setExtras({
    getStyle: () => studioExt.flowStyle,
    getSmokeRakeX: () => studioExt.smokeRakeX,
    needsField: () => Boolean(studioExt.sliceEnabled || probeCtrl.enabled),
    getSliceRequest: cond => sliceCoord.buildRequest(isPeer, cond),
    onSliceResult: sliceResult => {
      if (session.disposed) return;
      sliceCoord.onSliceResult(isPeer, sliceResult);
    },
    onProbeResult: (probeResult, slot = 'A') => {
      if (session.disposed || !probeCtrl.enabled) return;
      const still = isPeer ? isPeerStillCondition() : isStillCondition();
      if (still) {
        probeCtrl.clearSession(session, false);
        return;
      }
      if (isPeer && !curtainCompare?.active) return;
      if (slot === 'A') primaryProbeIsPeer = isPeer;
      const refKmh = isPeer && baselineState ? baselineState.speed : state.speed;
      const label = curtainCompare?.active
        ? (baselineState
          ? (isPeer ? `${(session.carId || '').toUpperCase()} 基准` : `${(session.carId || '').toUpperCase()} 当前`)
          : (session.carId || '').toUpperCase())
        : null;
      probeCtrl.onResult(session, slot, probeResult, Math.max(1, (refKmh || 0) / 3.6), label);
    },
    onStill: () => {
      session.publishedCondition = null;
      sliceCoord.onStill(isPeer);
      probeCtrl.clearSession(session, false);
    },
    onReset: () => {
      session.publishedCondition = null;
      sliceCoord.onReset(isPeer);
      probeCtrl.clearSession(session, false);
    },
    onFieldUpdated: publishedCondition => {
      if (session.disposed) return;
      session.publishedCondition = publishedCondition;
      const still = isPeer ? isPeerStillCondition() : isStillCondition();
      if (!still) {
        if (!isPeer && pendingSnapshotProbe) {
          const queuedProbe = pendingSnapshotProbe;
          pendingSnapshotProbe = null;
          primaryProbeIsPeer = false;
          probeCtrl.restore(session, queuedProbe, 'A');
        } else {
          probeCtrl.refresh(session);
        }
      }
      sliceCoord.onFieldUpdated(isPeer);
    },
  });
  return session;
}

worlds.set(state.environment, state.model === 'rb19' ? 2023 : 2021);

function syncTurntable() {
  const yawRad = state.environment === 'wind' ? THREE.MathUtils.degToRad(state.windAngle || 0) : 0;
  if (Math.abs(carTurntable.rotation.y - yawRad) > 1e-6) {
    carTurntable.rotation.y = yawRad;
    carTurntable.updateMatrixWorld(true);
    renderer.shadowMap.needsUpdate = true;
  }
  worlds.setYaw(yawRad);
}

const hemi = new THREE.HemisphereLight(0xdce8ff, 0x5c6876, .34);
scene.add(hemi);
const key = new THREE.DirectionalLight(0xfff8ee, 3.05);
key.position.set(3, 6, 4);
key.castShadow = true;
key.shadow.mapSize.set(2048, 2048);
Object.assign(key.shadow.camera, { left: -4, right: 4, top: 4, bottom: -4, near: .5, far: 18 });
key.shadow.bias = -.00015;
key.shadow.normalBias = .025;
scene.add(key);

const fill = new THREE.DirectionalLight(0xdce9ff, .72);
fill.position.set(-4, 3, -2);
scene.add(fill);

const rim = new THREE.DirectionalLight(0xcfe0ff, 2.2);
rim.position.set(1, 4, -5);
scene.add(rim);

const floorInspectionLight = new THREE.DirectionalLight(0xeef4ff, 3.4);
floorInspectionLight.position.set(2.2, -5.0, 1.5);
floorInspectionLight.visible = false;
scene.add(floorInspectionLight);

const floorInspectionFill = new THREE.DirectionalLight(0xdce8ff, 1.8);
floorInspectionFill.position.set(-2.5, -4.5, -2.0);
floorInspectionFill.visible = false;
scene.add(floorInspectionFill);

const floor = new THREE.Mesh(
  new THREE.PlaneGeometry(200, 200),
  new THREE.ShadowMaterial({ color: '#05080c', opacity: .34 })
);
floor.rotation.x = -Math.PI / 2;
floor.position.y = -.035;
floor.receiveShadow = true;
scene.add(floor);

const trackShadowMat = new THREE.ShadowMaterial({
  color: '#05080c',
  opacity: .38,
  polygonOffset: true,
  polygonOffsetFactor: -2,
  polygonOffsetUnits: -2,
  depthWrite: false,
});
const trackShadowFloors = {
  'eau-rouge': new THREE.Mesh(createSpaShadowGeometry(), trackShadowMat),
  monza: new THREE.Mesh(createMonzaShadowGeometry(), trackShadowMat),
  silverstone: new THREE.Mesh(createSilverstoneShadowGeometry(), trackShadowMat),
  monaco: new THREE.Mesh(createMonacoShadowGeometry(), trackShadowMat),
};
for (const mesh of Object.values(trackShadowFloors)) {
  mesh.receiveShadow = true;
  mesh.visible = false;
  scene.add(mesh);
}

const ORBIT_MAX_POLAR = Math.PI * .995;
const SPA_OVERVIEW_MAX_POLAR = THREE.MathUtils.degToRad(48);

const orbit = new OrbitControls(camera, renderer.domElement);
orbit.enableDamping = true;
orbit.dampingFactor = .07;
orbit.rotateSpeed = 1.65;
orbit.panSpeed = 1.25;
orbit.zoomSpeed = 1.2;
orbit.minDistance = .35;
orbit.maxDistance = 18;
orbit.maxPolarAngle = ORBIT_MAX_POLAR;
orbit.screenSpacePanning = true;
orbit.enabled = !state.freeMode;

// A sub-pixel residual at normal viewport sizes. Damping otherwise approaches
// its endpoint asymptotically, leaving a tiny camera drift after input stops.
const CAMERA_SETTLE_EPSILON = 5e-5;
const MAX_PITCH = Math.PI * .495;
const lookState = {
  yaw: 0,
  pitch: 0,
  targetYaw: 0,
  targetPitch: 0,
  focusDistance: 6,
};

function syncLookFromTarget(pos = camera.position, target = orbit.target) {
  const dir = target.clone().sub(pos);
  const len = dir.length();
  if (len > 1e-5) {
    lookState.focusDistance = len;
    dir.divideScalar(len);
    lookState.pitch = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(dir.y, -1, 1)), -MAX_PITCH, MAX_PITCH);
    if (Math.hypot(dir.x, dir.z) > 1e-5) lookState.yaw = Math.atan2(dir.x, dir.z);
    lookState.targetYaw = lookState.yaw;
    lookState.targetPitch = lookState.pitch;
  }
  camera.lookAt(target);
}

function applyLookOrientation(dt = 0) {
  const settled = reducedMotion || dt <= 0 || (
    Math.abs(lookState.targetYaw - lookState.yaw) <= CAMERA_SETTLE_EPSILON &&
    Math.abs(lookState.targetPitch - lookState.pitch) <= CAMERA_SETTLE_EPSILON
  );
  if (settled) {
    lookState.yaw = lookState.targetYaw;
    lookState.pitch = lookState.targetPitch;
  } else {
    lookState.yaw = THREE.MathUtils.damp(lookState.yaw, lookState.targetYaw, 18, dt);
    lookState.pitch = THREE.MathUtils.damp(lookState.pitch, lookState.targetPitch, 18, dt);
  }
  const cosPitch = Math.cos(lookState.pitch);
  const fx = Math.sin(lookState.yaw) * cosPitch;
  const fy = Math.sin(lookState.pitch);
  const fz = Math.cos(lookState.yaw) * cosPitch;
  orbit.target.set(
    camera.position.x + fx * lookState.focusDistance,
    camera.position.y + fy * lookState.focusDistance,
    camera.position.z + fz * lookState.focusDistance
  );
  camera.lookAt(orbit.target);
  return settled;
}

function updateCameraHint() {
  const hint = $('camera-hint');
  if (!hint) return;
  if (state.freeMode) {
    hint.innerHTML = '自身视角转向 · 右键平移 · 滚轮进退 · <kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> 移动 · <kbd>Q</kbd><kbd>E</kbd> 升降 · 双击车身聚焦';
  } else {
    const partLabel = { hero: '整车中心', front: '前翼侧箱', side: '车身侧面', drs: '尾翼机构', floor: '底板区域' }[state.view] || '当前部位';
    hint.innerHTML = `围绕${partLabel}旋转 · 右键平移 · 滚轮缩放 · 双击车身切换中心 · <kbd>0</kbd>/<kbd>WASD</kbd> 自由观察`;
  }
}

function setCameraMode(freeMode) {
  state.freeMode = Boolean(freeMode);
  orbit.enabled = !state.freeMode;
  const freeBtn = $('free-camera');
  if (freeBtn) freeBtn.setAttribute('aria-pressed', String(state.freeMode));
  if (state.freeMode) {
    document.querySelectorAll('[data-view]').forEach(b => b.setAttribute('aria-pressed', 'false'));
    syncLookFromTarget(camera.position, orbit.target);
  }
  updateCameraHint();
  saveState();
}

function markFreeCameraActive() {
  setCameraMode(true);
}

orbit.addEventListener('start', () => {
  transition = null;
});
orbit.addEventListener('end', () => {
  scheduleCameraPoseSave();
});

function closeAllTelemetryPopovers({ includePinned = false } = {}) {
  document.querySelectorAll('.telemetry-item.is-open').forEach(item => {
    if (!includePinned && item.classList.contains('is-pinned')) return;
    item.classList.remove('is-open', 'is-dragging', 'is-pinned');
    item.querySelector('.readout')?.setAttribute('aria-expanded', 'false');
    if (item.dataset.telemetry === 'downforce' && $('forces-close-btn')) $('forces-close-btn').hidden = true;
  });
}

const WHEEL_QUIET_MS = 180;
let lastCameraWheelAt = -Infinity;
let cameraStillLastFrame = false;

function setAutoHidden(hidden) {
  const next = Boolean(hidden && state.autoHide && !state.manualHidden);
  if (state.autoHidden === next) return;
  state.autoHidden = next;
  $('app').classList.toggle('auto-hidden', next);
  if (next) closeAllTelemetryPopovers();
}

function noteCameraActivity() {
  cameraStillLastFrame = false;
  setAutoHidden(true);
}

function updateAutoReveal(now, cameraSettled) {
  const still = cameraSettled && !pointerTrack?.onCanvas && !freeKeys.size &&
    now - lastCameraWheelAt >= WHEEL_QUIET_MS;
  if (state.autoHidden && still && cameraStillLastFrame) setAutoHidden(false);
  cameraStillLastFrame = still;
}

function settleOrbitDamping(distance) {
  const { _sphericalDelta: rotation, _panOffset: pan } = orbit;
  if (Math.abs(rotation.theta) > CAMERA_SETTLE_EPSILON ||
      Math.abs(rotation.phi) > CAMERA_SETTLE_EPSILON ||
      pan.lengthSq() > (distance * CAMERA_SETTLE_EPSILON) ** 2) return false;
  rotation.set(0, 0, 0);
  pan.set(0, 0, 0);
  return true;
}

renderer.domElement.addEventListener('contextmenu', e => e.preventDefault());

let pointerTrack = null;
const EDGE_LOCK_MARGIN = 12;

function isCanvasPointerLocked() {
  return document.pointerLockElement === renderer.domElement;
}

function lockCanvasPointer() {
  if (isCanvasPointerLocked() || !renderer.domElement.requestPointerLock) return;
  try {
    const res = renderer.domElement.requestPointerLock({ unadjustedMovement: true });
    if (res && typeof res.catch === 'function') {
      res.catch(() => {
        try {
          const fallback = renderer.domElement.requestPointerLock();
          if (fallback && typeof fallback.catch === 'function') fallback.catch(() => {});
        } catch {}
      });
    }
  } catch {
    try {
      const fallback = renderer.domElement.requestPointerLock();
      if (fallback && typeof fallback.catch === 'function') fallback.catch(() => {});
    } catch {}
  }
}

function exitCanvasPointerLock() {
  if (isCanvasPointerLocked()) {
    try { document.exitPointerLock(); } catch {}
  }
}

function maybeLockPointerAtEdge(clientX, clientY, dx, dy) {
  if (!pointerTrack?.onCanvas || !pointerTrack.moved || pointerTrack.lockRequested || pointerTrack.pointerType !== 'mouse') return;
  const w = Math.max(1, window.innerWidth);
  const h = Math.max(1, window.innerHeight);
  const atLeft = clientX <= EDGE_LOCK_MARGIN && clientX < pointerTrack.x && dx <= 0;
  const atRight = clientX >= w - 1 - EDGE_LOCK_MARGIN && clientX > pointerTrack.x && dx >= 0;
  const atTop = clientY <= EDGE_LOCK_MARGIN && clientY < pointerTrack.y && dy <= 0;
  const atBottom = clientY >= h - 1 - EDGE_LOCK_MARGIN && clientY > pointerTrack.y && dy >= 0;
  if (atLeft || atRight || atTop || atBottom) {
    pointerTrack.lockRequested = true;
    lockCanvasPointer();
  }
}

function applyPointerDelta(dx, dy, panMode) {
  if (!dx && !dy) return;
  if (state.freeMode) {
    if (panMode) {
      const forward = new THREE.Vector3();
      camera.getWorldDirection(forward);
      const right = new THREE.Vector3().crossVectors(forward, camera.up).normalize();
      const up = new THREE.Vector3().crossVectors(right, forward).normalize();
      const refDist = THREE.MathUtils.clamp(camera.position.length(), 1.2, 16);
      const scale = 2 * refDist * Math.tan(THREE.MathUtils.degToRad(camera.fov * .5)) / Math.max(1, viewport.clientHeight);
      const panDelta = right.multiplyScalar(-dx * scale).addScaledVector(up, dy * scale);
      camera.position.add(panDelta);
      orbit.target.add(panDelta);
    } else {
      const sensitivity = (THREE.MathUtils.degToRad(camera.fov) / Math.max(240, viewport.clientHeight)) * 2.05;
      lookState.targetYaw -= dx * sensitivity;
      lookState.targetPitch = THREE.MathUtils.clamp(lookState.targetPitch - dy * sensitivity, -MAX_PITCH, MAX_PITCH);
    }
    return;
  }
  if (!isCanvasPointerLocked()) return;
  pointerTrack && (pointerTrack.lockedUsed = true);
  if (panMode) {
    orbit._pan(dx * orbit.panSpeed, dy * orbit.panSpeed);
  } else {
    const h = Math.max(1, renderer.domElement.clientHeight);
    orbit._rotateLeft(2 * Math.PI * (dx * orbit.rotateSpeed) / h);
    orbit._rotateUp(2 * Math.PI * (dy * orbit.rotateSpeed) / h);
  }
  orbit.update();
}

document.addEventListener('pointerlockchange', () => {
  const locked = isCanvasPointerLocked();
  orbit.enabled = !locked && !state.freeMode;
  if (pointerTrack) {
    pointerTrack.skipNextLockDelta = locked;
    if (!locked) {
      orbit._rotateStart?.set(pointerTrack.lastX, pointerTrack.lastY);
      orbit._panStart?.set(pointerTrack.lastX, pointerTrack.lastY);
    }
  }
});

window.addEventListener('pointerdown', e => {
  if ($('credits')?.open) return;
  const onCanvas = e.target === renderer.domElement;
  if (onCanvas && state.freeMode) {
    try { renderer.domElement.setPointerCapture(e.pointerId); } catch {}
  }
  pointerTrack = {
    id: e.pointerId,
    pointerType: e.pointerType,
    x: e.clientX,
    y: e.clientY,
    lastX: e.clientX,
    lastY: e.clientY,
    button: e.button,
    panMode: e.button === 2 || e.button === 1 || e.shiftKey || e.ctrlKey,
    onCanvas,
    startedOutsideDrawer: !e.target.closest?.('#drawer, .rail, .flow-state, #credits, #hotspot-layer, #hotspot-card, #scenario-banner, #tour-badge, #compare-curtain, #active-pills, .topbar, .top-right'),
    moved: false,
    lockRequested: false,
    skipNextLockDelta: false,
    lockedUsed: false,
  };
}, { passive: true });

window.addEventListener('pointermove', e => {
  if (!pointerTrack || e.pointerId !== pointerTrack.id) return;
  const locked = isCanvasPointerLocked();
  const dx = locked ? (e.movementX || 0) : (e.clientX - pointerTrack.lastX);
  const dy = locked ? (e.movementY || 0) : (e.clientY - pointerTrack.lastY);
  if (!locked) {
    pointerTrack.lastX = e.clientX;
    pointerTrack.lastY = e.clientY;
  }
  if (locked && pointerTrack.skipNextLockDelta) {
    pointerTrack.skipNextLockDelta = false;
    if (Math.hypot(dx, dy) > 80) return;
  }
  if (!pointerTrack.moved && (locked || Math.hypot(e.clientX - pointerTrack.x, e.clientY - pointerTrack.y) > 4)) {
    pointerTrack.moved = true;
    if (pointerTrack.onCanvas) transition = null;
  }
  if (!locked) maybeLockPointerAtEdge(e.clientX, e.clientY, dx, dy);
  if (pointerTrack.onCanvas && pointerTrack.moved && (dx || dy)) {
    noteCameraActivity();
    applyPointerDelta(dx, dy, pointerTrack.panMode);
  }
}, { passive: true });

window.addEventListener('pointerup', e => {
  if (!pointerTrack || e.pointerId !== pointerTrack.id) return;
  const { moved: wasMoved, button, onCanvas, startedOutsideDrawer, lockedUsed } = pointerTrack;
  pointerTrack = null;
  exitCanvasPointerLock();
  try {
    if (renderer.domElement.hasPointerCapture?.(e.pointerId)) {
      renderer.domElement.releasePointerCapture(e.pointerId);
    }
  } catch {}
  if (wasMoved && onCanvas) {
    if (state.freeMode) {
      captureCameraPose();
      saveState();
    } else if (lockedUsed) {
      scheduleCameraPoseSave();
    }
  }
  if (!wasMoved && state.autoHidden) {
    setAutoHidden(false);
  }
  if (!wasMoved && button === 0 && state.panel && startedOutsideDrawer && !e.target.closest?.('#drawer, .rail, .flow-state, #credits, .telemetry-popover, #hotspot-layer, #hotspot-card, #scenario-banner, #tour-badge, #compare-curtain, #active-pills, .topbar, .top-right')) {
    setPanel(null);
  }
  if (!wasMoved && button === 0 && !e.target.closest?.('.downforce-dock, .telemetry-popover, .hud')) {
    unpinForcesPopover();
  }
}, { passive: true });

window.addEventListener('pointercancel', e => {
  exitCanvasPointerLock();
  try {
    if (renderer.domElement.hasPointerCapture?.(e.pointerId)) {
      renderer.domElement.releasePointerCapture(e.pointerId);
    }
  } catch {}
  pointerTrack = null;
}, { passive: true });

renderer.domElement.addEventListener('wheel', e => {
  if (e.deltaY && !e.ctrlKey) {
    lastCameraWheelAt = performance.now();
    noteCameraActivity();
  }
  if (!state.freeMode) return;
  e.preventDefault();
  transition = null;
  const forward = new THREE.Vector3();
  camera.getWorldDirection(forward);
  const refDist = THREE.MathUtils.clamp(camera.position.length(), .8, 24);
  const step = -THREE.MathUtils.clamp(e.deltaY, -120, 120) * .0025 * refDist;
  camera.position.addScaledVector(forward, step);
  orbit.target.addScaledVector(forward, step);
  scheduleCameraPoseSave();
}, { passive: false });

const FREE_MOVE_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'Space', 'ShiftLeft', 'ShiftRight', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const freeKeys = new Set();
window.addEventListener('keydown', e => {
  if (e.target.closest?.('input, textarea, select, button, dialog, [contenteditable]')) {
    if (e.code === 'Escape' && state.panel) { setPanel(null); return; }
    // Curtain-bar buttons keep focus after a click; a second Esc must still close the curtain.
    if (e.code === 'Escape' && curtainCompare?.active && e.target.closest?.('button') && !e.target.closest?.('dialog')) curtainCompare.deactivate();
    return;
  }
  if (e.code === 'Escape') {
    if (curtainCompare?.active && state.panel) { setPanel(null); return; }
    if (curtainCompare?.active) { curtainCompare.deactivate(); return; }
    if (showroomTour?.active) { showroomTour.stop(); return; }
    if (aeroHotspots?.activeId) { aeroHotspots.clearSelection(); return; }
    if (probeCtrl?.primary.pinned || probeCtrl?.secondary.pinned) { probeCtrl.clearSession(null, true); return; }
    if ($('scenario-banner') && !$('scenario-banner').hidden) { clearScenarioBanner(); return; }
    if (isForcesPopoverOpen()) { unpinForcesPopover(); return; }
    if (state.panel) setPanel(null);
    closeAllTelemetryPopovers();
    return;
  }
  if (curtainCompare?.active && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if (e.code === 'BracketLeft') { e.preventDefault(); curtainCompare.nudge(-0.05); return; }
    if (e.code === 'BracketRight') { e.preventDefault(); curtainCompare.nudge(0.05); return; }
  }
  if (e.code === 'KeyH' && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    $('interface-toggle')?.click();
    return;
  }
  if (!e.metaKey && !e.ctrlKey && !e.altKey) {
    if (e.code === 'Digit0') { showroomTour?.stop(); activateFreeView(); return; }
    if (e.code === 'Digit1') { showroomTour?.stop(); setView('hero'); return; }
    if (e.code === 'Digit2') { showroomTour?.stop(); setView('front'); return; }
    if (e.code === 'Digit3') { showroomTour?.stop(); setView('side'); return; }
    if (e.code === 'Digit4') { showroomTour?.stop(); setView('drs'); return; }
    if (e.code === 'Digit5') { showroomTour?.stop(); setView('floor'); return; }
  }
  if (FREE_MOVE_KEYS.has(e.code)) {
    e.preventDefault();
    showroomTour?.stop();
    transition = null;
    markFreeCameraActive();
    freeKeys.add(e.code);
    noteCameraActivity();
  }
});
window.addEventListener('keyup', e => {
  if (!freeKeys.delete(e.code)) return;
  if (state.freeMode) {
    captureCameraPose();
    saveState();
  }
});
window.addEventListener('blur', () => {
  freeKeys.clear();
  pointerTrack = null;
  exitCanvasPointerLock();
});
window.addEventListener('pagehide', () => {
  if (cameraSaveTimer) {
    clearTimeout(cameraSaveTimer);
    cameraSaveTimer = 0;
    captureCameraPose();
    saveState();
  }
});

function moveFreeCamera(dt) {
  if (!freeKeys.size) return;
  const forward = new THREE.Vector3();
  camera.getWorldDirection(forward);
  const right = new THREE.Vector3().crossVectors(forward, camera.up).normalize();
  const delta = new THREE.Vector3();
  const fwdInput = Number(freeKeys.has('KeyW') || freeKeys.has('ArrowUp')) - Number(freeKeys.has('KeyS') || freeKeys.has('ArrowDown'));
  const rightInput = Number(freeKeys.has('KeyD') || freeKeys.has('ArrowRight')) - Number(freeKeys.has('KeyA') || freeKeys.has('ArrowLeft'));
  const upInput = Number(freeKeys.has('KeyQ') || freeKeys.has('Space')) - Number(freeKeys.has('KeyE'));
  delta.addScaledVector(forward, fwdInput);
  delta.addScaledVector(right, rightInput);
  delta.y += upInput;
  if (delta.lengthSq() > 0) {
    const speed = (freeKeys.has('ShiftLeft') || freeKeys.has('ShiftRight')) ? 4.2 : 1.35;
    delta.normalize().multiplyScalar(dt * speed);
    camera.position.add(delta);
    orbit.target.add(delta);
  }
}

const views = {
  hero: { position: [5.0, 2.45, 6.1], target: [0, .56, 0] },
  front: { position: [3.05, 1.12, 3.85], target: [.06, .42, .94] },
  side: { position: [8.2, .85, .15], target: [0, .52, 0] },
  drs: { position: [1.55, 1.65, -4.35], target: [0, .94, -2.45] },
  floor: { position: [0, -8.6, .65], target: [0, .18, 0] },
};

const Y_AXIS = new THREE.Vector3(0, 1, 0);
function rotateViewByTurntable(view) {
  const angle = carTurntable.rotation.y;
  if (Math.abs(angle) < 1e-6) return view;
  const p = new THREE.Vector3(...view.position).applyAxisAngle(Y_AXIS, angle);
  const t = new THREE.Vector3(...view.target).applyAxisAngle(Y_AXIS, angle);
  return { position: p.toArray(), target: t.toArray() };
}

function resolveView(name, forFreeLanding = false) {
  const rig = getMainRig();
  const drsZ = rig?.config.drs ? (rig.config.drs.hinge[2] + rig.config.drs.base[2]) * .5 : -2.45;
  const drsY = rig?.config.drs ? (rig.config.drs.hinge[1] + rig.config.drs.base[1]) * .5 - .08 : .94;
  const frontZ = rig?.config.wheels?.FL?.center ? rig.config.wheels.FL.center[2] * .62 : .94;
  if (name === 'hero') {
    if (state.environment === 'wind') {
      return { position: [5.0, 2.42, 7.2], target: [0, .60, 0] };
    }
    if (state.environment === 'eau-rouge') {
      return forFreeLanding
        ? { position: [3.5, 2.3, -11], target: [-4, 4.6, 22] }
        : { position: [4.2, 2.15, -9.2], target: [0, .62, 0] };
    }
    if (state.environment === 'monza') {
      return { position: [4.2, 1.85, 6.8], target: [0.2, .72, 2.0] };
    }
    if (state.environment === 'silverstone') {
      return { position: [4.8, 2.25, 6.2], target: [-0.4, .48, -0.8] };
    }
    if (state.environment === 'monaco') {
      return { position: [3.25, 1.32, 4.15], target: [0.35, .44, 0.55] };
    }
    return views.hero;
  }
  if (name === 'front') {
    return rotateViewByTurntable({ position: [3.05, 1.12, 3.85], target: [.06, .42, frontZ] });
  }
  if (name === 'drs') {
    return rotateViewByTurntable({ position: [1.55, 1.65, drsZ - 1.9], target: [0, drsY, drsZ] });
  }
  return rotateViewByTurntable(views[name] || views.hero);
}

function applyFraming() {
  const width = viewport.clientWidth, height = viewport.clientHeight;
  renderer.setPixelRatio(Math.min(devicePixelRatio, width < 620 ? 1.25 : 1.5));
  camera.aspect = width / height;
  camera.fov = width <= 620
    ? (state.environment === 'wind' && state.view === 'side' ? 80 : 60)
    : isTrackEnvironment(state.environment) && state.view === 'hero'
      ? (state.environment === 'eau-rouge' ? 46 : 40)
      : 34;
  camera.clearViewOffset();
  camera.updateProjectionMatrix();
  renderer.setSize(width, height);
  worlds.resize(width, height);
  if ((width <= 620) !== wasNarrow) {
    wasNarrow = width <= 620;
    setView(state.view, true, state.freeMode);
  }
}

function orbitMaxPolarAt(distance) {
  if (!isTrackEnvironment(state.environment) || state.freeMode || state.view === 'floor') return ORBIT_MAX_POLAR;
  // Raise the distant orbit above wooded slopes, grandstands, and street walls.
  const overview = THREE.MathUtils.smoothstep(distance, 18, 80);
  return THREE.MathUtils.lerp(ORBIT_MAX_POLAR, SPA_OVERVIEW_MAX_POLAR, overview);
}

function applyInstantOrbitPose(pos, target) {
  const prevDamping = orbit.enableDamping;
  orbit.enableDamping = false;
  camera.position.copy(pos);
  orbit.target.copy(target);
  orbit.maxPolarAngle = orbitMaxPolarAt(pos.distanceTo(target));
  orbit.update();
  orbit.enableDamping = prevDamping;
  syncLookFromTarget();
}

function setView(name, instant = false, keepFreeBadge = false, resetSavedPose = true) {
  if (!views[name]) name = 'hero';
  state.view = name;
  if (resetSavedPose) clearSavedCameraPose();
  $('app').classList.toggle('detail-view', name === 'drs' || name === 'floor' || name === 'front');
  setCameraMode(keepFreeBadge);
  document.querySelectorAll('[data-view]').forEach(b => {
    b.setAttribute('aria-pressed', String(!keepFreeBadge && b.dataset.view === name));
  });
  camera.fov = viewport.clientWidth <= 620
    ? (state.environment === 'wind' && name === 'side' ? 80 : 60)
    : isTrackEnvironment(state.environment) && name === 'hero'
      ? (state.environment === 'eau-rouge' ? 46 : 40)
      : 34;
  camera.updateProjectionMatrix();

  const useSavedPose = !resetSavedPose && savedCameraPose && savedCameraPose.environment === state.environment;
  const view = useSavedPose ? savedCameraPose : resolveView(name, keepFreeBadge);
  const pos = new THREE.Vector3(...view.position);
  const target = new THREE.Vector3(...view.target);
  if (!useSavedPose && viewport.clientWidth <= 620) {
    const distanceFactor = { hero: 1.08, front: 1.12, side: state.environment === 'wind' ? .68 : 1.12, drs: 1.05, floor: .95 }[name] || 1.08;
    pos.sub(target).multiplyScalar(distanceFactor).add(target);
  }
  if (instant || reducedMotion) {
    transition = null;
    applyInstantOrbitPose(pos, target);
  } else {
    transition = {
      start: performance.now(),
      position: camera.position.clone(),
      target: orbit.target.clone(),
      endPosition: pos,
      endTarget: target,
    };
  }
}

function activateFreeView() {
  showroomTour?.stop();
  transition = null;
  orbit._sphericalDelta?.set(0, 0, 0);
  orbit._panOffset?.set(0, 0, 0);
  captureCameraPose();
  markFreeCameraActive();
}

$('free-camera')?.addEventListener('click', e => {
  activateFreeView();
  e.currentTarget.blur();
});

renderer.domElement.addEventListener('dblclick', e => {
  const currentModel = getMainModel();
  if (!currentModel) return;
  showroomTour?.stop();
  const rect = renderer.domElement.getBoundingClientRect();
  const x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  const y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  const ray = new THREE.Raycaster();
  ray.setFromCamera(new THREE.Vector2(x, y), camera);
  const peerModel = peerSession?.model ?? null;
  const targetModel = (curtainCompare.active && peerModel && (((e.clientX - rect.left) < rect.width * curtainCompare.ratio) !== curtainSwapped))
    ? peerModel
    : currentModel;
  const hits = ray.intersectObject(targetModel, true);
  if (!hits.length) return;
  const hitPoint = hits[0].point.clone();
  const currentDist = camera.position.distanceTo(hitPoint);
  const desiredDistance = THREE.MathUtils.clamp(currentDist * .65, .75, 4.2);
  let dir;
  if (state.freeMode) {
    dir = new THREE.Vector3();
    camera.getWorldDirection(dir).negate();
  } else {
    dir = camera.position.clone().sub(orbit.target);
    if (dir.lengthSq() < 1e-6) dir.copy(camera.position).sub(hitPoint);
    dir.normalize();
  }
  const endPos = hitPoint.clone().add(dir.multiplyScalar(desiredDistance));
  if (reducedMotion) {
    transition = null;
    applyInstantOrbitPose(endPos, hitPoint);
    captureCameraPose();
    saveState();
  } else {
    transition = {
      start: performance.now(),
      position: camera.position.clone(),
      target: orbit.target.clone(),
      endPosition: endPos,
      endTarget: hitPoint,
      savePose: true,
    };
  }
});

const DRAWER_EDGE_PAD = 8;
const drawerEl = $('drawer');
let drawerFloatPos = null;

function clampFloatingDrawer() {
  if (!drawerEl || !drawerFloatPos || drawerEl.hidden) return;
  const appRect = $('app')?.getBoundingClientRect();
  const maxW = appRect ? appRect.width : window.innerWidth;
  const maxH = appRect ? appRect.height : window.innerHeight;
  const w = drawerEl.offsetWidth || 292;
  const h = drawerEl.offsetHeight || 200;
  const x = THREE.MathUtils.clamp(drawerFloatPos.x, DRAWER_EDGE_PAD, Math.max(DRAWER_EDGE_PAD, maxW - w - DRAWER_EDGE_PAD));
  const y = THREE.MathUtils.clamp(drawerFloatPos.y, DRAWER_EDGE_PAD, Math.max(DRAWER_EDGE_PAD, maxH - h - DRAWER_EDGE_PAD));
  drawerFloatPos = { x, y };
  drawerEl.style.left = `${Math.round(x)}px`;
  drawerEl.style.top = `${Math.round(y)}px`;
}

function resetDrawerPosition() {
  if (!drawerEl) return;
  drawerFloatPos = null;
  drawerEl.classList.remove('is-floating', 'is-dragging');
  drawerEl.style.left = '';
  drawerEl.style.top = '';
}

if (drawerEl) {
  let drawerDrag = null;
  drawerEl.querySelectorAll('.panel-head').forEach(head => {
    head.title = '拖动可自由移动面板，双击恢复默认位置';
    head.addEventListener('dblclick', e => {
      if (e.target.closest('button')) return;
      resetDrawerPosition();
    });
    head.addEventListener('pointerdown', e => {
      if (e.button !== 0 || e.target.closest('button, input, select, textarea, a')) return;
      e.preventDefault();
      e.stopPropagation();
      const appRect = $('app')?.getBoundingClientRect() || { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
      const rect = drawerEl.getBoundingClientRect();
      drawerDrag = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        originX: rect.left - appRect.left,
        originY: rect.top - appRect.top,
        moved: false,
      };
      try { head.setPointerCapture(e.pointerId); } catch {}
    });
    head.addEventListener('pointermove', e => {
      if (!drawerDrag || e.pointerId !== drawerDrag.pointerId) return;
      const dx = e.clientX - drawerDrag.startX;
      const dy = e.clientY - drawerDrag.startY;
      if (!drawerDrag.moved && Math.hypot(dx, dy) < 3) return;
      if (!drawerDrag.moved) {
        drawerDrag.moved = true;
        drawerEl.classList.add('is-floating', 'is-dragging');
      }
      drawerFloatPos = { x: drawerDrag.originX + dx, y: drawerDrag.originY + dy };
      clampFloatingDrawer();
    });
    const finishDrawerDrag = e => {
      if (!drawerDrag || e.pointerId !== drawerDrag.pointerId) return;
      drawerDrag = null;
      drawerEl.classList.remove('is-dragging');
      try { if (head.hasPointerCapture?.(e.pointerId)) head.releasePointerCapture(e.pointerId); } catch {}
    };
    head.addEventListener('pointerup', finishDrawerDrag);
    head.addEventListener('pointercancel', finishDrawerDrag);
  });
  window.addEventListener('resize', () => clampFloatingDrawer());
}

function setPanel(name) {
  const next = state.panel === name ? null : name;
  state.panel = next;
  const drawer = $('drawer');
  if (drawer) drawer.hidden = !next;
  $('app')?.classList.toggle('drawer-open', Boolean(next));
  document.querySelectorAll('.rail-button').forEach(btn => {
    btn.setAttribute('aria-expanded', String(btn.dataset.panel === next));
  });
  document.querySelectorAll('.drawer .panel').forEach(panel => {
    panel.hidden = panel.id !== `panel-${next}`;
  });
  if (next && drawerFloatPos) requestAnimationFrame(() => clampFloatingDrawer());
  updateActiveToolIndicators?.();
}

const forcesItem = document.querySelector('.downforce-dock .telemetry-item[data-telemetry="downforce"]');
const forcesPopover = forcesItem?.querySelector('.telemetry-popover');
const FORCES_HOVER_PIN_MS = 650;
let forcesHoverPinTimer = null;
function clearForcesHoverPinTimer() {
  if (forcesHoverPinTimer) {
    clearTimeout(forcesHoverPinTimer);
    forcesHoverPinTimer = null;
  }
}
function scheduleForcesHoverPin() {
  clearForcesHoverPinTimer();
  if (!forcesItem || forcesItem.classList.contains('is-pinned') || !forcesItem.classList.contains('is-open')) return;
  forcesHoverPinTimer = setTimeout(() => {
    forcesHoverPinTimer = null;
    if (forcesItem.classList.contains('is-open') && forcesPopover?.matches(':hover')) {
      setForcesPopoverPinned(true);
    }
  }, FORCES_HOVER_PIN_MS);
}
function isForcesPopoverOpen() {
  return Boolean(forcesItem?.classList.contains('is-open'));
}
function ensureCompareManifestLoaded() {
  const flowCatalog = getMainCatalog();
  if (!flowCatalog) return;
  const peer = state.model === 'rb19' ? 'rb16b' : 'rb19';
  flowCatalog.loadPeerManifest(peer, () => {
    const activeCatalog = getMainCatalog();
    if (activeCatalog) aeroCompare?.render(activeCatalog, state);
  });
  aeroCompare?.render(flowCatalog, state);
}
function setForcesPopoverPinned(pinned) {
  if (!forcesItem) return;
  clearForcesHoverPinTimer();
  const btn = forcesItem.querySelector('.readout');
  forcesItem.classList.toggle('is-pinned', pinned);
  if ($('forces-close-btn')) $('forces-close-btn').hidden = !pinned;
  if (pinned) {
    updatePopoverPosition(forcesItem);
    forcesItem.classList.add('is-open');
    btn?.setAttribute('aria-expanded', 'true');
    ensureCompareManifestLoaded();
  } else {
    forcesItem.classList.remove('is-open');
    btn?.setAttribute('aria-expanded', 'false');
  }
}
function unpinForcesPopover() {
  clearForcesHoverPinTimer();
  if (forcesItem?.classList.contains('is-pinned') || forcesItem?.classList.contains('is-open')) {
    setForcesPopoverPinned(false);
  }
}
if (forcesPopover) {
  forcesPopover.addEventListener('pointerenter', e => {
    if (e.pointerType !== 'touch') scheduleForcesHoverPin();
  });
  forcesPopover.addEventListener('pointermove', e => {
    if (e.pointerType !== 'touch' && !forcesHoverPinTimer && forcesItem?.classList.contains('is-open') && !forcesItem.classList.contains('is-pinned')) {
      scheduleForcesHoverPin();
    }
  });
  forcesPopover.addEventListener('pointerleave', () => {
    clearForcesHoverPinTimer();
  });
  forcesPopover.addEventListener('click', e => {
    if (e.target.closest('#forces-close-btn, #popover-curtain-btn')) return;
    if (e.target.closest('button, [role="tab"], input, select, a')) {
      setForcesPopoverPinned(true);
    }
  }, true);
}
function setForcesTab(tabName) {
  const next = tabName === 'compare' ? 'compare' : 'current';
  document.querySelectorAll('[data-forces-tab]').forEach(b => {
    const active = b.dataset.forcesTab === next;
    b.setAttribute('aria-pressed', String(active));
    b.setAttribute('aria-selected', String(active));
  });
  if ($('forces-tab-current')) $('forces-tab-current').hidden = next !== 'current';
  if ($('forces-tab-compare')) $('forces-tab-compare').hidden = next !== 'compare';
  ensureCompareManifestLoaded();
}
document.querySelectorAll('[data-forces-tab]').forEach(btn => {
  btn.addEventListener('click', e => {
    e.stopPropagation();
    setForcesPopoverPinned(true);
    setForcesTab(btn.dataset.forcesTab);
  });
});
$('forces-close-btn')?.addEventListener('click', e => {
  e.stopPropagation();
  setForcesPopoverPinned(false);
});

document.querySelectorAll('.rail-button').forEach(btn => {
  btn.addEventListener('click', () => setPanel(btn.dataset.panel));
});
document.querySelectorAll('[data-close-panel]').forEach(btn => {
  btn.addEventListener('click', () => setPanel(null));
});
function updatePopoverPosition(item) {
  const pop = item.querySelector('.telemetry-popover');
  if (!pop) return;
  const itemRect = item.getBoundingClientRect();
  const topDock = item.closest('.downforce-dock')?.getBoundingClientRect();
  if (topDock) {
    const lift = Math.max(10, Math.round(topDock.bottom - itemRect.bottom + 10));
    item.style.setProperty('--popover-lift', `${lift}px`);
    pop.style.setProperty('--popover-lift', `${lift}px`);
    return;
  }
  const hudRect = document.querySelector('.hud')?.getBoundingClientRect();
  const popWidth = pop.offsetWidth || 224;
  const minLeft = hudRect ? hudRect.left : 16;
  const maxLeft = Math.max(minLeft, (hudRect ? hudRect.right : window.innerWidth - 16) - popWidth);
  const idealLeft = itemRect.left + itemRect.width / 2 - popWidth / 2;
  const clampedLeft = Math.min(maxLeft, Math.max(minLeft, idealLeft));
  pop.style.setProperty('--popover-shift', `${Math.round(clampedLeft - idealLeft)}px`);
  const lift = hudRect ? Math.max(10, Math.round(itemRect.top - hudRect.top + 10)) : 10;
  pop.style.setProperty('--popover-lift', `${lift}px`);
}

const telemetrySteps = {
  'wind-angle': { key: 'windAngle', step: 15 },
  steer: { key: 'steer', cycle: [0, 18, -18] },
  'ground-speed': { key: 'groundSpeed', step: 20 },
};

document.querySelectorAll('.telemetry-item').forEach(item => {
  const btn = item.querySelector('.readout');
  const range = item.querySelector('input[type="range"]');
  const shortcut = telemetrySteps[item.dataset.telemetry];
  const isForces = item.dataset.telemetry === 'downforce';
  if (!item.querySelector('.telemetry-popover')) return;
  let leaveCloseTimer = null;
  const clearLeaveTimer = () => {
    if (leaveCloseTimer) {
      clearTimeout(leaveCloseTimer);
      leaveCloseTimer = null;
    }
  };
  const openItem = () => {
    clearLeaveTimer();
    document.querySelectorAll('.telemetry-item.is-open').forEach(other => {
      if (other !== item && !other.classList.contains('is-dragging') && !other.classList.contains('is-pinned')) {
        other.classList.remove('is-open');
        other.querySelector('.readout')?.setAttribute('aria-expanded', 'false');
      }
    });
    updatePopoverPosition(item);
    item.classList.add('is-open');
    btn?.setAttribute('aria-expanded', 'true');
    if (isForces) ensureCompareManifestLoaded();
  };
  const closeItem = () => {
    clearLeaveTimer();
    if (isForces) clearForcesHoverPinTimer();
    if (item.classList.contains('is-pinned')) return;
    item.classList.remove('is-open', 'is-dragging');
    btn?.setAttribute('aria-expanded', 'false');
  };
  item.addEventListener('pointerenter', e => {
    clearLeaveTimer();
    if (e.pointerType !== 'touch') openItem();
  });
  item.addEventListener('pointerleave', e => {
    if (e.pointerType !== 'touch' && !item.classList.contains('is-dragging') && !item.classList.contains('is-pinned') && !item.querySelector(':focus-visible')) {
      clearLeaveTimer();
      leaveCloseTimer = setTimeout(() => {
        leaveCloseTimer = null;
        if (!item.matches(':hover') && !item.classList.contains('is-dragging') && !item.classList.contains('is-pinned') && !item.querySelector(':focus-visible')) {
          closeItem();
        }
      }, isForces ? 260 : 120);
    }
  });
  item.addEventListener('focusout', e => {
    if (!item.contains(e.relatedTarget) && !item.matches(':hover') && !item.classList.contains('is-dragging') && !item.classList.contains('is-pinned')) closeItem();
  });
  item.addEventListener('keydown', e => {
    if (e.key === 'Escape' && item.classList.contains('is-open')) {
      e.stopPropagation();
      btn?.focus();
      if (isForces) setForcesPopoverPinned(false);
      else closeItem();
    } else if (e.key === 'ArrowDown' && e.target === btn && range) {
      e.preventDefault();
      openItem();
      range.focus();
    }
  });
  btn?.addEventListener('click', e => {
    e.stopPropagation();
    if (isForces) {
      setForcesPopoverPinned(!item.classList.contains('is-pinned'));
      return;
    }
    if (e.pointerType === 'touch') {
      if (item.classList.contains('is-open')) closeItem();
      else openItem();
      return;
    }
    if (shortcut) {
      stopManualExperiment();
      const { key, step, cycle } = shortcut;
      if (cycle) {
        const idx = cycle.indexOf(state[key]);
        state[key] = idx >= 0 ? cycle[(idx + 1) % cycle.length] : (state[key] > 0 ? 18 : state[key] < 0 ? -18 : cycle[1]);
      } else {
        const max = Number(range.max);
        state[key] = state[key] >= max ? Number(range.min) : Math.min(max, state[key] + step);
      }
      showState();
    } else {
      openItem();
    }
  });
  range?.addEventListener('pointerdown', () => {
    item.classList.add('is-dragging');
    const onUp = () => {
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      item.classList.remove('is-dragging');
      if (!item.matches(':hover')) closeItem();
    };
    window.addEventListener('pointerup', onUp, { passive: true });
    window.addEventListener('pointercancel', onUp, { passive: true });
  });
});
document.querySelector('.flow-state')?.addEventListener('click', e => {
  if (e.target.closest('button')) return;
  setPanel('flow');
});

const SCENE_META = {
  studio: {
    label: '纯白无缝影棚',
    detail: '柔光箱无缝影棚打光 · 聚焦赛车曲面与流线细节',
    keyPos: [3, 6, 4], keyInt: 3.35, fillInt: .80, hemiInt: .42,
    rimPos: [-2, 3.5, -6], rimInt: 2.6, rimColor: 0xffffff,
    envInt: 1.08, exposure: .98,
  },
  wind: {
    label: '风洞试验段',
    detail: '原创全尺寸风洞场景 · 气流来自自由外流算例',
    keyPos: [3, 6, 4], keyInt: 3.05, fillInt: .72, hemiInt: .34,
    rimPos: [1, 4, -5], rimInt: 2.3, rimColor: 0xcfe0ff,
    envInt: 1.02, exposure: 1.08,
  },
  'eau-rouge': {
    label: '斯帕 · Eau Rouge 谷底望向 Raidillon',
    detail: '斯帕 LiDAR 地形 · 谷底左弯仰冲 +35 m 盲顶',
    keyPos: [-4.5, 6.0, 2.0], keyInt: 2.4, fillInt: .72, hemiInt: .48,
    rimPos: [1, 4, -5], rimInt: 1.35, rimColor: 0xffffff,
    envInt: .95, exposure: 1.10,
  },
  monza: {
    label: '蒙扎 · 主大直道（Rettifilo Tribune）',
    detail: '速度殿堂 520 m 主直道 · 起跑龙门架、主看台、维修区与一号减速弯',
    keyPos: [4.2, 6.6, 5.2], keyInt: 2.9, fillInt: .72, hemiInt: .48,
    rimPos: [1, 4, -5], rimInt: 1.35, rimColor: 0xffffff,
    envInt: .90, exposure: 1.10,
  },
  silverstone: {
    label: '银石 · Maggotts–Becketts 高速 S 弯',
    detail: 'T11 右弯弯心 · 开阔二战机场地貌与实时侧风联动风向袋',
    keyPos: [-4.8, 6.2, 3.2], keyInt: 2.45, fillInt: .72, hemiInt: .48,
    rimPos: [1, 4, -5], rimInt: 1.35, rimColor: 0xffffff,
    envInt: .92, exposure: 1.10,
  },
  monaco: {
    label: '摩纳哥 · 费尔蒙 180° 发卡弯',
    detail: 'Mirabeau 陡下坡 180° 左转发卡弯 · 棕榈岛台、贴墙护栏与费尔蒙酒店',
    keyPos: [3.8, 7.2, 4.5], keyInt: 3.05, fillInt: .72, hemiInt: .48,
    rimPos: [1, 4, -5], rimInt: 1.35, rimColor: 0xffffff,
    envInt: .95, exposure: 1.10,
  },
};

function applyFlowMaterialForEnvironment(name) {
  const isStudio = name === 'studio';
  flowMaterial.blending = isStudio ? THREE.NormalBlending : THREE.AdditiveBlending;
  flowMaterial.uniforms.opacity.value = isStudio ? 0.72 : 0.62;
  flowMaterial.uniforms.brightness.value = isStudio ? 0.90 : 1.08;
  flowMaterial.needsUpdate = true;
  const smokeOpacity = name === 'wind' ? 0.48 : 0.40;
  mainSession?.setSmokeOpacity(smokeOpacity);
  peerSession?.setSmokeOpacity(smokeOpacity);
}

function setEnvironment(name, { preserveCamera = false, fromScenario = false } = {}) {
  if (!VALID_ENVS.has(name)) return;
  const envChanged = state.environment !== name;
  state.environment = name;
  if (envChanged && !preserveCamera) clearSavedCameraPose();
  if (envChanged && !fromScenario) clearScenarioBanner?.();
  $('app').dataset.environment = name;
  document.querySelectorAll('[data-environment]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.environment === name)));
  worlds.set(name, getMainRig()?.config.year || (state.model === 'rb19' ? 2023 : 2021));
  const meta = SCENE_META[name] || SCENE_META.wind;
  const isTrack = isTrackEnvironment(name);
  $('scene-label').textContent = meta.label;
  $('scene-detail').textContent = meta.detail;
  orbit.maxDistance = isTrack ? 120 : 18;
  orbit.maxPolarAngle = ORBIT_MAX_POLAR;
  floor.position.y = name === 'studio' ? -.004 : -.003;
  floor.material.opacity = name === 'studio' ? .26 : .34;
  floor.visible = !isTrack;
  for (const [k, mesh] of Object.entries(trackShadowFloors)) {
    mesh.visible = k === name;
  }
  key.position.set(...meta.keyPos);
  const shadowSpan = isTrack ? 6 : 4;
  Object.assign(key.shadow.camera, {
    left: -shadowSpan,
    right: shadowSpan,
    top: shadowSpan,
    bottom: -shadowSpan,
    far: isTrack ? 24 : 18,
  });
  key.shadow.camera.updateProjectionMatrix();
  renderer.toneMappingExposure = meta.exposure ?? 1.0;
  scene.environmentIntensity = meta.envInt;
  hemi.intensity = meta.hemiInt;
  key.intensity = meta.keyInt;
  fill.intensity = meta.fillInt;
  rim.intensity = meta.rimInt;
  rim.position.set(...meta.rimPos);
  rim.color.setHex(meta.rimColor);
  applyFlowMaterialForEnvironment(name);
  syncTurntable();
  if (!preserveCamera) setView(state.view, true, state.freeMode, false);
  renderer.shadowMap.needsUpdate = true;
  saveState();
}

function formatWindLabel(deg) {
  if (Math.abs(deg) < .5) return '正迎风 0°';
  return `${deg < 0 ? '左侧' : '右侧'} ${deg > 0 ? '+' : ''}${deg}°`;
}

let lastForcesKey = '';
const forceNodes = {
  tDownforce: $('t-downforce'),
  tDrag: $('t-drag'),
  downVal: $('hud-downforce-value'),
  rel: $('hud-rel-airflow'),
  dfGrid: $('hud-downforce-pct'),
  dragVal: $('hud-drag-value'),
  sideVal: $('hud-side-value'),
  ldVal: $('hud-ld-ratio'),
  rawVal: $('hud-raw-forces'),
  rawLabel: $('hud-raw-label'),
  source: $('hud-force-source'),
  note: $('hud-force-note'),
};
function readForces() {
  return mainForcesMemo.read(getMainCatalog(), state);
}

const forceDescriptions = {
  exact: ['CFD', '按 180 km/h F1 基准锚定并由当前 OpenFOAM 实算工况趋势驱动；上方同步披露原始积分。', 'OpenFOAM 原始积分'],
  interpolated: ['插值', '按 180 km/h F1 基准锚定并由相邻 OpenFOAM 动压归一插值趋势驱动；上方同步披露原始积分。', 'OpenFOAM 插值积分'],
  approximated: ['近似', '按 180 km/h F1 基准锚定并由已求解 CFD 与 74 档侧风库实时合成趋势驱动。', 'OpenFOAM 合成估算'],
  still: ['静止', '风洞风速与车轮转速均为零。', 'OpenFOAM 原始积分（静止）'],
  loading: ['加载中', '正在加载气动力数据。', 'OpenFOAM 原始积分（加载中）'],
  unavailable: ['暂无数据', '当前工况暂无气动力数据。', 'OpenFOAM 原始积分'],
};

function formatLoad(value) {
  if (value === null) return '—';
  if (value === 0) return '0';
  return value.toFixed(Math.abs(value) < 10 ? 1 : 0);
}

function updateForcesDisplay() {
  const { source, downforceN, dragN, sideN, liftToDrag, rawDownforceN, rawDragN } = readForces();
  const fKey = `${source}:${downforceN}:${dragN}:${sideN}:${rawDownforceN}:${rawDragN}:${state.speed}:${state.effWindAngle}`;
  if (fKey === lastForcesKey) return;
  lastForcesKey = fKey;

  const downforce = formatLoad(downforceN);
  const drag = formatLoad(dragN);
  const hasLoads = downforceN !== null;
  const [label, note, rawLabel] = forceDescriptions[source] || forceDescriptions.unavailable;
  forceNodes.source.textContent = label;
  forceNodes.note.textContent = note;
  if (forceNodes.rawLabel) forceNodes.rawLabel.textContent = rawLabel;
  forceNodes.tDownforce.innerHTML = hasLoads ? `${downforce}<small>N</small>` : downforce;
  forceNodes.tDownforce.classList.toggle('is-lift', downforceN < 0);
  forceNodes.tDrag.innerHTML = hasLoads ? `${drag}<small>N</small>` : drag;
  forceNodes.downVal.textContent = forceNodes.dfGrid.textContent = hasLoads ? `${downforce} N` : downforce;
  forceNodes.dragVal.textContent = hasLoads ? `${drag} N` : drag;
  forceNodes.rel.textContent = `${Math.round(state.speed)} km/h · ${state.effWindAngle > 0 ? '+' : ''}${state.effWindAngle.toFixed(1)}°`;
  const sideDir = Math.abs(sideN) < 5 ? '' : sideN < 0 ? '（向车左）' : '（向车右）';
  forceNodes.sideVal.textContent = hasLoads ? `${sideN > 0 ? '+' : ''}${formatLoad(sideN)} N${sideDir}` : '—';
  forceNodes.ldVal.textContent = liftToDrag === null ? '—' : liftToDrag.toFixed(2);
  if (forceNodes.rawVal) {
    forceNodes.rawVal.textContent = rawDownforceN !== null ? `Fz ${formatLoad(rawDownforceN)} / D ${formatLoad(rawDragN)} N` : '—';
  }
}

let lastDrsReadout;
function updateDrsReadout() {
  const percent = Math.round(state.drsCurrent * 100);
  const settled = state.drsCurrent === state.drs;
  const label = settled ? (state.drs ? '全开' : '关闭') : (state.drs ? '开启中' : '关闭中');
  const text = `${label} · ${percent}%`;
  if (text === lastDrsReadout) return;
  lastDrsReadout = text;
  $('drs-value').textContent = text;
  $('t-drs').innerHTML = `${percent}<small>%</small>`;
}

function syncRangeFill(el) {
  if (!el) return;
  const min = Number(el.min || 0);
  const max = Number(el.max || 100);
  const val = Number(el.value || 0);
  const pct = max > min ? THREE.MathUtils.clamp(((val - min) / (max - min)) * 100, 0, 100) : 0;
  el.style.setProperty('--fill', `${pct.toFixed(2)}%`);
}
function syncAllRangeFills() {
  document.querySelectorAll('input[type="range"]').forEach(syncRangeFill);
}
document.addEventListener('input', e => {
  if (e.target?.matches?.('input[type="range"]')) syncRangeFill(e.target);
});

function showState() {
  const rel = resolveRelativeWind(state);
  state.speed = rel.relSpeedKmh;
  state.effWindAngle = rel.effWindAngleDeg;
  const drsOpen = state.drs === 1;
  const steerText = `${state.steer > 0 ? '+' : ''}${state.steer}`;
  const windDeg = Math.round(state.windAngle || 0);
  const windShort = `${windDeg > 0 ? '+' : ''}${windDeg}`;
  const effYawText = `偏航 ${rel.effWindAngleDeg.toFixed(1)}°`;
  const radius = getMainRig()?.config.wheels.FL.radius ?? configs?.[state.model]?.wheels.FL.radius ?? (state.model === 'rb16b' ? .3321 : .369);
  state.wheelSpeedMps = state.groundSpeed / 3.6;
  state.wheelRpm = state.wheelSpeedMps / radius / (Math.PI * 2) * 60;
  const rpmRounded = Math.round(state.wheelRpm);

  $('flow-density').value = state.flowDensity;
  $('flow-density-value').textContent = `${state.flowDensity}%`;
  $('steer').value = state.steer;
  if ($('wind-angle')) $('wind-angle').value = windDeg;
  $('ground-speed').value = state.groundSpeed;

  updateDrsReadout();
  $('drs-toggle').setAttribute('aria-checked', String(drsOpen));
  $('hud-drs-toggle').setAttribute('aria-pressed', String(drsOpen));
  if ($('wind-angle-value')) $('wind-angle-value').textContent = formatWindLabel(windDeg);
  if ($('wind-angle-side')) $('wind-angle-side').textContent = effYawText;
  $('ground-speed-value').textContent = `${state.groundSpeed} km/h`;
  $('wheel-value').textContent = `${rpmRounded} rpm`;
  if ($('wind-speed')) $('wind-speed').textContent = `${rel.relSpeedMps.toFixed(1)} m/s`;
  $('steer-value').textContent = `${steerText}°`;

  const flowToggle = $('flow-toggle');
  if (flowToggle) {
    flowToggle.setAttribute('aria-checked', String(state.flow));
    flowToggle.setAttribute('aria-pressed', String(state.flow));
  }
  if ($('hud-wind-angle')) $('hud-wind-angle').value = windDeg;
  if ($('hud-ground-speed')) $('hud-ground-speed').value = state.groundSpeed;
  if ($('hud-steer')) $('hud-steer').value = state.steer;

  if ($('hud-wind-speed')) $('hud-wind-speed').textContent = `${rel.relSpeedMps.toFixed(1)} m/s`;
  if ($('hud-wind-angle-value')) $('hud-wind-angle-value').textContent = formatWindLabel(windDeg);
  if ($('hud-wind-side')) $('hud-wind-side').textContent = effYawText;
  if ($('hud-ground-speed-value')) $('hud-ground-speed-value').textContent = `${state.groundSpeed} km/h`;
  if ($('hud-wheel-value')) $('hud-wheel-value').textContent = `${rpmRounded} rpm`;
  if ($('hud-steer-value')) $('hud-steer-value').textContent = `${steerText}°`;

  if ($('t-wind-angle')) $('t-wind-angle').innerHTML = `${windShort}<small>°</small>`;
  if ($('t-ground')) $('t-ground').innerHTML = `${state.groundSpeed}<small>km/h</small>`;
  if ($('t-steer')) $('t-steer').innerHTML = `${steerText}<small>°</small>`;
  if ($('t-rpm')) $('t-rpm').innerHTML = `${rpmRounded}<small>rpm</small>`;
  syncTurntable();
  syncAllRangeFills();
  updateForcesDisplay();
  updateCoverageGuidance();
  aeroEnvelope?.sync(getMainCatalog(), state);
  surfacePressure?.setCondition(state);
  vortexCore?.setCondition(state);
  saveState();
}

const FLOW_PRESETS = {
  low50: { groundSpeed: 50, windAngle: 0, steer: 0, drs: 0 },
  cruise: { groundSpeed: 180, windAngle: 0, steer: 0, drs: 0 },
  high350: { groundSpeed: 350, windAngle: 0, steer: 0, drs: 0 },
  drs: { groundSpeed: 180, windAngle: 0, steer: 0, drs: 1 },
  steer: { groundSpeed: 180, windAngle: 0, steer: 18, drs: 0 },
  yaw45: { groundSpeed: 180, windAngle: 45, steer: 0, drs: 0 },
};

let lastCoverageKey = '';

function applyConditionTarget(target) {
  if (!target) return;
  state.groundSpeed = target.groundSpeed;
  state.ambientWindMps = 0;
  state.windAngle = target.windAngle;
  state.steer = target.steer;
  state.drs = target.drs ? 1 : 0;
  state.flow = true;
  showState();
}

function updateCoverageGuidance() {
  const flowCatalog = getMainCatalog();
  const ready = Boolean(flowCatalog?.catalog && flowCatalog.catalog.car === state.model);
  const drsPct = Math.round((state.drsCurrent ?? state.drs) * 100);
  const key = `${state.model}|${state.groundSpeed}|${state.ambientWindMps}|${state.windAngle}|${state.steer}|${state.drs}|${drsPct}|${ready}`;
  if (key === lastCoverageKey) return;
  lastCoverageKey = key;

  document.querySelectorAll('[data-flow-preset]').forEach(btn => {
    const preset = FLOW_PRESETS[btn.dataset.flowPreset];
    const active = Boolean(preset &&
      state.groundSpeed === preset.groundSpeed &&
      state.ambientWindMps === 0 &&
      state.windAngle === preset.windAngle &&
      state.steer === preset.steer &&
      state.drs === preset.drs);
    btn.setAttribute('aria-pressed', String(active));
  });

  if (!ready) return;
  const actualCondition = captureCondition(state);
  const isRest = !actualCondition.speed && !actualCondition.wheelSpeedMps;
  const selection = isRest ? { mode: 'still' } : selectCoverage(flowCatalog.catalog, actualCondition.coordinates);
  const hintEl = $('flow-coverage-hint');
  if (hintEl) {
    hintEl.textContent = isRest
      ? '当前静止：调高风洞风速即可查看流线。'
      : selection.mode === 'exact'
        ? '当前工况命中已求解 CFD 节点。'
        : selection.mode === 'interpolated'
          ? '当前工况位于已校验 CFD 插值区间内。'
          : '当前工况由已求解 CFD 与 74 档侧风库实时合成。';
  }
}

const loadedCarsInSession = new Set();

function setFirstLoadVeil(active, config = null) {
  const veil = $('first-load-veil');
  if (!veil) return;
  if (active && config) {
    const badge = $('first-load-model');
    if (badge) badge.textContent = `${config.name} ${config.year}`;
  }
  veil.classList.toggle('is-hidden', !active);
}

function syncModelButtons(activeId) {
  document.querySelectorAll('[data-model]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.model === activeId)));
}

async function loadModel(id, { preserveCamera = false } = {}) {
  if (!configs?.[id]) throw new Error('找不到车型资料');
  showroomTour?.stop();
  experimentCtrl?.stopExperiment();
  const serial = ++loadSerial;
  mainLoadAbort?.abort();
  mainLoadAbort = null;
  if (mainSession?.model && mainSession.carId === id && $('error').hidden) {
    lastFailedModelId = null;
    setFirstLoadVeil(false);
    $('loading').classList.add('hidden');
    syncModelButtons(id);
    return;
  }
  const abortCtrl = new AbortController();
  mainLoadAbort = abortCtrl;
  const config = configs[id];
  let loadSettled = false;
  let parsedScene = null;
  $('error').hidden = true;
  $('loading').classList.remove('hidden');
  $('loading-text').textContent = `正在加载 ${config.name}…`;
  setFirstLoadVeil(false);

  const stagedSession = createVehicleSession(id, 'main');
  try {
    const modelUrl = getModelUrl(config);
    if (!loadedCarsInSession.has(id)) {
      hasCachedAsset(modelUrl).then(cached => {
        if (serial === loadSerial && !loadSettled && !cached) setFirstLoadVeil(true, config);
      }).catch(() => {});
    }
    const [parsed] = await Promise.all([
      parsePreparedCarModel({
        loader,
        id,
        config,
        maxAnisotropy: renderer.capabilities.getMaxAnisotropy(),
        signal: abortCtrl.signal,
        onProgress: (loadedBytes, denom) => {
          if (serial !== loadSerial) return;
          if (denom) $('loading-text').textContent = `${config.name} / ${Math.min(100, Math.round(loadedBytes / denom * 100))}%`;
        },
      }).then(parsedResult => {
        if (abortCtrl.signal.aborted || serial !== loadSerial) {
          disposeModel(parsedResult.scene);
          return parsedResult;
        }
        parsedScene = parsedResult.scene;
        return parsedResult;
      }),
      stagedSession.loadCatalogReady(abortCtrl.signal),
    ]);
    if (serial !== loadSerial || abortCtrl.signal.aborted) {
      if (parsedScene) {
        disposeModel(parsedScene);
        parsedScene = null;
      }
      stagedSession.dispose();
      return;
    }

    if (curtainCompare?.active) curtainCompare.deactivate();
    primaryProbeIsPeer = false;

    const prevSession = mainSession;
    if (prevSession) probeCtrl.clearSession(prevSession, true);
    sliceCoord.onReset(false);
    stagedSession.mount({
      model: parsed.scene,
      rig: parsed.rig,
      contactShadow: createIndoorContactShadow(config),
      visible: true,
    });
    parsedScene = null;
    mainSession = stagedSession;
    prevSession?.dispose();

    lastFailedModelId = null;
    state.model = id;
    syncModelButtons(id);
    mainForcesMemo.invalidate();
    lastForcesKey = '';
    lastCoverageKey = '';
    surfacePressure?.setCar(id);
    vortexCore?.setCar(id);
    setEnvironment(state.environment, { preserveCamera, fromScenario: true });
    showState();
    state.spin = 0;
    applyRig(parsed.rig, { drs: state.drsCurrent, steer: state.steer, spin: state.spin });
    renderer.shadowMap.needsUpdate = true;
    if ($('model-name')) $('model-name').innerHTML = `${config.name}<span>.</span>`;
    $('era').textContent = `${config.year} / ${id === 'rb19' ? 'GROUND EFFECT' : 'HYBRID ERA'}`;
    aeroHotspots?.refreshModel(id);
    if (isForcesPopoverOpen()) ensureCompareManifestLoaded();
    loadSettled = true;
    loadedCarsInSession.add(id);
    setFirstLoadVeil(false);
    $('loading').classList.add('hidden');
    updateActiveToolIndicators();
    window.dispatchEvent(new CustomEvent('aero:modelready', { detail: id }));
  } catch (error) {
    abortCtrl.abort();
    if (parsedScene) {
      disposeModel(parsedScene);
      parsedScene = null;
    }
    stagedSession.dispose();
    if (serial !== loadSerial) return;
    loadSettled = true;
    lastFailedModelId = id;
    setFirstLoadVeil(false);
    $('loading').classList.add('hidden');
    syncModelButtons(mainSession?.carId ?? state.model);
    $('error').hidden = false;
    $('error-message').textContent = `模型暂时未能打开：${error.message}`;
    console.error(error);
    throw error;
  }
}

document.querySelectorAll('[data-model]').forEach(button => button.addEventListener('click', () => {
  stopManualExperiment();
  loadModel(button.dataset.model).catch(() => {});
}));
document.querySelectorAll('[data-view]').forEach(b => b.addEventListener('click', () => {
  showroomTour?.stop();
  setView(b.dataset.view, false, false);
}));
$('auto-hide-toggle')?.addEventListener('click', e => {
  state.autoHide = !state.autoHide;
  e.currentTarget.setAttribute('aria-pressed', String(state.autoHide));
  if (!state.autoHide) setAutoHidden(false);
  saveState();
});
$('interface-toggle').addEventListener('click', e => {
  const hidden = $('app').classList.toggle('interface-hidden');
  state.manualHidden = hidden;
  if (hidden) {
    setAutoHidden(false);
    unpinForcesPopover();
    closeAllTelemetryPopovers();
  }
  document.querySelectorAll('.chrome, .drawer').forEach(el => {
    if (el.id === 'drawer') el.hidden = hidden || !state.panel;
    else el.hidden = hidden;
  });
  const textEl = e.currentTarget.querySelector('.toggle-text');
  if (textEl) textEl.textContent = hidden ? '显示界面' : '手动隐藏';
  e.currentTarget.setAttribute('aria-pressed', String(hidden));
});

function stopManualExperiment() {
  experimentCtrl?.stopExperiment();
  releasePersistenceGuard();
}

$('flow-density').addEventListener('input', event => { releasePersistenceGuard(); state.flowDensity = Number(event.target.value); showState(); });
$('steer').addEventListener('input', event => { stopManualExperiment(); state.steer = Number(event.target.value); showState(); });
$('wind-angle')?.addEventListener('input', event => { stopManualExperiment(); state.windAngle = Number(event.target.value); showState(); });
$('center-wind')?.addEventListener('click', () => { stopManualExperiment(); state.windAngle = 0; showState(); });
function toggleDrs() {
  stopManualExperiment();
  state.drs = state.drs === 1 ? 0 : 1;
  showState();
}
$('drs-toggle').addEventListener('click', toggleDrs);
$('center-steering').addEventListener('click', () => { stopManualExperiment(); state.steer = 0; showState(); });
$('hud-wind-angle')?.addEventListener('input', event => { stopManualExperiment(); state.windAngle = Number(event.target.value); showState(); });
$('hud-center-wind')?.addEventListener('click', () => { stopManualExperiment(); state.windAngle = 0; showState(); });
$('hud-ground-speed')?.addEventListener('input', event => { stopManualExperiment(); state.groundSpeed = Number(event.target.value); showState(); });
$('hud-drs-toggle').addEventListener('click', () => {
  closeAllTelemetryPopovers();
  toggleDrs();
});
$('hud-steer')?.addEventListener('input', event => { stopManualExperiment(); state.steer = Number(event.target.value); showState(); });
$('hud-center-steering')?.addEventListener('click', () => { stopManualExperiment(); state.steer = 0; showState(); });
$('reset').addEventListener('click', () => {
  stopManualExperiment();
  clearScenarioBanner?.();
  applyOperatingDefaults(state);
  aeroAudio.syncDrs(state.drs);
  showState();
});
document.querySelectorAll('[data-environment]').forEach(button => button.addEventListener('click', () => {
  releasePersistenceGuard();
  setEnvironment(button.dataset.environment);
}));
$('ground-speed').addEventListener('input', event => { stopManualExperiment(); state.groundSpeed = Number(event.target.value); showState(); });
$('flow-toggle').addEventListener('click', () => {
  releasePersistenceGuard();
  state.flow = !state.flow;
  if (!state.flow) updateFlowStatus('流线已隐藏', 'idle');
  showState();
});

// === 8 Expansion Features Wiring + Real-Time Scissor Dual-Car Curtain ===
function flyCameraTo(pose) {
  const v = rotateViewByTurntable(pose);
  transition = {
    start: performance.now(),
    position: camera.position.clone(),
    target: orbit.target.clone(),
    endPosition: new THREE.Vector3(...v.position),
    endTarget: new THREE.Vector3(...v.target),
    savePose: false,
  };
}

let activeScenarioId = null;
function clearScenarioBanner() {
  activeScenarioId = null;
  if ($('scenario-banner')) $('scenario-banner').hidden = true;
  document.querySelectorAll('[data-scenario]').forEach(b => b.setAttribute('aria-pressed', 'false'));
}

// Active rail dots & collapsed quick-close tool pills
function updateActiveToolIndicators() {
  const flowActive = studioExt.flowStyle === 'smoke';
  const analysisActive = Boolean(studioExt.sliceEnabled || probeCtrl?.enabled || aeroHotspots?.enabled || surfacePressure?.enabled || vortexCore?.enabled || curtainCompare?.active || baselineState);
  const exploreActive = Boolean(showroomTour?.active || experimentCtrl?.experimentActive);
  document.querySelector('.rail-button[data-panel="flow"]')?.classList.toggle('has-active', flowActive);
  document.querySelector('.rail-button[data-panel="analysis"]')?.classList.toggle('has-active', analysisActive);
  document.querySelector('.rail-button[data-panel="explore"]')?.classList.toggle('has-active', exploreActive);
  $('compare-curtain-btn')?.setAttribute('aria-pressed', String(Boolean(curtainCompare?.active)));

  const pillsEl = $('active-pills');
  if (!pillsEl) return;
  if (state.panel || curtainCompare?.active) {
    pillsEl.hidden = true;
    return;
  }
  const items = [];
  if (studioExt.flowStyle === 'smoke') items.push({ id: 'smoke', label: '风洞烟雾流', panel: 'flow', off: () => setFlowStyle('lines') });
  if (studioExt.sliceEnabled) items.push({ id: 'slice', label: `PIV ${studioExt.sliceAxis.toUpperCase()} 切面`, panel: 'analysis', off: () => setSliceEnabled(false) });
  if (probeCtrl?.enabled) items.push({ id: 'probe', label: probeCtrl.primary.pinned || probeCtrl.secondary.pinned ? '皮托管探针 (已钉住)' : '皮托管探针', panel: 'analysis', off: () => setProbeEnabled(false) });
  if (aeroHotspots?.enabled) items.push({ id: 'hotspots', label: '气动热点', panel: 'analysis', off: () => setHotspotsEnabled(false) });
  if (surfacePressure?.enabled) items.push({ id: 'surface-pressure', label: '表面压力图', panel: 'analysis', off: () => setSurfacePressureEnabled(false) });
  if (vortexCore?.enabled) items.push({ id: 'vortex-core', label: '三维涡核', panel: 'analysis', off: () => setVortexCoreEnabled(false) });
  if (!items.length) {
    pillsEl.hidden = true;
    pillsEl.innerHTML = '';
    return;
  }
  pillsEl.innerHTML = '';
  for (const item of items) {
    const chip = document.createElement('span');
    chip.className = 'active-pill';
    chip.dataset.activePill = item.id;
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'active-pill-open';
    openBtn.textContent = item.label;
    openBtn.title = '打开对应控制面板';
    openBtn.addEventListener('click', e => { e.stopPropagation(); setPanel(item.panel); });
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'active-pill-close';
    closeBtn.textContent = '✕';
    closeBtn.setAttribute('aria-label', `关闭${item.label}`);
    closeBtn.addEventListener('click', e => { e.stopPropagation(); item.off(); });
    chip.append(openBtn, closeBtn);
    pillsEl.appendChild(chip);
  }
  pillsEl.hidden = false;
}

// 1. Flow style (Fine CFD lines vs Wind Tunnel Smoke Rake)
function setFlowStyle(nextStyle) {
  const next = nextStyle === 'smoke' ? 'smoke' : 'lines';
  const prev = studioExt.flowStyle;
  const mainHasSmoke = (mainSession?.smoke?.count ?? 0) > 0;
  const peerHasSmoke = !peerSession || (peerSession.smoke?.count ?? 0) > 0;
  if (next === prev && (next !== 'smoke' || (mainHasSmoke && peerHasSmoke))) {
    return;
  }
  studioExt.flowStyle = next;
  document.querySelectorAll('[data-flow-style]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.flowStyle === next)));
  if ($('smoke-rake-group')) $('smoke-rake-group').hidden = next !== 'smoke';
  if (next === 'smoke' && prev !== 'smoke') {
    mainSession?.clearSmoke();
    peerSession?.clearSmoke();
  }
  mainSession?.setFlowVisible(state.flow && state.flowDensity > 0);
  peerSession?.setFlowVisible(state.flow && state.flowDensity > 0);
  updateActiveToolIndicators();
}
document.querySelectorAll('[data-flow-style]').forEach(btn => {
  btn.addEventListener('click', () => setFlowStyle(btn.dataset.flowStyle));
});
$('smoke-rake-x')?.addEventListener('input', e => {
  studioExt.smokeRakeX = Number(e.target.value);
  if ($('smoke-rake-x-value')) $('smoke-rake-x-value').textContent = `${studioExt.smokeRakeX >= 0 ? '+' : ''}${studioExt.smokeRakeX.toFixed(2)} m`;
});

// 2. PIV Laser Slice
const SLICE_RANGES = {
  x: { min: -1.5, max: 1.5, step: 0.05, def: 0 },
  z: { min: -3.8, max: 2.8, step: 0.1, def: 0 },
  y: { min: 0.06, max: 1.45, step: 0.03, def: 0.18 },
};
function syncSliceSlider() {
  const cfg = SLICE_RANGES[studioExt.sliceAxis];
  const sl = $('slice-pos');
  if (sl) {
    sl.min = String(cfg.min);
    sl.max = String(cfg.max);
    sl.step = String(cfg.step);
    studioExt.slicePosition = THREE.MathUtils.clamp(studioExt.slicePosition, cfg.min, cfg.max);
    sl.value = String(studioExt.slicePosition);
    syncRangeFill(sl);
  }
  if ($('slice-pos-value')) $('slice-pos-value').textContent = `${studioExt.slicePosition.toFixed(2)} m`;
}
function triggerSliceUpdate() {
  sliceCoord.requestAll();
}
function setSliceEnabled(enabled) {
  studioExt.sliceEnabled = Boolean(enabled);
  $('slice-toggle')?.setAttribute('aria-checked', String(studioExt.sliceEnabled));
  if ($('slice-controls')) $('slice-controls').hidden = !studioExt.sliceEnabled;
  sliceCoord.requestAll();
  updateActiveToolIndicators();
}
$('slice-toggle')?.addEventListener('click', () => setSliceEnabled(!studioExt.sliceEnabled));
document.querySelectorAll('[data-slice-axis]').forEach(button => {
  button.addEventListener('click', () => {
    const axis = button.dataset.sliceAxis;
    studioExt.sliceAxis = axis;
    studioExt.slicePosition = SLICE_RANGES[axis].def;
    document.querySelectorAll('[data-slice-axis]').forEach(item => item.setAttribute('aria-pressed', String(item.dataset.sliceAxis === axis)));
    syncSliceSlider();
    triggerSliceUpdate();
    updateActiveToolIndicators();
  });
});
$('slice-pos')?.addEventListener('input', event => {
  studioExt.slicePosition = Number(event.target.value);
  if ($('slice-pos-value')) $('slice-pos-value').textContent = `${studioExt.slicePosition.toFixed(2)} m`;
  triggerSliceUpdate();
});
$('slice-controls')?.addEventListener('click', event => {
  const button = event.target.closest?.('[data-slice-metric]');
  if (!button) return;
  sliceCoord.setMetric(button.dataset.sliceMetric);
});

function resolveProbeTarget(clientX) {
  if (curtainCompare.active && peerSession?.model && peerSession.rig && peerSession.jobs) {
    const rect = renderer.domElement.getBoundingClientRect();
    const onLeft = (clientX - rect.left) < rect.width * curtainCompare.ratio;
    const targetIsPeer = onLeft !== curtainSwapped;
    if (targetIsPeer) {
      return {
        isPeer: true,
        session: peerSession,
        rig: peerSession.rig,
        slice: peerSession.slice,
        isStill: isPeerStillCondition(),
      };
    }
  }
  return {
    isPeer: false,
    session: mainSession,
    rig: getMainRig(),
    slice: mainSession?.slice ?? null,
    isStill: isStillCondition(),
  };
}
function setProbeEnabled(enabled, { autoCollapse = false } = {}) {
  probeCtrl.setEnabled(Boolean(enabled), { autoCollapse });
}
$('probe-toggle')?.addEventListener('click', () => setProbeEnabled(!probeCtrl.enabled, { autoCollapse: true }));
viewport.addEventListener('pointerdown', () => showroomTour.stop());
viewport.addEventListener('wheel', () => showroomTour.stop(), { passive: true });

const aeroCompare = new AeroCompare({
  tableEl: $('compare-table'),
  chartEl: $('compare-chart'),
  onSelect: (axis, value) => {
    if (!Number.isFinite(value)) return;
    stopManualExperiment();
    showroomTour.stop();
    clearScenarioBanner();
    if (axis === 'speed') {
      state.groundSpeed = THREE.MathUtils.clamp(Math.round(value / 5) * 5, 0, 350);
      showState();
    } else if (axis === 'yaw') {
      state.windAngle = THREE.MathUtils.clamp(Math.round(value / 5) * 5, -90, 90);
      showState();
    }
  },
});

aeroEnvelope = createAeroEnvelope({
  container: $('envelope-container'),
  canvas: $('envelope-canvas'),
  detail: $('envelope-detail'),
  metricSelect: $('envelope-metric'),
  getCatalog: getMainCatalog,
  onSelect: (speed, yaw) => {
    stopManualExperiment();
    showroomTour.stop();
    state.groundSpeed = THREE.MathUtils.clamp(Math.round(speed / 5) * 5, 0, 350);
    state.windAngle = THREE.MathUtils.clamp(Math.round(yaw / 5) * 5, -90, 90);
    state.flow = true;
    showState();
  },
});

$('envelope-toggle')?.addEventListener('click', event => {
  event.stopPropagation();
  const next = !aeroEnvelope.enabled;
  aeroEnvelope.setEnabled(next);
  $('envelope-toggle')?.setAttribute('aria-pressed', String(next));
  $('envelope-toggle').textContent = next ? '关闭包络' : '打开包络';
  if (next) aeroEnvelope.sync(getMainCatalog(), state);
});

let peerLoadSerial = 0;
let curtainSwapped = false;

function syncBaselineButtons() {
  const hasBaseline = Boolean(baselineState);
  $('baseline-pin')?.setAttribute('aria-pressed', String(hasBaseline));
  if ($('baseline-clear')) $('baseline-clear').hidden = !hasBaseline;
}

function updateCurtainCarLabels() {
  applyCurtainLabels({
    leftLabelEl: $('compare-curtain-left'),
    rightLabelEl: $('compare-curtain-right'),
    leftCar: curtainCompare.leftCar,
    rightCar: curtainCompare.rightCar,
    mainCar: state.model,
    baseline: baselineState,
    swapped: curtainSwapped,
  });
}

function disposePeerSession() {
  peerLoadSerial++;
  peerLoadAbort?.abort();
  peerLoadAbort = null;
  curtainSwapped = false;
  baselineState = null;
  baselineSpin = 0;
  syncBaselineButtons();
  if (peerSession) probeCtrl.clearSession(peerSession, true);
  primaryProbeIsPeer = false;
  peerForcesMemo.invalidate();
  peerSession?.dispose();
  peerSession = null;
}

const curtainCompare = new CurtainCompare({
  overlayEl: $('compare-curtain'),
  handleEl: $('compare-curtain-handle'),
  leftLabelEl: $('compare-curtain-left'),
  rightLabelEl: $('compare-curtain-right'),
  statusEl: $('compare-curtain-status'),
  onSwap: () => {
    curtainSwapped = !curtainSwapped;
    const peerId = peerSession?.carId || (baselineState ? baselineState.model : (state.model === 'rb19' ? 'rb16b' : 'rb19'));
    const leftId = curtainSwapped ? state.model : peerId;
    const rightId = curtainSwapped ? peerId : state.model;
    curtainCompare.setCars(leftId, rightId, state.model);
    updateCurtainCarLabels();
  },
  onExit: () => {
    $('app')?.classList.remove('is-curtain-mode', 'curtain-tools-open');
    $('compare-curtain-tools')?.setAttribute('aria-pressed', 'false');
    $('compare-difference-btn')?.setAttribute('aria-pressed', 'false');
    disposePeerSession();
    sliceCoord.onCurtainExit();
    const currentModel = getMainModel();
    if (currentModel) currentModel.visible = true;
    updateActiveToolIndicators();
  },
});

async function startCurtainSession({ baseline = null } = {}) {
  if (!baseline && curtainCompare.active && !baselineState) {
    curtainCompare.deactivate();
    return;
  }
  if (!configs || !getMainModel()) return;
  if (curtainCompare.active) curtainCompare.deactivate();
  showroomTour.stop();
  clearScenarioBanner();
  aeroHotspots?.clearSelection();
  unpinForcesPopover();
  closeAllTelemetryPopovers();
  setPanel(null);

  const mainId = state.model;
  const peerId = baseline ? baseline.model : (mainId === 'rb19' ? 'rb16b' : 'rb19');
  const peerCfg = configs[peerId];
  if (!peerCfg) return;

  disposePeerSession();
  baselineState = baseline;
  baselineSpin = state.spin;
  syncBaselineButtons();
  curtainSwapped = false;
  $('app')?.classList.add('is-curtain-mode');
  curtainCompare.activate({ leftCar: peerId, rightCar: mainId });
  updateCurtainCarLabels();
  sliceCoord.syncUi();
  curtainCompare.setLoading(baseline ? `正在固定 ${peerCfg.name} 同车基准…` : `正在加载对比车型 ${peerCfg.name}…`);
  updateActiveToolIndicators();

  const serial = ++peerLoadSerial;
  const abortCtrl = new AbortController();
  peerLoadAbort = abortCtrl;
  const nextPeer = createVehicleSession(peerId, 'peer');
  let parsedPeerScene = null;
  try {
    const [parsedPeer] = await Promise.all([
      parsePreparedCarModel({
        loader,
        id: peerId,
        config: peerCfg,
        maxAnisotropy: renderer.capabilities.getMaxAnisotropy(),
        signal: abortCtrl.signal,
        onProgress: (loadedBytes, denom) => {
          if (serial !== peerLoadSerial || !curtainCompare.active) return;
          if (denom) {
            const prefix = baseline ? `正在固定 ${peerCfg.name} 同车基准` : `正在加载对比车型 ${peerCfg.name}`;
            curtainCompare.setLoading(`${prefix} · ${Math.min(100, Math.round(loadedBytes / denom * 100))}%`);
          }
        },
      }).then(parsedResult => {
        if (abortCtrl.signal.aborted || serial !== peerLoadSerial || !curtainCompare.active) {
          disposeModel(parsedResult.scene);
          return parsedResult;
        }
        parsedPeerScene = parsedResult.scene;
        return parsedResult;
      }),
      nextPeer.loadCatalogReady(abortCtrl.signal),
    ]);
    if (serial !== peerLoadSerial || !curtainCompare.active || abortCtrl.signal.aborted) {
      if (parsedPeerScene) {
        disposeModel(parsedPeerScene);
        parsedPeerScene = null;
      }
      nextPeer.dispose();
      return;
    }
    nextPeer.mount({
      model: parsedPeer.scene,
      rig: parsedPeer.rig,
      contactShadow: createIndoorContactShadow(peerCfg),
      visible: false,
    });
    parsedPeerScene = null;
    peerSession = nextPeer;
    const poseSource = baselineState || state;
    const spinVal = baselineState ? baselineSpin : state.spin;
    applyRig(parsedPeer.rig, { drs: poseSource.drsCurrent, steer: poseSource.steer, spin: spinVal });
    curtainCompare.setLoading('');
    sliceCoord.syncUi();
    renderer.shadowMap.needsUpdate = true;
  } catch (error) {
    abortCtrl.abort();
    if (parsedPeerScene) {
      disposeModel(parsedPeerScene);
      parsedPeerScene = null;
    }
    nextPeer.dispose();
    if (serial !== peerLoadSerial || !curtainCompare.active) return;
    curtainCompare.setLoading(`对比车型加载失败：${error?.message || '请重试'}`);
  }
}

$('baseline-pin')?.addEventListener('click', () => {
  startCurtainSession({ baseline: createBaselineSnapshot(state) }).catch(() => {});
});
$('baseline-clear')?.addEventListener('click', () => {
  if (curtainCompare.active) curtainCompare.deactivate();
  else {
    baselineState = null;
    baselineSpin = 0;
    syncBaselineButtons();
  }
});

document.querySelectorAll('[data-compare-axis]').forEach(btn => {
  btn.addEventListener('click', e => {
    e.stopPropagation();
    const axis = btn.dataset.compareAxis;
    aeroCompare.setAxis(axis);
    document.querySelectorAll('[data-compare-axis]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.compareAxis === axis)));
    const flowCatalog = getMainCatalog();
    if (flowCatalog) aeroCompare.render(flowCatalog, state);
  });
});
let compareSwapFlashTimer = null;
$('compare-swap-btn')?.addEventListener('click', async e => {
  const btn = e.currentTarget;
  if (compareSwapFlashTimer) { clearTimeout(compareSwapFlashTimer); compareSwapFlashTimer = null; }
  btn?.classList.add('is-clicking');
  const startedAt = performance.now();
  try {
    const other = state.model === 'rb19' ? 'rb16b' : 'rb19';
    await loadModel(other, { preserveCamera: true });
  } finally {
    const remain = Math.max(0, 260 - (performance.now() - startedAt));
    compareSwapFlashTimer = setTimeout(() => {
      btn?.classList.remove('is-clicking');
      compareSwapFlashTimer = null;
    }, remain);
  }
});
$('compare-curtain-btn')?.addEventListener('click', () => { startCurtainSession().catch(() => {}); });
$('compare-difference-btn')?.addEventListener('click', async event => {
  event.stopPropagation();
  const button = event.currentTarget;
  button.setAttribute('aria-pressed', 'true');
  if (!curtainCompare.active || baselineState) await startCurtainSession();
  setCurtainToolsOpen(true);
  setSliceEnabled(true);
  sliceCoord.setMetric('delta');
  setPanel('analysis');
});
$('popover-curtain-btn')?.addEventListener('click', e => {
  e.stopPropagation();
  startCurtainSession().catch(() => {});
});
function setCurtainToolsOpen(open) {
  const next = Boolean(open && curtainCompare.active);
  $('app')?.classList.toggle('curtain-tools-open', next);
  $('compare-curtain-tools')?.setAttribute('aria-pressed', String(next));
  if (next) {
    if (!state.panel) setPanel('analysis');
  } else if (curtainCompare.active && state.panel) {
    setPanel(null);
  }
}
$('compare-curtain-tools')?.addEventListener('click', e => {
  e.stopPropagation();
  setCurtainToolsOpen(!$('app')?.classList.contains('curtain-tools-open'));
});
$('compare-curtain-swap')?.addEventListener('click', e => {
  e.stopPropagation();
  curtainCompare.onSwap?.();
});
$('compare-curtain-center')?.addEventListener('click', e => {
  e.stopPropagation();
  curtainCompare.setRatio(0.5);
});
$('compare-curtain-exit')?.addEventListener('click', e => {
  e.stopPropagation();
  curtainCompare.deactivate();
});

// 5. Classic F1 Corner Scenarios (each bound to its bespoke 3D circuit!)
const scenarioListEl = $('scenario-list');
if (scenarioListEl) {
  scenarioListEl.innerHTML = '';
  for (const sc of F1_SCENARIOS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'scenario-btn';
    btn.dataset.scenario = sc.id;
    btn.setAttribute('aria-pressed', 'false');
    btn.innerHTML = `<b>${sc.title}</b><span>${sc.tag}</span>`;
    btn.addEventListener('click', () => {
      stopManualExperiment();
      showroomTour.stop();
      if (curtainCompare.active) curtainCompare.deactivate();
      activeScenarioId = sc.id;
      document.querySelectorAll('[data-scenario]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.scenario === sc.id)));
      if (state.environment !== sc.environment) {
        setEnvironment(sc.environment, { preserveCamera: true, fromScenario: true });
      }
      Object.assign(state, sc.condition);
      state.flow = true;
      aeroAudio.syncDrs(state.drs);
      showState();
      flyCameraTo(sc.camera);
      if ($('scenario-banner-title')) $('scenario-banner-title').textContent = sc.title;
      if ($('scenario-banner-text')) $('scenario-banner-text').textContent = sc.caption;
      if ($('scenario-banner')) $('scenario-banner').hidden = false;
      // Auto-collapse drawer so user gets full unobstructed view of the newly loaded F1 circuit!
      setPanel(null);
    });
    scenarioListEl.appendChild(btn);
  }
}
$('scenario-banner-close')?.addEventListener('click', () => clearScenarioBanner());

// 6. Showroom Tour
const showroomTour = new ShowroomTour({
  onPose: (pos, target) => {
    transition = null;
    applyInstantOrbitPose(pos, target);
  },
  onState: patch => {
    Object.assign(state, patch);
    if (patch.guide && $('tour-guide-title')) $('tour-guide-title').textContent = patch.guide;
    if (patch.focusRegion) surfacePressure?.focusRegion(patch.focusRegion);
    showState();
  },
  onStop: () => {
    $('tour-toggle')?.setAttribute('aria-checked', 'false');
    if ($('tour-badge')) $('tour-badge').hidden = true;
    if ($('tour-guide-title')) $('tour-guide-title').textContent = '展厅电影巡航中';
    surfacePressure?.clearFocus();
    updateActiveToolIndicators();
  },
});
function setTourActive(active) {
  if (active) {
    experimentCtrl?.stopExperiment();
    if (curtainCompare.active) curtainCompare.deactivate();
    clearScenarioBanner();
    aeroHotspots?.clearSelection();
    unpinForcesPopover();
    setPanel(null);
    state.flow = true;
    showroomTour.start();
    $('tour-toggle')?.setAttribute('aria-checked', 'true');
    if ($('tour-badge')) $('tour-badge').hidden = false;
    updateActiveToolIndicators();
  } else {
    showroomTour.stop();
  }
}
$('tour-toggle')?.addEventListener('click', () => setTourActive(!showroomTour.active));
$('tour-stop-btn')?.addEventListener('click', () => setTourActive(false));

function renderTransparentFrame(width, height) {
  const currentModel = getMainModel();
  const peerModel = peerSession?.model ?? null;
  const prevFloorVis = floor.visible;
  const prevTrackVis = Object.fromEntries(Object.entries(trackShadowFloors).map(([trackKey, trackMesh]) => [trackKey, trackMesh.visible]));
  const prevPrimaryProbeVis = probeCtrl.primary.group.visible;
  const prevSecondaryProbeVis = probeCtrl.secondary.group.visible;
  const prevFog = scene.fog;
  const prevMainShadow = mainSession?.contactShadow?.visible ?? false;
  const prevPeerShadow = peerSession?.contactShadow?.visible ?? false;
  const prevMainModel = currentModel?.visible ?? false;
  const prevPeerModel = peerModel?.visible ?? false;
  const prevMainFlow = mainSession?.captureFlowVis(Boolean(studioExt.sliceEnabled && !isStillCondition())) ?? null;
  const prevPeerFlow = peerSession?.captureFlowVis(Boolean(studioExt.sliceEnabled && !isPeerStillCondition())) ?? null;

  try {
    floor.visible = false;
    for (const trackMesh of Object.values(trackShadowFloors)) trackMesh.visible = false;
    probeCtrl.primary.group.visible = false;
    probeCtrl.secondary.group.visible = false;
    scene.fog = null;
    if (mainSession?.contactShadow) mainSession.contactShadow.visible = false;
    if (peerSession?.contactShadow) peerSession.contactShadow.visible = false;
    if (prevMainFlow) mainSession.applyFlowVis(prevMainFlow, false);
    if (prevPeerFlow) peerSession.applyFlowVis(prevPeerFlow, false);

    if (curtainCompare.active && peerModel && currentModel) {
      const splitX = Math.max(1, Math.min(width - 1, Math.round(width * curtainCompare.ratio)));
      const leftIsMain = curtainSwapped;
      renderer.setScissorTest(true);

      currentModel.visible = leftIsMain;
      peerModel.visible = !leftIsMain;
      renderer.setScissor(0, 0, splitX, height);
      renderer.render(scene, camera);

      currentModel.visible = !leftIsMain;
      peerModel.visible = leftIsMain;
      renderer.setScissor(splitX, 0, Math.max(1, width - splitX), height);
      renderer.render(scene, camera);

      renderer.setScissorTest(false);
    } else {
      if (currentModel) currentModel.visible = true;
      if (peerModel) peerModel.visible = false;
      renderer.render(scene, camera);
    }
  } finally {
    renderer.setScissorTest(false);
    floor.visible = prevFloorVis;
    for (const [trackKey, trackMesh] of Object.entries(trackShadowFloors)) trackMesh.visible = prevTrackVis[trackKey];
    probeCtrl.primary.group.visible = prevPrimaryProbeVis;
    probeCtrl.secondary.group.visible = prevSecondaryProbeVis;
    scene.fog = prevFog;
    if (currentModel) currentModel.visible = prevMainModel;
    if (peerModel) peerModel.visible = prevPeerModel;
    if (mainSession?.contactShadow) mainSession.contactShadow.visible = prevMainShadow;
    if (peerSession?.contactShadow) peerSession.contactShadow.visible = prevPeerShadow;
    if (prevMainFlow) mainSession.applyFlowVis(prevMainFlow, true);
    if (prevPeerFlow) peerSession.applyFlowVis(prevPeerFlow, true);
  }
}

function applySnapshotExtras(snapshot) {
  if (!snapshot) return;
  const extPatch = snapshot.studioExt || {};
  if ('smokeRakeX' in extPatch) {
    studioExt.smokeRakeX = extPatch.smokeRakeX;
    if ($('smoke-rake-x')) {
      $('smoke-rake-x').value = String(studioExt.smokeRakeX);
      syncRangeFill($('smoke-rake-x'));
    }
    if ($('smoke-rake-x-value')) {
      $('smoke-rake-x-value').textContent = `${studioExt.smokeRakeX >= 0 ? '+' : ''}${studioExt.smokeRakeX.toFixed(2)} m`;
    }
  }
  if ('flowStyle' in extPatch) setFlowStyle(extPatch.flowStyle);
  if ('sliceAxis' in extPatch) {
    studioExt.sliceAxis = extPatch.sliceAxis;
    document.querySelectorAll('[data-slice-axis]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.sliceAxis === studioExt.sliceAxis)));
  }
  if ('slicePosition' in extPatch) studioExt.slicePosition = extPatch.slicePosition;
  if ('sliceMetric' in extPatch) {
    studioExt.sliceMetric = extPatch.sliceMetric === 'vorticity' ? 'vorticity' : 'speed';
    syncSliceMetricButtons(studioExt.sliceMetric);
  }
  syncSliceSlider();
  if ('sliceEnabled' in extPatch) setSliceEnabled(extPatch.sliceEnabled);
  if (snapshot.cameraPose) {
    transition = null;
    applyInstantOrbitPose(
      new THREE.Vector3(...snapshot.cameraPose.position),
      new THREE.Vector3(...snapshot.cameraPose.target),
    );
  }
  if (snapshot.probe) {
    pendingSnapshotProbe = { ...snapshot.probe };
    if (!isStillCondition() && mainSession?.jobs?.ready) {
      const queuedProbe = pendingSnapshotProbe;
      pendingSnapshotProbe = null;
      primaryProbeIsPeer = false;
      probeCtrl.restore(mainSession, queuedProbe, 'A');
    }
  } else {
    pendingSnapshotProbe = null;
    setProbeEnabled(false);
  }
}

async function restoreSnapshotFromHash(snapshot) {
  if (!snapshot) return;
  persistenceSuppressed = true;
  showroomTour.stop();
  if (curtainCompare.active) curtainCompare.deactivate();
  const statePatch = snapshot.state || {};
  const targetModel = statePatch.model && configs?.[statePatch.model] ? statePatch.model : (mainSession?.carId || state.model);
  Object.assign(state, statePatch);
  state.ambientWindMps = 0;
  state.drsCurrent = state.drs;
  state.wheelSpeedMps = state.groundSpeed / 3.6;
  if (snapshot.cameraPose) {
    savedCameraPose = {
      environment: state.environment,
      position: snapshot.cameraPose.position.slice(),
      target: snapshot.cameraPose.target.slice(),
    };
  }
  if (mainSession?.carId !== targetModel) {
    await loadModel(targetModel, { preserveCamera: Boolean(snapshot.cameraPose) });
  } else {
    setEnvironment(state.environment, { preserveCamera: Boolean(snapshot.cameraPose), fromScenario: true });
    showState();
    const rig = getMainRig();
    if (rig) {
      applyRig(rig, { drs: state.drsCurrent, steer: state.steer, spin: state.spin });
      renderer.shadowMap.needsUpdate = true;
    }
  }
  applySnapshotExtras(snapshot);
}

const experimentCtrl = createExperimentController({
  selectEl: $('experiment-select'),
  toggleEl: $('experiment-toggle'),
  shareEl: $('share-condition'),
  onApplyPatch: patch => {
    Object.assign(state, patch);
    state.ambientWindMps = 0;
    state.flow = true;
    showState();
  },
  onActivityChange: isRunning => {
    if (isRunning && showroomTour.active) showroomTour.stop();
    updateActiveToolIndicators();
  },
  getSnapshotInput: () => ({
    state: {
      model: state.model,
      groundSpeed: state.groundSpeed,
      windAngle: state.windAngle,
      steer: state.steer,
      drs: state.drs,
      environment: state.environment,
      view: state.view,
      freeMode: state.freeMode,
      flow: state.flow,
      flowDensity: state.flowDensity,
    },
    studioExt: {
      flowStyle: studioExt.flowStyle,
      smokeRakeX: studioExt.smokeRakeX,
      sliceEnabled: studioExt.sliceEnabled,
      sliceAxis: studioExt.sliceAxis,
      slicePosition: studioExt.slicePosition,
      sliceMetric: studioExt.sliceMetric === 'delta' ? 'speed' : studioExt.sliceMetric,
    },
    cameraPose: {
      position: camera.position.toArray(),
      target: orbit.target.toArray(),
    },
    probe: probeCtrl.enabled && probeCtrl.primary.pinned && !primaryProbeIsPeer ? probeCtrl.primary.pinnedRequest : null,
  }),
  onRestoreSnapshot: decoded => {
    restoreSnapshotFromHash(decoded).catch(() => {});
  },
});

function buildPhotoCapturePayload(withWatermark = studioExt.photoWatermark) {
  const underCar = (!state.freeMode && state.view === 'floor') || camera.position.y < -.05;
  const isSplit = curtainCompare.active && Boolean(peerSession?.model);
  const peerState = isSplit
    ? (baselineState ? { ...baselineState } : { ...state, model: peerSession.carId })
    : null;
  const peerForces = isSplit ? peerForcesMemo.read(peerSession.catalog, peerState) : null;
  const splitLabel = isSplit
    ? (baselineState
      ? `${formatCurrentLabel(state.model)} vs ${formatBaselineLabel(baselineState)}`
      : `${curtainCompare.leftCar.toUpperCase()} vs ${curtainCompare.rightCar.toUpperCase()} · SPLIT COMPARE`)
    : null;
  return {
    renderer, scene, camera, worlds, state, forces: readForces(),
    peerForces, peerState,
    withWatermark,
    underCar,
    renderFrame: (width, height, isUnderCar) => renderSceneFrame(width, height, isUnderCar),
    renderTransparentFrame: (width, height) => renderTransparentFrame(width, height),
    splitLabel,
    splitRatio: isSplit ? curtainCompare.ratio : null,
    leftCar: isSplit ? curtainCompare.leftCar : null,
    rightCar: isSplit ? curtainCompare.rightCar : null,
    leftIsMain: isSplit ? curtainSwapped : null,
    onRestore: () => applyFraming(),
  };
}

// 7. Photo Mode (supports single-car AND live dual-car scissor curtain!)
let photoStatusTimer = 0;
$('photo-watermark')?.addEventListener('click', () => {
  studioExt.photoWatermark = !studioExt.photoWatermark;
  $('photo-watermark').setAttribute('aria-checked', String(studioExt.photoWatermark));
});
$('photo-capture-btn')?.addEventListener('click', async () => {
  const statusEl = $('photo-status');
  clearTimeout(photoStatusTimer);
  if (statusEl) {
    const opts = getPhotoOptions();
    const dims = resolvePhotoDimensions(opts.resolution, opts.aspect, renderer?.capabilities?.maxTextureSize || 4096);
    statusEl.textContent = `正在渲染 ${dims.resolution.toUpperCase()} ${opts.transparent ? '透明' : '高清'} PNG (${dims.width}×${dims.height})…`;
  }
  try {
    const res = await capturePhoto2K(buildPhotoCapturePayload(studioExt.photoWatermark));
    if (statusEl && res) {
      statusEl.textContent = `已导出 ${res.filename} (${Math.round(res.bytes / 1024)} KB)`;
      photoStatusTimer = setTimeout(() => { if (statusEl) statusEl.textContent = ''; }, 5000);
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `导出失败：${err?.message || '未知错误'}`;
  }
});

// 8. Procedural Wind Tunnel Audio
$('audio-toggle')?.addEventListener('click', () => {
  const next = aeroAudio.setEnabled(!aeroAudio.enabled);
  $('audio-toggle').setAttribute('aria-pressed', String(next));
});

// 9. Aerodynamic Hotspots (live getModel() binding fixes active-car card mismatch!)
const aeroHotspots = new AeroHotspots(carTurntable, $('hotspot-layer'), $('hotspot-card'), {
  getModel: () => state.model,
  onSelect: spot => {
    showroomTour.stop();
    surfacePressure?.focusRegion(spot.id);
    state.flow = true;
    flyCameraTo(spot.camera);
  },
  onToggleDrs: () => toggleDrs(),
  onClear: () => surfacePressure?.clearFocus(),
});
function setHotspotsEnabled(enabled, { autoCollapse = false } = {}) {
  const next = Boolean(enabled);
  aeroHotspots.setEnabled(next);
  $('hotspots-toggle')?.setAttribute('aria-checked', String(next));
  if (next && autoCollapse) setPanel(null);
  updateActiveToolIndicators();
}
$('hotspots-toggle')?.addEventListener('click', () => setHotspotsEnabled(!aeroHotspots.enabled, { autoCollapse: true }));

function setSurfacePressureEnabled(enabled, { autoCollapse = false } = {}) {
  const next = Boolean(enabled);
  surfacePressure?.setEnabled(next, state.model);
  $('surface-pressure-toggle')?.setAttribute('aria-checked', String(next));
  if (next) surfacePressure?.setCondition(state);
  if (next && autoCollapse) setPanel(null);
  updateActiveToolIndicators();
}
$('surface-pressure-toggle')?.addEventListener('click', () => setSurfacePressureEnabled(!surfacePressure?.enabled, { autoCollapse: false }));

function setVortexCoreEnabled(enabled, { autoCollapse = false } = {}) {
  const next = Boolean(enabled);
  vortexCore?.setEnabled(next, state.model);
  $('vortex-toggle')?.setAttribute('aria-checked', String(next));
  if (next && autoCollapse) setPanel(null);
  updateActiveToolIndicators();
}
$('vortex-toggle')?.addEventListener('click', () => setVortexCoreEnabled(!vortexCore?.enabled, { autoCollapse: false }));

async function resetToInitialState({ resetModel = false } = {}) {
  stopManualExperiment();
  experimentCtrl.clearUrlHash();
  showroomTour.stop();
  pendingSnapshotProbe = null;
  if (curtainCompare.active) curtainCompare.deactivate();
  setSliceEnabled(false);
  setProbeEnabled(false);
  setHotspotsEnabled(false);
  setSurfacePressureEnabled(false);
  setVortexCoreEnabled(false);
  setFlowStyle('lines');
  clearScenarioBanner();
  unpinForcesPopover();
  setPanel(null);
  closeAllTelemetryPopovers();
  clearSavedCameraPose();
  if (resetModel) resetDrawerPosition();
  const targetModel = resetModel ? DEFAULT_CONFIG.model : (mainSession?.carId || state.model || DEFAULT_CONFIG.model);
  const envChanged = state.environment !== DEFAULT_CONFIG.environment;
  applyOperatingDefaults(state, { includeFlow: true });
  aeroAudio.syncDrs(state.drs);
  state.autoHide = DEFAULT_CONFIG.autoHide;
  $('auto-hide-toggle')?.setAttribute('aria-pressed', String(state.autoHide));
  setAutoHidden(false);
  state.environment = DEFAULT_CONFIG.environment;
  state.view = DEFAULT_CONFIG.view;
  state.freeMode = DEFAULT_CONFIG.freeMode;
  showState();
  if (!getMainModel() || (resetModel && mainSession?.carId !== targetModel)) {
    await loadModel(targetModel);
    return;
  }
  const rig = getMainRig();
  if (rig) {
    applyRig(rig, { drs: state.drsCurrent, steer: state.steer, spin: state.spin });
    renderer.shadowMap.needsUpdate = true;
  }
  if (envChanged) {
    setEnvironment(DEFAULT_CONFIG.environment);
    return;
  }
  setView(DEFAULT_CONFIG.view, false, false);
}

$('brand-home')?.addEventListener('click', e => {
  e.preventDefault();
  resetToInitialState({ resetModel: false }).catch(() => {});
});
$('studio-reset')?.addEventListener('click', e => {
  e.preventDefault();
  resetToInitialState({ resetModel: true }).catch(() => {});
});
$('flow-dot')?.addEventListener('click', e => {
  const detailEl = $('flow-detail');
  if (!detailEl) return;
  e.stopPropagation();
  const nextHidden = !detailEl.hidden;
  detailEl.hidden = nextHidden;
  e.currentTarget.setAttribute('aria-expanded', String(!nextHidden));
  if (!nextHidden) updateFlowDetail();
});
$('flow-retry').addEventListener('click', () => {
  mainSession?.retryFlow();
  if (curtainCompare.active) peerSession?.retryFlow();
});
document.querySelectorAll('[data-flow-preset]').forEach(button => {
  button.addEventListener('click', () => {
    stopManualExperiment();
    applyConditionTarget(FLOW_PRESETS[button.dataset.flowPreset]);
  });
});
$('retry').addEventListener('click', () => loadModel(lastFailedModelId || state.model).catch(() => {}));
$('credits-button').addEventListener('click', () => $('credits').showModal());
$('close-credits').addEventListener('click', () => $('credits').close());
$('credits').addEventListener('click', e => {
  if (e.target === $('credits')) {
    const r = $('credits').getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) $('credits').close();
  }
});
renderer.domElement.addEventListener('webglcontextlost', e => {
  e.preventDefault();
  $('error').hidden = false;
  $('error-message').textContent = '图形上下文已中断，请刷新页面重新打开模型。';
});

const app = $('app');
const hud = app.querySelector('.hud');
const controlDrawer = $('drawer');
const hudOverlayLayout = new ResizeObserver(entries => {
  for (const entry of entries) {
    const property = entry.target === hud ? '--hud-height' : '--drawer-height';
    app.style.setProperty(property, `${entry.borderBoxSize[0].blockSize}px`);
  }
});
hudOverlayLayout.observe(hud, { box: 'border-box' });
hudOverlayLayout.observe(controlDrawer, { box: 'border-box' });

window.addEventListener('resize', applyFraming);
document.querySelectorAll('[data-model]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.model === state.model)));
if ($('era')) $('era').textContent = state.model === 'rb19' ? '2023 / GROUND EFFECT' : '2021 / HYBRID ERA';
$('auto-hide-toggle')?.setAttribute('aria-pressed', String(state.autoHide));
applyFraming();
setEnvironment(state.environment);
showState();
sliceCoord.syncUi();
persistenceReady = true;

function renderSceneFrame(w, h, underCar) {
  worlds.render(camera, scene, !underCar);
  const showIndoorShadow = !underCar && !isTrackEnvironment(state.environment);
  const mainSliceWant = Boolean(studioExt.sliceEnabled && !isStillCondition());
  const peerSliceWant = Boolean(studioExt.sliceEnabled && !isPeerStillCondition());
  const currentModel = getMainModel();
  const peerModel = peerSession?.model ?? null;
  if (curtainCompare.active && peerModel && currentModel) {
    const mainVis = mainSession.captureFlowVis(mainSliceWant);
    const peerVis = peerSession.captureFlowVis(peerSliceWant);
    const splitX = Math.max(1, Math.min(w - 1, Math.round(w * curtainCompare.ratio)));
    const leftIsMain = curtainSwapped;

    const showSide = isMain => {
      currentModel.visible = isMain;
      peerModel.visible = !isMain;
      if (mainSession.contactShadow) mainSession.contactShadow.visible = showIndoorShadow && isMain;
      if (peerSession.contactShadow) peerSession.contactShadow.visible = showIndoorShadow && !isMain;
      mainSession.applyFlowVis(mainVis, isMain);
      peerSession.applyFlowVis(peerVis, !isMain);
      surfacePressure?.setGroupVisible(state.model, isMain);
      vortexCore?.setGroupVisible(state.model, isMain);
      surfacePressure?.setGroupVisible(peerSession.carId, !isMain);
      vortexCore?.setGroupVisible(peerSession.carId, !isMain);
    };

    renderer.setScissorTest(true);
    // Left half (0 .. splitX)
    showSide(leftIsMain);
    renderer.setScissor(0, 0, splitX, h);
    renderer.render(scene, camera);

    // Right half (splitX .. w)
    showSide(!leftIsMain);
    renderer.setScissor(splitX, 0, Math.max(1, w - splitX), h);
    renderer.render(scene, camera);

    renderer.setScissorTest(false);
    // Restore logical visibility for BOTH flow stacks (never corrupt peer slice/lines/smoke!)
    currentModel.visible = true;
    peerModel.visible = false;
    if (mainSession.contactShadow) mainSession.contactShadow.visible = showIndoorShadow;
    if (peerSession.contactShadow) peerSession.contactShadow.visible = false;
    mainSession.applyFlowVis(mainVis, true);
    peerSession.applyFlowVis(peerVis, true);
    surfacePressure?.setGroupVisible(state.model, true);
    vortexCore?.setGroupVisible(state.model, true);
    surfacePressure?.setGroupVisible(peerSession.carId, false);
    vortexCore?.setGroupVisible(peerSession.carId, false);
  } else {
    if (peerModel) peerModel.visible = false;
    if (mainSession?.contactShadow) mainSession.contactShadow.visible = showIndoorShadow;
    if (peerSession?.contactShadow) peerSession.contactShadow.visible = false;
    mainSession?.setSliceVisible(mainSliceWant);
    surfacePressure?.setGroupVisible(state.model, true);
    vortexCore?.setGroupVisible(state.model, true);
    if (peerSession?.carId) {
      surfacePressure?.setGroupVisible(peerSession.carId, false);
      vortexCore?.setGroupVisible(peerSession.carId, false);
    }
    renderer.render(scene, camera);
  }
}

renderer.setAnimationLoop(now => {
  const elapsed = Math.max(0, (now - lastTime) / 1000), dt = Math.min(elapsed, .05);
  lastTime = now;
  let cameraSettled = false;
  if (transition) {
    const t = Math.min((now - transition.start) / CAMERA_TRANSITION_MS, 1);
    const ease = t * t * (3 - 2 * t);
    camera.position.lerpVectors(transition.position, transition.endPosition, ease);
    orbit.target.lerpVectors(transition.target, transition.endTarget, ease);
    if (t === 1) {
      const saveTransitionPose = Boolean(transition.savePose);
      transition = null;
      applyInstantOrbitPose(camera.position, orbit.target);
      if (saveTransitionPose) {
        captureCameraPose();
        saveState();
      }
    } else {
      syncLookFromTarget(camera.position, orbit.target);
    }
  } else if (state.freeMode) {
    moveFreeCamera(dt);
    cameraSettled = applyLookOrientation(dt);
  } else {
    const distance = orbit.getDistance();
    orbit.maxPolarAngle = orbitMaxPolarAt(distance);
    cameraSettled = settleOrbitDamping(distance);
    orbit.update();
  }
  updateAutoReveal(now, cameraSettled);
  const prevDrsCurrent = state.drsCurrent;
  state.drsCurrent = reducedMotion ? state.drs : THREE.MathUtils.damp(state.drsCurrent, state.drs, 9, Math.min(elapsed, .5));
  if (Math.abs(state.drsCurrent - state.drs) < .001) state.drsCurrent = state.drs;
  updateDrsReadout();
  if (state.drsCurrent !== prevDrsCurrent) updateCoverageGuidance();
  state.spin += state.wheelSpeedMps * dt;
  const rig = getMainRig();
  if (rig && (rig._lastDrs !== state.drsCurrent || rig._lastSteer !== state.steer || rig._lastSpin !== state.spin)) {
    const shadowDirty = rig._lastDrs !== state.drsCurrent || rig._lastSteer !== state.steer;
    applyRig(rig, { drs: state.drsCurrent, steer: state.steer, spin: state.spin });
    if (shadowDirty) renderer.shadowMap.needsUpdate = true;
  }
  const peerRig = peerSession?.rig ?? null;
  if (curtainCompare.active && peerRig) {
    if (baselineState) {
      baselineSpin += baselineState.wheelSpeedMps * dt;
      if (peerRig._lastDrs !== baselineState.drsCurrent || peerRig._lastSteer !== baselineState.steer || peerRig._lastSpin !== baselineSpin) {
        applyRig(peerRig, { drs: baselineState.drsCurrent, steer: baselineState.steer, spin: baselineSpin });
      }
    } else if (peerRig._lastDrs !== state.drsCurrent || peerRig._lastSteer !== state.steer || peerRig._lastSpin !== state.spin) {
      applyRig(peerRig, { drs: state.drsCurrent, steer: state.steer, spin: state.spin });
    }
  }

  flowMaterial.uniforms.clock.value += dt;
  mainSession?.setSmokeClock(flowMaterial.uniforms.clock.value);
  peerSession?.setSmokeClock(flowMaterial.uniforms.clock.value);
  showroomTour.update(dt, carTurntable.rotation.y);
  mainSession?.update(state, now);
  if (curtainCompare.active && peerSession?.rig && peerSession.carId) {
    peerSession.update(getPeerEffectiveState(), now);
  }
  updateForcesDisplay();
  const mainCatalog = getMainCatalog();
  if (isForcesPopoverOpen() && mainCatalog) aeroCompare.render(mainCatalog, state);
  aeroAudio.update(state.speed, state.effWindAngle, state.drs);
  probeCtrl.updateOverlay();
  aeroHotspots.update(camera, rig, viewport);

  const prevForestReady = worlds.lastForestReady;
  worlds.update(dt, state.speed, state.groundSpeed, state.effWindAngle);
  if (isTrackEnvironment(worlds.kind) && !prevForestReady && worlds.lastForestReady) renderer.shadowMap.needsUpdate = true;
  const underCar = (!state.freeMode && state.view === 'floor') || camera.position.y < -.05;
  const isTrack = isTrackEnvironment(state.environment);
  floor.visible = !underCar && !isTrack;
  for (const [k, mesh] of Object.entries(trackShadowFloors)) {
    mesh.visible = !underCar && k === state.environment;
  }
  floorInspectionLight.visible = underCar;
  floorInspectionFill.visible = underCar;

  const near = THREE.MathUtils.clamp((state.freeMode ? camera.position.length() : camera.position.distanceTo(orbit.target)) * .004, .025, .5);
  if (Math.abs(camera.near - near) > .001) {
    camera.near = near;
    camera.updateProjectionMatrix();
  }
  renderSceneFrame(viewport.clientWidth, viewport.clientHeight, underCar);
  frameCount++;
  if (now - statsTime > 1000) {
    fps = frameCount * 1000 / (now - statsTime);
    frameCount = 0;
    statsTime = now;
  }
});

// Read-only diagnostics plus explicit controls for reproducible browser QA.
window.aeroStudio = {
  get ready() { return Boolean(getMainRig()); },
  get airflow() {
    const jobs = mainSession?.jobs;
    return {
      ...jobs?.presented,
      visible: Boolean(mainSession?.layers?.whole?.group?.visible),
      previewVisible: Boolean(mainSession?.preview?.lines?.visible),
      smokeVisible: Boolean(mainSession?.smoke?.group?.visible),
      smokeLines: mainSession?.smoke?.count ?? 0,
      sliceVisible: Boolean(mainSession?.slice?.group?.visible),
      probeActive: probeCtrl.enabled,
      probeResult: probeCtrl.primary.lastResult,
      probeMarkerScale: probeCtrl.primary.markerGroup.scale.x,
      probeSecondaryResult: probeCtrl.secondary.lastResult,
      workerPending: Boolean(jobs?.sent),
      statusTone: lastFlowStatusTone,
      state: { ...state },
    };
  },
  get extensions() {
    const sliceDiag = sliceCoord.getDiagnostics();
    return {
      flowStyle: studioExt.flowStyle,
      sliceEnabled: studioExt.sliceEnabled,
      sliceAxis: studioExt.sliceAxis,
      sliceMetric: studioExt.sliceMetric,
      deltaActive: sliceDiag.deltaActive,
      deltaPairKey: sliceDiag.deltaPairKey,
      deltaReady: sliceDiag.deltaReady,
      deltaLegendVisible: sliceDiag.deltaLegendVisible,
      probeEnabled: probeCtrl.enabled,
      probePinned: probeCtrl.primary.pinned,
      probeActiveSlot: probeCtrl.activeSlot,
      probeSecondaryPinned: probeCtrl.secondary.pinned,
      probeHistoryCount: probeCtrl.history.length,
      hotspotsEnabled: aeroHotspots.enabled,
      surfacePressureEnabled: Boolean(surfacePressure?.enabled),
      surfacePressureCar: surfacePressure?.activeCar || null,
      surfacePressureRegion: surfacePressure?.activeRegion || null,
      vortexCoreEnabled: Boolean(vortexCore?.enabled),
      vortexCoreCar: vortexCore?.activeCar || null,
      tourActive: showroomTour.active,
      audioEnabled: aeroAudio.enabled,
      curtainActive: curtainCompare.active,
      curtainLeft: curtainCompare.leftCar,
      curtainRight: curtainCompare.rightCar,
      curtainRatio: curtainCompare.ratio,
      curtainPeerReady: Boolean(peerSession?.model),
      curtainPeerFlowReady: Boolean(peerSession?.jobs?.presented),
      mainSliceHasData: Boolean(mainSession?.slice?.hasData),
      peerSliceHasData: Boolean(peerSession?.slice?.hasData),
      activeScenario: activeScenarioId,
      baselineActive: Boolean(baselineState),
      baselineCondition: baselineState ? { ...baselineState } : null,
      experimentActive: experimentCtrl.experimentActive,
      experimentAxis: experimentCtrl.experimentAxis,
      lastShareHash: experimentCtrl.lastShareHash,
      snapshotApplied: Boolean(initialHashSnapshot) || experimentCtrl.snapshotApplied,
      persistenceSuppressed,
    };
  },
  capturePhoto2K: (withWatermark = true) => capturePhoto2K(buildPhotoCapturePayload(withWatermark)),
  get forces() { return readForces(); },
  get turntable() { return { carYawDeg: THREE.MathUtils.radToDeg(carTurntable.rotation.y), environmentYawDeg: THREE.MathUtils.radToDeg(worlds.turntableYaw), fanPosition: worlds.root?.userData.fan?.getWorldPosition(new THREE.Vector3()).toArray() || null }; },
  get sidepod() { return { visible: Boolean(mainSession?.layers?.side?.group?.visible), lines: mainSession?.layers?.side?.count ?? 0, stops: mainSession?.layers?.side?.stops }; },
  get underbody() { return { visible: Boolean(mainSession?.layers?.bottom?.group?.visible), lines: mainSession?.layers?.bottom?.count ?? 0, stops: mainSession?.layers?.bottom?.stops }; },
  setEnvironment,
  setPanel,
  resetWorkspace: () => resetToInitialState({ resetModel: true }),
  get environment() { return { name: worlds.kind, metadata: worlds.root?.userData.metadata, forestReady: worlds.root?.userData.forestReady, forestError: worlds.root?.userData.forestError, treeCount: worlds.root?.userData.treeCount, forestTriangles: worlds.root?.userData.forestTriangles }; },
  get modelId() { return getMainRig()?.config.id; },
  get metrics() {
    return {
      fps,
      environmentTriangles: worlds.environmentTriangles,
      environmentCalls: worlds.environmentCalls,
      triangles: renderer.info.render.triangles,
      calls: renderer.info.render.calls,
      textures: renderer.info.memory.textures,
      pixelRatio: renderer.getPixelRatio(),
      width: viewport.clientWidth,
      height: viewport.clientHeight,
    };
  },
  get inspection() { const r = getMainRig(); return r ? inspectRig(r) : null; },
  get bounds() { const m = getMainModel(); return m ? new THREE.Box3().setFromObject(m).getSize(new THREE.Vector3()).toArray() : null; },
  get camera() { return { position: camera.position.toArray(), target: orbit.target.toArray(), freeMode: state.freeMode, view: state.view, orbitEnabled: orbit.enabled }; },
  async selectModel(id) { await loadModel(id); },
  setView: (name, instant = false) => setView(name, instant, false),
  frameCamera(position, target, fov) {
    transition = null;
    if (fov !== undefined) { camera.fov = fov; camera.updateProjectionMatrix(); }
    applyInstantOrbitPose(new THREE.Vector3(...position), new THREE.Vector3(...target));
    markFreeCameraActive();
  },
  pickAt(x, y) {
    const currentModel = getMainModel();
    if (!currentModel) return [];
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(x / viewport.clientWidth * 2 - 1, 1 - y / viewport.clientHeight * 2), camera);
    return ray.intersectObject(currentModel, true).slice(0, 8).map(hit => ({
      mesh: hit.object.name,
      material: (Array.isArray(hit.object.material) ? hit.object.material[hit.face.materialIndex] : hit.object.material).name,
      point: hit.point.toArray(),
      uv: hit.uv?.toArray(),
    }));
  },
  setPose(pose) {
    if (pose.drs !== undefined) state.drs = drsEndpoint(pose.drs);
    if (pose.steer !== undefined) state.steer = THREE.MathUtils.clamp(pose.steer, -18, 18);
    if (pose.ambientWindMps !== undefined) state.ambientWindMps = THREE.MathUtils.clamp(pose.ambientWindMps, 0, 15);
    if (pose.windAngle !== undefined) state.windAngle = THREE.MathUtils.clamp(pose.windAngle, -90, 90);
    if (pose.spin !== undefined) state.spin = pose.spin;
    if (pose.groundSpeed !== undefined) state.groundSpeed = THREE.MathUtils.clamp(pose.groundSpeed, 0, 350);
    state.drsCurrent = state.drs;
    showState();
    const rig = getMainRig();
    if (rig) applyRig(rig, { drs: state.drsCurrent, steer: state.steer, spin: state.spin });
    if (curtainCompare.active && peerSession?.rig) applyRig(peerSession.rig, { drs: state.drsCurrent, steer: state.steer, spin: state.spin });
    renderer.shadowMap.needsUpdate = true;
  },
  runKinematicChecks() {
    const rig = getMainRig();
    const saved = { ...state }, results = [];
    for (const drs of [0, .25, .5, .75, 1]) for (const steer of [-18, 0, 18]) {
      applyRig(rig, { drs, steer, spin: .8 });
      const snapshot = inspectRig(rig);
      const rearFixed = snapshot.wheels.RL.steer === 0 && snapshot.wheels.RR.steer === 0;
      results.push({ drs, steer, rodError: snapshot.rodError, rearFixed, wheels: snapshot.wheels });
      if (snapshot.rodError > 1e-5 || !rearFixed) throw new Error('机构验收失败');
    }
    applyRig(rig, { drs: saved.drsCurrent, steer: saved.steer, spin: saved.spin });
    return results;
  },
};

try {
  const response = await fetch('/models/manifest.json', { cache: import.meta.env.DEV ? 'no-store' : 'default' });
  if (!response.ok) throw new Error('模型清单尚未生成');
  const manifest = await response.json();
  configs = Object.fromEntries(manifest.map(c => [c.id, c]));
  const initialModel = configs[state.model] ? state.model : (configs.rb16b ? 'rb16b' : manifest[0]?.id);
  await loadModel(initialModel, { preserveCamera: Boolean(initialHashSnapshot?.cameraPose) });
  if (initialHashSnapshot) {
    applySnapshotExtras(initialHashSnapshot);
  }
} catch (error) {
  $('loading').classList.add('hidden');
  $('error').hidden = false;
  $('error-message').textContent = `无法准备模型：${error.message}`;
}

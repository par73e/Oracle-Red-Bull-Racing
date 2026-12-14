import { describeModel, snapshotRig } from './flow-worker-protocol.js';
import { captureCondition, conditionKey } from './flow-condition.js';
import { clearReusableGeometry, updateReusableGeometry } from './flow-buffers.js';

const TRACE_TIMEOUT_MS = 12000;
const INIT_TIMEOUT_MS = 25000;
const PREVIOUS_RESULT_MS = 500;
const MAX_DRS_PREVIEW_DELTA = .05;
const YAW_FETCH_SETTLE_MS = 90;
const YAW_PREVIEW_THRESHOLD_DEG = 1.5;

function conditionDistance(condition, other) {
  if (!other || condition.model !== other.model) return Infinity;
  return Math.abs(condition.speed - other.speed) / 350
    + Math.abs(condition.wheelSpeedMps - other.wheelSpeedMps) / 100
    + Math.abs(condition.effWindAngle - other.effWindAngle) / 90
    + Math.abs(condition.steer - other.steer) / 18
    + Math.abs(condition.drs - other.drs)
    + Math.abs(condition.flowDensity - other.flowDensity) / 100;
}

export class FlowJobs {
  constructor(catalog, layers, onStatus, preview = null, extras = null) {
    Object.assign(this, {
      catalog, layers, onStatus, preview, extras,
      sequence: 0, generation: 0, sliceSeq: 0, probeSeq: 0,
      latestProbeBySlot: new Map(), probeSlotById: new Map(),
    });
  }

  setExtras(extras) {
    this.extras = extras;
  }

  requestSlice(sliceReq) {
    if (!this.ready || !this.worker || !sliceReq) return false;
    const requestId = ++this.sliceSeq;
    this.latestSliceId = requestId;
    try {
      this.worker.postMessage({ type: 'slice', id: requestId, slice: sliceReq });
      return true;
    } catch { return false; }
  }

  requestProbe(req, slot = 'A') {
    if (!this.ready || !this.worker || !req) return false;
    const probeSlot = slot === 'B' ? 'B' : 'A';
    const requestId = ++this.probeSeq;
    this.latestProbeBySlot.set(probeSlot, requestId);
    this.probeSlotById.set(requestId, probeSlot);
    try {
      this.worker.postMessage({ type: 'probe', id: requestId, point: req });
      return true;
    } catch {
      this.probeSlotById.delete(requestId);
      return false;
    }
  }

  reset() {
    clearTimeout(this.watchdog);
    this.generation++;
    this.worker?.terminate();
    this.worker = this.sent = this.result = this.presented = this.failed = this.rig = null;
    this.ready = false;
    this.wasStill = false;
    this._settledCatalog = null;
    this._lastStatus = null;
    this._lastTone = null;
    this.latestProbeBySlot.clear();
    this.probeSlotById.clear();
    this.departedAt = null;
    this.lastYaw = null;
    this.yawChangedAt = null;
    for (const layer of Object.values(this.layers)) {
      layer.count = 0;
      layer.vertexCount = 0;
      clearReusableGeometry(layer.geometry);
    }
    this.setVisible(false);
    this.preview?.hide();
    this.extras?.smokeLayer?.clear?.();
    this.extras?.onReset?.();
  }

  emitStatus(message, tone) {
    if (message === this._lastStatus && tone === this._lastTone) return;
    this._lastStatus = message;
    this._lastTone = tone;
    this.onStatus(message, tone);
  }

  isSmokeReady() {
    const smoke = this.extras?.smokeLayer;
    return Boolean(smoke && smoke.count > 0 && (!this.presented?.key || smoke.lastKey === this.presented.key));
  }

  hasLinesVisual() {
    return Object.values(this.layers).some(layer => layer.count > 0);
  }

  setVisible(visible) {
    const style = this.extras?.getStyle?.() ?? 'lines';
    const smoke = this.extras?.smokeLayer;
    const useSmoke = style === 'smoke' && this.isSmokeReady();
    for (const layer of Object.values(this.layers)) layer.group.visible = Boolean(visible && style !== 'smoke' && layer.count > 0);
    if (smoke) smoke.setVisible(Boolean(visible && useSmoke));
  }

  initialize(rig, car) {
    this.reset();
    this.rig = rig;
    const generation = this.generation;
    const fail = () => {
      if (generation !== this.generation) return;
      this.reset();
      this.failed = true;
    };
    try {
      const { meshes, description } = describeModel(rig);
      this.meshes = meshes;
      this.versions = meshes.map(mesh => mesh.geometry.attributes.position.version);
      this.known = new Set();
      this.worker = new Worker(new URL('./flow-worker.js', import.meta.url), { type: 'module' });
      this.worker.onerror = event => { event.preventDefault?.(); fail(); };
      this.worker.onmessage = ({ data }) => {
        if (generation !== this.generation) return;
        if (data.type === 'error') { fail(); return; }
        if (data.type === 'ready') {
          clearTimeout(this.watchdog);
          this.ready = true;
        } else if (data.type === 'sliceResult') {
          if (data.id === this.latestSliceId) this.extras?.onSliceResult?.(data.slice);
        } else if (data.type === 'probeResult') {
          const resultSlot = this.probeSlotById.get(data.id);
          this.probeSlotById.delete(data.id);
          if (resultSlot && data.id === this.latestProbeBySlot.get(resultSlot)) {
            this.extras?.onProbeResult?.(data.probe, resultSlot);
          }
        } else if (data.type === 'result' && data.id === this.sent?.id && data.key === this.sent.key) {
          clearTimeout(this.watchdog);
          this.known = new Set(data.cachedKeys);
          this.result = { data, job: this.sent };
          this.sent = null;
        }
      };
      this.watchdog = setTimeout(fail, INIT_TIMEOUT_MS);
      this.worker.postMessage({ type: 'init', car, meshes: description }, description.flatMap(mesh =>
        mesh.index ? [mesh.position.buffer, mesh.index.buffer] : [mesh.position.buffer]));
      this.fail = fail;
    } catch { fail(); }
  }

  publish(result) {
    for (const [layerName, layer] of Object.entries(this.layers)) {
      const nextLayer = result.data.layers?.[layerName];
      const positionArray = nextLayer?.attributes?.position;
      const validPos = Boolean(positionArray && positionArray.length % 3 === 0);
      const vertCount = validPos ? positionArray.length / 3 : 0;
      const itemSizes = nextLayer?.attributes
        ? Object.fromEntries(Object.keys(nextLayer.attributes).map(attrName => [
          attrName,
          attrName === 'position' || attrName === 'color' ? 3 : 1,
        ]))
        : {};
      const updated = updateReusableGeometry(layer.geometry, nextLayer?.attributes, itemSizes, vertCount);
      layer.geometry = layer.lines.geometry = updated.geometry;
      layer.vertexCount = updated.vertexCount;
      layer.count = updated.valid ? (nextLayer.lines || 0) : 0;
      layer.stops = nextLayer?.stops ?? null;
    }
    if (result.data.smoke && this.extras?.smokeLayer) {
      this.extras.smokeLayer.applyResult(result.data.smoke, result.job.key);
    }
    if (result.data.slice) {
      this.extras?.onSliceResult?.(result.data.slice);
    }
    this.wasStill = false;
    this.extras?.onFieldUpdated?.(result.job.condition);
    this.presented = { ...result.job, workerMs: result.data.workerMs, peakMps: result.data.layers.whole.peakMps,
      lines: result.data.layers.whole.lines };
  }

  update(state, rig, now) {
    const condition = captureCondition(state);
    const showLines = Boolean(state.flow && state.flowDensity > 0);
    const needsFieldOnly = !showLines && Boolean(this.extras?.needsField?.());
    const style = this.extras?.getStyle?.() ?? 'lines';
    const smokeRakeX = style === 'smoke' ? (this.extras?.getSmokeRakeX?.() ?? 0) : 0;
    const key = style === 'smoke' && showLines ? `${conditionKey(condition)}|smoke:${smokeRakeX.toFixed(2)}` : conditionKey(condition);
    this.key = key;
    if (!showLines && !needsFieldOnly) return this.hide('流线已隐藏', 'idle');
    if (!condition.speed && !condition.wheelSpeedMps) {
      this.wasStill = true;
      this.extras?.onStill?.();
      return this.hide('静止 · 来流与车轮均为 0', 'idle');
    }
    if (!rig || rig.config.id !== condition.model || this.catalog.car !== condition.model) return this.hide('正在加载车辆气流…', 'loading');
    const visualReady = !showLines || (style === 'smoke' ? this.isSmokeReady() : this.hasLinesVisual());
    if (this.presented?.key === key && !this.result && !this.failed && !this.wasStill
        && this.rig === rig && visualReady
        && this._settledCatalog != null && this._settledCatalog === this.catalog.catalog) {
      this.departedAt = null;
      this.preview?.hide();
      this.setVisible(showLines);
      this.emitStatus(
        !showLines ? '流线已隐藏'
          : this.presented.mode === 'exact' ? '已求解 CFD 工况'
          : this.presented.mode === 'interpolated' ? '相邻 CFD 工况插值'
          : 'CFD 组合近似',
        !showLines ? 'idle' : this.presented.mode === 'exact' || this.presented.mode === 'interpolated' ? 'ready' : 'approx',
      );
      this.catalog.prewarmCore?.();
      return;
    }
    if (this.lastYaw !== null && Math.abs(condition.effWindAngle - this.lastYaw) > 1e-4) {
      this.yawChangedAt = now;
    }
    this.lastYaw = condition.effWindAngle;
    const deferFetch = Boolean(this.preview)
      && this.yawChangedAt !== null
      && (now - this.yawChangedAt < YAW_FETCH_SETTLE_MS);
    const selection = this.catalog.select(condition, { deferFetch });
    if (this.result && selection.mode !== 'unsupported' && selection.mode !== 'error') {
      const { job } = this.result;
      const styleCompatible = !showLines || style !== 'smoke' || Boolean(this.result.data.smoke);
      if (job.key === key && selection.sources) this.publish(this.result);
      else if (styleCompatible
          && job.condition.model === condition.model
          && Math.abs(condition.drs - job.condition.drs) <= MAX_DRS_PREVIEW_DELTA
          && conditionDistance(condition, job.condition) < conditionDistance(condition, this.presented?.condition)) {
        // Publish completed intermediate slider poses live so speed, yaw, steer,
        // and density drags update real CFD streamlines continuously at 30-50 FPS.
        this.publish(this.result);
        this.departedAt = now;
      }
    }
    this.result = null;
    const settledVisualReady = !showLines || (style === 'smoke' ? this.isSmokeReady() : this.hasLinesVisual());
    if (this.presented?.key === key && selection.sources && settledVisualReady) {
      this.departedAt = null;
      this._settledCatalog = this.catalog.catalog ?? null;
      if (this.wasStill) {
        this.wasStill = false;
        this.extras?.onFieldUpdated?.(this.presented.condition);
      }
      this.preview?.hide();
      this.setVisible(showLines);
      this.emitStatus(
        !showLines ? '流线已隐藏'
          : this.presented.mode === 'exact' ? '已求解 CFD 工况'
          : this.presented.mode === 'interpolated' ? '相邻 CFD 工况插值'
          : 'CFD 组合近似',
        !showLines ? 'idle' : this.presented.mode === 'exact' || this.presented.mode === 'interpolated' ? 'ready' : 'approx',
      );
      this.catalog.prewarmCore?.();
      return;
    }
    this._settledCatalog = null;
    if (this.failed) return this.hide('流线计算暂不可用 · 请重试', 'error');
    if (selection.mode === 'unsupported') return this.hide('当前组合暂无 CFD 覆盖', 'idle');
    if (selection.mode === 'error') return this.hide('CFD 数据暂不可用 · 请重试', 'error');
    this.departedAt ??= now;
    const sameModel = this.presented?.condition.model === condition.model;
    const hasPresentedVisual = style === 'smoke' ? this.isSmokeReady() : this.hasLinesVisual();
    const yawDiverged = !sameModel || Math.abs(this.presented.condition.effWindAngle - condition.effWindAngle) > YAW_PREVIEW_THRESHOLD_DEG;
    const keepCfd = showLines && sameModel && hasPresentedVisual && !yawDiverged
      && (Boolean(selection.sources) || now - this.departedAt <= PREVIOUS_RESULT_MS);
    if (!showLines) {
      this.preview?.hide();
      this.setVisible(false);
      this.emitStatus('流线已隐藏', 'idle');
    } else if (this.preview && !keepCfd) {
      this.setVisible(false);
      this.preview.update(condition, rig);
      this.emitStatus((selection.mode === 'loading' ? '正在加载侧风 CFD' : '正在计算流线') + ' · 实时方向预览', 'loading');
    } else {
      this.preview?.hide();
      this.setVisible(keepCfd);
      this.emitStatus((selection.mode === 'loading' ? '正在加载 CFD 数据' : '正在计算流线') + (keepCfd ? ' · 显示上一工况' : '…'), 'loading');
    }
    if (!selection.sources) return;
    if (this.rig !== rig) this.initialize(rig, condition.model);
    if (!this.ready || this.sent) return;
    const id = ++this.sequence;
    // The rig has already been set to this condition by the animation loop.
    const sources = selection.sources.map(({ node, weight }) => ({ id: node.id, weight }));
    const deltas = (selection.deltas ?? []).map(({ posNode, negNode, weight, grid }) => ({
      posId: posNode.id, negId: negNode.id, weight, grid,
    }));
    const sliceReq = this.extras?.getSliceRequest?.(condition) ?? null;
    this.sent = { id, key, condition, mode: selection.mode, sources, deltas };
    this.watchdog = setTimeout(this.fail, TRACE_TIMEOUT_MS);
    try {
      this.worker.postMessage({ type: 'compute', id, key, condition, sources, deltas, grid: selection.grid,
        smoke: showLines && style === 'smoke', smokeRakeX, slice: sliceReq,
        fields: selection.fields.filter(field => !this.known.has(field.id)),
        rig: snapshotRig(rig, this.meshes, this.versions) });
    } catch { this.fail(); }
  }

  hide(status, tone = 'idle') {
    this.departedAt = -Infinity;
    this._settledCatalog = null;
    this.setVisible(false);
    this.preview?.hide();
    this.emitStatus(status, tone);
  }

}

import { FlowLayer } from './flow-tracing.js';
import { FlowCatalog } from './flow-catalog.js';
import { FlowJobs } from './flow-jobs.js';
import { FlowPreview } from './flow-preview.js';
import { FlowSlice } from './flow-slice.js';
import { FlowSmoke } from './flow-smoke.js';
import { disposeContactShadow } from './materials.js';
import { disposeModel } from './model-loader.js';

export class VehicleSession {
  constructor({
    carId,
    role = 'main',
    parent,
    flowMaterial,
    smokeOpacity = 0.48,
    onCatalogChange = null,
    onStatus = () => {},
    extras = null,
  }) {
    this.carId = carId;
    this.role = role;
    this.parent = parent;
    this.disposed = false;
    this.model = null;
    this.rig = null;
    this.contactShadow = null;
    this.publishedCondition = null;

    const prefix = role === 'peer' ? 'PEER_' : '';
    this.layers = {
      whole: new FlowLayer(parent, flowMaterial, `${prefix}CFD_FLOW`),
      bottom: new FlowLayer(parent, flowMaterial, `${prefix}UNDERBODY_FLOW`),
      side: new FlowLayer(parent, flowMaterial, `${prefix}SIDEPOD_FLOW`),
    };
    this.preview = new FlowPreview(parent, flowMaterial);
    this.smoke = new FlowSmoke(parent);
    this.smoke.setOpacity(smokeOpacity);
    this.slice = new FlowSlice(parent);
    this.catalog = new FlowCatalog(() => {
      if (!this.disposed) onCatalogChange?.(this);
    });
    this.jobs = new FlowJobs(this.catalog, this.layers, (msg, tone) => {
      if (!this.disposed) onStatus(msg, tone);
    }, this.preview);
    if (extras) this.setExtras(extras);
  }

  setExtras(extras) {
    this.jobs.setExtras({
      ...extras,
      smokeLayer: this.smoke,
    });
  }

  async loadCatalogReady(signal) {
    if (this.disposed || !this.carId) throw new Error('车辆会话已释放');
    const loadedCatalog = await this.catalog.load(this.carId, signal);
    if (signal?.aborted) throw (signal.reason ?? new DOMException('Aborted', 'AbortError'));
    if (this.disposed) throw new Error('车辆会话已释放');
    if (!loadedCatalog || loadedCatalog.car !== this.carId) throw new Error('CFD 工况清单加载失败');
    return loadedCatalog;
  }

  mount({ model, rig, contactShadow = null, visible = true }) {
    if (this.disposed) {
      disposeModel(model);
      disposeContactShadow(contactShadow);
      return;
    }
    this.model = model;
    this.rig = rig;
    this.contactShadow = contactShadow;
    if (this.model) {
      this.model.visible = visible;
      this.parent.add(this.model);
    }
    if (this.contactShadow) {
      this.contactShadow.visible = false;
      this.parent.add(this.contactShadow);
    }
  }

  setSmokeOpacity(opacity) {
    this.smoke?.setOpacity(opacity);
  }

  setSmokeClock(clock) {
    this.smoke?.setClock(clock);
  }

  setFlowVisible(visible) {
    this.jobs?.setVisible(visible);
  }

  clearSmoke() {
    this.smoke?.clear();
  }

  setSliceVisible(visible) {
    this.slice?.setVisible(visible);
  }

  requestSlice(req) {
    return this.jobs?.requestSlice(req) ?? false;
  }

  requestProbe(req, slot = 'A') {
    return this.jobs?.requestProbe(req, slot) ?? false;
  }

  retryFlow() {
    this.catalog?.retry();
    this.jobs?.reset();
  }

  update(stateForCar, now) {
    if (this.disposed || !this.rig || !this.carId) return;
    this.jobs.update(stateForCar, this.rig, now);
  }

  captureFlowVis(sliceWant) {
    return {
      whole: Boolean(this.layers?.whole?.group?.visible),
      bottom: Boolean(this.layers?.bottom?.group?.visible),
      side: Boolean(this.layers?.side?.group?.visible),
      preview: Boolean(this.preview?.lines?.visible),
      smoke: Boolean(this.smoke?.group?.visible),
      slice: Boolean(sliceWant && this.slice?.hasData),
    };
  }

  applyFlowVis(vis, show) {
    if (this.layers?.whole) this.layers.whole.group.visible = show && vis.whole;
    if (this.layers?.bottom) this.layers.bottom.group.visible = show && vis.bottom;
    if (this.layers?.side) this.layers.side.group.visible = show && vis.side;
    if (this.preview) this.preview.lines.visible = show && vis.preview;
    if (this.smoke) this.smoke.group.visible = show && vis.smoke;
    if (this.slice) this.slice.group.visible = show && vis.slice;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.publishedCondition = null;
    this.jobs?.reset();
    this.catalog?.dispose?.();
    if (this.layers) {
      for (const layer of Object.values(this.layers)) {
        this.parent.remove(layer.group);
        layer.geometry?.dispose();
      }
      this.layers = null;
    }
    if (this.preview) {
      this.parent.remove(this.preview.lines);
      this.preview.lines.geometry?.dispose();
      this.preview = null;
    }
    if (this.smoke) {
      this.parent.remove(this.smoke.group);
      this.smoke.dispose();
      this.smoke = null;
    }
    if (this.slice) {
      this.parent.remove(this.slice.group);
      this.slice.dispose();
      this.slice = null;
    }
    if (this.model) {
      this.parent.remove(this.model);
      disposeModel(this.model);
      this.model = null;
      this.rig = null;
    }
    if (this.contactShadow) {
      disposeContactShadow(this.contactShadow);
      this.contactShadow = null;
    }
    this.jobs = null;
    this.catalog = null;
  }
}

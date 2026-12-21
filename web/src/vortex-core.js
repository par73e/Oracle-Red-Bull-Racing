import * as T from 'three';

const _color = new T.Color();

function lineMaterial(sign) {
  _color.set(sign < 0 ? '#778ea2' : '#c7a16a');
  return new T.LineBasicMaterial({ color: _color, transparent: true, opacity: .72, depthWrite: false, depthTest: true });
}

export class VortexCoreOverlay {
  constructor({ parent, detailEl = null }) {
    this.parent = parent;
    this.detailEl = detailEl;
    this.enabled = false;
    this.activeCar = null;
    this.currentState = null;
    this.groups = new Map();
    this.loading = new Map();
  }

  async loadCar(car) {
    if (!car || this.groups.has(car)) return;
    if (this.loading.has(car)) return this.loading.get(car);
    const task = fetch(`/flow/${car}/vortex-core.json`)
      .then(response => { if (!response.ok) throw new Error(`涡核数据 ${response.status}`); return response.json(); })
      .then(data => { this._build(car, data); return data; })
      .finally(() => this.loading.delete(car));
    this.loading.set(car, task);
    return task;
  }

  _build(car, data) {
    const group = new T.Group();
    group.name = `${car.toUpperCase()}_VORTEX_CORE`;
    group.visible = this.enabled && this.activeCar === car;
    for (const line of data.lines || []) {
      if (!Array.isArray(line) || line.length < 2) continue;
      const positions = [];
      let sign = 1;
      for (const point of line) {
        positions.push(point[0], point[1], point[2]);
        if (Number.isFinite(point[4])) sign = point[4] < 0 ? -1 : 1;
      }
      const geometry = new T.BufferGeometry();
      geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
      const object = new T.Line(geometry, lineMaterial(sign));
      object.frustumCulled = false;
      object.userData.vorticity = Math.max(...line.map(point => Number(point[3]) || 0));
      group.add(object);
    }
    group.userData.dataset = data;
    this.groups.set(car, group);
    this.parent.add(group);
    this._syncDetail();
  }

  setEnabled(enabled, car = this.activeCar) {
    this.enabled = Boolean(enabled);
    if (car) this.activeCar = car;
    for (const [id, group] of this.groups) group.visible = this.enabled && id === this.activeCar;
    if (this.enabled && this.activeCar) this.loadCar(this.activeCar).then(() => this._syncDetail()).catch(error => this._setDetail(`涡核数据不可用 · ${error.message}`));
    else this._setDetail('涡核骨架已关闭');
  }

  setCar(car) {
    if (!car) return;
    this.activeCar = car;
    for (const [id, group] of this.groups) group.visible = this.enabled && id === car;
    if (this.enabled) this.loadCar(car).then(() => this._syncDetail()).catch(error => this._setDetail(`涡核数据不可用 · ${error.message}`));
  }

  setCondition(state) {
    this.currentState = state;
    this._syncDetail();
  }

  setGroupVisible(car, visible) {
    const group = this.groups.get(car);
    if (group) group.visible = Boolean(visible && this.enabled && car === this.activeCar);
  }

  _syncDetail() {
    const group = this.groups.get(this.activeCar);
    if (!group) { this._setDetail(this.enabled ? '正在加载三维涡核…' : '涡核骨架已关闭'); return; }
    const threshold = group.userData.dataset?.threshold;
    const s = this.currentState || {};
    const exact = Math.round(s.groundSpeed ?? 180) === 180 && Math.round(s.windAngle ?? 0) === 0 && Math.round(s.steer ?? 0) === 0 && Math.round(s.drsCurrent ?? s.drs ?? 0) === 0;
    this._setDetail(`${exact ? '基准 CFD' : '基准'} 涡核 · ${group.children.length} 条骨架 · |∇×U| 阈值 ${Number(threshold).toFixed(0)} s⁻¹ · 180 km/h / 0°`);
  }

  _setDetail(text) { if (this.detailEl) this.detailEl.textContent = text; }

  dispose() {
    for (const group of this.groups.values()) {
      group.traverse(object => { object.geometry?.dispose?.(); object.material?.dispose?.(); });
      group.removeFromParent();
    }
    this.groups.clear();
  }
}

export function createVortexCoreOverlay(options) { return new VortexCoreOverlay(options); }

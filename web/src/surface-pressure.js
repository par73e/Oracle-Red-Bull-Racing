import * as T from 'three';

const REGION_NAMES = new Set(['body', 'front-wing', 'sidepod', 'floor', 'diffuser', 'rear-wing', 'wheel']);
const REGION_LABELS = {
  body: '车身主体',
  'front-wing': '前翼',
  sidepod: '侧箱',
  floor: '底板',
  diffuser: '扩散器',
  'rear-wing': '尾翼',
  wheel: '轮胎与轮罩',
};
const _tmpColor = new T.Color();

function pressureColor(cp, target = _tmpColor) {
  const value = Number.isFinite(cp) ? T.MathUtils.clamp(cp, -1.8, 1.0) : 0;
  if (value < 0) {
    const t = Math.min(1, -value / 1.8);
    target.setRGB(.34 - .13 * t, .48 - .18 * t, .58 + .16 * t);
  } else {
    const t = Math.min(1, value);
    target.setRGB(.57 + .28 * t, .53 - .25 * t, .47 - .22 * t);
  }
  return target;
}

function makePoints(rows, regionCode, material) {
  const positions = [];
  const colors = [];
  const cps = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 4) continue;
    if (regionCode !== null && Number(row[4]) !== regionCode) continue;
    positions.push(row[0], row[1], row[2]);
    const cp = Number(row[3]);
    pressureColor(cp, _tmpColor);
    colors.push(_tmpColor.r, _tmpColor.g, _tmpColor.b);
    cps.push(cp);
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
  geometry.computeBoundingSphere();
  const points = new T.Points(geometry, material);
  points.frustumCulled = false;
  points.userData.cp = cps;
  return points;
}

function createMaterial({ focused = false } = {}) {
  return new T.PointsMaterial({
    size: focused ? .026 : .012,
    sizeAttenuation: true,
    vertexColors: true,
    transparent: true,
    opacity: focused ? .92 : .22,
    depthWrite: false,
    depthTest: true,
    blending: T.NormalBlending,
  });
}

export class SurfacePressureOverlay {
  constructor({ parent, detailEl = null }) {
    this.parent = parent;
    this.detailEl = detailEl;
    this.enabled = false;
    this.activeCar = null;
    this.activeRegion = null;
    this.datasets = new Map();
    this.groups = new Map();
    this.loading = new Map();
    this.referenceKey = '180|0|0|0';
    this.currentState = null;
  }

  async loadCar(car) {
    if (!car || this.datasets.has(car)) return this.datasets.get(car);
    if (this.loading.has(car)) return this.loading.get(car);
    const task = fetch(`/flow/${car}/surface-pressure.json`)
      .then(response => {
        if (!response.ok) throw new Error(`表面压力数据 ${response.status}`);
        return response.json();
      })
      .then(data => {
        this.datasets.set(car, data);
        this._build(car, data);
        return data;
      })
      .finally(() => this.loading.delete(car));
    this.loading.set(car, task);
    return task;
  }

  _build(car, data) {
    this.groups.get(car)?.traverse(object => {
      object.geometry?.dispose?.();
      object.material?.dispose?.();
    });
    this.groups.get(car)?.removeFromParent?.();
    const group = new T.Group();
    group.name = `${car.toUpperCase()}_SURFACE_PRESSURE`;
    group.visible = this.enabled && this.activeCar === car;
    const codes = data.regionCodes || {};
    const allRows = Object.values(data.patches || {}).flatMap(patch => patch.points || []);
    const rowsByRegion = new Map();
    for (const row of allRows) {
      const code = Number(row[4]);
      if (!rowsByRegion.has(code)) rowsByRegion.set(code, []);
      rowsByRegion.get(code).push(row);
    }
    for (const [code, rows] of rowsByRegion) {
      const name = codes[String(code)] || 'body';
      const material = createMaterial();
      const points = makePoints(rows, null, material);
      points.name = `${car.toUpperCase()}_PRESSURE_${name}`;
      points.userData.region = name;
      group.add(points);
    }
    group.userData.dataset = data;
    group.userData.reference = data.reference;
    this.groups.set(car, group);
    this.parent.add(group);
    this._syncMaterials();
  }

  setEnabled(enabled, car = this.activeCar) {
    this.enabled = Boolean(enabled);
    if (car) this.activeCar = car;
    for (const [id, group] of this.groups) group.visible = this.enabled && id === this.activeCar;
    if (this.enabled && this.activeCar) {
      this.loadCar(this.activeCar).then(() => this._syncDetail()).catch(error => this._setDetail(`表面压力数据不可用 · ${error.message}`));
    } else {
      this._setDetail('表面压力图已关闭');
    }
  }

  setCar(car) {
    if (!car) return;
    this.activeCar = car;
    for (const [id, group] of this.groups) group.visible = this.enabled && id === car;
    if (this.enabled) this.loadCar(car).then(() => this._syncDetail()).catch(error => this._setDetail(`表面压力数据不可用 · ${error.message}`));
  }

  setCondition(state) {
    this.currentState = state;
    this._syncDetail();
    this._syncMaterials();
  }

  focusRegion(region) {
    this.activeRegion = REGION_NAMES.has(region) ? region : null;
    this._syncMaterials();
    this._syncDetail();
  }

  clearFocus() {
    this.activeRegion = null;
    this._syncMaterials();
    this._syncDetail();
  }

  setGroupVisible(car, visible) {
    const group = this.groups.get(car);
    if (group) group.visible = Boolean(visible && this.enabled && car === this.activeCar);
  }

  getGroup(car) { return this.groups.get(car) || null; }

  _syncMaterials() {
    const group = this.groups.get(this.activeCar);
    if (!group) return;
    const focused = this.activeRegion;
    group.children.forEach(points => {
      const isFocused = Boolean(focused && points.userData.region === focused);
      const isWheel = points.userData.region === 'wheel';
      points.material.opacity = focused ? (isFocused ? .92 : .05) : (isWheel ? .08 : .22);
      points.material.size = isFocused ? .026 : .012;
    });
  }

  _syncDetail() {
    if (!this.detailEl) return;
    const data = this.datasets.get(this.activeCar);
    if (!data) {
      this._setDetail('正在加载基准表面压力…');
      return;
    }
    const reference = data.reference || {};
    const s = this.currentState || {};
    const key = `${Math.round(s.groundSpeed ?? 180)}|${Math.round(s.windAngle ?? 0)}|${Math.round(s.steer ?? 0)}|${Math.round(s.drsCurrent ?? s.drs ?? 0)}`;
    const exact = key === this.referenceKey;
    const region = data.regions?.find(item => item.id === this.activeRegion);
    const regionText = region
      ? `${REGION_LABELS[region.id] || region.id} · Cp ${region.cpMean.toFixed(2)}（${region.cpMin.toFixed(2)} ~ ${region.cpMax.toFixed(2)}）`
      : '点击气动热点可聚焦局部压力分布';
    this._setDetail(`${exact ? '基准 CFD 表面压力' : '基准贴图'} · ${reference.speedKmh} km/h / 0° / DRS 关 · ${regionText}`);
  }

  _setDetail(text) { if (this.detailEl) this.detailEl.textContent = text; }

  dispose() {
    for (const group of this.groups.values()) {
      group.traverse(object => { object.geometry?.dispose?.(); object.material?.dispose?.(); });
      group.removeFromParent();
    }
    this.groups.clear();
    this.datasets.clear();
  }
}

export function createSurfacePressureOverlay(options) { return new SurfacePressureOverlay(options); }

import { captureCondition } from './flow-condition.js';
import { computeCalibratedForces } from './aero-forces-calc.js';

const SPEED_SAMPLES = [0, 30, 50, 80, 110, 140, 180, 210, 240, 270, 300, 325, 350];
const YAW_SAMPLES = [-90, -75, -60, -45, -30, -15, 0, 15, 30, 45, 60, 75, 90];
const CHART_W = 280, CHART_H = 136, PAD_L = 34, PAD_R = 8, PAD_T = 10, PAD_B = 22;
const PLOT_W = CHART_W - PAD_L - PAD_R, PLOT_H = CHART_H - PAD_T - PAD_B;

const SOURCE_LABELS = {
  exact: 'CFD',
  interpolated: '插值',
  approximated: '近似',
  still: '静止',
  loading: '加载中',
  unavailable: '暂无',
};

function fmtSource(src) {
  return SOURCE_LABELS[src] || '—';
}

function fmtN(v) {
  return v == null || !Number.isFinite(v) ? '—' : `${Math.round(v)} N`;
}

function fmtSignedN(v) {
  if (v == null || !Number.isFinite(v)) return '—';
  const r = Math.round(v);
  return `${r > 0 ? '+' : ''}${r} N`;
}

function fmtPct(a, b, minBase = 1) {
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a) < minBase) return '—';
  const d = ((b - a) / Math.abs(a)) * 100;
  return `${d >= 0 ? '+' : ''}${d.toFixed(1)}%`;
}

function fmtTickK(v) {
  if (Math.abs(v) < 50) return '0';
  const k = v / 1000;
  return `${Math.abs(k) >= 10 ? Math.round(k) : k.toFixed(1)}k`;
}

function snapAxisValue(axis, raw) {
  if (axis === 'yaw') return Math.max(-90, Math.min(90, Math.round(raw / 5) * 5));
  return Math.max(0, Math.min(350, Math.round(raw / 5) * 5));
}

export class AeroCompare {
  constructor({ tableEl = null, chartEl = null, summaryEl = null, onSelect = null } = {}) {
    this.tableEl = tableEl;
    this.chartEl = chartEl;
    this.summaryEl = summaryEl;
    this.onSelect = typeof onSelect === 'function' ? onSelect : null;
    this.chartAxis = 'speed'; // 'speed' | 'yaw'
    this.showDrsCurve = true;
    this.lastRenderKey = '';
    this._curveCache = null;
    this._lastState = { groundSpeed: 180, windAngle: 0 };
    this._dragging = false;
    this._lastEmitted = null;
    this._bindChartInteractions();
  }

  _syncAria(axis, value) {
    const svg = this.chartEl?.querySelector?.('svg.polar-svg');
    if (!svg) return;
    const isYaw = axis === 'yaw';
    svg.setAttribute('aria-valuenow', String(value));
    svg.setAttribute('aria-valuetext', isYaw ? `${value > 0 ? '+' : ''}${value}°` : `${value} km/h`);
  }

  _commitSelection(axis, value) {
    if (axis === 'yaw') this._lastState.windAngle = value;
    else this._lastState.groundSpeed = value;
    this._syncAria(axis, value);
    this.onSelect?.(axis, value);
  }

  _bindChartInteractions() {
    const chartEl = this.chartEl;
    if (!chartEl || typeof chartEl.addEventListener !== 'function') return;

    const valueFromClientX = clientX => {
      const svg = chartEl.querySelector?.('svg.polar-svg');
      const rect = svg?.getBoundingClientRect?.();
      if (!rect || rect.width <= 0) return null;
      const svgX = ((clientX - rect.left) / rect.width) * CHART_W;
      const ratio = Math.max(0, Math.min(1, (svgX - PAD_L) / PLOT_W));
      return snapAxisValue(this.chartAxis, this.chartAxis === 'yaw' ? ratio * 180 - 90 : ratio * 350);
    };

    const emit = nextValue => {
      if (nextValue == null || !this.onSelect) return;
      const emitKey = `${this.chartAxis}:${nextValue}`;
      if (emitKey === this._lastEmitted) return;
      this._lastEmitted = emitKey;
      this._commitSelection(this.chartAxis, nextValue);
    };

    chartEl.addEventListener('pointerdown', event => {
      if (!this.onSelect) return;
      if (event.button != null && event.button !== 0) return;
      const svg = event.target?.closest?.('svg.polar-svg') ?? (event.target?.matches?.('svg.polar-svg') ? event.target : null);
      if (!svg) return;
      event.preventDefault?.();
      event.stopPropagation?.();
      svg.focus?.();
      this._dragging = true;
      this._lastEmitted = null;
      chartEl.setPointerCapture?.(event.pointerId);
      emit(valueFromClientX(event.clientX));
    });

    chartEl.addEventListener('pointermove', event => {
      if (!this._dragging) return;
      event.stopPropagation?.();
      emit(valueFromClientX(event.clientX));
    });

    const endDrag = event => {
      if (!this._dragging) return;
      this._dragging = false;
      this._lastEmitted = null;
      if (event?.pointerId != null && chartEl.hasPointerCapture?.(event.pointerId)) {
        try { chartEl.releasePointerCapture(event.pointerId); } catch {}
      }
    };
    chartEl.addEventListener('pointerup', endDrag);
    chartEl.addEventListener('pointercancel', endDrag);

    chartEl.addEventListener('keydown', event => {
      if (!this.onSelect) return;
      const isYaw = this.chartAxis === 'yaw';
      const current = isYaw ? (this._lastState.windAngle ?? 0) : (this._lastState.groundSpeed ?? 0);
      const step = event.shiftKey ? (isYaw ? 15 : 20) : 5;
      let next = null;
      if (event.key === 'ArrowRight' || event.key === 'ArrowUp') next = current + step;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') next = current - step;
      else if (event.key === 'PageUp') next = current + (isYaw ? 15 : 25);
      else if (event.key === 'PageDown') next = current - (isYaw ? 15 : 25);
      else if (event.key === 'Home') next = isYaw ? -90 : 0;
      else if (event.key === 'End') next = isYaw ? 90 : 350;
      if (next == null) return;
      event.preventDefault?.();
      event.stopPropagation?.();
      const snapped = snapAxisValue(this.chartAxis, next);
      if (snapped !== current) this._commitSelection(this.chartAxis, snapped);
    });
  }

  setAxis(axis) {
    this.chartAxis = axis === 'yaw' ? 'yaw' : 'speed';
    this.lastRenderKey = '';
    this._curveCache = null;
    this._lastEmitted = null;
  }

  setShowDrs(show) {
    this.showDrsCurve = Boolean(show);
    this.lastRenderKey = '';
    this._curveCache = null;
  }

  invalidate() {
    this.lastRenderKey = '';
    this._curveCache = null;
  }

  evalAt(catalog, car, baseState, overrides = {}) {
    if (!catalog) return null;
    const merged = {
      ...baseState,
      model: car,
      ...overrides,
    };
    if ('drs' in overrides && !('drsCurrent' in overrides)) merged.drsCurrent = overrides.drs;
    const cond = captureCondition(merged);
    return computeCalibratedForces(catalog, cond);
  }

  _curveKeyFor(c16, c19, state) {
    const drsPct = Math.round((state.drsCurrent ?? state.drs ?? 0) * 100);
    if (this.chartAxis === 'yaw') {
      return `yaw|${c16.car}|${c19.car}|${state.groundSpeed ?? 0}|${state.steer ?? 0}|${drsPct}`;
    }
    return `speed|${c16.car}|${c19.car}|${state.windAngle ?? 0}|${state.steer ?? 0}|${drsPct}|${this.showDrsCurve ? 1 : 0}`;
  }

  _patchChartCursor(meta, state, cur16, cur19) {
    const svg = this.chartEl?.querySelector?.('svg.polar-svg');
    if (!svg) return false;
    const isYaw = meta.axis === 'yaw';
    const curVal = isYaw ? (state.windAngle ?? 0) : (state.groundSpeed ?? 0);
    const curX = isYaw
      ? PAD_L + ((curVal + 90) / 180) * PLOT_W
      : PAD_L + (curVal / 350) * PLOT_W;
    const sy = y => PAD_T + PLOT_H - ((y - meta.minY) / meta.span) * PLOT_H;
    const y16 = sy(cur16?.downforceN ?? 0).toFixed(1);
    const y19 = sy(cur19?.downforceN ?? 0).toFixed(1);
    const xStr = curX.toFixed(1);

    const line = svg.querySelector?.('[data-cursor-line]');
    if (!line) return false;
    line.setAttribute('x1', xStr);
    line.setAttribute('x2', xStr);
    for (const [sel, y] of [
      ['[data-cursor-halo="16"]', y16],
      ['[data-cursor-dot="16"]', y16],
      ['[data-cursor-halo="19"]', y19],
      ['[data-cursor-dot="19"]', y19],
    ]) {
      const node = svg.querySelector?.(sel);
      if (node) {
        node.setAttribute('cx', xStr);
        node.setAttribute('cy', y);
      }
    }
    svg.setAttribute('aria-valuenow', String(curVal));
    svg.setAttribute('aria-valuetext', isYaw ? `${curVal > 0 ? '+' : ''}${curVal}°` : `${curVal} km/h`);
    const s16 = this.chartEl.querySelector?.('[data-legend-src="16"]');
    const s19 = this.chartEl.querySelector?.('[data-legend-src="19"]');
    if (s16) {
      s16.textContent = fmtSource(cur16?.source);
      if (s16.dataset) s16.dataset.source = cur16?.source || '';
    }
    if (s19) {
      s19.textContent = fmtSource(cur19?.source);
      if (s19.dataset) s19.dataset.source = cur19?.source || '';
    }
    return true;
  }

  render(flowCatalog, state) {
    const c16 = flowCatalog.getCatalog('rb16b');
    const c19 = flowCatalog.getCatalog('rb19');
    if (!c16 || !c19) {
      if (this.tableEl) this.tableEl.innerHTML = '<p class="compare-loading">正在加载双车 CFD 清单…</p>';
      if (this.summaryEl) this.summaryEl.textContent = '正在加载同工况双车对照…';
      return;
    }
    this._lastState = {
      groundSpeed: state.groundSpeed ?? 0,
      windAngle: state.windAngle ?? 0,
    };
    const key = [
      state.groundSpeed, state.windAngle, state.steer,
      Math.round((state.drsCurrent ?? state.drs) * 100),
      this.chartAxis, this.showDrsCurve ? 1 : 0, state.model,
    ].join('|');
    if (key === this.lastRenderKey) return;
    this.lastRenderKey = key;

    const f16 = this.evalAt(c16, 'rb16b', state);
    const f19 = this.evalAt(c19, 'rb19', state);

    if (this.summaryEl && f16 && f19) {
      const peerIs19 = state.model !== 'rb19';
      const cur = peerIs19 ? f16 : f19;
      const peer = peerIs19 ? f19 : f16;
      const peerName = peerIs19 ? 'RB19' : 'RB16B';
      if (cur.downforceN == null || Math.abs(cur.downforceN) < 1) {
        this.summaryEl.textContent = `静止工况 · 切至「双车对比」可查看速度/侧风极曲线`;
      } else {
        this.summaryEl.textContent = `同工况对比 ${peerName}：下压力 ${fmtPct(cur.downforceN, peer.downforceN)} · L/D ${fmtPct(cur.liftToDrag, peer.liftToDrag)}`;
      }
    }

    if (this.tableEl && f16 && f19) {
      const ld16 = f16.liftToDrag != null ? f16.liftToDrag.toFixed(2) : '—';
      const ld19 = f19.liftToDrag != null ? f19.liftToDrag.toFixed(2) : '—';
      const is19 = state.model === 'rb19';
      this.tableEl.innerHTML = `
        <div class="compare-grid">
          <span class="cg-head">指标</span>
          <span class="cg-head cg-16 ${!is19 ? 'is-cur' : ''}">RB16B<small>${!is19 ? '当前 · 2021' : '2021'}</small></span>
          <span class="cg-head cg-19 ${is19 ? 'is-cur' : ''}">RB19<small>${is19 ? '当前 · 2023' : '2023'}</small></span>
          <span class="cg-head cg-head-right">增幅<small>较 RB16B</small></span>

          <span>力值来源</span>
          <span class="cg-source" data-source="${f16.source}">${fmtSource(f16.source)}</span>
          <span class="cg-source" data-source="${f19.source}">${fmtSource(f19.source)}</span>
          <span class="cg-source cg-source-note">—</span>

          <span>下压力 Fz</span>
          <strong>${fmtN(f16.downforceN)}</strong>
          <strong>${fmtN(f19.downforceN)}</strong>
          <em class="cg-delta">${fmtPct(f16.downforceN, f19.downforceN)}</em>

          <span>空气阻力</span>
          <strong>${fmtN(f16.dragN)}</strong>
          <strong>${fmtN(f19.dragN)}</strong>
          <em class="cg-delta">${fmtPct(f16.dragN, f19.dragN)}</em>

          <span>升阻比 L/D</span>
          <strong>${ld16}</strong>
          <strong>${ld19}</strong>
          <em class="cg-delta">${fmtPct(f16.liftToDrag, f19.liftToDrag)}</em>

          <span>侧向力 Fy</span>
          <strong>${fmtSignedN(f16.sideN)}</strong>
          <strong>${fmtSignedN(f19.sideN)}</strong>
          <em class="cg-delta" title="${Math.abs(f16.sideN ?? 0) < 25 ? '正迎风基准近零（< 25 N），调偏航角后显示侧力增幅' : ''}">${fmtPct(Math.abs(f16.sideN ?? 0), Math.abs(f19.sideN ?? 0), 25)}</em>

          <span class="cg-raw">原始 Fz</span>
          <span class="cg-raw">${fmtN(f16.rawDownforceN)}</span>
          <span class="cg-raw">${fmtN(f19.rawDownforceN)}</span>
          <span class="cg-raw" style="text-align:right">${fmtPct(f16.rawDownforceN, f19.rawDownforceN)}</span>

          <span class="cg-raw">原始阻力</span>
          <span class="cg-raw">${fmtN(f16.rawDragN)}</span>
          <span class="cg-raw">${fmtN(f19.rawDragN)}</span>
          <span class="cg-raw" style="text-align:right">${fmtPct(f16.rawDragN, f19.rawDragN)}</span>
        </div>`;
    }

    if (this.chartEl) {
      const curveKey = this._curveKeyFor(c16, c19, state);
      if (this._curveCache?.curveKey === curveKey && this._patchChartCursor(this._curveCache.meta, state, f16, f19)) {
        return;
      }
      this.chartEl.innerHTML = this.chartAxis === 'yaw'
        ? this.buildYawSvg(c16, c19, state)
        : this.buildSpeedSvg(c16, c19, state);
    }
  }

  buildSpeedSvg(c16, c19, state) {
    const drsVal = state.drsCurrent ?? state.drs ?? 0;
    const drsOpen = drsVal >= 0.5;
    const altDrs = drsOpen ? 0 : 1;
    const pts16 = SPEED_SAMPLES.map(v => ({ x: v, f: this.evalAt(c16, 'rb16b', state, { groundSpeed: v, drs: drsVal, drsCurrent: drsVal }) }));
    const pts19 = SPEED_SAMPLES.map(v => ({ x: v, f: this.evalAt(c19, 'rb19', state, { groundSpeed: v, drs: drsVal, drsCurrent: drsVal }) }));
    const pts19Alt = this.showDrsCurve
      ? SPEED_SAMPLES.map(v => ({ x: v, f: this.evalAt(c19, 'rb19', state, { groundSpeed: v, drs: altDrs, drsCurrent: altDrs }) }))
      : [];

    const cur16 = this.evalAt(c16, 'rb16b', state);
    const cur19 = this.evalAt(c19, 'rb19', state);
    const allY = [
      ...pts16.flatMap(p => [p.f?.downforceN ?? 0, p.f?.dragN ?? 0]),
      ...pts19.flatMap(p => [p.f?.downforceN ?? 0, p.f?.dragN ?? 0]),
      ...pts19Alt.map(p => p.f?.downforceN ?? 0),
      cur16?.downforceN ?? 0, cur16?.dragN ?? 0,
      cur19?.downforceN ?? 0, cur19?.dragN ?? 0,
    ].filter(Number.isFinite);
    const rawMin = Math.min(0, ...allY);
    const minY = rawMin < 0 ? rawMin * 1.1 : 0;
    const maxY = Math.max(1000, ...allY) * 1.08;
    const span = Math.max(1, maxY - minY);
    const sx = v => PAD_L + (v / 350) * PLOT_W;
    const sy = y => PAD_T + PLOT_H - ((y - minY) / span) * PLOT_H;
    const pathOf = (arr, prop) => arr.map((p, i) => `${i ? 'L' : 'M'}${sx(p.x).toFixed(1)},${sy(p.f?.[prop] ?? 0).toFixed(1)}`).join('');

    this._curveCache = {
      curveKey: this._curveKeyFor(c16, c19, state),
      meta: { axis: 'speed', minY, maxY, span },
    };

    const curSpeed = state.groundSpeed ?? 0;
    const curX = sx(curSpeed);
    const ticks = minY < 0
      ? [
          { y: sy(maxY), label: fmtTickK(maxY) },
          { y: sy(0), label: '0', isZero: true },
          { y: sy(minY), label: fmtTickK(minY) },
        ]
      : [0, 0.5, 1].map(k => ({
          y: PAD_T + PLOT_H * (1 - k),
          label: fmtTickK(maxY * k),
          isZero: k === 0,
        }));
    const drsStateLabel = drsOpen ? 'DRS 开' : 'DRS 关';
    const altDrsLabel = drsOpen ? 'RB19 DRS 关' : 'RB19 DRS 开';
    const interactive = this.onSelect ? ` tabindex="0" role="slider" aria-valuemin="0" aria-valuemax="350" aria-valuenow="${curSpeed}" aria-valuetext="${curSpeed} km/h"` : ' role="img"';

    return `<svg class="polar-svg${this.onSelect ? ' is-interactive' : ''}" viewBox="0 0 ${CHART_W} ${CHART_H}"${interactive} aria-label="RB16B 与 RB19 速度下压力及阻力对比曲线（${drsStateLabel}）">
      ${ticks.map(t => `<line x1="${PAD_L}" y1="${t.y.toFixed(1)}" x2="${CHART_W - PAD_R}" y2="${t.y.toFixed(1)}" class="p-grid${t.isZero ? ' p-zero' : ''}"/>
        <text x="${PAD_L - 4}" y="${(t.y + 3).toFixed(1)}" class="p-axis" text-anchor="end">${t.label}</text>`).join('')}
      <line data-cursor-line x1="${curX.toFixed(1)}" y1="${PAD_T}" x2="${curX.toFixed(1)}" y2="${PAD_T + PLOT_H}" class="p-cursor-line"/>
      <path d="${pathOf(pts16, 'dragN')}" class="p-line p-16 p-drag"/>
      <path d="${pathOf(pts19, 'dragN')}" class="p-line p-19 p-drag"/>
      ${pts19Alt.length ? `<path d="${pathOf(pts19Alt, 'downforceN')}" class="p-line p-19 p-drs"/>` : ''}
      <path d="${pathOf(pts16, 'downforceN')}" class="p-line p-16"/>
      <path d="${pathOf(pts19, 'downforceN')}" class="p-line p-19"/>
      <circle data-cursor-halo="16" cx="${curX.toFixed(1)}" cy="${sy(cur16?.downforceN ?? 0).toFixed(1)}" r="7" class="p-dot-halo p-16"/>
      <circle data-cursor-halo="19" cx="${curX.toFixed(1)}" cy="${sy(cur19?.downforceN ?? 0).toFixed(1)}" r="7" class="p-dot-halo p-19"/>
      <circle data-cursor-dot="16" cx="${curX.toFixed(1)}" cy="${sy(cur16?.downforceN ?? 0).toFixed(1)}" r="4" class="p-dot p-16"/>
      <circle data-cursor-dot="19" cx="${curX.toFixed(1)}" cy="${sy(cur19?.downforceN ?? 0).toFixed(1)}" r="4" class="p-dot p-19"/>
      <text x="${PAD_L}" y="${CHART_H - 5}" class="p-axis">0</text>
      <text x="${sx(180).toFixed(1)}" y="${CHART_H - 5}" class="p-axis" text-anchor="middle">180 km/h · ${drsStateLabel}</text>
      <text x="${CHART_W - PAD_R}" y="${CHART_H - 5}" class="p-axis" text-anchor="end">350</text>
    </svg>
    <div class="polar-legend">
      <span><i class="lg-16"></i>RB16B Fz/D <em class="lg-src" data-legend-src="16" data-source="${cur16?.source || ''}">${fmtSource(cur16?.source)}</em></span>
      <span><i class="lg-19"></i>RB19 Fz/D <em class="lg-src" data-legend-src="19" data-source="${cur19?.source || ''}">${fmtSource(cur19?.source)}</em></span>
      ${pts19Alt.length ? `<span><i class="lg-drs"></i>${altDrsLabel}</span>` : ''}
    </div>`;
  }

  buildYawSvg(c16, c19, state) {
    const speed = Math.max(0, state.groundSpeed ?? 0);
    const pts16 = YAW_SAMPLES.map(a => ({ x: a, f: this.evalAt(c16, 'rb16b', state, { groundSpeed: speed, windAngle: a }) }));
    const pts19 = YAW_SAMPLES.map(a => ({ x: a, f: this.evalAt(c19, 'rb19', state, { groundSpeed: speed, windAngle: a }) }));
    const curYaw = state.windAngle ?? 0;
    const cur16 = this.evalAt(c16, 'rb16b', state, { groundSpeed: speed });
    const cur19 = this.evalAt(c19, 'rb19', state, { groundSpeed: speed });
    const vals = [
      ...pts16.map(p => p.f?.downforceN ?? 0),
      ...pts19.map(p => p.f?.downforceN ?? 0),
      cur16?.downforceN ?? 0,
      cur19?.downforceN ?? 0,
    ].filter(Number.isFinite);
    const rawMin = Math.min(0, ...vals);
    const minY = rawMin < 0 ? rawMin * 1.1 : 0;
    const maxY = Math.max(1000, ...vals) * 1.1;
    const span = Math.max(1, maxY - minY);
    const sx = a => PAD_L + ((a + 90) / 180) * PLOT_W;
    const sy = y => PAD_T + PLOT_H - ((y - minY) / span) * PLOT_H;
    const pathOf = arr => arr.map((p, i) => `${i ? 'L' : 'M'}${sx(p.x).toFixed(1)},${sy(p.f?.downforceN ?? 0).toFixed(1)}`).join('');

    this._curveCache = {
      curveKey: this._curveKeyFor(c16, c19, state),
      meta: { axis: 'yaw', minY, maxY, span, speed },
    };

    const curX = sx(curYaw);
    const interactive = this.onSelect ? ` tabindex="0" role="slider" aria-valuemin="-90" aria-valuemax="90" aria-valuenow="${curYaw}" aria-valuetext="${curYaw > 0 ? '+' : ''}${curYaw}°"` : ' role="img"';

    return `<svg class="polar-svg${this.onSelect ? ' is-interactive' : ''}" viewBox="0 0 ${CHART_W} ${CHART_H}"${interactive} aria-label="RB16B 与 RB19 偏航角下压力对比曲线（${speed} km/h）">
      <line x1="${PAD_L}" y1="${sy(0).toFixed(1)}" x2="${CHART_W - PAD_R}" y2="${sy(0).toFixed(1)}" class="p-grid p-zero"/>
      <line x1="${sx(0).toFixed(1)}" y1="${PAD_T}" x2="${sx(0).toFixed(1)}" y2="${PAD_T + PLOT_H}" class="p-grid"/>
      <line data-cursor-line x1="${curX.toFixed(1)}" y1="${PAD_T}" x2="${curX.toFixed(1)}" y2="${PAD_T + PLOT_H}" class="p-cursor-line"/>
      <text x="${PAD_L - 4}" y="${(PAD_T + 4).toFixed(1)}" class="p-axis" text-anchor="end">${fmtTickK(maxY)}</text>
      <text x="${PAD_L - 4}" y="${(sy(0) + 3).toFixed(1)}" class="p-axis" text-anchor="end">0</text>
      ${minY < 0 ? `<text x="${PAD_L - 4}" y="${(PAD_T + PLOT_H + 3).toFixed(1)}" class="p-axis" text-anchor="end">${fmtTickK(minY)}</text>` : ''}
      <path d="${pathOf(pts16)}" class="p-line p-16"/>
      <path d="${pathOf(pts19)}" class="p-line p-19"/>
      <circle data-cursor-halo="16" cx="${curX.toFixed(1)}" cy="${sy(cur16?.downforceN ?? 0).toFixed(1)}" r="7" class="p-dot-halo p-16"/>
      <circle data-cursor-halo="19" cx="${curX.toFixed(1)}" cy="${sy(cur19?.downforceN ?? 0).toFixed(1)}" r="7" class="p-dot-halo p-19"/>
      <circle data-cursor-dot="16" cx="${curX.toFixed(1)}" cy="${sy(cur16?.downforceN ?? 0).toFixed(1)}" r="4" class="p-dot p-16"/>
      <circle data-cursor-dot="19" cx="${curX.toFixed(1)}" cy="${sy(cur19?.downforceN ?? 0).toFixed(1)}" r="4" class="p-dot p-19"/>
      <text x="${PAD_L}" y="${CHART_H - 5}" class="p-axis">-90°</text>
      <text x="${sx(0).toFixed(1)}" y="${CHART_H - 5}" class="p-axis" text-anchor="middle">0° (${speed} km/h)</text>
      <text x="${CHART_W - PAD_R}" y="${CHART_H - 5}" class="p-axis" text-anchor="end">+90°</text>
    </svg>
    <div class="polar-legend">
      <span><i class="lg-16"></i>RB16B 侧风 Fz <em class="lg-src" data-legend-src="16" data-source="${cur16?.source || ''}">${fmtSource(cur16?.source)}</em></span>
      <span><i class="lg-19"></i>RB19 侧风 Fz <em class="lg-src" data-legend-src="19" data-source="${cur19?.source || ''}">${fmtSource(cur19?.source)}</em></span>
    </div>`;
  }
}

/**
 * Real-Time WebGL Scissor-Split Curtain Controller.
 * Both halves share the exact live camera (OrbitControls + WASD + presets + rig + CFD);
 * dragging the 28px handle strip moves the live scissor split ratio smoothly from 5% to 95%.
 */
export class CurtainCompare {
  constructor({ overlayEl, handleEl, leftLabelEl, rightLabelEl, statusEl, onSwap, onExit }) {
    this.overlay = overlayEl;
    this.handle = handleEl;
    this.leftLabel = leftLabelEl;
    this.rightLabel = rightLabelEl;
    this.statusEl = statusEl;
    this.onSwap = onSwap;
    this.onExit = onExit;
    this.active = false;
    this.ratio = 0.5;
    this.dragging = false;
    this.leftCar = 'rb19';
    this.rightCar = 'rb16b';

    const updateFromClientX = clientX => {
      if (!this.active || !this.overlay) return;
      const rect = this.overlay.getBoundingClientRect();
      this.setRatio(Math.max(0.05, Math.min(0.95, (clientX - rect.left) / Math.max(1, rect.width))));
    };
    this.handle?.addEventListener('pointerdown', e => {
      e.preventDefault();
      e.stopPropagation();
      this.dragging = true;
      this.handle.setPointerCapture?.(e.pointerId);
    });
    this.handle?.addEventListener('dblclick', e => {
      e.preventDefault();
      e.stopPropagation();
      this.setRatio(0.5);
    });
    window.addEventListener('pointermove', e => {
      if (this.dragging) {
        e.stopPropagation();
        updateFromClientX(e.clientX);
      }
    });
    window.addEventListener('pointerup', () => { this.dragging = false; });
    window.addEventListener('pointercancel', () => { this.dragging = false; });
  }

  setRatio(ratio) {
    this.ratio = Math.max(0.05, Math.min(0.95, ratio));
    const pct = `${(this.ratio * 100).toFixed(2)}%`;
    this.overlay?.style.setProperty('--wipe', pct);
  }

  nudge(delta) {
    if (!this.active) return;
    this.setRatio(this.ratio + delta);
  }

  setCars(leftCar, rightCar, mainCar = rightCar) {
    this.leftCar = leftCar;
    this.rightCar = rightCar;
    const fmt = id => (id === 'rb19' ? 'RB19 · 2023' : 'RB16B · 2021');
    if (this.leftLabel) {
      this.leftLabel.textContent = `左 · ${fmt(leftCar)}${leftCar === mainCar ? '（主车）' : ''}`;
      this.leftLabel.dataset.car = leftCar;
    }
    if (this.rightLabel) {
      this.rightLabel.textContent = `右 · ${fmt(rightCar)}${rightCar === mainCar ? '（主车）' : ''}`;
      this.rightLabel.dataset.car = rightCar;
    }
  }

  setLoading(text) {
    if (!this.statusEl) return;
    this.statusEl.textContent = text || '';
    this.statusEl.hidden = !text;
  }

  activate({ leftCar, rightCar }) {
    this.active = true;
    this.setCars(leftCar, rightCar);
    this.setRatio(0.5);
    if (this.overlay) this.overlay.hidden = false;
  }

  deactivate() {
    if (!this.active) return;
    this.active = false;
    this.dragging = false;
    this.setLoading('');
    if (this.overlay) this.overlay.hidden = true;
    this.onExit?.();
  }
}

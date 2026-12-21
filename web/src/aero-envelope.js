import { captureCondition } from './flow-condition.js';
import { computeCalibratedForces } from './aero-forces-calc.js';

const SPEED_MIN = 0;
const SPEED_MAX = 350;
const SPEED_STEP = 10;
const YAW_MIN = -90;
const YAW_MAX = 90;
const YAW_STEP = 10;
const WIDTH = 340;
const HEIGHT = 188;
const PAD = { left: 34, right: 10, top: 12, bottom: 28 };

const SOURCE_TEXT = {
  exact: 'CFD',
  interpolated: '插值',
  approximated: '近似',
  loading: '加载中',
  unavailable: '暂无',
  still: '静止',
};

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const snap = (value, step, min, max) => clamp(Math.round(value / step) * step, min, max);

function forceValue(result, metric) {
  if (!result) return null;
  if (metric === 'drag') return result.dragN;
  if (metric === 'ld') return result.liftToDrag;
  return result.downforceN;
}

function metricLabel(metric) {
  if (metric === 'drag') return '空气阻力';
  if (metric === 'ld') return '升阻比';
  return '下压力';
}

function metricUnit(metric) {
  return metric === 'ld' ? '' : ' N';
}

function formatValue(value, metric) {
  if (!Number.isFinite(value)) return '—';
  return `${metric === 'ld' ? value.toFixed(2) : Math.round(value)}${metricUnit(metric)}`;
}

function sourceStyle(source) {
  if (source === 'exact') return '#e8edf1';
  if (source === 'interpolated') return '#9aa9b6';
  if (source === 'approximated') return '#667b8d';
  return '#33414d';
}

export class AeroEnvelope {
  constructor({ container, canvas, detail, metricSelect, onSelect, getCatalog }) {
    this.container = container;
    this.canvas = canvas;
    this.detail = detail;
    this.metricSelect = metricSelect;
    this.onSelect = onSelect;
    this.getCatalog = getCatalog;
    this.metric = metricSelect?.value || 'downforce';
    this.ctx = canvas?.getContext('2d') || null;
    this.samples = [];
    this.lastKey = '';
    this.selected = { speed: 180, yaw: 0 };
    this.hovered = null;
    this.enabled = false;
    this._bind();
  }

  _bind() {
    this.metricSelect?.addEventListener('change', () => {
      this.metric = this.metricSelect.value || 'downforce';
      this.lastKey = '';
      this.render();
    });
    this.canvas?.addEventListener('pointermove', event => {
      const cell = this._cellFromEvent(event);
      this.hovered = cell;
      this._draw();
      this._updateDetail(cell);
    });
    this.canvas?.addEventListener('pointerleave', () => {
      this.hovered = null;
      this._draw();
      this._updateDetail(null);
    });
    this.canvas?.addEventListener('click', event => {
      const cell = this._cellFromEvent(event);
      if (!cell) return;
      this.selected = { speed: cell.speed, yaw: cell.yaw };
      this._draw();
      this._updateDetail(cell);
      this.onSelect?.(cell.speed, cell.yaw);
    });
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    if (this.container) this.container.hidden = !this.enabled;
    if (this.enabled) this.render();
  }

  sync(catalog, state) {
    if (!this.enabled) return;
    this.state = state;
    this.catalog = catalog?.catalog || catalog || this.getCatalog?.();
    this.selected = {
      speed: snap(state?.groundSpeed ?? 180, 5, SPEED_MIN, SPEED_MAX),
      yaw: snap(state?.windAngle ?? 0, 5, YAW_MIN, YAW_MAX),
    };
    this.render();
  }

  render(catalog = this.catalog, state = this.state) {
    if (!this.enabled || !this.ctx || !catalog || !state) return;
    this.catalog = catalog?.catalog || catalog;
    this.state = state;
    const key = [
      this.catalog.car,
      state.steer,
      Math.round((state.drsCurrent ?? state.drs ?? 0) * 100),
      this.metric,
    ].join('|');
    if (key !== this.lastKey) {
      this.lastKey = key;
      this.samples = [];
      for (let yaw = YAW_MIN; yaw <= YAW_MAX; yaw += YAW_STEP) {
        for (let speed = SPEED_MIN; speed <= SPEED_MAX; speed += SPEED_STEP) {
          const sampleState = {
            ...state,
            groundSpeed: speed,
            windAngle: yaw,
            speed,
            drsCurrent: state.drsCurrent ?? state.drs,
          };
          const condition = captureCondition(sampleState);
          const result = computeCalibratedForces(this.catalog, condition);
          this.samples.push({ speed, yaw, result, value: forceValue(result, this.metric) });
        }
      }
    }
    this._draw();
    this._updateDetail(this.hovered);
  }

  _plotRect() {
    return {
      x: PAD.left,
      y: PAD.top,
      width: WIDTH - PAD.left - PAD.right,
      height: HEIGHT - PAD.top - PAD.bottom,
    };
  }

  _cellFromEvent(event) {
    if (!this.canvas) return null;
    const rect = this.canvas.getBoundingClientRect();
    const x = (event.clientX - rect.left) * (WIDTH / rect.width);
    const y = (event.clientY - rect.top) * (HEIGHT / rect.height);
    const plot = this._plotRect();
    if (x < plot.x || x > plot.x + plot.width || y < plot.y || y > plot.y + plot.height) return null;
    const speed = snap(((x - plot.x) / plot.width) * SPEED_MAX, SPEED_STEP, SPEED_MIN, SPEED_MAX);
    const yaw = snap(YAW_MAX - ((y - plot.y) / plot.height) * (YAW_MAX - YAW_MIN), YAW_STEP, YAW_MIN, YAW_MAX);
    return this.samples.find(item => item.speed === speed && item.yaw === yaw) || null;
  }

  _range() {
    const values = this.samples.map(item => item.value).filter(Number.isFinite);
    if (!values.length) return { min: 0, max: 1 };
    let min = Math.min(...values);
    let max = Math.max(...values);
    if (this.metric === 'ld') {
      min = Math.max(0, min);
      max = Math.max(min + .01, max);
    } else {
      min = Math.max(0, min);
      max = Math.max(min + 1, max);
    }
    return { min, max };
  }

  _draw() {
    const ctx = this.ctx;
    if (!ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (this.canvas.width !== WIDTH * dpr || this.canvas.height !== HEIGHT * dpr) {
      this.canvas.width = WIDTH * dpr;
      this.canvas.height = HEIGHT * dpr;
      this.canvas.style.aspectRatio = `${WIDTH}/${HEIGHT}`;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    ctx.fillStyle = '#0d1319';
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    const plot = this._plotRect();
    const range = this._range();
    const cellW = plot.width / ((SPEED_MAX - SPEED_MIN) / SPEED_STEP + 1);
    const cellH = plot.height / ((YAW_MAX - YAW_MIN) / YAW_STEP + 1);
    for (const item of this.samples) {
      const col = (item.speed - SPEED_MIN) / SPEED_STEP;
      const row = (YAW_MAX - item.yaw) / YAW_STEP;
      const x = plot.x + col * cellW;
      const y = plot.y + row * cellH;
      const t = Number.isFinite(item.value) ? clamp((item.value - range.min) / (range.max - range.min), 0, 1) : 0;
      const shade = Math.round(28 + t * 92);
      ctx.fillStyle = Number.isFinite(item.value) ? `rgb(${shade + 12},${shade + 18},${shade + 22})` : '#111a22';
      ctx.fillRect(x + .5, y + .5, Math.max(1, cellW - 1), Math.max(1, cellH - 1));
      ctx.strokeStyle = sourceStyle(item.result?.source);
      ctx.lineWidth = item.result?.source === 'exact' ? 1.25 : .6;
      ctx.strokeRect(x + .8, y + .8, Math.max(0, cellW - 1.6), Math.max(0, cellH - 1.6));
    }
    const selected = this.samples.find(item => item.speed === this.selected.speed && item.yaw === this.selected.yaw);
    const drawCursor = (item, color, width) => {
      if (!item) return;
      const col = (item.speed - SPEED_MIN) / SPEED_STEP;
      const row = (YAW_MAX - item.yaw) / YAW_STEP;
      const x = plot.x + col * cellW + cellW / 2;
      const y = plot.y + row * cellH + cellH / 2;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.strokeRect(x - cellW * .55, y - cellH * .7, cellW * 1.1, cellH * 1.4);
    };
    drawCursor(selected, '#e02b28', 2);
    drawCursor(this.hovered, '#dbe6ee', 1);
    ctx.strokeStyle = 'rgba(220,230,238,.24)';
    ctx.lineWidth = 1;
    ctx.strokeRect(plot.x, plot.y, plot.width, plot.height);
    ctx.fillStyle = '#80909d';
    ctx.font = '10px AERO Sans, sans-serif';
    ctx.fillText('0', plot.x, HEIGHT - 10);
    ctx.fillText('350 km/h', plot.x + plot.width - 42, HEIGHT - 10);
    ctx.fillText('+90°', 4, plot.y + 8);
    ctx.fillText('0°', 10, plot.y + plot.height / 2 + 3);
    ctx.fillText('-90°', 4, plot.y + plot.height - 1);
  }

  _updateDetail(item) {
    if (!this.detail) return;
    const current = item || this.samples.find(sample => sample.speed === this.selected.speed && sample.yaw === this.selected.yaw);
    if (!current) {
      this.detail.textContent = `${metricLabel(this.metric)} · 等待 CFD 清单`;
      return;
    }
    const result = current.result || {};
    this.detail.textContent = `${current.speed} km/h · ${current.yaw > 0 ? '+' : ''}${current.yaw}° · ${metricLabel(this.metric)} ${formatValue(current.value, this.metric)} · ${SOURCE_TEXT[result.source] || '—'}`;
  }
}

export function createAeroEnvelope(options) {
  return new AeroEnvelope(options);
}

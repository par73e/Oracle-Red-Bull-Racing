import { FlowProbe } from './flow-probe.js';

const MAX_HISTORY = 24;
const SPARK_W = 180;
const SPARK_H = 42;
const SPARK_PAD = 5;

function getElement(provided, elementId) {
  if (provided !== undefined) return provided;
  return typeof document !== 'undefined' ? document.getElementById(elementId) : null;
}

function fmtSigned(value, digits = 1) {
  if (!Number.isFinite(value)) return '—';
  const rounded = Number(value.toFixed(digits));
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(digits)}`;
}

function buildSparklineSvg(history) {
  if (!history.length) return '';
  const values = history.map(entry => entry.deltaKmh);
  const absMax = Math.max(5, ...values.map(val => Math.abs(val))) * 1.15;
  const minVal = -absMax;
  const maxVal = absMax;
  const span = Math.max(1, maxVal - minVal);
  const innerW = SPARK_W - SPARK_PAD * 2;
  const innerH = SPARK_H - SPARK_PAD * 2;
  const mapX = idx => SPARK_PAD + (history.length === 1 ? innerW * 0.5 : (idx / (history.length - 1)) * innerW);
  const mapY = val => SPARK_PAD + innerH - ((val - minVal) / span) * innerH;
  const zeroY = mapY(0).toFixed(1);
  const pathData = values.map((val, idx) => `${idx ? 'L' : 'M'}${mapX(idx).toFixed(1)},${mapY(val).toFixed(1)}`).join('');
  const lastX = mapX(values.length - 1).toFixed(1);
  const lastY = mapY(values[values.length - 1]).toFixed(1);
  return `<svg class="probe-spark-svg" viewBox="0 0 ${SPARK_W} ${SPARK_H}" role="img" aria-label="B 减 A 风速差值历史曲线">
    <line x1="${SPARK_PAD}" y1="${zeroY}" x2="${SPARK_W - SPARK_PAD}" y2="${zeroY}" class="probe-spark-zero"/>
    ${history.length > 1 ? `<path d="${pathData}" class="probe-spark-line"/>` : ''}
    <circle cx="${lastX}" cy="${lastY}" r="2.6" class="probe-spark-dot"/>
  </svg>`;
}

export function createProbeController({
  parent,
  viewport,
  camera,
  domElement,
  resolveTarget,
  onChange = null,
  collapsePanel = null,
  primaryOverlay,
  secondaryOverlay,
  slotButton,
  comparisonEl,
  isStill = null,
} = {}) {
  const overlayA = getElement(primaryOverlay, 'probe-readout');
  const overlayB = getElement(secondaryOverlay, 'probe-readout-b');
  const slotBtn = getElement(slotButton, 'probe-slot-b');
  const compEl = getElement(comparisonEl, 'probe-comparison');

  const primary = new FlowProbe(parent, overlayA, { slot: 'A', ringColor: 0x38e8ff, arrowColor: 0xff5a57 });
  const secondary = new FlowProbe(parent, overlayB, { slot: 'B', ringColor: 0xffb84d, arrowColor: 0xff6b35, showSlotBadge: true });

  const slots = {
    A: { probe: primary, session: null, carId: null, isPeer: false },
    B: { probe: secondary, session: null, carId: null, isPeer: false },
  };

  let enabled = false;
  let activeSlot = 'A';
  let rafPending = false;
  let downPos = null;
  let history = [];
  let lastCompKey = '';

  const scheduleFrame = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame
    : callback => setTimeout(callback, 0);

  function syncBadgesAndButton() {
    const dualActive = Boolean(secondary.pinned || activeSlot === 'B' || secondary.lastResult?.valid);
    primary.showSlotBadge = dualActive;
    secondary.showSlotBadge = true;
    if (slotBtn) {
      slotBtn.setAttribute('aria-pressed', String(enabled && activeSlot === 'B'));
    }
  }

  function clearHistory() {
    history = [];
    lastCompKey = '';
  }

  function renderComparison() {
    if (!compEl) return;
    const resA = primary.lastResult;
    const resB = secondary.lastResult;
    if (!enabled || !resA?.valid || !resB?.valid || !Number.isFinite(resA.speedKmh) || !Number.isFinite(resB.speedKmh)) {
      compEl.hidden = true;
      if (lastCompKey !== '') {
        lastCompKey = '';
        compEl.innerHTML = '';
      }
      return;
    }
    const deltaKmh = resB.speedKmh - resA.speedKmh;
    const deltaMps = resB.speedMps - resA.speedMps;
    const ratio = resA.speedKmh > 0.5 ? resB.speedKmh / resA.speedKmh : null;
    const ratioText = ratio != null ? `${ratio.toFixed(2)}×` : '—';
    const nextKey = `${resA.speedKmh.toFixed(1)}|${resB.speedKmh.toFixed(1)}|${history.length}`;
    if (nextKey === lastCompKey) {
      compEl.hidden = false;
      return;
    }
    lastCompKey = nextKey;
    compEl.innerHTML = `
      <div class="probe-comp-head">
        <span>探针 B − A 对比</span>
        <strong>${fmtSigned(deltaKmh, 1)} km/h</strong>
      </div>
      <div class="probe-comp-metrics">
        <span>A ${Math.round(resA.speedKmh)} km/h</span>
        <span>B ${Math.round(resB.speedKmh)} km/h</span>
        <span>Δ ${fmtSigned(deltaMps, 1)} m/s</span>
        <span>倍率 ${ratioText}</span>
      </div>
      ${buildSparklineSvg(history)}`;
    compEl.hidden = false;
  }

  function recordHistorySample() {
    const resA = primary.lastResult;
    const resB = secondary.lastResult;
    if (!enabled || !resA?.valid || !resB?.valid || !Number.isFinite(resA.speedKmh) || !Number.isFinite(resB.speedKmh)) return;
    const deltaKmh = resB.speedKmh - resA.speedKmh;
    const ratio = resA.speedKmh > 0.5 ? resB.speedKmh / resA.speedKmh : null;
    const prev = history[history.length - 1];
    if (prev && Math.abs(prev.speedA - resA.speedKmh) < 0.05 && Math.abs(prev.speedB - resB.speedKmh) < 0.05) return;
    history.push({ speedA: resA.speedKmh, speedB: resB.speedKmh, deltaKmh, ratio });
    if (history.length > MAX_HISTORY) history.shift();
  }

  function checkTargetStill(target) {
    if (!target) return false;
    if (typeof target.isStill === 'boolean') return target.isStill;
    if (typeof isStill === 'function') return Boolean(isStill(target));
    return Boolean(target.session?.isStill);
  }

  function dispatchSlotProbe(slotName, target, request) {
    const entry = slots[slotName];
    entry.session = target.session;
    entry.carId = target.session?.carId ?? null;
    entry.isPeer = Boolean(target.isPeer);
    return Boolean(target.session?.jobs?.requestProbe?.(request, slotName));
  }

  function setActiveSlot(nextSlot, { autoCollapse = false } = {}) {
    activeSlot = nextSlot === 'B' ? 'B' : 'A';
    syncBadgesAndButton();
    if (activeSlot === 'B' && autoCollapse) collapsePanel?.();
    onChange?.();
  }

  function setEnabled(nextEnabled, options = {}) {
    const next = Boolean(nextEnabled);
    enabled = next;
    primary.setEnabled(next);
    secondary.setEnabled(next);
    if (!next) {
      activeSlot = 'A';
      downPos = null;
      slots.A.session = slots.A.carId = null;
      slots.A.isPeer = false;
      slots.B.session = slots.B.carId = null;
      slots.B.isPeer = false;
      clearHistory();
    } else if (options?.autoCollapse) {
      collapsePanel?.();
    }
    syncBadgesAndButton();
    renderComparison();
    onChange?.();
  }

  function onResult(session, slot, result, refSpeedMps, carLabel = null) {
    const slotName = slot === 'B' ? 'B' : 'A';
    const entry = slots[slotName];
    if (!enabled || !session || entry.session !== session) return false;
    if (entry.carId && session.carId && entry.carId !== session.carId) return false;
    entry.probe.applyResult(result, refSpeedMps, carLabel);
    if (result?.valid) recordHistorySample();
    syncBadgesAndButton();
    renderComparison();
    return true;
  }

  function refresh(session) {
    if (!enabled || !session) return 0;
    let dispatched = 0;
    for (const slotName of ['A', 'B']) {
      const entry = slots[slotName];
      if (entry.probe.pinned && entry.probe.pinnedRequest && entry.session === session) {
        if (entry.carId && session.carId && entry.carId !== session.carId) continue;
        if (session.jobs?.requestProbe?.(entry.probe.pinnedRequest, slotName)) dispatched++;
      }
    }
    return dispatched;
  }

  function clearSession(session, unpin = false) {
    let changed = false;
    for (const slotName of ['A', 'B']) {
      const entry = slots[slotName];
      if (session && entry.session !== session) continue;
      if (entry.probe.lastResult) changed = true;
      entry.probe.clearResult();
      if (unpin) {
        if (entry.probe.pinned) changed = true;
        entry.probe.unpin();
        entry.session = null;
        entry.carId = null;
        entry.isPeer = false;
      }
    }
    if (unpin && changed) clearHistory();
    syncBadgesAndButton();
    renderComparison();
    if (changed) onChange?.();
  }

  function restore(session, request, slot = 'A') {
    if (!session || !request) return false;
    const slotName = slot === 'B' ? 'B' : 'A';
    if (!enabled) {
      enabled = true;
      primary.setEnabled(true);
      secondary.setEnabled(true);
    }
    const entry = slots[slotName];
    const cloned = { ...request };
    entry.probe.pinned = true;
    entry.probe.pinnedRequest = cloned;
    entry.session = session;
    entry.carId = session.carId ?? null;
    entry.isPeer = false;
    clearHistory();
    syncBadgesAndButton();
    const sent = Boolean(session.jobs?.requestProbe?.(cloned, slotName));
    renderComparison();
    onChange?.();
    return sent;
  }

  function updateOverlay() {
    const primaryRect = primary.updateOverlay(camera, viewport, null);
    secondary.updateOverlay(camera, viewport, primaryRect);
  }

  const handleSlotButtonClick = event => {
    event?.stopPropagation?.();
    if (!enabled) setEnabled(true);
    if (activeSlot === 'B') setActiveSlot('A');
    else setActiveSlot('B', { autoCollapse: true });
  };

  const handlePointerDown = event => {
    if (enabled) downPos = [event.clientX, event.clientY];
  };

  const handlePointerMove = event => {
    const entry = slots[activeSlot];
    if (!enabled || entry.probe.pinned || event.buttons !== 0 || rafPending) return;
    rafPending = true;
    const moveClientX = event.clientX;
    const moveClientY = event.clientY;
    scheduleFrame(() => {
      rafPending = false;
      const currentEntry = slots[activeSlot];
      if (!enabled || currentEntry.probe.pinned) return;
      const target = resolveTarget?.(moveClientX);
      if (checkTargetStill(target)) {
        currentEntry.probe.clearResult();
        renderComparison();
        return;
      }
      if (!target?.session || !target.rig) return;
      const request = currentEntry.probe.pickPoint({
        clientX: moveClientX,
        clientY: moveClientY,
        domElement,
        camera,
        rig: target.rig,
        slice: target.slice,
      });
      if (request) {
        dispatchSlotProbe(activeSlot, target, request);
      } else if (!currentEntry.probe.pinned) {
        currentEntry.session = null;
        currentEntry.carId = null;
        currentEntry.isPeer = false;
        currentEntry.probe.clearResult();
        renderComparison();
      }
    });
  };

  const handlePointerUp = event => {
    if (!enabled || !downPos) return;
    const moved = Math.hypot(event.clientX - downPos[0], event.clientY - downPos[1]);
    downPos = null;
    if (moved > 5 || event.button !== 0) return;

    const entry = slots[activeSlot];
    const target = resolveTarget?.(event.clientX);
    if (checkTargetStill(target)) {
      entry.probe.clearResult();
      renderComparison();
      return;
    }

    if (entry.probe.pinned && entry.probe.isNearPinnedScreen(event.clientX, event.clientY, camera, viewport, 28)) {
      entry.probe.unpin();
      entry.probe.clearResult();
      entry.session = null;
      entry.carId = null;
      entry.isPeer = false;
      clearHistory();
      syncBadgesAndButton();
      renderComparison();
      onChange?.();
      return;
    }

    if (!target?.session || !target.rig) return;
    const request = entry.probe.pickPoint({
      clientX: event.clientX,
      clientY: event.clientY,
      domElement,
      camera,
      rig: target.rig,
      slice: target.slice,
    });
    if (request) {
      entry.probe.pinned = true;
      entry.probe.pinnedRequest = request;
      clearHistory();
      dispatchSlotProbe(activeSlot, target, request);
      syncBadgesAndButton();
      renderComparison();
      onChange?.();
    } else if (entry.probe.pinned) {
      entry.probe.unpin();
      entry.probe.clearResult();
      entry.session = null;
      entry.carId = null;
      entry.isPeer = false;
      clearHistory();
      syncBadgesAndButton();
      renderComparison();
      onChange?.();
    }
  };

  slotBtn?.addEventListener?.('click', handleSlotButtonClick);
  viewport?.addEventListener?.('pointerdown', handlePointerDown);
  viewport?.addEventListener?.('pointermove', handlePointerMove);
  viewport?.addEventListener?.('pointerup', handlePointerUp);

  function dispose() {
    slotBtn?.removeEventListener?.('click', handleSlotButtonClick);
    viewport?.removeEventListener?.('pointerdown', handlePointerDown);
    viewport?.removeEventListener?.('pointermove', handlePointerMove);
    viewport?.removeEventListener?.('pointerup', handlePointerUp);
    setEnabled(false);
    primary.dispose();
    secondary.dispose();
  }

  return {
    primary,
    secondary,
    get enabled() { return enabled; },
    get activeSlot() { return activeSlot; },
    get history() { return history.slice(); },
    setEnabled,
    setActiveSlot,
    onResult,
    refresh,
    clearSession,
    restore,
    updateOverlay,
    dispose,
  };
}

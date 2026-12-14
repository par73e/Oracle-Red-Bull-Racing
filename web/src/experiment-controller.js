import { encodeSnapshot, decodeSnapshot, createExperiment } from './experiments.js';

function formatCarShort(carId) {
  return carId === 'rb19' ? 'RB19' : 'RB16B';
}

function formatCarEra(carId) {
  return carId === 'rb19' ? 'RB19 · 2023' : 'RB16B · 2021';
}

export function createBaselineSnapshot(stateSnapshot) {
  const groundSpeed = stateSnapshot.groundSpeed;
  const speed = stateSnapshot.speed;
  const wheelSpeedMps = stateSnapshot.wheelSpeedMps;
  const windAngle = stateSnapshot.windAngle;
  const effWindAngle = stateSnapshot.effWindAngle;
  const steer = stateSnapshot.steer;
  const drs = stateSnapshot.drs;
  const drsCurrent = stateSnapshot.drsCurrent ?? stateSnapshot.drs;
  return Object.freeze({
    model: stateSnapshot.model,
    environment: stateSnapshot.environment,
    groundSpeed,
    speed,
    wheelSpeedMps,
    windAngle,
    effWindAngle,
    ambientWindMps: 0,
    steer,
    drs,
    drsCurrent,
    flow: true,
    flowDensity: stateSnapshot.flowDensity,
  });
}

export function formatBaselineLabel(baseline) {
  if (!baseline) return '';
  const yawSign = baseline.windAngle > 0 ? '+' : '';
  const drsPct = Math.round((baseline.drsCurrent ?? baseline.drs) * 100);
  return `${formatCarShort(baseline.model)} 基准 · ${Math.round(baseline.groundSpeed)} km/h / ${yawSign}${baseline.windAngle}° / DRS ${drsPct}%`;
}

export function formatCurrentLabel(carId) {
  return `${formatCarShort(carId)} 当前`;
}

export function applyCurtainLabels({ leftLabelEl, rightLabelEl, leftCar, rightCar, mainCar, baseline, swapped }) {
  if (baseline) {
    const baseText = formatBaselineLabel(baseline);
    const liveText = formatCurrentLabel(mainCar);
    if (leftLabelEl) {
      leftLabelEl.textContent = swapped ? `左 · ${liveText}` : `左 · ${baseText}`;
      leftLabelEl.dataset.car = leftCar;
    }
    if (rightLabelEl) {
      rightLabelEl.textContent = swapped ? `右 · ${baseText}` : `右 · ${liveText}`;
      rightLabelEl.dataset.car = rightCar;
    }
    return;
  }
  if (leftLabelEl) {
    leftLabelEl.textContent = `左 · ${formatCarEra(leftCar)}${leftCar === mainCar ? '（主车）' : ''}`;
    leftLabelEl.dataset.car = leftCar;
  }
  if (rightLabelEl) {
    rightLabelEl.textContent = `右 · ${formatCarEra(rightCar)}${rightCar === mainCar ? '（主车）' : ''}`;
    rightLabelEl.dataset.car = rightCar;
  }
}

export function createExperimentController({
  selectEl,
  toggleEl,
  shareEl,
  onApplyPatch,
  onActivityChange,
  getSnapshotInput,
  onRestoreSnapshot,
}) {
  let lastShareHash = null;
  let shareResetTimer = 0;
  let snapshotApplied = false;

  const experiment = createExperiment({
    apply: patch => {
      onApplyPatch?.(patch);
    },
    onActive: isRunning => {
      if (toggleEl) {
        toggleEl.setAttribute('aria-pressed', String(isRunning));
        toggleEl.textContent = isRunning ? '停止扫参' : '开始扫参';
      }
      onActivityChange?.(isRunning);
    },
  });

  const getAxis = () => selectEl?.value || 'speed';

  toggleEl?.addEventListener('click', () => {
    if (experiment.active) {
      experiment.stop();
      return;
    }
    experiment.start(getAxis());
  });

  selectEl?.addEventListener('change', () => {
    if (experiment.active) experiment.stop();
  });

  const setShareFeedback = text => {
    if (!shareEl) return;
    clearTimeout(shareResetTimer);
    shareEl.textContent = text;
    shareResetTimer = setTimeout(() => {
      shareResetTimer = 0;
      shareEl.textContent = '分享工况链接';
    }, 2000);
  };

  const buildShareUrl = () => {
    const input = getSnapshotInput?.() || {};
    const hash = encodeSnapshot(input);
    lastShareHash = hash;
    return {
      hash,
      url: `${window.location.origin}${window.location.pathname}${window.location.search}${hash}`,
    };
  };

  const copyWithFallback = text => {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand?.('copy');
      textarea.remove();
      return Boolean(copied);
    } catch {
      return false;
    }
  };

  shareEl?.addEventListener('click', async () => {
    const { hash, url } = buildShareUrl();
    shareEl.dataset.shareUrl = url;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
        setShareFeedback('已复制链接');
        return;
      }
    } catch {}
    if (copyWithFallback(url)) {
      setShareFeedback('已复制链接');
      return;
    }
    try {
      window.history.replaceState(null, '', hash);
      setShareFeedback('已写入地址栏');
    } catch {
      setShareFeedback(url);
    }
  });

  const clearUrlHash = () => {
    if (!window.location.hash.startsWith('#aero=')) return;
    try {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    } catch {}
  };

  const tryDecodeHash = hashText => {
    const decoded = decodeSnapshot(hashText);
    if (!decoded) return null;
    snapshotApplied = true;
    return decoded;
  };

  const handleHashChange = () => {
    const decoded = decodeSnapshot(window.location.hash);
    if (!decoded) return;
    snapshotApplied = true;
    experiment.stop();
    onRestoreSnapshot?.(decoded);
  };

  window.addEventListener('hashchange', handleHashChange);

  return {
    stopExperiment: () => experiment.stop(),
    startExperiment: axis => experiment.start(axis || getAxis()),
    get experimentActive() { return experiment.active; },
    get experimentAxis() { return getAxis(); },
    get lastShareHash() { return lastShareHash; },
    get snapshotApplied() { return snapshotApplied; },
    buildShareUrl,
    clearUrlHash,
    tryDecodeHash,
  };
}

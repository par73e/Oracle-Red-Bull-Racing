import { conditionKey } from './flow-condition.js';
import { differenceSlice } from './slice-difference.js';

export function createSliceCoordinator({
  studioExt,
  getMainSession,
  getPeerSession,
  getMainSpeedKmh,
  getPeerSpeedKmh,
  isCurtainActive,
  isMainStill,
  isPeerStill,
  legendEl,
  onMetricChange,
}) {
  let activeDeltaPairKey = null;
  let rawMainDelta = null;
  let rawPeerDelta = null;
  let lastDeltaReady = false;

  const isDeltaMetric = () => studioExt.sliceMetric === 'delta';

  function clearDeltaState() {
    activeDeltaPairKey = null;
    rawMainDelta = null;
    rawPeerDelta = null;
    lastDeltaReady = false;
  }

  function clearBothSlices() {
    getMainSession()?.slice?.clear();
    getPeerSession()?.slice?.clear();
  }

  function syncUi() {
    const curtainOn = Boolean(isCurtainActive());
    const deltaBtn = typeof document !== 'undefined' ? document.querySelector('[data-slice-metric="delta"]') : null;
    if (deltaBtn) {
      deltaBtn.disabled = !curtainOn;
      deltaBtn.setAttribute('aria-disabled', String(!curtainOn));
    }
    if (legendEl) {
      legendEl.hidden = !(studioExt.sliceEnabled && isDeltaMetric() && curtainOn);
    }
  }

  function computePairKey(mainCondition, peerCondition) {
    if (!isCurtainActive() || isMainStill() || isPeerStill()) return null;
    if (!mainCondition || !peerCondition) return null;
    return [
      conditionKey(mainCondition),
      conditionKey(peerCondition),
      studioExt.sliceAxis,
      Number(studioExt.slicePosition).toFixed(3),
    ].join('::');
  }

  function isPositionCompatible(requestedPos, result) {
    if (!Number.isFinite(requestedPos) || !result) return false;
    const comparePos = Number.isFinite(result.requestedPosition) ? result.requestedPosition : result.position;
    if (!Number.isFinite(comparePos)) return false;
    return Math.abs(comparePos - requestedPos) <= 1e-3;
  }

  function buildRequest(isPeer, conditionOverride = null) {
    if (!studioExt.sliceEnabled) return null;
    if (isDeltaMetric()) return null;
    const still = isPeer ? isPeerStill() : isMainStill();
    if (still) return null;
    const speedKmh = conditionOverride?.speed ?? (isPeer ? getPeerSpeedKmh() : getMainSpeedKmh());
    return {
      axis: studioExt.sliceAxis,
      position: studioExt.slicePosition,
      metric: studioExt.sliceMetric,
      refSpeedMps: Math.max(1, (speedKmh || 180) / 3.6),
    };
  }

  function requestAll() {
    syncUi();
    const mainSession = getMainSession();
    const peerSession = getPeerSession();
    if (!studioExt.sliceEnabled) {
      clearDeltaState();
      mainSession?.setSliceVisible(false);
      peerSession?.setSliceVisible(false);
      return;
    }
    if (isDeltaMetric()) {
      const nextPairKey = computePairKey(mainSession?.publishedCondition, peerSession?.publishedCondition);
      if (!nextPairKey || !mainSession || !peerSession) {
        clearDeltaState();
        clearBothSlices();
        return;
      }
      if (nextPairKey === activeDeltaPairKey && lastDeltaReady) return;
      if (nextPairKey !== activeDeltaPairKey) {
        activeDeltaPairKey = nextPairKey;
        rawMainDelta = null;
        rawPeerDelta = null;
        lastDeltaReady = false;
        clearBothSlices();
      }
      const mainReq = {
        axis: studioExt.sliceAxis,
        position: studioExt.slicePosition,
        metric: 'delta',
        refSpeedMps: Math.max(1, (getMainSpeedKmh() || 180) / 3.6),
        pairKey: nextPairKey,
      };
      const peerReq = {
        axis: studioExt.sliceAxis,
        position: studioExt.slicePosition,
        metric: 'delta',
        refSpeedMps: Math.max(1, (getPeerSpeedKmh() || 180) / 3.6),
        pairKey: nextPairKey,
      };
      mainSession.requestSlice(mainReq);
      peerSession.requestSlice(peerReq);
      return;
    }
    clearDeltaState();
    if (isMainStill()) mainSession?.setSliceVisible(false);
    else mainSession?.requestSlice(buildRequest(false));
    if (peerSession) {
      if (isPeerStill()) peerSession.setSliceVisible(false);
      else peerSession.requestSlice(buildRequest(true));
    }
  }

  function onSliceResult(isPeer, result) {
    const mainSession = getMainSession();
    const peerSession = getPeerSession();
    if (!studioExt.sliceEnabled) {
      (isPeer ? peerSession : mainSession)?.setSliceVisible(false);
      return;
    }
    if (result?.metric === 'delta') {
      if (!isDeltaMetric()) {
        clearDeltaState();
        return;
      }
      if (!isCurtainActive() || isMainStill() || isPeerStill()) {
        clearDeltaState();
        clearBothSlices();
        return;
      }
      if (!activeDeltaPairKey || result.pairKey !== activeDeltaPairKey) return;
      if (isPeer) rawPeerDelta = result;
      else rawMainDelta = result;
      if (rawMainDelta?.pairKey === activeDeltaPairKey && rawPeerDelta?.pairKey === activeDeltaPairKey) {
        const diffResult = differenceSlice(rawMainDelta, rawPeerDelta);
        if (diffResult) {
          mainSession?.slice?.applyResult(diffResult);
          peerSession?.slice?.applyResult(diffResult);
          lastDeltaReady = true;
        } else {
          clearBothSlices();
          lastDeltaReady = false;
        }
      }
      return;
    }
    if (isDeltaMetric()) return;
    if (!result || result.metric !== studioExt.sliceMetric || result.axis !== studioExt.sliceAxis) return;
    if (!isPositionCompatible(studioExt.slicePosition, result)) return;
    const still = isPeer ? isPeerStill() : isMainStill();
    const targetSession = isPeer ? peerSession : mainSession;
    if (!still) targetSession?.slice?.applyResult(result);
    else targetSession?.setSliceVisible(false);
  }

  function onFieldUpdated(isPeer) {
    if (!studioExt.sliceEnabled) return;
    if (isDeltaMetric()) {
      requestAll();
      return;
    }
    const targetSession = isPeer ? getPeerSession() : getMainSession();
    const still = isPeer ? isPeerStill() : isMainStill();
    if (!still && targetSession?.slice && !targetSession.slice.hasData) {
      targetSession.requestSlice(buildRequest(isPeer));
    }
  }

  function onStill(isPeer) {
    if (isDeltaMetric()) {
      clearDeltaState();
      clearBothSlices();
      return;
    }
    const targetSession = isPeer ? getPeerSession() : getMainSession();
    targetSession?.setSliceVisible(false);
  }

  function onReset(isPeer) {
    if (isDeltaMetric()) {
      clearDeltaState();
      clearBothSlices();
      return;
    }
    const targetSession = isPeer ? getPeerSession() : getMainSession();
    targetSession?.slice?.clear();
  }

  function onCurtainExit() {
    clearDeltaState();
    if (isDeltaMetric()) {
      studioExt.sliceMetric = 'speed';
      onMetricChange?.('speed');
      clearBothSlices();
      if (studioExt.sliceEnabled && !isMainStill()) {
        getMainSession()?.requestSlice(buildRequest(false));
      }
    }
    syncUi();
  }

  function setMetric(nextMetric) {
    if (nextMetric === 'delta' && !isCurtainActive()) return false;
    const normalized = nextMetric === 'vorticity' ? 'vorticity' : nextMetric === 'delta' ? 'delta' : 'speed';
    studioExt.sliceMetric = normalized;
    onMetricChange?.(normalized);
    if (normalized === 'delta') {
      clearDeltaState();
      clearBothSlices();
    }
    requestAll();
    return true;
  }

  function getDiagnostics() {
    const mainSlice = getMainSession()?.slice;
    return {
      sliceMetric: studioExt.sliceMetric,
      deltaActive: Boolean(studioExt.sliceEnabled && isDeltaMetric() && isCurtainActive()),
      deltaPairKey: activeDeltaPairKey,
      deltaReady: Boolean(lastDeltaReady && mainSlice?.lastMetric === 'delta' && mainSlice?.lastPairKey === activeDeltaPairKey),
      deltaLegendVisible: Boolean(legendEl && !legendEl.hidden),
    };
  }

  return {
    syncUi,
    buildRequest,
    requestAll,
    onSliceResult,
    onFieldUpdated,
    onStill,
    onReset,
    onCurtainExit,
    setMetric,
    getDiagnostics,
  };
}

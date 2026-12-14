export const DELTA_RANGE_MPS = 20;

const VALID_AXES = new Set(['x', 'y', 'z']);

function isValidDeltaSlice(s) {
  if (!s || typeof s !== 'object') return false;
  if (s.metric !== 'delta' || !VALID_AXES.has(s.axis)) return false;
  if (!Number.isFinite(s.position)) return false;
  if (!Number.isInteger(s.width) || s.width <= 0 || !Number.isInteger(s.height) || s.height <= 0) return false;
  const b = s.bounds;
  if (!b || !Number.isFinite(b.uMin) || !Number.isFinite(b.uMax) || !Number.isFinite(b.vMin) || !Number.isFinite(b.vMax)) return false;
  if (b.uMax <= b.uMin || b.vMax <= b.vMin) return false;
  const len = s.width * s.height;
  if (!s.samples || s.samples.length !== len || !s.validMask || s.validMask.length !== len) return false;
  return true;
}

function samplePeerAt(peer, u, v) {
  const { width, height, bounds, samples, validMask } = peer;
  if (u < bounds.uMin - 1e-6 || u > bounds.uMax + 1e-6 || v < bounds.vMin - 1e-6 || v > bounds.vMax + 1e-6) {
    return null;
  }
  const gu = width > 1 ? ((u - bounds.uMin) / (bounds.uMax - bounds.uMin)) * (width - 1) : 0;
  const gv = height > 1 ? ((v - bounds.vMin) / (bounds.vMax - bounds.vMin)) * (height - 1) : 0;
  const cu = Math.max(0, Math.min(width - 1, gu));
  const cv = Math.max(0, Math.min(height - 1, gv));
  const u0 = Math.floor(cu);
  const v0 = Math.floor(cv);
  const u1 = Math.min(width - 1, u0 + 1);
  const v1 = Math.min(height - 1, v0 + 1);
  const fu = cu - u0;
  const fv = cv - v0;

  const w00 = (1 - fu) * (1 - fv);
  const w10 = fu * (1 - fv);
  const w01 = (1 - fu) * fv;
  const w11 = fu * fv;

  const i00 = v0 * width + u0;
  const i10 = v0 * width + u1;
  const i01 = v1 * width + u0;
  const i11 = v1 * width + u1;

  if ((w00 > 1e-6 && !validMask[i00])
    || (w10 > 1e-6 && !validMask[i10])
    || (w01 > 1e-6 && !validMask[i01])
    || (w11 > 1e-6 && !validMask[i11])) {
    return null;
  }

  return samples[i00] * w00 + samples[i10] * w10 + samples[i01] * w01 + samples[i11] * w11;
}

function colorDelta(deltaMps, rangeMps, out, offset) {
  const norm = Math.max(-1, Math.min(1, deltaMps / rangeMps));
  const mag = Math.abs(norm);
  let r, g, b;
  if (norm >= 0) {
    r = 232 + 23 * mag;
    g = 234 - 178 * mag;
    b = 238 - 196 * mag;
  } else {
    r = 232 - 196 * mag;
    g = 234 - 118 * mag;
    b = 238 + 17 * mag;
  }
  const s = Math.max(0, Math.min(1, (mag - 0.03) / 0.42));
  const smooth = s * s * (3 - 2 * s);
  out[offset] = Math.round(r);
  out[offset + 1] = Math.round(g);
  out[offset + 2] = Math.round(b);
  out[offset + 3] = Math.round(28 + 212 * smooth);
}

export function differenceSlice(main, peer, { rangeMps = DELTA_RANGE_MPS } = {}) {
  if (!isValidDeltaSlice(main) || !isValidDeltaSlice(peer)) return null;
  if (main.pairKey == null || peer.pairKey == null || main.pairKey !== peer.pairKey) return null;
  if (main.axis !== peer.axis || Math.abs(main.position - peer.position) > 1e-3) return null;
  const range = Number.isFinite(rangeMps) && rangeMps > 0 ? rangeMps : DELTA_RANGE_MPS;

  const overlapU = Math.min(main.bounds.uMax, peer.bounds.uMax) - Math.max(main.bounds.uMin, peer.bounds.uMin);
  const overlapV = Math.min(main.bounds.vMax, peer.bounds.vMax) - Math.max(main.bounds.vMin, peer.bounds.vMin);
  if (overlapU <= 1e-6 || overlapV <= 1e-6) return null;

  const { width, height, bounds, samples, validMask } = main;
  const rgba = new Uint8Array(width * height * 4);
  const uSpan = bounds.uMax - bounds.uMin;
  const vSpan = bounds.vMax - bounds.vMin;

  for (let iv = 0; iv < height; iv++) {
    const fv = height > 1 ? iv / (height - 1) : 0;
    const vCoord = bounds.vMin + fv * vSpan;
    for (let iu = 0; iu < width; iu++) {
      const idx = iv * width + iu;
      if (!validMask[idx]) continue;
      const fu = width > 1 ? iu / (width - 1) : 0;
      const uCoord = bounds.uMin + fu * uSpan;
      const peerSpeed = samplePeerAt(peer, uCoord, vCoord);
      if (peerSpeed === null) continue;
      colorDelta(samples[idx] - peerSpeed, range, rgba, idx * 4);
    }
  }

  return {
    axis: main.axis,
    position: main.position,
    metric: 'delta',
    width,
    height,
    bounds: { ...bounds },
    rgba,
    pairKey: main.pairKey,
    rangeMps: range,
  };
}

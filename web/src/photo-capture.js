import * as THREE from 'three';

const RESOLUTION_PRESETS = {
  '2k': {
    '16:9': [2560, 1440],
    '21:9': [2560, 1080],
    '9:16': [1440, 2560],
  },
  '4k': {
    '16:9': [3840, 2160],
    '21:9': [3840, 1620],
    '9:16': [2160, 3840],
  },
};

const SOURCE_LABELS = {
  exact: 'CFD',
  interpolated: '插值',
  approximated: '近似',
  still: '静止',
  loading: '加载中',
  unavailable: '暂无',
};

const CAR_TITLES = {
  rb19: 'ORACLE RED BULL · RB19 (2023)',
  rb16b: 'RED BULL RACING · RB16B (2021)',
};

const CAR_SHORT = {
  rb19: 'RB19',
  rb16b: 'RB16B',
};

const photoOptions = {
  resolution: '2k',
  aspect: '16:9',
  transparent: false,
  focalLength: null,
};

export function focalLengthToFov(focalMm) {
  const mm = Number(focalMm);
  if (!Number.isFinite(mm) || mm <= 0) return null;
  return 2 * Math.atan(24 / (2 * mm)) * (180 / Math.PI);
}

export function resolvePhotoDimensions(resolution = '2k', aspect = '16:9', maxTextureSize = 4096) {
  const resKey = resolution === '4k' ? '4k' : '2k';
  const aspectMap = RESOLUTION_PRESETS[resKey];
  const aspectKey = aspectMap[aspect] ? aspect : '16:9';
  let [width, height] = aspectMap[aspectKey];
  const cap = Number.isFinite(maxTextureSize) && maxTextureSize >= 512 ? maxTextureSize : 4096;
  const maxDim = Math.max(width, height);
  if (maxDim > cap) {
    const scale = cap / maxDim;
    width = Math.max(2, Math.round((width * scale) / 2) * 2);
    height = Math.max(2, Math.round((height * scale) / 2) * 2);
  }
  return { width, height, resolution: resKey, aspect: aspectKey };
}

export function getPhotoOptions() {
  return { ...photoOptions };
}

export function setPhotoOptions(patch = {}) {
  if (patch.resolution === '2k' || patch.resolution === '4k') {
    photoOptions.resolution = patch.resolution;
  }
  if (patch.aspect && RESOLUTION_PRESETS['2k'][patch.aspect]) {
    photoOptions.aspect = patch.aspect;
  }
  if (typeof patch.transparent === 'boolean') {
    photoOptions.transparent = patch.transparent;
  }
  if ('focalLength' in patch) {
    const mm = patch.focalLength === null || patch.focalLength === 'auto' ? null : Number(patch.focalLength);
    photoOptions.focalLength = Number.isFinite(mm) && mm > 0 ? mm : null;
  }
  syncPhotoControlsUI();
  return getPhotoOptions();
}

function syncPhotoControlsUI() {
  if (typeof document === 'undefined') return;
  const { width, height, resolution, aspect } = resolvePhotoDimensions(photoOptions.resolution, photoOptions.aspect);
  const resLabel = resolution.toUpperCase();
  const modeLabel = photoOptions.transparent ? '透明 PNG' : '高清 PNG';

  document.querySelectorAll('[data-photo-res]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.photoRes === resolution));
  });
  document.querySelectorAll('[data-photo-aspect]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.photoAspect === aspect));
  });
  const focalEl = document.getElementById('photo-focal');
  if (focalEl) {
    focalEl.value = photoOptions.focalLength ? String(photoOptions.focalLength) : 'auto';
  }
  const transEl = document.getElementById('photo-transparent');
  if (transEl) {
    transEl.setAttribute('aria-checked', String(photoOptions.transparent));
  }
  const specEl = document.getElementById('photo-spec-output');
  if (specEl) {
    const focalTag = photoOptions.focalLength ? ` · ${photoOptions.focalLength}mm` : '';
    const bgTag = photoOptions.transparent ? ' · 透明' : '';
    specEl.textContent = `${resLabel} · ${aspect}${focalTag}${bgTag}`;
  }
  const btnEl = document.getElementById('photo-capture-btn');
  if (btnEl) {
    btnEl.textContent = `导出 ${resLabel} ${modeLabel} (${width}×${height})`;
  }
}

let controlsBound = false;
export function bindPhotoControls() {
  if (controlsBound || typeof document === 'undefined') return;
  controlsBound = true;
  document.querySelectorAll('[data-photo-res]').forEach(btn => {
    btn.addEventListener('click', () => setPhotoOptions({ resolution: btn.dataset.photoRes }));
  });
  document.querySelectorAll('[data-photo-aspect]').forEach(btn => {
    btn.addEventListener('click', () => setPhotoOptions({ aspect: btn.dataset.photoAspect }));
  });
  document.getElementById('photo-focal')?.addEventListener('change', event => {
    setPhotoOptions({ focalLength: event.target.value });
  });
  document.getElementById('photo-transparent')?.addEventListener('click', () => {
    setPhotoOptions({ transparent: !photoOptions.transparent });
  });
  syncPhotoControlsUI();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindPhotoControls, { once: true });
  } else {
    bindPhotoControls();
  }
}

function formatDrsTag(state) {
  const raw = typeof state?.drsCurrent === 'number' && Number.isFinite(state.drsCurrent)
    ? state.drsCurrent
    : (state?.drs ? 1 : 0);
  const clamped = Math.max(0, Math.min(1, raw));
  const pct = Math.round(clamped * 100);
  if (pct <= 0) return 'DRS CLOSED';
  if (pct >= 100) return 'DRS OPEN';
  return `DRS ${pct}%`;
}

function formatConditionSummary(state, focalLength = null) {
  const speed = Math.round(Number(state?.groundSpeed) || 0);
  const yawVal = Number(state?.windAngle) || 0;
  const yaw = yawVal ? `${yawVal > 0 ? '+' : ''}${yawVal}°` : '0°';
  const steerVal = Number(state?.steer) || 0;
  const parts = [`${speed} KM/H`, `YAW ${yaw}`];
  if (steerVal !== 0) parts.push(`STEER ${steerVal > 0 ? '+' : ''}${steerVal}°`);
  parts.push(formatDrsTag(state));
  if (focalLength) parts.push(`${focalLength}mm`);
  return parts.join(' · ');
}

function formatForcePair(forces) {
  if (!forces) return 'Fz — · D —';
  const downforce = forces.downforceN != null && Number.isFinite(forces.downforceN)
    ? `Fz ${Math.round(forces.downforceN)} N`
    : 'Fz —';
  const drag = forces.dragN != null && Number.isFinite(forces.dragN)
    ? `D ${Math.round(forces.dragN)} N`
    : 'D —';
  const src = forces.source ? (SOURCE_LABELS[forces.source] || forces.source) : '';
  return src ? `${downforce} · ${drag} [${src}]` : `${downforce} · ${drag}`;
}

function parseSplitSides({ splitLabel, stateModel, peerModel, leftCar, rightCar, leftIsMain }) {
  const mainId = stateModel === 'rb19' ? 'rb19' : 'rb16b';
  const peerId = peerModel === 'rb19' || peerModel === 'rb16b'
    ? peerModel
    : (mainId === 'rb19' ? 'rb16b' : 'rb19');

  let left = leftCar ? String(leftCar).toLowerCase() : null;
  let right = rightCar ? String(rightCar).toLowerCase() : null;
  if ((!left || !right) && typeof splitLabel === 'string') {
    const match = splitLabel.match(/(rb16b|rb19)\s+vs\s+(rb16b|rb19)/i);
    if (match) {
      left = left || match[1].toLowerCase();
      right = right || match[2].toLowerCase();
    }
  }

  const isLeftMain = typeof leftIsMain === 'boolean'
    ? leftIsMain
    : Boolean(left && right && left === mainId && right !== mainId);

  if (!left) left = isLeftMain ? mainId : peerId;
  if (!right) right = isLeftMain ? peerId : mainId;

  const isBaseline = left === right || (typeof splitLabel === 'string' && /baseline|基准/i.test(splitLabel));
  return { left, right, mainId, isLeftMain, isBaseline };
}

export function buildWatermarkLines({
  state,
  forces,
  peerForces = null,
  peerState = null,
  splitLabel = null,
  splitRatio = null,
  leftCar = null,
  rightCar = null,
  leftIsMain = null,
  focalLength = null,
  compact = false,
}) {
  const isSplit = Boolean(splitLabel) || splitRatio != null;
  if (!isSplit) {
    const carTitle = CAR_TITLES[state?.model] || CAR_TITLES.rb16b;
    const condStr = formatConditionSummary(state, focalLength);
    const forceStr = formatForcePair(forces);
    if (compact) {
      return [carTitle, condStr, forceStr];
    }
    return [`${carTitle}  |  ${condStr}  |  ${forceStr}`];
  }

  const { left, right, isLeftMain, isBaseline } = parseSplitSides({
    splitLabel,
    stateModel: state?.model,
    peerModel: peerState?.model,
    leftCar,
    rightCar,
    leftIsMain,
  });
  const leftShort = CAR_SHORT[left] || left.toUpperCase();
  const rightShort = CAR_SHORT[right] || right.toUpperCase();

  const leftForces = isLeftMain ? forces : peerForces;
  const rightForces = isLeftMain ? peerForces : forces;
  const leftState = isLeftMain ? state : (peerState || state);
  const rightState = isLeftMain ? (peerState || state) : state;

  const leftTag = isBaseline
    ? `左 ${leftShort} (${isLeftMain ? '当前' : '基准'})`
    : `左 ${leftShort}`;
  const rightTag = isBaseline
    ? `右 ${rightShort} (${isLeftMain ? '基准' : '当前'})`
    : `右 ${rightShort}`;

  const sameCond = !peerState || (
    leftState?.groundSpeed === rightState?.groundSpeed
    && leftState?.windAngle === rightState?.windAngle
    && leftState?.steer === rightState?.steer
    && formatDrsTag(leftState) === formatDrsTag(rightState)
  );

  const modeTag = isBaseline ? 'BASELINE COMPARE' : 'SPLIT COMPARE';
  const headerTitle = `${leftTag}  vs  ${rightTag} · ${modeTag}`;
  const condStr = sameCond
    ? formatConditionSummary(state, focalLength)
    : `${isBaseline ? (isLeftMain ? '当前' : '基准') : '左'} ${formatConditionSummary(leftState)}  /  ${isBaseline ? (isLeftMain ? '基准' : '当前') : '右'} ${formatConditionSummary(rightState, focalLength)}`;

  const leftForceStr = `${leftTag}: ${formatForcePair(leftForces)}`;
  const rightForceStr = `${rightTag}: ${formatForcePair(rightForces)}`;

  if (compact) {
    return [headerTitle, condStr, leftForceStr, rightForceStr];
  }
  return [
    `${headerTitle}  |  ${condStr}`,
    `${leftForceStr}   |   ${rightForceStr}`,
  ];
}

function drawTelemetryStamp(ctx, width, height, params) {
  const minDim = Math.min(width, height);
  const scale = minDim / 1440;
  const padX = Math.round(32 * scale);
  const padY = Math.round(26 * scale);
  const accentW = Math.max(3, Math.round(4 * scale));
  const innerPadLeft = Math.round(26 * scale);
  const innerPadRight = Math.round(22 * scale);
  const innerPadY = Math.round(14 * scale);
  const radius = Math.round(10 * scale);
  const maxBoxW = width - padX * 2;
  const maxTextW = Math.max(120, maxBoxW - innerPadLeft - innerPadRight);

  const isPortrait = height > width;
  let lines = buildWatermarkLines({ ...params, compact: isPortrait });

  const fontFamily = '"AERO Sans", "Helvetica Neue", Arial, "PingFang SC", sans-serif';
  let fontSize = Math.max(14, Math.round((isPortrait ? 20 : 21) * scale));
  const minFontSize = Math.max(11, Math.round(12 * scale));

  ctx.save();
  const measureMax = size => {
    ctx.font = `600 ${size}px ${fontFamily}`;
    return lines.reduce((maxWidthSoFar, line) => Math.max(maxWidthSoFar, ctx.measureText(line).width), 0);
  };

  if (!isPortrait && lines.length === 1 && measureMax(fontSize) > maxTextW) {
    lines = buildWatermarkLines({ ...params, compact: true });
  }

  let textW = measureMax(fontSize);
  while (textW > maxTextW && fontSize > minFontSize) {
    fontSize -= 1;
    textW = measureMax(fontSize);
  }

  const lineHeight = Math.round(fontSize * 1.42);
  const boxW = Math.min(maxBoxW, Math.ceil(textW) + innerPadLeft + innerPadRight);
  const boxH = innerPadY * 2 + lineHeight * lines.length;
  const stampX = padX;
  const stampY = height - padY - boxH;

  ctx.fillStyle = 'rgba(11, 14, 19, 0.80)';
  ctx.strokeStyle = 'rgba(224, 43, 40, 0.78)';
  ctx.lineWidth = Math.max(1.5, 2 * scale);
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(stampX, stampY, boxW, boxH, radius);
  else ctx.rect(stampX, stampY, boxW, boxH);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = '#e02b28';
  ctx.fillRect(stampX + Math.round(11 * scale), stampY + Math.round(12 * scale), accentW, Math.max(12, boxH - Math.round(24 * scale)));

  ctx.fillStyle = '#edf1f6';
  ctx.textBaseline = 'middle';
  ctx.font = `600 ${fontSize}px ${fontFamily}`;
  const textX = stampX + innerPadLeft;
  const availableTextW = boxW - innerPadLeft - innerPadRight;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const centerY = stampY + innerPadY + lineHeight * (lineIndex + 0.5);
    ctx.fillText(lines[lineIndex], textX, centerY, availableTextW);
  }
  ctx.restore();
}

function renderTransparentToCanvas({
  renderer,
  scene,
  camera,
  targetW,
  targetH,
  underCar,
  renderTransparentFrame,
}) {
  const maxSamples = renderer.capabilities?.maxSamples || 0;
  const rtLinear = new THREE.WebGLRenderTarget(targetW, targetH, {
    format: THREE.RGBAFormat,
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: true,
    stencilBuffer: false,
    samples: Math.min(4, maxSamples),
  });
  const rtOut = new THREE.WebGLRenderTarget(targetW, targetH, {
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthBuffer: false,
    stencilBuffer: false,
  });

  const blitScene = new THREE.Scene();
  const blitCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const blitGeo = new THREE.PlaneGeometry(2, 2);
  const blitMat = new THREE.ShaderMaterial({
    uniforms: {
      tDiffuse: { value: rtLinear.texture },
      uExposure: { value: renderer.toneMappingExposure ?? 1.0 },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D tDiffuse;
      uniform float uExposure;
      varying vec2 vUv;

      vec3 neutralToneMap(vec3 color) {
        const float StartCompression = 0.8 - 0.04;
        const float Desaturation = 0.15;
        color *= uExposure;
        float minChannel = min(color.r, min(color.g, color.b));
        float offset = minChannel < 0.08 ? minChannel - 6.25 * minChannel * minChannel : 0.04;
        color -= offset;
        float peak = max(color.r, max(color.g, color.b));
        if (peak < StartCompression) return max(color, vec3(0.0));
        float span = 1.0 - StartCompression;
        float newPeak = 1.0 - span * span / (peak + span - StartCompression);
        color *= newPeak / peak;
        float desat = 1.0 - 1.0 / (Desaturation * (peak - newPeak) + 1.0);
        return clamp(mix(color, vec3(newPeak), desat), 0.0, 1.0);
      }

      vec3 linearToSrgb(vec3 lin) {
        vec3 lo = lin * 12.92;
        vec3 hi = 1.055 * pow(max(lin, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
        return mix(lo, hi, step(vec3(0.0031308), lin));
      }

      void main() {
        vec4 texel = texture2D(tDiffuse, vUv);
        float alpha = clamp(texel.a, 0.0, 1.0);
        vec3 rgb = alpha > 1e-4 ? texel.rgb / alpha : vec3(0.0);
        rgb = linearToSrgb(neutralToneMap(max(rgb, vec3(0.0))));
        gl_FragColor = vec4(rgb, alpha);
      }
    `,
    depthTest: false,
    depthWrite: false,
    transparent: false,
    blending: THREE.NoBlending,
  });
  const blitMesh = new THREE.Mesh(blitGeo, blitMat);
  blitScene.add(blitMesh);

  try {
    scene.background = null;
    renderer.autoClear = true;
    renderer.setClearColor(0x000000, 0);
    renderer.setRenderTarget(rtLinear);
    renderer.clear(true, true, false);
    if (typeof renderTransparentFrame === 'function') {
      renderTransparentFrame(targetW, targetH, underCar, rtLinear);
    } else {
      renderer.render(scene, camera);
    }

    renderer.setRenderTarget(rtOut);
    renderer.clear(true, false, false);
    renderer.render(blitScene, blitCamera);

    const pixels = new Uint8Array(targetW * targetH * 4);
    renderer.readRenderTargetPixels(rtOut, 0, 0, targetW, targetH, pixels);

    const outCanvas = document.createElement('canvas');
    outCanvas.width = targetW;
    outCanvas.height = targetH;
    const ctx = outCanvas.getContext('2d');
    const imgData = ctx.createImageData(targetW, targetH);
    const dst = imgData.data;
    const rowBytes = targetW * 4;
    for (let rowIndex = 0; rowIndex < targetH; rowIndex++) {
      const srcRow = (targetH - 1 - rowIndex) * rowBytes;
      const dstRow = rowIndex * rowBytes;
      dst.set(pixels.subarray(srcRow, srcRow + rowBytes), dstRow);
    }
    ctx.putImageData(imgData, 0, 0);
    return { outCanvas, ctx };
  } finally {
    rtLinear.dispose();
    rtOut.dispose();
    blitGeo.dispose();
    blitMat.dispose();
  }
}

export async function capturePhoto2K({
  renderer,
  scene,
  camera,
  worlds,
  state,
  forces,
  peerForces = null,
  peerState = null,
  withWatermark = true,
  underCar = false,
  renderFrame = null,
  renderTransparentFrame = null,
  splitLabel = null,
  splitRatio = null,
  leftCar = null,
  rightCar = null,
  leftIsMain = null,
  resolution = photoOptions.resolution,
  aspect = photoOptions.aspect,
  transparent = photoOptions.transparent,
  focalLength = photoOptions.focalLength,
  download = true,
  onRestore,
}) {
  const maxTex = renderer?.capabilities?.maxTextureSize || 4096;
  const dims = resolvePhotoDimensions(resolution, aspect, maxTex);
  const targetW = dims.width;
  const targetH = dims.height;
  const useTransparent = Boolean(transparent);
  const focalMm = focalLength === null || focalLength === 'auto' ? null : Number(focalLength);
  const targetFov = focalLengthToFov(focalMm);

  const prevAspect = camera.aspect;
  const prevFov = camera.fov;
  const prevPixelRatio = renderer.getPixelRatio();
  const prevSize = new THREE.Vector2();
  renderer.getSize(prevSize);
  const prevRenderTarget = renderer.getRenderTarget();
  const prevClearColor = new THREE.Color();
  renderer.getClearColor(prevClearColor);
  const prevClearAlpha = renderer.getClearAlpha();
  const prevAutoClear = renderer.autoClear;
  const prevBg = scene.background;

  let outCanvas = null;
  let ctx = null;
  try {
    camera.aspect = targetW / targetH;
    if (targetFov != null) camera.fov = targetFov;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(1);

    if (useTransparent) {
      ({ outCanvas, ctx } = renderTransparentToCanvas({
        renderer,
        scene,
        camera,
        targetW,
        targetH,
        underCar,
        renderTransparentFrame,
      }));
    } else {
      renderer.setSize(targetW, targetH, false);
      worlds?.resize?.(targetW, targetH);
      if (renderFrame) {
        renderFrame(targetW, targetH, underCar);
      } else {
        worlds?.render?.(camera, scene, !underCar);
        renderer.render(scene, camera);
      }
      outCanvas = document.createElement('canvas');
      outCanvas.width = targetW;
      outCanvas.height = targetH;
      ctx = outCanvas.getContext('2d');
      ctx.drawImage(renderer.domElement, 0, 0, targetW, targetH);
    }
  } finally {
    camera.aspect = prevAspect;
    camera.fov = prevFov;
    camera.updateProjectionMatrix();
    renderer.setRenderTarget(prevRenderTarget);
    renderer.setClearColor(prevClearColor, prevClearAlpha);
    renderer.autoClear = prevAutoClear;
    scene.background = prevBg;
    renderer.setPixelRatio(prevPixelRatio);
    if (prevSize.x > 0 && prevSize.y > 0) {
      renderer.setSize(prevSize.x, prevSize.y, false);
      worlds?.resize?.(prevSize.x, prevSize.y);
    }
    onRestore?.();
  }

  if (!outCanvas || !ctx) return null;

  if (splitRatio != null) {
    const splitX = Math.round(targetW * splitRatio);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.fillRect(splitX - 1, 0, 2, targetH);
  }
  if (withWatermark) {
    drawTelemetryStamp(ctx, targetW, targetH, {
      state,
      forces,
      peerForces,
      peerState,
      splitLabel,
      splitRatio,
      leftCar,
      rightCar,
      leftIsMain,
      focalLength: targetFov != null ? focalMm : null,
    });
  }

  const blob = await new Promise(resolve => outCanvas.toBlob(resolve, 'image/png'));
  if (!blob) return null;

  const isSplit = Boolean(splitLabel) || splitRatio != null;
  let tag = state?.model || 'rb16b';
  if (isSplit) {
    const splitInfo = parseSplitSides({
      splitLabel,
      stateModel: state?.model,
      peerModel: peerState?.model,
      leftCar,
      rightCar,
      leftIsMain,
    });
    tag = splitInfo.isBaseline ? `${splitInfo.left}-baseline` : `${splitInfo.left}-vs-${splitInfo.right}`;
  }

  const aspectSlug = dims.aspect === '16:9' ? '' : `-${dims.aspect.replace(':', 'x')}`;
  const alphaSlug = useTransparent ? '-alpha' : '';
  const focalSlug = targetFov != null ? `-${focalMm}mm` : '';
  const filename = `redbull-${tag}-${Math.round(Number(state?.groundSpeed) || 0)}kmh-${dims.resolution}${aspectSlug}${focalSlug}${alphaSlug}.png`;

  if (download && typeof document !== 'undefined') {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  return {
    width: targetW,
    height: targetH,
    bytes: blob.size,
    filename,
    resolution: dims.resolution,
    aspect: dims.aspect,
    transparent: useTransparent,
    focalLength: targetFov != null ? focalMm : null,
  };
}

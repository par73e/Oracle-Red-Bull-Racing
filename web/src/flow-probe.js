import * as T from 'three';

const _ndc = new T.Vector2();
const _world = new T.Vector3();
const _local = new T.Vector3();
const _invMat = new T.Matrix4();
const _invRot = new T.Matrix3();
const _plane = new T.Plane();
const _hit = new T.Vector3();
const _dir = new T.Vector3();
const _viewDir = new T.Vector3();
const _localNorm = new T.Vector3();
const _localView = new T.Vector3();

const RING_OUTER_RADIUS_M = 0.046;
const TARGET_RING_RADIUS_PX = 9.0; // Crisp ~18 px diameter regardless of zoom distance

export class FlowProbe {
  constructor(parent, overlayEl, options = {}) {
    this.parent = parent;
    this.overlay = overlayEl;
    this.slot = options.slot === 'B' ? 'B' : 'A';
    this.showSlotBadge = Boolean(options.showSlotBadge);
    this.enabled = false;
    this.pinned = false;
    this.pinnedRequest = null;
    this.lastResult = null;
    this.baseArrowLen = 0.34;
    this.raycaster = new T.Raycaster();
    this.raycaster.firstHitOnly = true;

    this.group = new T.Group();
    this.group.name = this.slot === 'B' ? 'VIRTUAL_PITOT_PROBE_B' : 'VIRTUAL_PITOT_PROBE';
    this.group.visible = false;
    parent?.add(this.group);

    this.markerGroup = new T.Group();
    this.group.add(this.markerGroup);

    const ringColor = options.ringColor ?? (this.slot === 'B' ? 0xffb84d : 0x38e8ff);
    const arrowColor = options.arrowColor ?? (this.slot === 'B' ? 0xff6b35 : 0xff5a57);
    const ring = new T.Mesh(
      new T.RingGeometry(0.030, RING_OUTER_RADIUS_M, 28),
      new T.MeshBasicMaterial({ color: ringColor, side: T.DoubleSide, transparent: true, opacity: 0.94, depthTest: false }),
    );
    ring.renderOrder = 10;
    this.ring = ring;
    this.markerGroup.add(ring);

    const core = new T.Mesh(
      new T.SphereGeometry(0.015, 14, 14),
      new T.MeshBasicMaterial({ color: 0xffffff, depthTest: false }),
    );
    core.renderOrder = 11;
    this.core = core;
    this.markerGroup.add(core);

    this.arrow = new T.ArrowHelper(new T.Vector3(0, 0, -1), new T.Vector3(0, 0, 0), 0.34, arrowColor, 0.088, 0.05);
    this.arrow.renderOrder = 10;
    this.group.add(this.arrow);
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    if (!this.enabled) {
      this.pinned = false;
      this.pinnedRequest = null;
      this.clearResult();
    }
  }

  clearResult() {
    this.lastResult = null;
    this.group.visible = false;
    if (this.overlay) this.overlay.hidden = true;
  }

  unpin() {
    this.pinned = false;
    this.pinnedRequest = null;
  }

  /**
   * Returns screen distance (px) between a click and the currently pinned marker,
   * so clicking elsewhere directly re-pins while clicking the same marker unpins.
   */
  isNearPinnedScreen(clientX, clientY, camera, viewportEl, radiusPx = 26) {
    if (!this.pinned || !this.group.visible || !camera || !viewportEl) return false;
    this.parent.updateMatrixWorld(true);
    _world.copy(this.group.position).applyMatrix4(this.parent.matrixWorld).project(camera);
    if (_world.z < -1 || _world.z > 1) return false;
    const rect = viewportEl.getBoundingClientRect();
    const px = rect.left + (_world.x * 0.5 + 0.5) * rect.width;
    const py = rect.top + (-_world.y * 0.5 + 0.5) * rect.height;
    return Math.hypot(clientX - px, clientY - py) <= radiusPx;
  }

  pickPoint({ clientX, clientY, domElement, camera, rig, slice }) {
    if (!this.enabled || !domElement || !camera) return null;
    const rect = domElement.getBoundingClientRect();
    _ndc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(_ndc, camera);
    this.parent.updateMatrixWorld(true);
    _invMat.copy(this.parent.matrixWorld).invert();
    _invRot.setFromMatrix4(_invMat);

    // 1. Prefer intersecting active PIV slice plane (WYSIWYG probing on slice; no marching into solid cutouts)
    if (slice?.group?.visible) {
      const hits = this.raycaster.intersectObject(slice.mesh, false);
      if (hits.length) {
        _local.copy(hits[0].point).applyMatrix4(_invMat);
        return { point: [_local.x, _local.y, _local.z], allowMarch: false };
      }
    }

    // 2. Intersect car mesh: offset slightly outward & send oriented normal + viewDir for robust near-wall marching
    if (rig?.model) {
      const hits = this.raycaster.intersectObject(rig.model, true);
      if (hits.length) {
        const hit = hits[0];
        _world.copy(hit.point);
        _viewDir.copy(camera.position).sub(_world).normalize();
        if (hit.face?.normal) {
          _dir.copy(hit.face.normal).transformDirection(hit.object.matrixWorld).normalize();
          // Ensure double-sided/inverted face normals always face OUTWARD toward the viewer
          if (_dir.dot(_viewDir) < 0) _dir.negate();
        } else {
          _dir.copy(_viewDir);
        }
        _world.addScaledVector(_dir, 0.045);
        _local.copy(_world).applyMatrix4(_invMat);
        _localNorm.copy(_dir).applyMatrix3(_invRot).normalize();
        _localView.copy(_viewDir).applyMatrix3(_invRot).normalize();
        return {
          point: [_local.x, Math.max(0.035, _local.y), _local.z],
          normal: [_localNorm.x, _localNorm.y, _localNorm.z],
          viewDir: [_localView.x, _localView.y, _localView.z],
          allowMarch: true,
        };
      }
    }

    // 3. Fallback horizontal mid-car plane (y = 0.48 m) in world space
    _plane.setFromNormalAndCoplanarPoint(new T.Vector3(0, 1, 0), new T.Vector3(0, 0.48, 0));
    if (this.raycaster.ray.intersectPlane(_plane, _hit)) {
      _local.copy(_hit).applyMatrix4(_invMat);
      if (Math.abs(_local.x) <= 4.4 && _local.z >= -8.8 && _local.z <= 5.4) {
        return { point: [_local.x, 0.48, _local.z], allowMarch: false };
      }
    }
    return null;
  }

  applyResult(result, refSpeedMps, carLabel = null) {
    if (!this.enabled) return;
    if (!result?.valid) {
      this.clearResult();
      return;
    }
    this.lastResult = { ...result, refSpeedMps, carLabel };
    const [posX, posY, posZ] = result.point;
    this.group.position.set(posX, posY, posZ);
    const [velX, velY, velZ] = result.velocity;
    const len = Math.hypot(velX, velY, velZ);
    if (len > 1e-4) {
      _dir.set(velX / len, velY / len, velZ / len);
      this.arrow.setDirection(_dir);
      this.baseArrowLen = T.MathUtils.clamp(0.18 + (len / Math.max(refSpeedMps, 10)) * 0.28, 0.18, 0.52);
      this.arrow.setLength(this.baseArrowLen, this.baseArrowLen * 0.26, this.baseArrowLen * 0.14);
      this.arrow.visible = true;
    } else {
      this.arrow.visible = false;
    }
    this.group.visible = true;
  }

  updateOverlay(camera, viewportEl, avoidRect = null) {
    if (!this.enabled || !this.group.visible || !this.lastResult || !this.overlay || !viewportEl) {
      if (this.overlay) this.overlay.hidden = true;
      return null;
    }
    this.parent.updateMatrixWorld(true);
    _world.copy(this.group.position).applyMatrix4(this.parent.matrixWorld);

    const dist = Math.max(0.2, camera.position.distanceTo(_world));
    const viewHeight = Math.max(1, viewportEl.clientHeight);
    const viewWidth = Math.max(1, viewportEl.clientWidth);
    const metersPerPx = (2 * dist * Math.tan(T.MathUtils.degToRad(camera.fov * 0.5))) / viewHeight;
    const markerScale = T.MathUtils.clamp((TARGET_RING_RADIUS_PX * metersPerPx) / RING_OUTER_RADIUS_M, 0.12, 1.45);
    this.markerGroup.scale.setScalar(markerScale);
    this.markerGroup.quaternion.copy(camera.quaternion);
    if (this.arrow.visible) {
      const arrowScale = T.MathUtils.clamp(dist / 5.4, 0.26, 1.35);
      const scaledLen = this.baseArrowLen * arrowScale;
      this.arrow.setLength(scaledLen, scaledLen * 0.27, scaledLen * 0.15);
    }

    _world.project(camera);
    if (_world.z > 1 || _world.z < -1) {
      this.overlay.hidden = true;
      return null;
    }
    const projX = (_world.x * 0.5 + 0.5) * viewWidth;
    const projY = (-_world.y * 0.5 + 0.5) * viewHeight;
    const res = this.lastResult;
    const ratio = res.refSpeedMps > 0.5 ? res.speedMps / res.refSpeedMps : 0;
    const ratioText = res.refSpeedMps > 0.5 ? `${ratio.toFixed(2)}× 来流` : '局部流动';
    const [posX, posY, posZ] = res.point;
    const slotBadge = this.showSlotBadge || this.slot === 'B' ? `<em class="probe-slot" data-slot="${this.slot}">${this.slot}</em>` : '';
    const contentKey = `${this.slot}|${this.showSlotBadge ? 1 : 0}|${res.carLabel || ''}|${Math.round(res.speedKmh)}|${res.speedMps.toFixed(1)}|${ratioText}|${res.yawDeg.toFixed(1)}|${posX.toFixed(2)}|${posY.toFixed(2)}|${posZ.toFixed(2)}|${this.pinned ? 1 : 0}`;
    if (this._lastHtmlKey !== contentKey) {
      this._lastHtmlKey = contentKey;
      const carBadge = res.carLabel ? `<em class="probe-car">${res.carLabel}</em>` : '';
      this.overlay.innerHTML =
        `<div class="probe-head">${slotBadge}${carBadge}<strong>${Math.round(res.speedKmh)} km/h</strong><span>${res.speedMps.toFixed(1)} m/s</span>`
        + (this.pinned ? '<em class="probe-pin">已钉住</em>' : '')
        + `</div><div class="probe-sub">${ratioText} · 偏转 ${res.yawDeg >= 0 ? '+' : ''}${res.yawDeg.toFixed(1)}°</div>`
        + `<div class="probe-coords">X ${posX.toFixed(2)} · Y ${posY.toFixed(2)} · Z ${posZ.toFixed(2)} m</div>`;
    }
    this.overlay.hidden = false;
    const boxWidth = this.overlay.offsetWidth || 190;
    const boxHeight = this.overlay.offsetHeight || 64;
    const minLeft = 12;
    const maxLeft = Math.max(12, viewWidth - boxWidth - 12);
    const minTop = 64;
    const maxTop = Math.max(64, viewHeight - boxHeight - 82);
    let posLeft = projX + 16;
    let posTop = projY - boxHeight * 0.55;
    if (posLeft + boxWidth > viewWidth - 12) posLeft = projX - boxWidth - 16;
    if (posTop < 64) posTop = projY + 16;
    posLeft = T.MathUtils.clamp(posLeft, minLeft, maxLeft);
    posTop = T.MathUtils.clamp(posTop, minTop, maxTop);

    if (avoidRect) {
      const gap = 8;
      const overlaps = (leftVal, topVal) => !(
        leftVal + boxWidth + gap <= avoidRect.left
        || leftVal >= avoidRect.right + gap
        || topVal + boxHeight + gap <= avoidRect.top
        || topVal >= avoidRect.bottom + gap
      );
      if (overlaps(posLeft, posTop)) {
        const candidates = [
          [posLeft, T.MathUtils.clamp(avoidRect.bottom + gap, minTop, maxTop)],
          [posLeft, T.MathUtils.clamp(avoidRect.top - boxHeight - gap, minTop, maxTop)],
          [T.MathUtils.clamp(avoidRect.right + gap, minLeft, maxLeft), posTop],
          [T.MathUtils.clamp(avoidRect.left - boxWidth - gap, minLeft, maxLeft), posTop],
        ];
        for (const [candLeft, candTop] of candidates) {
          if (!overlaps(candLeft, candTop)) {
            posLeft = candLeft;
            posTop = candTop;
            break;
          }
        }
      }
    }

    const finalLeft = Math.round(posLeft);
    const finalTop = Math.round(posTop);
    this.overlay.style.transform = `translate3d(${finalLeft}px, ${finalTop}px, 0)`;
    return {
      left: finalLeft,
      top: finalTop,
      right: finalLeft + boxWidth,
      bottom: finalTop + boxHeight,
      width: boxWidth,
      height: boxHeight,
    };
  }

  dispose() {
    this.group.parent?.remove(this.group);
    this.ring?.geometry?.dispose?.();
    this.ring?.material?.dispose?.();
    this.core?.geometry?.dispose?.();
    this.core?.material?.dispose?.();
    this.arrow?.dispose?.();
  }
}

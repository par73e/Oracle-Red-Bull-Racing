import * as THREE from 'three';

const SATIN_PAINT_MATS = new Set([
  'rb_paint', 'redbull_paint', 'redbull_detail', 'rb_number',
  'redbull_number_33', 'driver_number', 'generics', 'RB19_Paint_Satin_Atlas',
]);
const BARE_CARBON_MATS = new Set([
  'redbull_carbon1', 'redbull_carbon2', 'toro_rosso_carbon4',
  'AERO_DRS_Woven_Carbon', 'RB19_Carbon_Atlas', 'AERO_Carbon_Satin',
]);
const ALLOY_TRIM_MATS = new Set([
  'AERO_DRS_Machined_Gland', 'AERO_DRS_Anodized_Alloy', 'AERO_Actuator_Alloy',
  'RB16B_Exhaust_HeatAlloy', 'RB19_Exhaust_HeatAlloy', 'RB19_Exhaust_HeatTint',
]);

export function bakeCustomPmrem(pmrem, kind) {
  const envScene = new THREE.Scene();
  const disposables = [];
  const addMesh = (geo, mat, pos, lookAtOrigin = false) => {
    const mesh = new THREE.Mesh(geo, mat);
    if (pos) mesh.position.set(...pos);
    if (lookAtOrigin) mesh.lookAt(0, 0, 0);
    envScene.add(mesh);
    disposables.push(geo, mat);
    return mesh;
  };
  if (kind === 'studio') {
    addMesh(
      new THREE.SphereGeometry(22, 32, 16),
      new THREE.MeshBasicMaterial({ color: '#d9dde2', side: THREE.BackSide, toneMapped: false }),
    );
    // Overhead softbox (6 x 2.5 m, HDR x8.0)
    addMesh(
      new THREE.PlaneGeometry(6, 2.5),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(8, 8, 8), side: THREE.DoubleSide, toneMapped: false }),
      [0, 7.5, 0],
      true,
    );
    // Left & right vertical strip lights (0.6 x 4 m, HDR x4.0)
    for (const side of [-1, 1]) {
      const strip = addMesh(
        new THREE.PlaneGeometry(0.6, 4),
        new THREE.MeshBasicMaterial({ color: new THREE.Color(4, 4, 4), side: THREE.DoubleSide, toneMapped: false }),
        [side * 8.5, 2.8, 1.5],
      );
      strip.lookAt(0, 2.8, 1.5);
    }
    // Rear horizon strip light (10 x 0.35 m, HDR x2.5)
    const horizon = addMesh(
      new THREE.PlaneGeometry(10, 0.35),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(2.5, 2.5, 2.5), side: THREE.DoubleSide, toneMapped: false }),
      [0, 1.3, -9.5],
    );
    horizon.lookAt(0, 1.3, 0);
    // Grounded bounce floor card
    const groundCard = addMesh(
      new THREE.PlaneGeometry(28, 28),
      new THREE.MeshBasicMaterial({ color: '#9aa2ac', side: THREE.DoubleSide, toneMapped: false }),
      [0, -2.5, 0],
    );
    groundCard.rotation.x = -Math.PI / 2;
  } else {
    addMesh(
      new THREE.SphereGeometry(22, 32, 16),
      new THREE.MeshBasicMaterial({ color: '#14191e', side: THREE.BackSide, toneMapped: false }),
    );
    // Twin Z-axis cool-white overhead tunnel light banks (0.45 x 12 m, #e8f0ff x5.0)
    for (const side of [-1, 1]) {
      const bank = addMesh(
        new THREE.PlaneGeometry(0.45, 12),
        new THREE.MeshBasicMaterial({ color: new THREE.Color(0.91 * 5, 0.94 * 5, 1.0 * 5), side: THREE.DoubleSide, toneMapped: false }),
        [side * 3.6, 7.0, 0],
      );
      bank.rotation.x = Math.PI / 2;
    }
    // Subtle center spine strip for crisp canopy/nose highlight
    const centerStrip = addMesh(
      new THREE.PlaneGeometry(0.25, 10),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(0.86 * 2.8, 0.91 * 2.8, 1.0 * 2.8), side: THREE.DoubleSide, toneMapped: false }),
      [0, 8.2, 0],
    );
    centerStrip.rotation.x = Math.PI / 2;
    // Floor reflection deck
    const deck = addMesh(
      new THREE.PlaneGeometry(28, 28),
      new THREE.MeshBasicMaterial({ color: '#20262c', side: THREE.DoubleSide, toneMapped: false }),
      [0, -2.5, 0],
    );
    deck.rotation.x = -Math.PI / 2;
  }
  const target = pmrem.fromScene(envScene, 0.02);
  for (const d of disposables) d.dispose();
  return target;
}

export function disposeContactShadow(mesh) {
  if (!mesh) return;
  mesh.parent?.remove(mesh);
  mesh.geometry?.dispose();
  mesh.material?.map?.dispose();
  mesh.material?.dispose();
}

export function createIndoorContactShadow(config) {
  const W = 4.2, L = 7.2, cw = 256, ch = 512;
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');
  const stamp = (x, z, rx, rz, alpha) => {
    ctx.save();
    ctx.translate(((x + W / 2) / W) * cw, ((z + L / 2) / L) * ch);
    ctx.scale((rx / W) * cw, (rz / L) * ch);
    const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    grad.addColorStop(0, `rgba(6, 10, 16, ${alpha})`);
    grad.addColorStop(0.58, `rgba(6, 10, 16, ${(alpha * 0.48).toFixed(3)})`);
    grad.addColorStop(1, 'rgba(6, 10, 16, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(-1, -1, 2, 2);
    ctx.restore();
  };
  // Soft underbody chassis ambient-occlusion shadow
  stamp(0, -0.12, 0.86, 2.35, 0.32);
  // Per-wheel contact patches anchored to each car's exact wheelbase & track
  const w = config?.wheels || {};
  const wheelEntries = [
    [w.FL?.center || [0.80, 0.35, 1.50], 0.28, 0.44],
    [w.FR?.center || [-0.80, 0.35, 1.50], 0.28, 0.44],
    [w.RL?.center || [0.79, 0.35, -2.00], 0.33, 0.48],
    [w.RR?.center || [-0.79, 0.35, -2.00], 0.33, 0.48],
  ];
  for (const [center, rx, rz] of wheelEntries) {
    stamp(center[0], center[2], rx, rz, 0.85);
  }
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const geo = new THREE.PlaneGeometry(W, L);
  geo.rotateX(-Math.PI / 2);
  const mat = new THREE.MeshBasicMaterial({
    map,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'CAR_CONTACT_SHADOW';
  mesh.position.y = -0.001;
  mesh.renderOrder = 1;
  return mesh;
}

function upgradeToPhysical(src, overrides) {
  const next = new THREE.MeshPhysicalMaterial({
    name: src.name,
    color: src.color?.clone(),
    map: src.map,
    normalMap: src.normalMap,
    normalScale: src.normalScale?.clone(),
    roughnessMap: src.roughnessMap,
    metalnessMap: src.metalnessMap,
    aoMap: src.aoMap,
    aoMapIntensity: src.aoMapIntensity,
    emissive: src.emissive?.clone(),
    emissiveMap: src.emissiveMap,
    emissiveIntensity: src.emissiveIntensity,
    alphaMap: src.alphaMap,
    transparent: src.transparent,
    opacity: src.opacity,
    alphaTest: src.alphaTest,
    depthWrite: src.depthWrite,
    depthTest: src.depthTest,
    side: src.side,
    vertexColors: src.vertexColors,
    roughness: src.roughness,
    metalness: src.metalness,
  });
  Object.assign(next, overrides);
  return next;
}

export function tuneCarMaterial(id, m, cache, maxAnisotropy = 8) {
  if (!m) return m;
  if (cache.has(m)) return cache.get(m);
  const name = m.name || '';
  if (id === 'rb16b' && (name === 'gp21_cinture.001' || name === 'chrome.001')) {
    m.transparent = false;
    m.depthWrite = true;
  }
  let out = m;
  if (SATIN_PAINT_MATS.has(name)) {
    out = upgradeToPhysical(m, {
      roughness: 0.52,
      metalness: 0.0,
      clearcoat: 0.18,
      clearcoatRoughness: 0.38,
      envMapIntensity: 1.0,
    });
  } else if (BARE_CARBON_MATS.has(name)) {
    out = upgradeToPhysical(m, {
      roughness: 0.34,
      metalness: 0.0,
      clearcoat: 0.85,
      clearcoatRoughness: 0.10,
      envMapIntensity: 1.15,
    });
    if (out.normalMap && out.normalScale) out.normalScale.multiplyScalar(0.6);
  } else if (name === 'tread_medium') {
    out = upgradeToPhysical(m, {
      roughness: 0.90,
      metalness: 0.0,
      envMapIntensity: 0.35,
      sheen: 0.18,
      sheenRoughness: 0.82,
    });
    out.color?.multiplyScalar(0.58);
  } else if (name === 'sidewall' || name === 'RB19_Rubber_Atlas') {
    out = upgradeToPhysical(m, {
      roughness: 0.88,
      metalness: 0.0,
      envMapIntensity: 0.32,
      sheen: 0.16,
      sheenRoughness: 0.85,
    });
    out.color?.multiplyScalar(0.84);
  } else if (name === 'redbull_wheel_hub') {
    m.metalness = 0.90;
    m.roughness = 0.30;
    m.envMapIntensity = 1.15;
    m.color?.set('#5a6068');
  } else if (name === 'RB19_Wheel_Atlas') {
    m.metalness = 0.35;
    m.roughness = 0.28;
    m.envMapIntensity = 1.05;
  } else if (name === 'chrome.001') {
    m.metalness = 1.0;
    m.roughness = 0.18;
    m.envMapIntensity = 1.2;
  } else if (name === 'redbull_mirror_left' || name === 'redbull_mirror_right') {
    m.metalness = 1.0;
    m.roughness = 0.08;
    m.envMapIntensity = 1.3;
  } else if (name === 'AERO_DRS_Polished_Piston') {
    m.metalness = 1.0;
    m.roughness = 0.16;
    m.envMapIntensity = 1.2;
  } else if (ALLOY_TRIM_MATS.has(name)) {
    m.envMapIntensity = 1.15;
  }
  const maxAniso = Math.min(maxAnisotropy || 8, 8);
  for (const value of Object.values(out)) {
    if (value?.isTexture) value.anisotropy = maxAniso;
  }
  cache.set(m, out);
  if (out !== m) m.dispose();
  return out;
}

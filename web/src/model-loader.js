import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { cachedArrayBuffer } from './asset-cache.js';
import { bindRig } from './rig.js';
import { tuneCarMaterial } from './materials.js';

export function getModelUrl(config) {
  const modelFile = config.web_file || config.file;
  const modelVersion = config.web_revision || config.revision || config.web_glb_bytes || config.glb_bytes;
  return `${modelFile}?v=${modelVersion}`;
}

export function disposeModel(model) {
  if (!model) return;
  const materials = new Set();
  const textures = new Set();
  model.traverse(o => {
    o.geometry?.dispose();
    if (o.material) {
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) materials.add(m);
    }
  });
  for (const m of materials) {
    for (const value of Object.values(m)) if (value?.isTexture) textures.add(value);
    m.dispose();
  }
  textures.forEach(t => t.dispose());
}

export async function parsePreparedCarModel({
  loader,
  id,
  config,
  maxAnisotropy = 8,
  onProgress = null,
  signal,
}) {
  const modelUrl = getModelUrl(config);
  const expectedBytes = config.web_glb_bytes || config.glb_bytes || 0;
  const [buffer] = await Promise.all([
    cachedArrayBuffer(modelUrl, {
      signal,
      onProgress: (loadedBytes, headerTotal) => {
        onProgress?.(loadedBytes, expectedBytes || headerTotal);
      },
    }),
    MeshoptDecoder.ready,
  ]);
  signal?.throwIfAborted();
  const loaded = await loader.parseAsync(buffer, '/');
  if (signal?.aborted) {
    disposeModel(loaded.scene);
    signal.throwIfAborted();
  }
  if (id === 'rb16b') {
    const unfastenedHarness = [];
    loaded.scene.traverse(o => {
      if (o.isMesh && o.name.startsWith('CINTURE_OFF_')) unfastenedHarness.push(o);
    });
    unfastenedHarness.forEach(o => o.removeFromParent());
  }
  const nextRig = bindRig(loaded.scene, config);
  const materialCache = new Map();
  loaded.scene.traverse(o => {
    if (o.isMesh) {
      o.castShadow = true;
      o.receiveShadow = true;
      if (o.geometry.attributes.position.count > 30) o.geometry.computeBoundsTree();
      if (Array.isArray(o.material)) {
        o.material = o.material.map(m => tuneCarMaterial(id, m, materialCache, maxAnisotropy));
      } else if (o.material) {
        o.material = tuneCarMaterial(id, o.material, materialCache, maxAnisotropy);
      }
    }
  });
  return { scene: loaded.scene, rig: nextRig, modelUrl };
}

import * as THREE from 'three';

function nextCapacity(required, current) {
  if (current <= 0) return Math.max(required, 64);
  let capacity = current;
  while (capacity < required) capacity = Math.ceil(capacity * 1.5);
  return capacity;
}

export function clearReusableGeometry(geometry) {
  if (!geometry) return;
  geometry.setDrawRange(0, 0);
}

export function updateReusableGeometry(geometry, attributes, itemSizes, vertexCount) {
  const entries = Object.entries(itemSizes);
  if (!attributes || !entries.length || !Number.isInteger(vertexCount) || vertexCount <= 0) {
    clearReusableGeometry(geometry);
    return { geometry, valid: false, reused: false, vertexCount: 0 };
  }
  for (const [attrName, itemSize] of entries) {
    const sourceArray = attributes[attrName];
    if (!sourceArray || sourceArray.length !== vertexCount * itemSize) {
      clearReusableGeometry(geometry);
      return { geometry, valid: false, reused: false, vertexCount: 0 };
    }
  }

  let canReuse = Boolean(geometry);
  if (canReuse) {
    const existingNames = Object.keys(geometry.attributes);
    if (existingNames.length !== entries.length) {
      canReuse = false;
    } else {
      for (const [attrName, itemSize] of entries) {
        const existingAttr = geometry.getAttribute(attrName);
        if (!existingAttr || existingAttr.itemSize !== itemSize || existingAttr.count < vertexCount) {
          canReuse = false;
          break;
        }
      }
    }
  }

  if (canReuse) {
    for (const [attrName, itemSize] of entries) {
      const sourceArray = attributes[attrName];
      const existingAttr = geometry.getAttribute(attrName);
      const elementCount = vertexCount * itemSize;
      existingAttr.array.set(sourceArray, 0);
      existingAttr.clearUpdateRanges();
      existingAttr.addUpdateRange(0, elementCount);
      existingAttr.needsUpdate = true;
    }
    geometry.setDrawRange(0, vertexCount);
    return { geometry, valid: true, reused: true, vertexCount };
  }

  const currentCount = geometry?.getAttribute(entries[0][0])?.count ?? 0;
  const capacity = nextCapacity(vertexCount, currentCount);
  const nextGeometry = new THREE.BufferGeometry();
  for (const [attrName, itemSize] of entries) {
    const sourceArray = attributes[attrName];
    const backing = new Float32Array(capacity * itemSize);
    backing.set(sourceArray, 0);
    const attribute = new THREE.BufferAttribute(backing, itemSize);
    attribute.setUsage(THREE.DynamicDrawUsage);
    nextGeometry.setAttribute(attrName, attribute);
  }
  nextGeometry.setDrawRange(0, vertexCount);
  geometry?.dispose?.();
  return { geometry: nextGeometry, valid: true, reused: false, vertexCount };
}

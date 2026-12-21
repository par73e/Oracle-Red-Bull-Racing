import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const cars = ['rb16b', 'rb19'];
const regions = new Set(['body', 'front-wing', 'sidepod', 'floor', 'diffuser', 'rear-wing', 'wheel']);
const publicFile = car => new URL(`../public/flow/${car}/`, import.meta.url);

function assertFiniteArray(values, label) {
  assert(Array.isArray(values), `${label} must be an array`);
  assert(values.every(Number.isFinite), `${label} contains a non-finite value`);
}
for (const car of cars) {
  const base = publicFile(car);
  const pressure = JSON.parse(await fs.readFile(new URL('surface-pressure.json', base), 'utf8'));
  assert.equal(pressure.car, car, `${car} pressure payload car mismatch`);
  assert.equal(pressure.reference?.speedKmh, 180, `${car} pressure reference speed must be 180 km/h`);
  assert.equal(pressure.reference?.yawDeg, 0, `${car} pressure reference yaw must be 0°`);
  assert.equal(pressure.reference?.drs, 0, `${car} pressure reference DRS must be closed`);
  assert(pressure.source?.solver?.includes('OpenFOAM'), `${car} pressure source must disclose OpenFOAM`);
  assert.equal(Object.keys(pressure.regionCodes || {}).length, 7, `${car} pressure region code count`);
  assert.equal(pressure.regions?.length, 7, `${car} pressure region summary count`);
  for (const region of pressure.regions) {
    assert(regions.has(region.id), `${car} unknown pressure region ${region.id}`);
    for (const key of ['areaM2', 'cpMean', 'cpMin', 'cpMax', 'polygonCount']) assert(Number.isFinite(region[key]), `${car} ${region.id}.${key} must be finite`);
  }
  const pressurePoints = Object.values(pressure.patches || {}).flatMap(patch => patch.points || []);
  assert(pressurePoints.length >= 1000, `${car} pressure point count is too small`);
  for (const [index, point] of pressurePoints.entries()) {
    assertFiniteArray(point, `${car} pressure point ${index}`);
    assert(point.length >= 5, `${car} pressure point ${index} must include region code`);
    assert(regions.has(pressure.regionCodes[String(point[4])]), `${car} pressure point ${index} has unknown region code`);
  }

  const vortex = JSON.parse(await fs.readFile(new URL('vortex-core.json', base), 'utf8'));
  assert.equal(vortex.car, car, `${car} vortex payload car mismatch`);
  assert.equal(vortex.reference?.speedKmh, 180, `${car} vortex reference speed must be 180 km/h`);
  assert.equal(vortex.reference?.yawDeg, 0, `${car} vortex reference yaw must be 0°`);
  assert(Number.isFinite(vortex.threshold) && vortex.threshold > 0, `${car} vortex threshold must be positive`);
  assert(vortex.source?.solver?.includes('OpenFOAM'), `${car} vortex source must disclose OpenFOAM`);
  assert(vortex.lines?.length >= 4, `${car} must expose at least four vortex lines`);
  for (const [lineIndex, line] of vortex.lines.entries()) {
    assert(line.length >= 2, `${car} vortex line ${lineIndex} is too short`);
    for (const [pointIndex, point] of line.entries()) {
      assertFiniteArray(point, `${car} vortex line ${lineIndex} point ${pointIndex}`);
      assert(point.length >= 5, `${car} vortex line ${lineIndex} point ${pointIndex} must include vorticity and sign`);
    }
  }
  console.log(`${car} analysis overlays OK: pressure=${pressurePoints.length} points, regions=${pressure.regions.length}, vortex=${vortex.lines.length} lines`);
}

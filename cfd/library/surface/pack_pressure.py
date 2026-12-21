"""Pack real OpenFOAM wall pressure samples into a small browser overlay.

The VTK files are created from the final reconstructed OpenFOAM wall patches.
The exporter keeps pressure coefficients and patch/region provenance explicit.
It does not synthesize wall shear when that field is absent from a case.
"""
from __future__ import annotations

import json
import math
import re
import sys
from collections import defaultdict
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[3]
CASES = ROOT / "cfd/library/cases"
PUBLIC = ROOT / "web/public/flow"
RHO = 1.225
U_REF = 50.0
Q_REF = 0.5 * U_REF * U_REF
PATCHES = ("body", "FL", "FR", "RL", "RR")
REGION_CODES = {name: i for i, name in enumerate(("body", "front-wing", "sidepod", "floor", "diffuser", "rear-wing", "wheel"))}


def numbers(lines, start, count):
    values = []
    i = start
    while len(values) < count and i < len(lines):
        values.extend(float(v) for v in lines[i].split())
        i += 1
    if len(values) < count:
        raise ValueError(f"expected {count} values, got {len(values)}")
    return np.asarray(values[:count], dtype=np.float64), i


def parse_vtk(path):
    lines = path.read_text().splitlines()
    points_line = next(i for i, line in enumerate(lines) if line.startswith("POINTS "))
    n_points = int(lines[points_line].split()[1])
    coords, after_points = numbers(lines, points_line + 1, n_points * 3)
    points = coords.reshape(-1, 3)
    poly_line = next(i for i, line in enumerate(lines) if line.startswith("POLYGONS "))
    n_poly = int(lines[poly_line].split()[1])
    polys_raw, after_poly = numbers(lines, poly_line + 1, int(lines[poly_line].split()[2]))
    polys_raw = polys_raw.astype(np.int64)
    polygons = []
    cursor = 0
    for _ in range(n_poly):
        n = int(polys_raw[cursor])
        polygons.append(polys_raw[cursor + 1:cursor + n + 1])
        cursor += n + 1
    point_data_line = next(i for i, line in enumerate(lines) if line.startswith("POINT_DATA "))
    field_line = next(i for i in range(point_data_line + 1, min(point_data_line + 5, len(lines))) if lines[i].startswith("p "))
    p_values, _ = numbers(lines, field_line + 1, n_points)
    return points, polygons, p_values


def region_for(point, patch):
    x, y, z = point
    ay = abs(y)
    if patch != "body":
        return "wheel"
    if x < -0.82 and z < 0.72:
        return "front-wing"
    if x > 1.65 and z > 0.62:
        return "rear-wing"
    if z < 0.22 and -1.35 < x < 2.65 and ay < 1.0:
        return "floor"
    if -0.45 < x < 1.55 and ay > 0.32 and z < 0.92:
        return "sidepod"
    if x > 1.05 and z < 0.58 and ay < 1.0:
        return "diffuser"
    return "body"


def pack_car(car):
    case = CASES / f"{car}-refined-base"
    vtk_root = case / "VTK"
    records = {}
    region_acc = defaultdict(lambda: {"area": 0.0, "weighted": 0.0, "cp": [], "count": 0})
    for patch in PATCHES:
        vtk = vtk_root / patch / "{}_1000.vtk".format(patch)
        if not vtk.exists():
            raise FileNotFoundError(vtk)
        points, polygons, p_values = parse_vtk(vtk)
        cp = p_values / Q_REF
        # Spatially stratified samples avoid dumping 180k raw points while keeping
        # the shape of the real wall field. Values are averaged inside each bin.
        bounds_min = points.min(axis=0)
        bounds_max = points.max(axis=0)
        span = np.maximum(bounds_max - bounds_min, 1e-6)
        bins = np.floor((points - bounds_min) / span * np.array([42, 14, 12])).astype(int)
        bins = np.clip(bins, 0, np.array([41, 13, 11]))
        grouped = {}
        for idx, key in enumerate(map(tuple, bins)):
            item = grouped.setdefault(key, [[], 0.0, np.zeros(3), defaultdict(int)])
            item[0].append(float(cp[idx]))
            item[1] += float(cp[idx])
            item[2] += points[idx]
            item[3][region_for(points[idx], patch)] += 1
        sample_rows = []
        for values, total, point_sum, region_counts in grouped.values():
            p = point_sum / len(values)
            region = max(region_counts, key=region_counts.get)
            sample_rows.append([round(float(-p[1]), 5), round(float(p[2]), 5), round(float(-p[0]), 5), round(total / len(values), 5), REGION_CODES[region]])
        # Integrate pressure coefficient over real VTK wall polygons for stable
        # region summaries. This is a pressure-only load summary, not total force.
        for poly in polygons:
            if len(poly) < 3:
                continue
            verts = points[poly]
            normal_area = np.zeros(3)
            for i in range(1, len(verts) - 1):
                normal_area += np.cross(verts[i] - verts[0], verts[i + 1] - verts[0]) * 0.5
            area = float(np.linalg.norm(normal_area))
            if area <= 1e-10:
                continue
            centroid = verts.mean(axis=0)
            cell_cp = float(cp[poly].mean())
            region = region_for(centroid, patch)
            acc = region_acc[region]
            acc["area"] += area
            acc["weighted"] += area * cell_cp
            acc["cp"].append(cell_cp)
            acc["count"] += 1
        records[patch] = {
            "points": sample_rows,
            "sampleCount": len(sample_rows),
            "rawPointCount": int(len(points)),
            "rawPolygonCount": int(len(polygons)),
            "bounds": [round(float(v), 5) for v in bounds_min.tolist() + bounds_max.tolist()],
        }
    regions = []
    for name in ("front-wing", "sidepod", "floor", "diffuser", "rear-wing", "wheel", "body"):
        acc = region_acc[name]
        if not acc["count"]:
            continue
        values = np.asarray(acc["cp"], dtype=float)
        regions.append({
            "id": name,
            "areaM2": round(acc["area"], 5),
            "cpMean": round(acc["weighted"] / max(acc["area"], 1e-9), 5),
            "cpMin": round(float(values.min()), 5),
            "cpMax": round(float(values.max()), 5),
            "polygonCount": int(acc["count"]),
        })
    output = {
        "version": 1,
        "car": car,
        "reference": {"speedKmh": 180, "speedMps": U_REF, "yawDeg": 0, "steerDeg": 0, "drs": 0, "rhoKgM3": RHO, "qKinematic": Q_REF},
        "source": {"solver": "OpenFOAM Foundation 14", "case": f"{car}-refined-base", "time": 1000, "fields": ["p"], "wallShearStress": "unavailable in reconstructed case"},
        "mapping": "CFD X downstream, Y right, Z up -> display (-Y, Z, -X)",
        "regionCodes": {str(value): key for key, value in REGION_CODES.items()},
        "patches": records,
        "regions": regions,
    }
    out = PUBLIC / car / "surface-pressure.json"
    out.write_text(json.dumps(output, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(car, "->", out, "samples", sum(r["sampleCount"] for r in records.values()), "regions", len(regions))


if __name__ == "__main__":
    for car in ("rb16b", "rb19"):
        pack_car(car)

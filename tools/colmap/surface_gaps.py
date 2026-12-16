"""Measure 10 cm occupancy on a triangulated exterior proxy and emit native infill targets (ENU metres)."""

import argparse
import json
from pathlib import Path

import numpy as np

from view_pairing import read_triangles


def cloud_xyz(path):
    # Use COLMAP's PLY reader for the same dense files accepted by the preview exporter.
    import pycolmap

    model = pycolmap.Reconstruction()
    model.import_PLY(path)
    size = model.num_points3D()
    if not size:
        raise ValueError("Empty cloud")
    xyz = np.empty((size, 3))
    for i, point in enumerate(model.points3D.values()):
        xyz[i] = point.xyz
    if not np.isfinite(xyz).all():
        raise ValueError("Non-finite cloud coordinates")
    return xyz


def surface_gaps(triangles, xyz):
    # Merge coplanar faces so that triangulating a quad does not double-count its diagonal.
    planes = {}
    for tri in triangles:
        normal = np.cross(tri[1] - tri[0], tri[2] - tri[0])
        length = np.linalg.norm(normal)
        if length < 1e-9:
            continue
        normal /= length
        if normal[2] < -0.5 and tri[:, 2].max() <= 0.05:
            continue
        key = tuple(np.round([*normal, normal @ tri[0]], 6))
        planes.setdefault(key, []).append(tri)

    order = np.argsort(xyz[:, 0])
    xyz = xyz[order]
    cells = []
    for key, faces in planes.items():
        n = np.array(key[:3])
        n /= np.linalg.norm(n)
        u = np.cross(n, [0, 0, 1] if abs(n[2]) < 0.98 else [0, -1, 0])
        u /= np.linalg.norm(u)
        axes = np.stack([u, np.cross(n, u)], axis=1)
        faces = np.array(faces)
        lo, hi = faces.reshape(-1, 3).min(0) - 0.51, faces.reshape(-1, 3).max(0) + 0.51
        pts = xyz[np.searchsorted(xyz[:, 0], lo[0]) : np.searchsorted(xyz[:, 0], hi[0], side="right")]
        pts = pts[np.all((pts >= lo) & (pts <= hi), axis=1)]
        offset = float(n @ faces[0, 0])
        pts = pts[np.abs(pts @ n - offset) <= 0.5]
        uv = faces @ axes
        origin = uv.reshape(-1, 2).min(0)
        uv = (uv - origin) * 10
        width, height = np.ceil(uv.reshape(-1, 2).max(0) - 1e-7).astype(int)
        if min(width, height) <= 0:
            continue
        if width * int(height) > 25_000_000:
            raise ValueError("Proxy face exceeds the 10 cm analysis grid")
        surface = np.zeros((height, width), bool)
        for a, b, c in uv:
            lower = np.maximum(0, np.floor(np.minimum(np.minimum(a, b), c)).astype(int))
            upper = np.minimum([width, height], np.ceil(np.maximum(np.maximum(a, b), c)).astype(int))
            x, y = np.ogrid[lower[0] : upper[0], lower[1] : upper[1]]
            x, y = x + 0.5, y + 0.5
            inside = np.ones((x.size, y.size), bool)
            for v, w in [(a, b), (b, c), (c, a)]:
                inside &= (w[0] - v[0]) * (y - v[1]) - (w[1] - v[1]) * (x - v[0]) >= -1e-7
            surface[lower[1] : upper[1], lower[0] : upper[0]] |= inside.T
        xy = np.floor((pts @ axes - origin) * 10).astype(int)
        xy = xy[np.all((xy >= 0) & (xy < [width, height]), axis=1)]
        occupied = np.zeros_like(surface)
        occupied[xy[:, 1], xy[:, 0]] = True
        for row in range(0, height, 10):
            for col in range(0, width, 10):
                mask = surface[row : row + 10, col : col + 10]
                total = int(mask.sum())
                if not total:
                    continue
                seen = int((occupied[row : row + 10, col : col + 10] & mask).sum())
                # For a partial boundary cell, use a supported fine-cell centre.
                y, x = np.nonzero(mask)
                cxy = np.array([x.mean() + 0.5, y.mean() + 0.5])
                if not mask[int(cxy[1]), int(cxy[0])]:
                    j = np.argmin((x + 0.5 - cxy[0]) ** 2 + (y + 0.5 - cxy[1]) ** 2)
                    cxy = np.array([x[j] + 0.5, y[j] + 0.5])
                center = n * offset + axes @ (origin + (np.array([col, row]) + cxy) / 10)
                cells.append(dict(center=center.tolist(), normal=n.tolist(), filled=seen, total=total))
    return cells


def main():
    p = argparse.ArgumentParser(description=__doc__)
    for name in ("proxy", "cloud", "targets", "report"):
        p.add_argument(name, type=Path)
    p.add_argument("--reference", type=Path)
    p.add_argument("--fixed-shots", type=Path)
    p.add_argument("--tracks-out", type=Path)
    p.add_argument("--include-occupancy", action="store_true",
                   help="Append measured filled/total counts for complementary infill planning")
    args = p.parse_args()
    with args.proxy.open("rb") as f:
        triangles = read_triangles(f)
    cells = surface_gaps(triangles, cloud_xyz(args.cloud))
    if not cells:
        raise ValueError("No measurable surface cells")
    if not any(c["filled"] for c in cells):
        raise ValueError("No overlap between the ENU cloud and proxy")
    missing = [c for c in cells if 2 * c["filled"] < c["total"]]
    scoped = missing
    if args.reference:
        from infill_reference import prepare_reference
        bounds, normal = prepare_reference(json.loads(args.reference.read_text()), args.fixed_shots, args.tracks_out)
        scoped = [c for c in missing if (bounds[0] <= c["center"]).all() and
                  (c["center"] <= bounds[1]).all() and np.dot(c["normal"], normal) > 0.99]
    # Match the planner's target capacity, ranking the least occupied cells first.
    selected = sorted(scoped, key=lambda c: c["filled"] / c["total"])[:4000]
    with args.targets.open("w") as targets:
        for cell in selected:
            row = " ".join(f"{v:.9f}" for v in cell["center"] + cell["normal"])
            if args.include_occupancy:
                row += f" {cell['filled']} {cell['total']}"
            targets.write(row + "\n")
    report = dict(
        cells=len(cells),
        missing=len(missing),
        submitted=len(selected),
        fine=sum(c["total"] for c in cells),
        filled=sum(c["filled"] for c in cells),
    )
    if args.reference:
        report["scoped"] = len(scoped)
    args.report.write_text(json.dumps(report))
    args.report.with_name("surface-cells.json").write_text(json.dumps(cells, separators=(",", ":")))


if __name__ == "__main__":
    main()

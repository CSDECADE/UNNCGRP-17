"""Export stable tracks from an existing COLMAP model into the planning frame."""
import argparse
import json
from pathlib import Path

import numpy as np


def export_reference(model, alignment, bounds, normal):
    rotation = np.asarray(alignment["rotation"], dtype=float)
    scale = float(alignment["scale"])
    shift = np.asarray(alignment["translation"], dtype=float)
    if (rotation.shape != (3, 3) or not np.allclose(rotation.T @ rotation, np.eye(3), atol=1e-5)
            or not np.isclose(np.linalg.det(rotation), 1) or not np.isfinite(scale) or scale <= 0
            or shift.shape != (3,) or not np.isfinite(shift).all()):
        raise ValueError("Expected a proper similarity from sparse model to proxy ENU")

    def enu(x):
        return (scale * (rotation @ x) + shift).round(6).tolist()

    ids = sorted(model.reg_image_ids(), key=lambda i: model.images[i].name)
    index = {image_id: i for i, image_id in enumerate(ids)}
    cameras = [enu(model.images[i].projection_center()) for i in ids]
    # One representative per 50 cm voxel prevents a single textured window from dominating.
    voxels = {}
    stable = 0
    for pid, pt in model.points3D.items():
        if not 0 <= pt.error <= 1 or pt.track.length() < 3 or not np.isfinite(pt.xyz).all():
            continue
        observed = sorted({index[e.image_id] for e in pt.track.elements if e.image_id in index})
        if len(observed) < 3:
            continue
        stable += 1
        pos = enu(pt.xyz)
        voxel = tuple(np.floor(np.array(pos) * 2))
        rank = (-len(observed), pt.error, pid)
        if voxel not in voxels or rank < voxels[voxel][0]:
            voxels[voxel] = (rank, [pos, observed])
    return dict(format="aero-infill-reference-v1", bounds=bounds, normal=normal, cameras=cameras,
                stableTracks=stable, tracks=[voxels[k][1] for k in sorted(voxels)])


def prepare_reference(ref, fixed_file, output):
    if ref["format"] != "aero-infill-reference-v1":
        raise ValueError("Unknown infill reference format")
    bounds = np.asarray(ref["bounds"], dtype=float).reshape(2, 3)
    normal = np.asarray(ref["normal"], dtype=float)
    if (not np.isfinite(bounds).all() or (bounds[0] > bounds[1]).any() or normal.shape != (3,)
            or not np.isfinite(normal).all() or np.linalg.norm(normal) < 1e-6):
        raise ValueError("Invalid infill region")
    cams = np.asarray(ref["cameras"], dtype=float)
    fixed = np.loadtxt(fixed_file, ndmin=2)[:, 1:4]
    if cams.ndim != 2 or cams.shape[1] != 3 or not 1 <= len(cams) <= len(fixed):
        raise ValueError("Reference cameras do not belong to this fixed route")
    # Registered frames may be a subset. Reject stale or misaligned references.
    if not np.isfinite(cams).all() or any(np.linalg.norm(fixed - c, axis=1).min() > 1 for c in cams):
        raise ValueError("Reference cameras do not belong to this fixed route")
    tracks = ref["tracks"]
    if len(tracks) > 100000 or len(cams) > 800:
        raise ValueError("Reference exceeds supported capacity")
    with output.open("w") as f:
        print(len(cams), len(tracks), file=f)
        for c in cams:
            print(*c, file=f)
        for pos, observers in tracks:
            if (len(pos) != 3 or not np.isfinite(pos).all() or observers != sorted(set(observers))
                    or len(observers) < 3 or any(type(i) is not int or not 0 <= i < len(cams) for i in observers)):
                raise ValueError("Invalid three-view track")
            print(*pos, len(observers), *observers, file=f)
    return bounds, normal / np.linalg.norm(normal)


def main():
    import pycolmap
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("sparse", "alignment", "output"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--bounds", nargs=6, required=True, type=float, metavar=("X0","Y0","Z0","X1","Y1","Z1"))
    parser.add_argument("--normal", nargs=3, required=True, type=float)
    args = parser.parse_args()
    ref = export_reference(pycolmap.Reconstruction(args.sparse), json.loads(args.alignment.read_text()),
                           args.bounds, args.normal)
    args.output.write_text(json.dumps(ref, separators=(",", ":"), allow_nan=False))


if __name__ == "__main__":
    main()

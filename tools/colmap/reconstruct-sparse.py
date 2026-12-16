"""Reconstruct a single-camera Aero photo package with PyCOLMAP on the CPU."""
import argparse
import json
import math
from collections import Counter, defaultdict
from contextlib import contextmanager
from itertools import combinations_with_replacement
from pathlib import Path, PurePosixPath
from shutil import copyfileobj
from zipfile import BadZipFile, ZipFile

import numpy as np
import pycolmap as colmap

NEIGHBOURS = 3
POSITION_WARNING_M = 5.0


@contextmanager
def capture_input(source):
    if source.is_dir():
        yield lambda name: (source / name).open("rb")
        return
    with ZipFile(source) as capture:
        manifests = [name for name in capture.namelist() if name == "capture.json" or name.endswith("/capture.json")]
        if len(manifests) != 1:
            raise ValueError("Expected one capture.json")
        manifest = manifests[0]
        prefix = manifest.removesuffix("capture.json")
        yield lambda name: capture.open(prefix + name)


def load_capture(source, output):
    images = output / "images"
    images.mkdir()
    with capture_input(source) as open_entry:
        with open_entry("capture.json") as manifest:
            metadata = json.load(manifest)
        if metadata["format"] != "aero-capture" or metadata["version"] != 1:
            raise ValueError("Unsupported Aero photo package")
        cameras = metadata["cameras"]
        if len(cameras) != 1 or cameras[0]["model"] != "PINHOLE":
            raise ValueError("Expected one PINHOLE camera")
        camera = cameras[0]
        frames = {}
        source_files = set()
        # COLMAP's pair-list format separates image names with whitespace.
        aliases = any(any(c.isspace() for c in f["file"]) or PurePosixPath(f["file"]).name.startswith("#")
                      for f in metadata["frames"])
        for i, frame in enumerate(metadata["frames"]):
            file = PurePosixPath(frame["file"])
            if (file.parts != ("images", file.name) or "\\" in file.name or file.suffix.lower() != ".jpg"
                    or file.name in source_files or frame["camera"] != camera["id"]):
                raise ValueError("Invalid photo entry")
            name = f"{i+1:04}.jpg" if aliases else file.name
            frames[name] = frame
            source_files.add(file.name)
            with open_entry(str(file)) as photo, (images / name).open("wb") as destination:
                copyfileobj(photo, destination)
    positions = np.asarray([frame["position"] for frame in frames.values()], dtype=float)
    if len(frames) < 4 or positions.shape != (len(frames), 3) or not np.isfinite(positions).all():
        raise ValueError("Expected at least four photos with finite position priors")
    has_truth = metadata.get("source") == "simulated" and metadata.get("groundTruth") == "ground_truth/poses.json"
    return images, camera, frames, has_truth


def nearby_indices(positions, others, radius, limit, travelled=None):
    nearest = []
    for i, position in enumerate(positions):
        distances = np.linalg.norm(others - position, axis=1)
        eligible = distances <= radius
        if travelled is not None:
            eligible &= np.abs(np.arange(len(others)) - i) > NEIGHBOURS
            eligible &= np.abs(travelled - travelled[i]) >= 2 * radius
        candidates = np.flatnonzero(eligible)
        order = np.argsort(distances[candidates], kind="stable")
        nearest.append(candidates[order[:limit]].tolist())
    return nearest


def photo_pairs(frames):
    routes = defaultdict(list)
    for name, frame in frames.items():
        routes[frame.get("droneId")].append(name)
    pairs = set()
    for route in routes.values():
        if all(isinstance(frames[n].get("index"), int) for n in route):
            route.sort(key=lambda n: frames[n]["index"])
        for i, name in enumerate(route):
            for neighbour in route[i+1:i+1+NEIGHBOURS]:
                pairs.add(tuple(sorted((name, neighbour))))

    # Revisit and cross-aircraft links can close loops without trying every
    # similar facade. Use mutually nearby cameras in the capture's ENU frame.
    def spacing(positions):
        steps = np.linalg.norm(np.diff(positions, axis=0), axis=1)
        return float(np.median(steps)) if len(steps) else 0.0

    for left, right in combinations_with_replacement(routes.values(), 2):
        a = np.array([frames[n]["position"] for n in left], dtype=float)
        b = np.array([frames[n]["position"] for n in right], dtype=float)
        radius = max(6.0, 1.5 * min(spacing(a), spacing(b)))
        travelled = np.r_[0.0, np.cumsum(np.linalg.norm(np.diff(a, axis=0), axis=1))] if left is right else None
        # Other aircraft share no sequence indices. Allow the same number of
        # spatial candidates as the three preceding and three following frames.
        limit = 2 if left is right else 2 * NEIGHBOURS
        closest_right = nearby_indices(a, b, radius, limit, travelled)
        closest_left = closest_right if left is right else nearby_indices(b, a, radius, limit)
        for i, nearest in enumerate(closest_right):
            for j in nearest:
                if i in closest_left[j]:
                    pairs.add(tuple(sorted((left[i], right[j]))))
    return sorted(pairs)


def select_photo_pairs(archive, frames, camera):
    legacy = photo_pairs(frames)
    if not any("plannedDirectionEnu" in frame for frame in frames.values()):
        return legacy, None
    from view_pairing import ProxySurface, ProxyView, proxy_pairs, read_triangles
    with capture_input(archive) as open_entry:
        try:
            with open_entry("planning/proxy.obj") as source:
                surface = ProxySurface(read_triangles(source))
        except (FileNotFoundError, KeyError):
            return legacy, None
        except ValueError as exc:
            print(f"Planning proxy unavailable ({exc}); using route and GPS pairs.")
            return legacy, None

    views = {}
    for name, frame in frames.items():
        if "plannedDirectionEnu" not in frame:
            continue
        try:
            view = ProxyView(surface, camera, frame)
        except (TypeError, ValueError, KeyError):
            continue
        if np.mean(view.hit) >= 0.05:
            views[name] = view
    if not views:
        return legacy, None
    selected = proxy_pairs(views, legacy)
    print(f"Planning proxy usable for {len(views)}/{len(frames)} photos; selected {len(selected)} pairs.")
    return selected, views


def evaluation_centres(source):
    """Optional simulator evidence, read only after mapping and ENU alignment."""
    name = "ground_truth/poses.json"
    try:
        with capture_input(source) as open_entry, open_entry(name) as poses:
            data = json.load(poses)
        if (data["format"] != "aero-capture-ground-truth" or data["version"] != 1
                or data["crs"]["type"] != "local-enu" or data["crs"]["units"] != "m"):
            return {}
        centres = {f["file"]: np.array(f["center"], dtype=float) for f in data["frames"]}
        if len(centres) == len(data["frames"]) and all(v.shape == (3,) and np.isfinite(v).all() for v in centres.values()):
            return centres
    except (OSError, KeyError, TypeError, ValueError, BadZipFile):
        pass
    return {}


def review_registered_pose(delta, sigma, tracked, three_view):
    distance = float(np.linalg.norm(delta))
    try:
        uncertainty = np.asarray(sigma, dtype=float)
    except (TypeError, ValueError, OverflowError):
        uncertainty = np.asarray([])
    score = None
    reason = None
    if uncertainty.shape == (3,) and np.isfinite(uncertainty).all() and np.all(uncertainty >= 0):
        # A floor leaves room for ENU alignment error even with a noiseless GPS setting.
        score = float(np.linalg.norm(delta / np.maximum(uncertainty, 0.5)))
        if distance > POSITION_WARNING_M:
            if score >= 5:
                reason = "large-prior-residual"
            elif score >= 3 and three_view < 10:
                reason = "weak-multiview-and-prior"
    return {"priorDistanceM": distance, "normalizedDistance": score, "trackedPoints": tracked,
            "threeViewPoints": three_view, "reason": reason}


def registration_reviews(model, frames, registered):
    # Count distinct cameras per 3D point. Multiple features in one image cannot
    # stand in for the third independent observation.
    tracked, three_view = Counter(), Counter()
    for point in model.points3D.values():
        ids = {element.image_id for element in point.track.elements}
        tracked.update(ids)
        if len(ids) >= 3:
            three_view.update(ids)
    reviews = {}
    for image_id in model.reg_image_ids():
        name = model.images[image_id].name
        frame = frames[name]
        reviews[name] = review_registered_pose(registered[name] - frame["position"], frame.get("positionSigma"),
                                               tracked[image_id], three_view[image_id])
    return reviews


def pose_quality(frames, registered, truth, reviews=None):
    use_truth = all(frames[name]["file"] in truth for name in registered)
    errors = []
    missing = []
    for name, frame in frames.items():
        file = frame["file"]
        if name not in registered:
            missing.append(file)
            continue
        reference = truth[file] if use_truth else frame["position"]
        row = {"file": file, "errorM": float(np.linalg.norm(registered[name] - reference))}
        if reviews is not None:
            row["registrationReview"] = reviews[name]
        errors.append(row)
    return {"reference": "simulated-truth" if use_truth else "position-prior", "thresholdM": POSITION_WARNING_M,
            "images": errors, "unregistered": missing}


def reconstruct(archive, output):
    output.mkdir(parents=True)
    images, camera, frames, has_truth = load_capture(archive, output)
    pairs, views = select_photo_pairs(archive, frames, camera)
    if not pairs:
        raise ValueError("No candidate photo pairs")
    database = output / "features.db"
    sparse = output / "sparse"
    sparse.mkdir()
    reader = colmap.ImageReaderOptions(
        camera_model="PINHOLE",
        camera_params=",".join(str(n) for n in camera["params"]),
    )
    extraction = colmap.FeatureExtractionOptions(num_threads=4)
    extraction.sift.estimate_affine_shape = True
    extraction.sift.domain_size_pooling = True
    extraction.sift.peak_threshold = 0.003
    colmap.extract_features(database, images, camera_mode=colmap.CameraMode.SINGLE,
                            reader_options=reader, extraction_options=extraction, device=colmap.Device.cpu)
    pair_list = output / "photo-pairs.txt"
    pair_list.write_text("".join(f"{a} {b}\n" for a, b in pairs), encoding="utf-8")
    matching = colmap.FeatureMatchingOptions(guided_matching=False, num_threads=4)
    # Repeated windows often have several nearly identical descriptors. Require
    # a clearer nearest neighbour before estimating the two-view geometry.
    matching.sift.max_ratio = 0.65
    verification = colmap.TwoViewGeometryOptions()
    verification.ransac.random_seed = 0
    colmap.match_image_pairs(database, matching_options=matching, verification_options=verification,
                             pairing_options=colmap.ImportedPairingOptions(match_list_path=pair_list),
                             device=colmap.Device.cpu)
    if views is not None:
        from view_pairing import check_inliers
        check_inliers(database, views, pairs)
    options = colmap.IncrementalPipelineOptions()
    options.ba_refine_focal_length = False
    options.ba_refine_principal_point = False
    options.ba_refine_extra_params = False
    options.num_threads = 4
    options.random_seed = 0
    options.mapper.init_min_num_inliers = 30
    options.mapper.init_min_tri_angle = 6
    options.mapper.abs_pose_min_num_inliers = 10
    options.mapper.abs_pose_refine_focal_length = False
    options.mapper.abs_pose_refine_extra_params = False
    options.triangulation.ignore_two_view_tracks = False
    models = colmap.incremental_mapping(database, images, sparse, options)
    if not models:
        raise RuntimeError("COLMAP did not reconstruct a model")
    model = max(models.values(), key=lambda r: (r.num_reg_images(), r.num_points3D()))
    names = [model.images[i].name for i in model.reg_image_ids()]
    if len(names) < 4 or model.num_points3D() == 0:
        raise RuntimeError("Too few registered images or no sparse points")
    location = np.asarray([frames[name]["position"] for name in names], dtype=float)
    alignment = colmap.align_reconstruction_to_locations(
        model, names, location, 4, colmap.RANSACOptions(max_error=6.0, min_inlier_ratio=0.5),
    )
    if alignment is None or not math.isfinite(alignment.scale) or alignment.scale <= 0:
        raise RuntimeError("Could not align the reconstruction to the position priors")
    model.transform(alignment)
    registered = {model.images[i].name: model.images[i].projection_center() for i in model.reg_image_ids()}
    errors = [np.linalg.norm(registered[name] - frames[name]["position"]) for name in names]
    reviews = registration_reviews(model, frames, registered)
    quality = pose_quality(frames, registered, evaluation_centres(archive) if has_truth else {}, reviews)
    points = []
    for point in model.points3D.values():
        e, n, u = point.xyz
        rgb = [int(c) for c in point.color]
        points.append([round(float(e), 6), round(float(u), 6), round(float(-n), 6), *rgb])
    aligned = output / "sparse-enu"
    aligned.mkdir()
    model.write(aligned)
    model.export_PLY(output / "sparse-enu.ply")
    result = {
        "format": "aero-sparse-cloud", "version": 1, "coordinates": "aero-y-up-m",
        "source": archive.name,
        "registeredImages": len(names), "totalImages": len(frames),
        "meanReprojectionErrorPx": model.compute_mean_reprojection_error(),
        "priorRmseM": float(np.sqrt(np.mean(np.square(errors)))),
        "poseQuality": quality,
        "points": points,
    }
    result_file = output / "aero-sparse-cloud.json"
    result_file.write_text(json.dumps(result, allow_nan=False, separators=(",", ":")), encoding="utf-8")
    print(json.dumps({k: v for k, v in result.items() if k not in ("points", "poseQuality")}, indent=2))
    residuals = np.array([row["errorM"] for row in quality["images"]])
    flagged = [row["file"] for row in quality["images"] if row["registrationReview"]["reason"] is not None]
    assessed = sum(r["normalizedDistance"] is not None for r in reviews.values())
    print(f"Automatic pose review: {len(flagged)}/{assessed} assessed registered cameras flagged."
          + (" " + ", ".join(flagged) if flagged else ""))
    print(f"Position check ({quality['reference']}): {np.count_nonzero(residuals > POSITION_WARNING_M)}/{len(names)} "
          f"registered cameras exceed {POSITION_WARNING_M:g} m; maximum {residuals.max():.2f} m; "
          f"{len(quality['unregistered'])} unregistered.")
    print(f"{len(points)} sparse points -> {result_file}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path, help="A new directory for the reconstruction")
    args = parser.parse_args()
    reconstruct(args.archive, args.output)

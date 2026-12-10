"""Reconstruct a single-camera Aero photo package with PyCOLMAP.

With --progress the script prints one JSON object per line, prefixed with "@aero ", while it
runs: the current stage and, during mapping, the cloud reconstructed so far, aligned to the
position priors once enough photos are registered (see docs/live-reconstruction.md).
"""
import argparse
import json
import math
import time
from pathlib import Path, PurePosixPath
from zipfile import ZipFile
from contextlib import contextmanager
from shutil import copyfile

import numpy as np
import pycolmap as colmap


@contextmanager
def capture_input(source):
    if source.is_dir():
        yield json.loads((source / "capture.json").read_text(encoding="utf-8")), lambda name, dst: copyfile(source / name, dst)
        return
    with ZipFile(source) as capture:
        manifests = [name for name in capture.namelist() if name == "capture.json" or name.endswith("/capture.json")]
        if len(manifests) != 1:
            raise ValueError("Expected one capture.json")
        manifest = manifests[0]
        prefix = manifest.removesuffix("capture.json")
        yield json.loads(capture.read(manifest)), lambda name, dst: dst.write_bytes(capture.read(prefix + name))


def load_capture(source, output):
    images = output / "images"
    images.mkdir()
    with capture_input(source) as (metadata, copy_photo):
        if metadata["format"] != "aero-capture" or metadata["version"] != 1:
            raise ValueError("Unsupported Aero photo package")
        cameras = metadata["cameras"]
        if len(cameras) != 1 or cameras[0]["model"] != "PINHOLE":
            raise ValueError("Expected one PINHOLE camera")
        camera = cameras[0]
        priors = {}
        for frame in metadata["frames"]:
            file = PurePosixPath(frame["file"])
            if (file.parts != ("images", file.name) or file.suffix.lower() != ".jpg"
                    or file.name in priors or frame["camera"] != camera["id"]):
                raise ValueError("Invalid photo entry")
            priors[file.name] = frame["position"]
            copy_photo(str(file), images / file.name)
    if len(priors) < 4 or not np.isfinite(np.asarray(list(priors.values()), dtype=float)).all():
        raise ValueError("Expected at least four photos with finite position priors")
    return images, camera, priors


LIVE_POINTS = 20_000
LIVE_INTERVAL_S = 0.5


def aero_points(xyz, rgb, digits=6):
    """COLMAP ENU metres -> Aero y-up rows [x, y, z, r, g, b]."""
    return [[round(float(e), digits), round(float(u), digits), round(float(-n), digits), *map(int, c)]
            for (e, n, u), c in zip(xyz, rgb)]


class PhotoColours:
    """Photo colour at every keypoint. Each photo is read once, when a live point first needs it."""

    def __init__(self, images):
        self.images = images
        self.sampled = {}

    def of(self, image):
        colours = self.sampled.get(image.image_id)
        if colours is None:
            pixels = colmap.Bitmap.read(self.images / image.name, as_rgb=True).to_array()
            xy = np.array([p.xy for p in image.points2D]).astype(int)
            height, width = pixels.shape[:2]
            colours = pixels[xy[:, 1].clip(0, height - 1), xy[:, 0].clip(0, width - 1)]
            self.sampled[image.image_id] = colours
        return colours

    def point(self, model, point):
        """Colour from the first photo that sees the point; the final cloud averages all of them."""
        seen = point.track.elements[0]
        return self.of(model.images[seen.image_id])[seen.point2D_idx]


def align(model, priors):
    names = [model.images[i].name for i in model.reg_image_ids()]
    if len(names) < 4:
        return None, names
    alignment = colmap.align_reconstruction_to_locations(
        model, names, np.asarray([priors[name] for name in names], dtype=float), 4,
        colmap.RANSACOptions(max_error=6.0, min_inlier_ratio=0.5),
    )
    if alignment is None or not math.isfinite(alignment.scale) or alignment.scale <= 0:
        return None, names
    return alignment, names


def live_cloud(model, priors, colours):
    """The model so far as Aero rows, or None while it cannot be aligned to the priors yet."""
    alignment, _ = align(model, priors)
    if alignment is None or model.num_points3D() == 0:
        return None
    points = list(model.points3D.values())
    if len(points) > LIVE_POINTS:
        points = [points[i] for i in np.random.default_rng(0).choice(len(points), LIVE_POINTS, replace=False)]
    matrix = np.asarray(alignment.matrix())
    xyz = np.array([p.xyz for p in points]) @ matrix[:, :3].T + matrix[:, 3]
    return aero_points(xyz, [colours.point(model, p) for p in points], digits=3)


def incremental_mapping(database, images, sparse, options, priors, report):
    """colmap.incremental_mapping, plus a progress report after each registered photo."""
    options.image_path = str(images)
    manager = colmap.ReconstructionManager()
    pipeline = colmap.IncrementalPipeline(options, colmap.Database.open(database), manager)
    colours = PhotoColours(images)
    last = [0.0]

    def registered(final=False):
        if manager.size() == 0:
            return
        model = max((manager.get(i) for i in range(manager.size())), key=lambda r: r.num_reg_images())
        now = time.monotonic()
        if not final and now - last[0] < LIVE_INTERVAL_S:
            return
        last[0] = now
        report("map", total=len(priors), registered=model.num_reg_images(), points3D=model.num_points3D(),
               cloud=live_cloud(model, priors, colours))

    if report.enabled:
        events = colmap.IncrementalPipelineCallback
        pipeline.add_callback(events.INITIAL_IMAGE_PAIR_REG_CALLBACK, registered)
        pipeline.add_callback(events.NEXT_IMAGE_REG_CALLBACK, registered)
        pipeline.add_callback(events.LAST_IMAGE_REG_CALLBACK, lambda: registered(True))
    pipeline.run()
    models = {}
    for i in range(manager.size()):
        model = manager.get(i)
        model.extract_colors_for_all_images(str(images))
        model.write(mkdir(sparse / str(i)))
        models[i] = model
    return models


def mkdir(path):
    path.mkdir()
    return path


def reconstruct(archive, output, device="auto", progress=False):
    def report(stage, **fields):
        if progress:
            print("@aero " + json.dumps({"stage": stage, **fields}, separators=(",", ":")), flush=True)

    report.enabled = progress
    # COLMAP's own "auto" picks CUDA whenever it was built with it and then fails without a GPU.
    if device == "auto":
        device = "cuda" if colmap.has_cuda and colmap.get_num_cuda_devices() > 0 else "cpu"
    output.mkdir(parents=True)
    report("load")
    images, camera, priors = load_capture(archive, output)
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
    report("extract", total=len(priors))
    colmap.extract_features(database, images, camera_mode=colmap.CameraMode.SINGLE,
                            reader_options=reader, extraction_options=extraction, device=getattr(colmap.Device, device))
    report("match", total=len(priors), device="cpu" if device == "cpu" else "cuda")
    colmap.match_exhaustive(database, matching_options=colmap.FeatureMatchingOptions(guided_matching=True, num_threads=4),
                            device=getattr(colmap.Device, device))
    options = colmap.IncrementalPipelineOptions()
    options.ba_refine_focal_length = False
    options.ba_refine_principal_point = False
    options.ba_refine_extra_params = False
    options.num_threads = 4
    options.mapper.init_min_num_inliers = 30
    options.mapper.init_min_tri_angle = 6
    options.mapper.abs_pose_min_num_inliers = 10
    options.mapper.abs_pose_refine_focal_length = False
    options.mapper.abs_pose_refine_extra_params = False
    options.triangulation.ignore_two_view_tracks = False
    report("map", total=len(priors))
    models = incremental_mapping(database, images, sparse, options, priors, report)
    if not models:
        raise RuntimeError("COLMAP did not reconstruct a model")
    model = max(models.values(), key=lambda r: (r.num_reg_images(), r.num_points3D()))
    if model.num_reg_images() < 4 or model.num_points3D() == 0:
        raise RuntimeError("Too few registered images or no sparse points")
    # The inputs are noisy capture.json priors. Synthetic ground truth is never read.
    alignment, names = align(model, priors)
    if alignment is None:
        raise RuntimeError("Could not align the reconstruction to the position priors")
    model.transform(alignment)
    registered = {model.images[i].name: model.images[i].projection_center() for i in model.reg_image_ids()}
    errors = [np.linalg.norm(registered[name] - priors[name]) for name in names]
    points = aero_points((p.xyz for p in model.points3D.values()), (p.color for p in model.points3D.values()))
    aligned = output / "sparse-enu"
    aligned.mkdir()
    model.write(aligned)
    model.export_PLY(output / "sparse-enu.ply")
    result = {
        "format": "aero-sparse-cloud", "version": 1, "coordinates": "aero-y-up-m",
        "source": archive.name,
        "registeredImages": len(names), "totalImages": len(priors),
        "meanReprojectionErrorPx": model.compute_mean_reprojection_error(),
        "priorRmseM": float(np.sqrt(np.mean(np.square(errors)))),
        "points": points,
    }
    result_file = output / "aero-sparse-cloud.json"
    result_file.write_text(json.dumps(result, allow_nan=False, separators=(",", ":")), encoding="utf-8")
    report("done", total=len(priors), registered=len(names), points3D=len(points))
    if not progress:
        print(json.dumps({k: v for k, v in result.items() if k != "points"}, indent=2))
        print(f"{len(points)} sparse points -> {result_file}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path, help="A new directory for the reconstruction")
    parser.add_argument("--device", choices=["auto", "cpu", "cuda"], default="auto",
                        help="auto uses CUDA when PyCOLMAP and the GPU support it (matching; covariant SIFT extraction stays on the CPU)")
    parser.add_argument("--progress", action="store_true",
                        help='print "@aero {json}" progress lines, including the live cloud, for the desktop app')
    args = parser.parse_args()
    reconstruct(args.archive, args.output, args.device, args.progress)

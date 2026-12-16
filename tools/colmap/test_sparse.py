import json
import runpy
import tempfile
import unittest
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from zipfile import ZipFile

import numpy as np
from view_pairing import ProxySurface, ProxyView, contradictory_matches, proxy_pairs, read_triangles

script = runpy.run_path(str(Path(__file__).with_name("reconstruct-sparse.py")))


def frame(name, drone, index, position):
    return {"file": "images/" + name, "camera": 1, "droneId": drone, "index": index, "position": position}


class SparseTests(unittest.TestCase):
    def test_automatic_review_uses_anisotropic_gps_and_distinct_cameras(self):
        case = script["review_registered_pose"]
        sigma = [1.5, 1.5, 3]
        self.assertIsNone(case(np.array([0, 0, 6.]), sigma, 22, 0)["reason"])
        self.assertEqual(case(np.array([8., 0, 0]), sigma, 20, 20)["reason"], "large-prior-residual")
        self.assertEqual(case(np.array([6., 0, 0]), sigma, 20, 9)["reason"], "weak-multiview-and-prior")
        self.assertIsNone(case(np.array([6., 0, 0]), sigma, 20, 10)["reason"])
        self.assertIsNone(case(np.array([5., 0, 0]), [0, 0, 0], 1, 0)["reason"])
        for missing in (None, [-1, 1, 1], [0.2], ["bad", 1, 1]):
            r = case(np.array([40., 0, 0]), missing, 1, 0)
            self.assertIsNone(r["normalizedDistance"])
            self.assertIsNone(r["reason"])

        def point(*ids):
            return SimpleNamespace(track=SimpleNamespace(elements=[SimpleNamespace(image_id=i) for i in ids]))

        model = SimpleNamespace(points3D={1: point(1, 2, 2), 2: point(1, 2, 3)}, reg_image_ids=lambda: [1],
                                images={1: SimpleNamespace(name="mapped.jpg")})
        frames = {"mapped.jpg": {"position": [0, 0, 0], "positionSigma": sigma, "file": "images/actual label.jpg"}}
        registered = {"mapped.jpg": np.array([8., 0, 0])}
        reviews = script["registration_reviews"](model, frames, registered)
        self.assertEqual((reviews["mapped.jpg"]["trackedPoints"], reviews["mapped.jpg"]["threeViewPoints"]), (2, 1))
        for truth in ({}, {"images/actual label.jpg": [8, 0, 0]}):
            row = script["pose_quality"](frames, registered, truth, reviews)["images"][0]
            self.assertEqual(row["file"], "images/actual label.jpg")
            self.assertEqual(row["registrationReview"]["reason"], "large-prior-residual")

    def test_pairs_follow_each_route_and_bridge_only_spatial_neighbours(self):
        frames = {}
        for i in reversed(range(6)):
            for drone, y in [("a", 0), ("b", 3), ("far", 100)]:
                name = f"{drone}{i}.jpg"
                frames[name] = frame(name, drone, i, [i * 10, y, 0])
        pairs = script["photo_pairs"](frames)
        self.assertEqual(len(pairs), len(set(pairs)))
        self.assertIn(("a0.jpg", "a3.jpg"), pairs)
        self.assertNotIn(("a0.jpg", "a4.jpg"), pairs)
        self.assertIn(("a0.jpg", "b0.jpg"), pairs)
        self.assertNotIn(("a5.jpg", "b0.jpg"), pairs)
        self.assertFalse(any(a.startswith("far") != b.startswith("far") for a, b in pairs))

    def test_single_route_uses_manifest_order_when_indices_are_unavailable(self):
        frames = {name: {"position": [i, 0, 0]} for i, name in enumerate(["e", "d", "c", "b", "a"])}
        pairs = script["photo_pairs"](frames)
        self.assertEqual(len(pairs), 9)
        self.assertNotIn(("a", "e"), pairs)

    def test_returning_to_a_previous_location_adds_a_loop_pair(self):
        positions = [0, 10, 20, 30, 40, 30, 20, 10, 0]
        frames = {str(i): frame(str(i), "a", i, [x, 0, 0]) for i, x in enumerate(positions)}
        pairs = script["photo_pairs"](frames)
        self.assertIn(("0", "8"), pairs)
        self.assertNotIn(("0", "4"), pairs)

    def test_independent_flights_keep_nearby_cross_views_without_matching_distant_flights(self):
        frames = {f"{d}{i}": frame(f"{d}{i}", d, i, [i, y, 0])
                  for d, y in [("a", 0), ("b", 1)] for i in range(8)}
        pairs = script["photo_pairs"](frames)
        self.assertIn(("a0", "b3"), pairs)
        self.assertNotIn(("a0", "b7"), pairs)

    def test_quality_uses_one_reference_for_all_registered_photos(self):
        frames = {name: frame(name, "a", i, [0, 0, 0]) for i, name in enumerate(["a.jpg", "b.jpg", "c.jpg"])}
        poses = {"c.jpg": np.array([9, 0, 0]), "a.jpg": np.array([3, 4, 0])}
        truth = {"images/a.jpg": [3, 4, 0], "images/c.jpg": [1, 0, 0]}
        measured = script["pose_quality"](frames, poses, truth)
        self.assertEqual(measured["reference"], "simulated-truth")
        self.assertEqual([row["errorM"] for row in measured["images"]], [0, 8])
        self.assertEqual(measured["unregistered"], ["images/b.jpg"])
        for partial in [{}, {"images/a.jpg": truth["images/a.jpg"]}]:
            fallback = script["pose_quality"](frames, poses, partial)
            self.assertEqual(fallback["reference"], "position-prior")
            self.assertEqual([row["errorM"] for row in fallback["images"]], [5, 9])

    def test_packed_input_preserves_original_labels_and_separates_optional_truth(self):
        names = ["north wall.jpg", "0001.jpg", "c.jpg", "d.jpg"]
        frames = [frame(name, "a", i, [0, 0, i]) for i, name in enumerate(names)]
        meta = {"format": "aero-capture", "version": 1, "source": "simulated",
                "groundTruth": "ground_truth/poses.json", "frames": frames, "cameras": [{"id": 1, "model": "PINHOLE"}]}
        truth = {"format": "aero-capture-ground-truth", "version": 1, "crs": {"type": "local-enu", "units": "m"},
                 "frames": [{"file": f["file"], "center": f["position"]} for f in frames]}
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            package = folder / "capture.zip"
            with ZipFile(package, "w") as archive:
                archive.writestr("sample/capture.json", json.dumps(meta))
                archive.writestr("sample/ground_truth/poses.json", json.dumps(truth))
                for f in frames:
                    archive.writestr("sample/" + f["file"], f["file"])
            images, _, mapped, has_truth = script["load_capture"](package, folder)
            self.assertTrue(has_truth)
            self.assertEqual(len(mapped), 4)
            self.assertTrue(all(" " not in n and (images / n).read_text() == f["file"] for n, f in mapped.items()))
            self.assertEqual(set(script["evaluation_centres"](package)), {f["file"] for f in frames})
            self.assertEqual(script["evaluation_centres"](folder), {})


class ProxyTests(unittest.TestCase):
    # Parallel facades five metres from the cameras on either side.
    proxy = b"""v -2 -1 -2
v 2 -1 -2
v 2 -1 2
v -2 -1 2
v -2 1 -2
v 2 1 -2
v 2 1 2
v -2 1 2
f 1 2 3
f 1 3 4
f 5 6 7
f 5 7 8
"""
    camera = {"width": 128, "height": 96, "params": [72, 72, 64, 48]}

    def setUp(self):
        self.surface = ProxySurface(read_triangles(BytesIO(self.proxy)))
        self.frames = {name: {"position": [x, y, 0], "plannedDirectionEnu": [0, direction, 0],
                              "positionSigma": [0.05, 0.05, 0.08]}
                       for name, x, y, direction in [("front", 0, -6, 1), ("rear", 0, 6, -1),
                                                     ("side", 0.4, -6, 1)]}
        self.views = {n: ProxyView(self.surface, self.camera, f) for n, f in self.frames.items()}

    def test_cross_route_shared_wall_and_occluded_opposite_wall(self):
        pairs = proxy_pairs(self.views, [("front", "rear"), ("rear", "unknown")])
        self.assertEqual(pairs, [("front", "side"), ("rear", "unknown")])
        depth, faces = self.surface.cast(np.array([0, -6, 0]), np.array([[0, 1, 0], [1, 0, 0]]))
        self.assertEqual(depth[0], 5)
        self.assertEqual(faces[1], -1)

    def test_pixel_veto_requires_two_confident_incompatible_hits(self):
        pixels = np.array([[64, 48], [1, 1]])
        front, rear, side = (self.views[n].project_keypoints(pixels) for n in ("front", "rear", "side"))
        matches = np.array([[0, 0], [0, 1], [1, 0]])
        self.assertEqual(contradictory_matches(front, rear, matches).tolist(), [True, False, False])
        self.assertFalse(contradictory_matches(front, side, matches).any())

    def test_missing_malformed_and_partial_proxy_inputs(self):
        with self.assertRaisesRegex(ValueError, "8 MB"):
            read_triangles(BytesIO(b"#" * 8_000_001))
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            legacy = script["photo_pairs"](self.frames)
            select = script["select_photo_pairs"]
            self.assertEqual(select(folder, self.frames, self.camera), (legacy, None))
            obj = folder / "planning/proxy.obj"
            obj.parent.mkdir()
            obj.write_bytes(self.proxy.replace(b"f 1 2 3", b"f -1 2 3"))
            self.assertEqual(select(folder, self.frames, self.camera), (legacy, None))
            obj.write_bytes(self.proxy)
            mixed = {**self.frames, "unknown": {"position": [0, -6, 0]},
                     "invalid": {"position": [0, 6, 0], "plannedDirectionEnu": [0, 0, 0]}}
            pairs, views = select(folder, mixed, self.camera)
            self.assertEqual(set(views), set(self.frames))
            for pair in script["photo_pairs"](mixed):
                if "unknown" in pair or "invalid" in pair:
                    self.assertIn(pair, pairs)
            self.assertNotIn(("front", "rear"), pairs)


if __name__ == "__main__":
    unittest.main()

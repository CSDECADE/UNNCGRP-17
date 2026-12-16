import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import numpy as np

from infill_reference import export_reference, prepare_reference


def feature(x, ids, error):
    return SimpleNamespace(xyz=np.array([x, 0, 0]), error=error, track=SimpleNamespace(
        length=lambda: len(ids), elements=[SimpleNamespace(image_id=i) for i in ids]))


class InfillReferenceTest(unittest.TestCase):
    def test_exports_observed_tracks_in_proxy_coordinates(self):
        images = {i: SimpleNamespace(name=str(i), projection_center=lambda i=i: np.array([i, 0, 0]))
                  for i in range(4)}
        model = SimpleNamespace(reg_image_ids=lambda: list(images), images=images, points3D={
            1: feature(1, [0, 1, 2], .1), 2: feature(1.05, [0, 1, 2, 3], .5),
            3: feature(2, [0, 1, 1], 0), 4: feature(3, [0, 1, 2], 1.1)})
        alignment = dict(scale=2, translation=[1, 0, 0], rotation=np.eye(3))
        ref = export_reference(model, alignment, [0, 0, 0, 4, 0, 2], [0, 1, 0])
        self.assertEqual(ref["stableTracks"], 2)
        self.assertEqual(ref["tracks"], [[[3.1, 0., 0.], [0, 1, 2, 3]]])
        with tempfile.TemporaryDirectory() as tmp:
            fixed, txt = Path(tmp)/"fixed", Path(tmp)/"tracks"
            np.savetxt(fixed, [[1, *c, 0, 0, 0, 70] for c in ref["cameras"]])
            bounds, normal = prepare_reference(ref, fixed, txt)
            self.assertEqual(bounds.shape, (2, 3))
            self.assertEqual(normal.tolist(), [0, 1, 0])
            self.assertEqual(txt.read_text().splitlines()[0], "4 1")
            self.assertEqual(txt.read_text().splitlines()[-1].split()[3:], ["4", "0", "1", "2", "3"])
            ref["cameras"][0] = [30., 0., 0.]
            with self.assertRaisesRegex(ValueError, "fixed route"):
                prepare_reference(ref, fixed, txt)

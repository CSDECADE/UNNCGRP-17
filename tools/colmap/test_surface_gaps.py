import unittest

import numpy as np

from surface_gaps import surface_gaps


class SurfaceGapTest(unittest.TestCase):
    def test_counts_fine_cells_once_and_excludes_distant_points_and_ground(self):
        # Two metres of vertical wall plus a downward-facing ground triangle.
        a, b, c, d = np.array([[0, 0, 0], [2, 0, 0], [2, 0, 1], [0, 0, 1]], dtype=float)
        faces = [np.array(t) for t in [(a, b, c), (a, c, d), (a, b, c), (a, c * 0 + [0, 1, 0], b)]]
        points = np.array(
            [[x / 10 + 0.05, 0, z / 10 + 0.05] for x in range(10) for z in range(5)]
            + [[1.5, 0.51, 0.5], [0.05, -0.49, 0.05]]
        )
        cells = sorted(surface_gaps(faces, points), key=lambda v: v["center"][0])
        self.assertEqual([(v["total"], v["filled"]) for v in cells], [(100, 50), (100, 0)])
        self.assertEqual([v["center"] for v in cells if 2 * v["filled"] < v["total"]], [[1.5, 0, 0.5]])

    def test_boundary_cell_has_supported_center_and_area(self):
        faces = [np.array([[0, 0, 0], [1.5, 0, 0], [0, 1.5, 0]], dtype=float) + [0, 0, 2]]
        cells = surface_gaps(faces, np.empty((0, 3)))
        self.assertEqual(len(cells), 3)
        self.assertEqual(sum(c["total"] for c in cells), 120)
        for cell in cells:
            x, y, z = cell["center"]
            self.assertLessEqual(x + y, 1.5)
            self.assertEqual(z, 2)
            self.assertEqual(cell["filled"], 0)


if __name__ == "__main__":
    unittest.main()

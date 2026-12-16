"""Estimate shared image area on the flight's planning proxy, in local ENU metres."""

from functools import lru_cache
from itertools import combinations

import numpy as np


def read_triangles(stream):
    # The exporter emits triangulated Wavefront OBJ (global, positive vertex indices).
    vertices, faces = [], []
    remaining = 8_000_000
    while line := stream.readline(remaining + 1):
        remaining -= len(line)
        if remaining < 0:
            raise ValueError("Proxy exceeds the native planner's 8 MB OBJ budget")
        fields = line.split()
        if fields[:1] == [b"v"]:
            vertices.append([float(x) for x in fields[1:4]])
        elif fields[:1] == [b"f"]:
            if len(fields) != 4:
                raise ValueError("Expected a triangulated planning proxy")
            faces.append([int(x.split(b"/")[0]) - 1 for x in fields[1:]])
    vertices, faces = np.asarray(vertices, dtype=float), np.asarray(faces, dtype=int)
    if (
        vertices.ndim != 2
        or vertices.shape[1] != 3
        or not np.isfinite(vertices).all()
        or not len(faces)
        or faces.min() < 0
        or faces.max() >= len(vertices)
    ):
        raise ValueError("Invalid planning proxy")
    return vertices[faces]


class ProxySurface:
    """A median-split hierarchy for casting a small packet of camera rays per photo."""

    def __init__(self, triangles):
        self.vertices = triangles[:, 0]
        self.e1 = triangles[:, 1] - self.vertices
        self.e2 = triangles[:, 2] - self.vertices
        triangle_lo, triangle_hi = triangles.min(axis=1), triangles.max(axis=1)
        centres = (triangle_lo + triangle_hi) / 2

        def build(ids):
            lo, hi = triangle_lo[ids].min(axis=0), triangle_hi[ids].max(axis=0)
            if len(ids) <= 16:
                return lo, hi, ids, ()
            axis = np.argmax(hi - lo)
            left, right = np.array_split(ids[np.argsort(centres[ids, axis], kind="stable")], 2)
            return lo, hi, None, (build(left), build(right))

        self.root = build(np.arange(len(triangles)))
        normals = np.cross(self.e1, self.e2)
        self.normals = normals / np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-20)

    def cast(self, origin, rays):
        depth = np.full(len(rays), np.inf)
        face = np.full(len(rays), -1)
        # Parallel components intersect a slab exactly when the origin lies inside it.
        parallel = np.abs(rays) < 1e-12
        inv = 1 / np.where(parallel, 1.0, rays)
        stack = [(self.root, np.arange(len(rays)))]
        while stack:
            (lo, hi, ids, children), ix = stack.pop()
            a, b = (lo - origin) * inv[ix], (hi - origin) * inv[ix]
            near = np.where(parallel[ix], -np.inf, np.minimum(a, b)).max(axis=1)
            far = np.where(parallel[ix], np.inf, np.maximum(a, b)).min(axis=1)
            outside = np.any(parallel[ix] & ((origin < lo) | (origin > hi)), axis=1)
            ix = ix[(~outside) & (far >= np.maximum(near, 0)) & (near <= depth[ix])]
            if not len(ix):
                continue
            if children:
                stack.extend((child, ix) for child in children)
                continue
            delta = origin - self.vertices[ids]
            h = np.cross(rays[ix, None], self.e2[ids])
            det = np.einsum("tq,rtq->rt", self.e1[ids], h)
            valid = np.abs(det) > 1e-12
            div = np.where(valid, det, 1)
            u = np.einsum("tq,rtq->rt", delta, h) / div
            q = np.cross(delta, self.e1[ids])
            v = (rays[ix] @ q.T) / div
            t = np.einsum("tq,tq->t", self.e2[ids], q) / div
            t = np.where(valid & (t > 0) & (u >= 0) & (v >= 0) & (u + v <= 1), t, np.inf)
            col = t.argmin(axis=1)
            best = t[np.arange(len(ix)), col]
            take = best < depth[ix]
            depth[ix[take]], face[ix[take]] = best[take], ids[col[take]]
        return depth, face


class ProxyView:
    def __init__(self, surface, camera, frame):
        self.origin = np.array(frame["position"], dtype=float)
        axis = np.asarray(frame["plannedDirectionEnu"], dtype=float)
        if axis.shape != (3,) or not np.isfinite(axis).all() or not 0.99 <= np.linalg.norm(axis) <= 1.01:
            raise ValueError("Invalid planned camera direction")
        forward = axis / np.linalg.norm(axis)
        up = [0, -1, 0] if abs(forward[2]) > 0.98 else [0, 0, 1]
        right = np.cross(forward, up)
        right /= np.linalg.norm(right)
        self.basis = np.array([right, np.cross(forward, right), forward])
        fx, fy, cx, cy = camera["params"]
        width, height = camera["width"], camera["height"]
        if not (np.isfinite([fx, fy, cx, cy, width, height]).all() and min(fx, fy, width, height) > 0):
            raise ValueError("Invalid camera intrinsics for pairing")
        cols, rows = 32, 24
        self.focal = np.array([fx * cols / width, fy * rows / height])
        self.centre = np.array([cx * cols / width, cy * rows / height])
        self.size = np.array([cols, rows])
        self.image_size = np.array([width, height])
        self.sigma = np.asarray(frame.get("positionSigma", [1.5, 1.5, 3.0]), dtype=float)
        if self.sigma.shape != (3,) or not np.isfinite(self.sigma).all() or np.any(self.sigma < 0):
            raise ValueError("Invalid position uncertainty")
        pixels = np.indices((rows, cols))[::-1].reshape(2, -1).T + 0.5
        directions = (
            np.column_stack(((pixels - self.centre) / self.focal, np.ones(len(pixels)))) @ self.basis
        )
        depth, ids = surface.cast(self.origin, directions)
        self.hit = ids >= 0
        self.points = self.origin + directions * np.where(self.hit, depth, 0)[:, None]
        normals = surface.normals[ids]
        self.normals = normals * np.where(np.sum(normals * directions, axis=1) > 0, -1, 1)[:, None]
        self.visible_points, self.visible_normals = self.points[self.hit], self.normals[self.hit]

    def project_keypoints(self, uv):
        """Intersect each image ray with the local plane sampled by the coarse depth grid."""
        pixel = uv / self.image_size * self.size
        x, y = np.clip(pixel.astype(int), 0, self.size - 1).T
        k = y * self.size[0] + x
        rays = np.column_stack(((pixel - self.centre) / self.focal, np.ones(len(pixel)))) @ self.basis
        rays /= np.linalg.norm(rays, axis=1, keepdims=True)
        normals = self.normals[k]
        dot = np.sum(normals * rays, axis=1)
        ok = self.hit[k] & (dot < -0.25)
        dist = np.sum(normals * (self.points[k] - self.origin), axis=1) / np.where(ok, dot, -1.0)
        ok &= dist > 0
        # Grazing views and uncertain positions are weak evidence against a match.
        sigma_normal = np.linalg.norm(normals * self.sigma, axis=1)
        uncertainty = np.maximum(self.sigma.max(), sigma_normal / np.maximum(-dot, 0.25))
        uncertainty += np.maximum(dist, 0) * np.tan(np.radians(3.0))
        return self.origin + rays * dist[:, None], normals, uncertainty, ok

    def shared_fraction(self, other):
        """Fraction of this image projecting onto visible, agreeing surfaces in the other."""
        local = (self.visible_points - other.origin) @ other.basis.T
        z = local[:, 2]
        uv = local[:, :2] / np.maximum(z, 1e-9)[:, None] * other.focal + other.centre
        ok = (z > 0) & np.all((uv >= 0) & (uv < other.size), axis=1)
        x, y = uv[ok].astype(int).T
        k = y * other.size[0] + x
        # Nearest grid samples on a sloped wall may have very different depths.
        # Compare the surface planes and normals, rejecting intervening geometry.
        plane_distance = np.abs(
            np.sum((self.visible_points[ok] - other.points[k]) * other.normals[k], axis=1)
        )
        normal_dot = np.sum(self.visible_normals[ok] * other.normals[k], axis=1)
        shared = other.hit[k] & (normal_dot > 0.7) & (plane_distance < 0.10)
        return np.count_nonzero(shared) / len(self.hit)


def proxy_pairs(views, legacy):
    # With no reliable view of the proxy, preserve the image's ordinary links.
    pairs = {pair for pair in legacy if any(n not in views for n in pair)}
    ranked = {name: [] for name in views}
    for (a, va), (b, vb) in combinations(views.items(), 2):
        ab = va.shared_fraction(vb)
        if ab < 0.01:
            continue
        overlap = min(ab, vb.shared_fraction(va))
        if overlap >= 0.01:
            ranked[a].append((-overlap, b))
            ranked[b].append((-overlap, a))
    # Bound matching work on long or multi-aircraft routes; retain overlapping route neighbours too.
    legacy = set(legacy)
    for name, neighbours in ranked.items():
        for i, (_, other) in enumerate(sorted(neighbours)):
            pair = tuple(sorted((name, other)))
            if i < 16 or pair in legacy:
                pairs.add(pair)
    return sorted(pairs)


def contradictory_matches(pred_a, pred_b, matches):
    """Mask matches where both measured pixels hit incompatible planning surfaces."""
    points_a, normals_a, sigma_a, hit_a = pred_a
    points_b, normals_b, sigma_b, hit_b = pred_b
    left, right = matches.T
    error = np.linalg.norm(points_a[left] - points_b[right], axis=1)
    tolerance = np.maximum(1.0, 2.5 * np.hypot(sigma_a[left], sigma_b[right]))
    opposite = np.sum(normals_a[left] * normals_b[right], axis=1) < -0.5
    return hit_a[left] & hit_b[right] & (opposite | (error > tolerance))


def check_inliers(database, views, pairs):
    """Check visual inliers before mapping. Pixels off the proxy supply no veto."""
    import pycolmap as colmap

    min_matches = colmap.IncrementalPipelineOptions().min_num_matches
    rejected_matches = dropped_pairs = 0
    with colmap.Database.open(database) as db:
        ids = {image.name: image.image_id for image in db.read_all_images()}

        @lru_cache(maxsize=32)
        def prediction(name):
            return views[name].project_keypoints(db.read_keypoints(ids[name])[:, :2])

        for a, b in pairs:
            if a not in views or b not in views:
                continue
            i, j = ids[a], ids[b]
            if not db.exists_two_view_geometry(i, j):
                continue
            geometry = db.read_two_view_geometry(i, j)
            matches = geometry.inlier_matches
            if not len(matches):
                continue
            incompatible = contradictory_matches(prediction(a), prediction(b), matches)
            if np.any(incompatible):
                kept = matches[~incompatible]
                if len(kept) < min_matches:
                    db.delete_two_view_geometry(i, j)
                    dropped_pairs += 1
                    rejected_matches += len(matches)
                else:
                    geometry.inlier_matches = kept
                    db.update_two_view_geometry(i, j, geometry)
                    rejected_matches += len(matches) - len(kept)
    print(f"Planning proxy excluded {rejected_matches} matches, including {dropped_pairs} photo pairs.")

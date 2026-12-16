import { MathUtils, Mesh, Raycaster, Vector3, type Object3D } from "three";
import type { Vec3 } from "../core/types.ts";
import { cameraUp } from "./dragMath.ts";

/** Only mesh bodies participate; UI markers and the emitting aircraft are excluded. */
function visibleMeshes(roots?: ReadonlyMap<Object3D, string | undefined>, droneId?: string) {
  const meshes: Mesh[] = [];
  roots?.forEach((owner, root) => {
    if (droneId !== undefined && owner === droneId) return;
    for (let parent = root.parent; parent; parent = parent.parent) if (!parent.visible) return;
    root.updateWorldMatrix(true, true);
    root.traverseVisible(node => { if (node instanceof Mesh) meshes.push(node); });
  });
  return meshes;
}

/** Pairs of endpoints for the short outline and its extensions to the nearest surface. */
export function cameraFrustumSegments(position: Vec3, target: Vec3, fov: number, aspect: number,
  roots?: ReadonlyMap<Object3D, string | undefined>, droneId?: string) {
  const solid: Vec3[] = [], dashed: Vec3[] = [];
  const origin = new Vector3(...position);
  const forward = new Vector3(...target).sub(origin);
  const targetDepth = forward.length();
  if (targetDepth < 0.01) return { solid, dashed };

  forward.normalize();
  const right = new Vector3().crossVectors(forward, cameraUp(position, target)).normalize();
  const up = new Vector3().crossVectors(right, forward);
  const halfHeight = Math.tan(MathUtils.degToRad(fov / 2));
  const rays = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) =>
    forward.clone().addScaledVector(right, x * halfHeight * aspect).addScaledVector(up, y * halfHeight));

  // Each ray advances one unit along the optical axis, so its parameter is camera depth.
  const meshes = visibleMeshes(roots, droneId);
  const caster = new Raycaster();
  caster.near = 1e-6;
  const hits = rays.map(ray => {
    const ground = Math.abs(ray.y) < 1e-8 ? Infinity : -origin.y / ray.y;
    const groundDepth = ground > 0 ? ground : Infinity;
    const length = ray.length();
    caster.set(origin, ray.clone().divideScalar(length));
    caster.far = groundDepth * length;
    const hit = caster.intersectObjects(meshes, false).find(({ object, face }) => {
      const material = (object as Mesh).material;
      const surface = Array.isArray(material) ? material[face?.materialIndex ?? 0] : material;
      return surface?.visible && !(surface.transparent && surface.opacity === 0);
    });
    if (hit) return { depth: hit.distance / length, end: hit.point.toArray(), object: true };
    const end = Number.isFinite(groundDepth) ? origin.clone().addScaledVector(ray, groundDepth).setY(0).toArray() : null;
    return { depth: groundDepth, end, object: false };
  });
  // Keep a dashed approach visible even when a nearby wall is inside the usual solid outline.
  const outlineDepth = Math.min(12, targetDepth, ...hits.map(hit => hit.object ? hit.depth * 0.5 : hit.depth));
  const corners = rays.map(ray => origin.clone().addScaledVector(ray, outlineDepth).toArray());
  for (const [i, corner] of corners.entries()) {
    solid.push(position, corner, corner, corners[(i + 1) % corners.length]);
    const hit = hits[i];
    if (hit.end && hit.depth > outlineDepth + 1e-6) dashed.push(corner, hit.end);
  }
  return { solid, dashed };
}

import { Euler, MathUtils, Plane, Vector3, type Ray, type Quaternion } from "three";
import type { CameraView, Vec3 } from "../core/types.ts";

export function editingPlane(view: CameraView, origin: Vec3) {
  const normal = view === "side" ? new Vector3(1, 0, 0)
    : view === "front" ? new Vector3(0, 0, 1) : new Vector3(0, 1, 0);
  return new Plane().setFromNormalAndCoplanarPoint(normal, new Vector3(...origin));
}
export function planeHit(ray: Ray, plane: Plane): Vector3 | null {
  // A near-parallel ray makes a small screen movement jump a very long distance.
  if (Math.abs(ray.direction.dot(plane.normal)) < 0.035) return null;
  return ray.intersectPlane(plane, new Vector3());
}
export function dragPosition(origin: Vec3, start: Vector3, end: Vector3, fine: boolean): Vec3 {
  return new Vector3(...origin).add(end.clone().sub(start).multiplyScalar(fine ? 0.1 : 1)).toArray();
}
export function yawDegrees(rotation: Quaternion, initial = 0): number {
  const direction = new Vector3(0, 0, 1).applyQuaternion(rotation);
  const angle = Math.atan2(direction.x, direction.z) * 180 / Math.PI;
  return angle + Math.round((initial - angle) / 360) * 360;
}

export function eulerFromDegrees([x, y, z]: Vec3) {
  return new Euler(MathUtils.degToRad(x), MathUtils.degToRad(y), MathUtils.degToRad(z), "XYZ");
}

/** Use the equivalent XYZ angles closest to the inspector's last reading when crossing 90 or 180 degrees. */
export function rotationDegrees(rotation: Quaternion, previous: Vec3): Vec3 {
  const euler = new Euler().setFromQuaternion(rotation, "XYZ");
  let [x, y, z] = [euler.x, euler.y, euler.z].map(MathUtils.radToDeg);
  // At +/-90 degrees X and Z describe the same axis. Keep the last Z reading.
  if (Math.abs(Math.abs(y) - 90) < 1e-5) {
    x += Math.sign(y) * (z - previous[2]);
    z = previous[2];
  }
  const closest = (angles: number[]) => angles.map((n, i) => n + 360 * Math.round((previous[i] - n) / 360)) as Vec3;
  const distance = (angles: Vec3) => angles.reduce((sum, n, i) => sum + (n - previous[i]) ** 2, 0);
  const a = closest([x, y, z]), b = closest([x + 180, 180 - y, z + 180]);
  return distance(a) <= distance(b) ? a : b;
}
export function cameraUp(position: Vec3, target: Vec3): Vector3 {
  const direction = new Vector3(...target).sub(new Vector3(...position)).normalize();
  return Math.abs(direction.y) > 0.98 ? new Vector3(0, 0, 1) : new Vector3(0, 1, 0);
}

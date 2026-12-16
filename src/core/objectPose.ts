import type { Orientation, Vec3 } from "./types.ts";

export const unitScale: Vec3 = [1, 1, 1];

/** A project with only a heading has the same orientation as [0, heading, 0]. */
export function objectRotation(pose?: Orientation): Vec3 {
  return pose?.rotationXYZ ?? [0, pose?.rotation ?? 0, 0];
}

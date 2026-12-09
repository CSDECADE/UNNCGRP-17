import type { ReconstructionSetup } from "../reconstruction.ts";
import type { PartTransform, Project, Vec3 } from "../types.ts";

export const wholeBuilding = "capture-building";
const zero: Vec3 = [0, 0, 0];
export const unitScale: Vec3 = [1, 1, 1];

/** Older projects store only the Y angle. */
export function partRotation(pose?: PartTransform): Vec3 {
  return pose?.rotationXYZ ?? [0, pose?.rotation ?? 0, 0];
}

export function buildingPartPrefix(setup: ReconstructionSetup) {
  const hashes = [setup.reference?.sha256, setup.proxy?.sha256].filter(Boolean);
  return [...new Set(hashes)].sort().join("+") + "/";
}

function activeParts<T>(values?: Record<string, T>, setup?: ReconstructionSetup): Record<string, T> | undefined {
  if (!setup || !values) return;
  const prefix = buildingPartPrefix(setup);
  const entries = Object.entries(values).filter(([id]) => id.startsWith(prefix));
  if (entries.length) return Object.fromEntries(entries.map(([id, value]) => [id.slice(prefix.length), value]));
}

export const activePartOffsets = (project: Project, setup?: ReconstructionSetup) => activeParts(project.buildingPartOffsets, setup);
export const activePartTransforms = (project: Project, setup?: ReconstructionSetup) => activeParts(project.buildingPartTransforms, setup);

export function buildingOffsetFor(project: Project, id: string, frameOffset: Vec3): Vec3 {
  return id === wholeBuilding ? project.buildingOffset ?? frameOffset : project.buildingPartOffsets?.[id] ?? zero;
}

export function withBuildingOffset(project: Project, id: string, offset: Vec3): Project {
  if (id === wholeBuilding) return { ...project, buildingOffset: offset };
  return { ...project, buildingPartOffsets: { ...project.buildingPartOffsets, [id]: offset } };
}

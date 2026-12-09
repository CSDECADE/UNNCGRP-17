import type { ReconstructionSetup } from "../reconstruction.ts";
import type { PartOffsets, Project, Vec3 } from "../types.ts";

export const wholeBuilding = "capture-building";
const zero: Vec3 = [0, 0, 0];

export function buildingPartPrefix(setup: ReconstructionSetup) {
  const hashes = [setup.reference?.sha256, setup.proxy?.sha256].filter(Boolean);
  return [...new Set(hashes)].sort().join("+") + "/";
}

export function activePartOffsets(project: Project, setup?: ReconstructionSetup): PartOffsets | undefined {
  if (!setup || !project.buildingPartOffsets) return;
  const prefix = buildingPartPrefix(setup);
  const entries = Object.entries(project.buildingPartOffsets).filter(([id]) => id.startsWith(prefix));
  if (entries.length) return Object.fromEntries(entries.map(([id, value]) => [id.slice(prefix.length), value]));
}

export function buildingOffsetFor(project: Project, id: string, frameOffset: Vec3): Vec3 {
  return id === wholeBuilding ? project.buildingOffset ?? frameOffset : project.buildingPartOffsets?.[id] ?? zero;
}

export function withBuildingOffset(project: Project, id: string, offset: Vec3): Project {
  if (id === wholeBuilding) return { ...project, buildingOffset: offset };
  return { ...project, buildingPartOffsets: { ...project.buildingPartOffsets, [id]: offset } };
}

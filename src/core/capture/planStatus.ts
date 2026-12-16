import type { ReconstructionSetup } from "../reconstruction.ts";
import type { PartOffsets, PartTransforms, Project, Vec3 } from "../types.ts";
import { activePartOffsets, activePartTransforms, partRotation } from "./buildingPlacement.ts";

function sameVector(a: Vec3, b: Vec3) {
  return a === b || a.every((v, i) => v === b[i]);
}

export function samePartOffsets(a?: PartOffsets, b?: PartOffsets) {
  if (a === b) return true;
  const keys = Object.keys(a ?? {});
  return keys.length === Object.keys(b ?? {}).length && keys.every(key => b && Object.hasOwn(b, key) && sameVector(a![key], b[key]));
}

export function samePartTransforms(a?: PartTransforms, b?: PartTransforms) {
  if (a === b) return true;
  const entries = Object.entries(a ?? {});
  return entries.length === Object.keys(b ?? {}).length && entries.every(([key, pose]) => {
    const other = b?.[key];
    return other && sameVector(partRotation(pose), partRotation(other)) && sameVector(pose.scale, other.scale) && sameVector(pose.pivot, other.pivot);
  });
}

function shotGeometryChanged(before: Project, after: Project) {
  return before.viewpoints !== after.viewpoints && (before.viewpoints.length !== after.viewpoints.length ||
    after.viewpoints.some((v, i) => {
      const old = before.viewpoints[i];
      return v !== old && (v.id !== old.id || v.droneId !== old.droneId ||
        !sameVector(v.position, old.position) || !sameVector(v.target, old.target));
    }));
}

/** Called for committed manual edits only. Display properties do not affect a planned route. */
export function recordCapturePlanEdit(before: Project, after: Project): Project {
  if (before === after || before.capturePlan === "edited" ||
      (!before.capturePlan && !before.drones.some(d => d.flightPath))) return after;
  const fleetChanged = before.drones !== after.drones && (before.drones.length !== after.drones.length ||
    after.drones.some((d, i) => {
      const old = before.drones[i];
      return d !== old && (d.id !== old.id || d.flightPath !== old.flightPath ||
        d.fov !== old.fov || !sameVector(d.position, old.position));
    }));
  if (fleetChanged || shotGeometryChanged(before, after) || before.buildingOffset !== after.buildingOffset ||
      before.buildingPartOffsets !== after.buildingPartOffsets || before.buildingPartTransforms !== after.buildingPartTransforms) {
    if (typeof before.capturePlan !== "object") return { ...after, capturePlan: "edited" };
    const plan = { ...before.capturePlan, edited: true };
    delete plan.fixedCheck;
    delete plan.gapShots;
    return { ...after, capturePlan: plan };
  }
  return after;
}

/** Only a committed shot edit creates a request. Keep the goal even when editing the list clears old transit times. */
export function queueFixedShotCheck(before: Project, after: Project, setup?: ReconstructionSetup): Project {
  if (!setup?.proxy || !shotGeometryChanged(before, after) || !before.drones.length || before.drones.length > 2 ||
      before.drones.length !== after.drones.length || before.drones.some((d, i) => d.id !== after.drones[i].id)) return after;
  const prior = typeof before.capturePlan === "object" ? before.capturePlan : undefined;
  const flights = [];
  for (const [i, drone] of before.drones.entries()) {
    const previous = prior?.flights?.[i];
    // A shot can coincide with launch or landing. A second edit must still use the original endpoints.
    const start = prior?.fixedCheck === "pending" && previous ? previous.start : drone.position;
    const goal = (prior?.fixedCheck === "pending" ? previous?.goal : undefined) ??
      drone.flightPath?.at(-1)?.position ?? previous?.goal;
    if (!goal) return after;
    flights.push({ start, goal });
  }
  const plan = { ...prior, proxySha256: setup.proxy.sha256, upAxis: setup.frame.upAxis,
    offset: after.buildingOffset ?? setup.frame.offset, flights, edited: true, fixedCheck: "pending" as const };
  delete plan.gapShots;
  const offsets = activePartOffsets(after, setup);
  if (offsets) plan.partOffsets = offsets;
  else delete plan.partOffsets;
  const transforms = activePartTransforms(after, setup);
  if (transforms) plan.partTransforms = transforms;
  else delete plan.partTransforms;
  return { ...after, capturePlan: plan };
}

type PlanStatus = "none" | "unverified" | "edited" | "computed" | "scene-changed";

export function capturePlanStatus(project: Project, setup?: ReconstructionSetup): PlanStatus {
  const plan = project.capturePlan;
  if (!plan) return project.drones.some(d => d.flightPath) ? "unverified" : "none";
  if (plan === "edited" || plan.edited) return project.viewpoints.length || project.drones.some(d => d.flightPath) ||
    (typeof plan === "object" && plan.fixedCheck) ? "edited" : "none";
  return setup?.proxy?.sha256 === plan.proxySha256 && setup.frame.upAxis === plan.upAxis &&
    sameVector(plan.offset, project.buildingOffset ?? setup.frame.offset) &&
    samePartOffsets(plan.partOffsets, activePartOffsets(project, setup)) &&
    samePartTransforms(plan.partTransforms, activePartTransforms(project, setup)) ? "computed" : "scene-changed";
}

export function routeCoverage(project: Project, status: PlanStatus) {
  if (status === "unverified") return project.reportedCoverage;
  if (status !== "computed") return undefined;
  const plan = project.capturePlan;
  return typeof plan === "object" && typeof plan.fixedCheck === "object" ? plan.fixedCheck : project.reportedCoverage;
}

/** Count camera stops only. The fleet finishes when the last aircraft reaches its final timed node. */
export function routeOverviewMetrics(project: Project) {
  const shotCounts = new Map<string, number>();
  let latest: number | undefined;
  let allTimed = true;
  for (const shot of project.viewpoints) {
    shotCounts.set(shot.droneId, (shotCounts.get(shot.droneId) ?? 0) + 1);
    if (shot.time === undefined) allTimed = false;
    else latest = Math.max(latest ?? 0, shot.time);
  }
  for (const drone of project.drones) {
    const arrival = drone.flightPath?.at(-1)?.time;
    if (arrival !== undefined) latest = Math.max(latest ?? 0, arrival);
  }
  return { shotCounts, completionTime: allTimed ? latest : undefined };
}

import { UserInputError } from "../feedback.ts";
import { makeDrone, uid, validateProject } from "../project.ts";
import { modelToApp, type BuildingFrame } from "../reconstruction.ts";
import type { FlightPoint, Project, RouteCoverage, Vec3, Viewpoint } from "../types.ts";
import { applyRoute } from "./orbit.ts";
import { appToEnu } from "./format.ts";
import { addOverlapShots, type OverlapOptions } from "./overlap.ts";

function invalid(): never {
  throw new UserInputError("请选择有效的单机或双机 DronePathPlannerN 规划结果。");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}

function xyz(value: unknown): Vec3 {
  const { x, y, z } = record(value);
  if (typeof x !== "number" || typeof y !== "number" || typeof z !== "number" ||
      ![x, y, z].every(Number.isFinite)) return invalid();
  return [x, y, z];
}

function shotTarget(position: Vec3, shot: Record<string, unknown>, frame: BuildingFrame): Vec3 {
  const axis = xyz(shot.axis);
  const distance = shot.dist_m;
  if (Math.hypot(...axis) < 0.99 || Math.hypot(...axis) > 1.01 ||
      typeof distance !== "number" || !Number.isFinite(distance) || distance <= 0) return invalid();
  const target: Vec3 = [
    position[0] + axis[0] * distance,
    position[1] + axis[1] * distance,
    position[2] + axis[2] * distance,
  ];
  return modelToApp(target, frame);
}

/** Map the planner's Z-up OBJ coordinates using the same placement as the building. */
function parseNuavCaptureRoute(project: Project, input: unknown, frame: BuildingFrame, overlap?: OverlapOptions) {
  if (frame.upAxis !== "z") throw new UserInputError("此规划结果需要与参考模型对齐的 Z 轴朝上 OBJ。");
  if (project.drones.length > 1) throw new UserInputError("单机规划要求项目最多有一架无人机。");
  const result = record(input);
  if (result.format !== "drone-coverage-path-nuav/v1" || result.droneCount !== 1 ||
      !Array.isArray(result.drones) || result.drones.length !== 1) return invalid();
  const fov = record(result.coverageParams).fovDeg;
  if (typeof fov !== "number" || !Number.isFinite(fov) || fov < 10 || fov > 120) return invalid();
  const drone = record(result.drones[0]);
  if (drone.id !== 1 || !Array.isArray(drone.path) || !Array.isArray(drone.shots) || !drone.shots.length)
    return invalid();
  const path = drone.path.map(record);
  const plannedShots: unknown[] = drone.shots;
  let next = 0;
  const shots = path.flatMap((waypoint, index) => {
    if (waypoint.shot === 0) return [];
    if (waypoint.shot !== 1) return invalid();
    const shot = record(plannedShots[next++]);
    const position = xyz(waypoint);
    if (shot.pathIndex !== index || xyz(shot).some((n, i) => Math.abs(n - position[i]) > 1e-5))
      return invalid();
    return [{ pathIndex: index, position: modelToApp(position, frame), target: shotTarget(position, shot, frame) }];
  });
  if (next !== plannedShots.length) return invalid();
  const start = modelToApp(xyz(drone.start), frame);
  const views = overlap
    ? addOverlapShots(shots, path.map((waypoint) => modelToApp(xyz(waypoint), frame)), overlap)
    : { shots, originalIndices: shots.map((_, i) => i) };
  return {
    project: applyRoute({ ...project, drones: [{ ...(project.drones[0] ?? makeDrone(1)), position: start, fov }] }, views.shots),
    originalIndices: views.originalIndices,
  };
}


export type PlannerFlight = { start: Vec3; goal: Vec3 };
export const plannerWorld: BuildingFrame = { upAxis: "z", offset: [0, 0, 0] };

function samePosition(a: Vec3, b: Vec3) {
  return a.every((n, i) => Math.abs(n - b[i]) <= 1e-5);
}

function readCoverage(value: unknown): RouteCoverage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { achievedRatio, effectiveCoverageRatio, targetMet, multiViewCoverageRatio, multiViewMinAngleDeg } = value as Record<string, unknown>;
  const ratio = (n: unknown): n is number => typeof n === "number" && n >= 0 && n <= 1;
  if (!ratio(achievedRatio) || !ratio(effectiveCoverageRatio)) return undefined;
  return { overall: achievedRatio, effective: effectiveCoverageRatio,
    ...(ratio(multiViewCoverageRatio) && typeof multiViewMinAngleDeg === "number" && multiViewMinAngleDeg > 0 && multiViewMinAngleDeg <= 180 &&
      { multiView: { ratio: multiViewCoverageRatio, minAngleDeg: multiViewMinAngleDeg } }),
    ...(typeof targetMet === "boolean" && { targetMet }) };
}

function applyFleetRoute(project: Project, data: Record<string, unknown>, frame: BuildingFrame, expected?: PlannerFlight[],
  keepFixedShots = false, allowInfill = false): Project {
  if (frame.upAxis !== "z") throw new UserInputError("v2 规划文件使用 Z 轴朝上坐标。");
  const count = data.droneCount;
  if ((count !== 1 && count !== 2) || !Array.isArray(data.drones) || data.drones.length !== count ||
      project.drones.length > count || (expected && expected.length !== count)) return invalid();
  const { maxSpeed, climbSpeed } = record(data.params);
  const fov = record(data.coverageParams).fovDeg;
  if (typeof maxSpeed !== "number" || !Number.isFinite(maxSpeed) || maxSpeed <= 0 ||
      typeof climbSpeed !== "number" || !Number.isFinite(climbSpeed) || climbSpeed <= 0 ||
      typeof fov !== "number" || !Number.isFinite(fov) || fov < 10 || fov > 120) return invalid();

  const fleet = data.drones.map(record);
  const viewpoints: Viewpoint[] = [];
  const drones = Array.from({ length: count }, (_, i) => {
    const route = fleet.find(d => d.id === i + 1);
    if (!route || !Array.isArray(route.path) || !route.path.length || route.path.length > 100000 ||
        !Array.isArray(route.shots) || route.shots.length > 2000) return invalid();
    const start = xyz(route.start), goal = xyz(route.goal);
    for (const [list, endpoint] of [[data.starts, start], [data.goals, goal]] as const) {
      if (list !== undefined && (!Array.isArray(list) || list.length !== count || !samePosition(xyz(list[i]), endpoint))) return invalid();
    }
    const path = route.path.map(record);
    if (!samePosition(start, xyz(path[0])) || !samePosition(goal, xyz(path[path.length - 1])) ||
        (expected && (!samePosition(start, expected[i].start) || !samePosition(goal, expected[i].goal)))) return invalid();

    const drone = project.drones[i] ?? makeDrone(i + 1);
    const fixed = keepFixedShots ? project.viewpoints.filter(v => v.droneId === drone.id) : undefined;
    const shots = route.shots.map(record);
    const added = allowInfill ? shots.filter(s => s.supplemental === true).length : 0;
    if (fixed && fixed.length + added !== shots.length) return invalid();
    let originalIndex = 0;
    const flightPath: FlightPoint[] = [];
    let shotIndex = 0, time = 0;
    let direction: Vec3 = [0, 0, -1];
    if (shots.length) {
      const first = xyz(shots[0]), target = shotTarget(first, shots[0], frame), position = modelToApp(first, frame);
      direction = target.map((n,k) => n - position[k]) as Vec3;
    }
    for (const [index, node] of path.entries()) {
      const raw = xyz(node);
      let position = modelToApp(raw, frame);
      const previous = flightPath.at(-1);
      if (previous) {
        const [x,y,z] = previous.position;
        time += Math.max(Math.hypot(position[0]-x, position[2]-z) / maxSpeed, Math.abs(position[1]-y) / climbSpeed);
      }
      let target = position.map((n,k) => n + direction[k]) as Vec3;
      let dwell = 0;
      if (node.shot === 1) {
        const shot = shots[shotIndex++];
        if (!shot || shot.pathIndex !== index || !samePosition(raw, xyz(shot)) ||
            typeof shot.shotTime_s !== "number" || !Number.isFinite(shot.shotTime_s) || shot.shotTime_s < 0) return invalid();
        dwell = shot.shotTime_s;
        target = shotTarget(raw, shot, frame);
        const supplemental = shot.supplemental === true;
        if (fixed && supplemental && !allowInfill) return invalid();
        const original = fixed && !supplemental ? fixed[originalIndex++] : undefined;
        if (original) {
          if (!samePosition(position, original.position) || !samePosition(target, original.target)) return invalid();
          position = original.position;
          target = original.target;
        }
        direction = target.map((n,k) => n - position[k]) as Vec3;
        viewpoints.push(original ? { ...original, time } :
          { id: uid(), droneId: drone.id, name: `${supplemental ? "补拍点" : "拍摄点"} ${shotIndex}`, position, target, time });
      } else if (node.shot !== 0) return invalid();
      if (previous && previous.time === time) flightPath.pop();
      flightPath.push({ position, target, time });
      if (dwell > 0) {
        time += dwell;
        flightPath.push({ position, target, time });
      }
    }
    if (shotIndex !== shots.length || (fixed && originalIndex !== fixed.length)) return invalid();
    return { ...drone, position: flightPath[0].position, fov: keepFixedShots ? drone.fov : fov, flightPath };
  });
  if (keepFixedShots) {
    if (allowInfill && viewpoints.length !== project.viewpoints.length) {
      const report = record(data.infill);
      if (report.shots !== viewpoints.length - project.viewpoints.length) return invalid();
      return validateProject({ ...project, drones, viewpoints, reportedCoverage: undefined });
    }
    const byId = new Map(viewpoints.map(v => [v.id, v]));
    return validateProject({ ...project, drones, viewpoints: project.viewpoints.map(v => byId.get(v.id)), reportedCoverage: undefined });
  }
  return validateProject({ ...project, drones, viewpoints, source: "导入的算法结果", capturePlan: undefined,
    reportedCoverage: readCoverage(data.coverage) });
}

export function fixedShotRequest(project: Project, purpose: "check" | "infill" = "check") {
  const plan = project.capturePlan;
  if (typeof plan !== "object" || (purpose === "check" && plan.fixedCheck !== "pending") || plan.flights?.length !== project.drones.length)
    throw new UserInputError("航线缺少原始终点，请先计算规划航线。");
  return { flights: plan.flights.map(f => ({ start: appToEnu(f.start), goal: appToEnu(f.goal) })),
    fixedShots: project.drones.map(d => project.viewpoints.filter(v => v.droneId === d.id)
      .map(v => ({ position: appToEnu(v.position), target: appToEnu(v.target), fov: d.fov }))),
    coverage: plan.coverageGoal ?? 1, demoLimits: plan.demoLimits ?? false };
}

export function applyFixedShotResult(project: Project, raw: unknown, expected: PlannerFlight[], purpose: "check" | "infill" = "check"): Project {
  const data = record(raw), plan = project.capturePlan;
  if (data.fixedShots !== true || data.format !== "drone-coverage-path-nuav/v2" || typeof plan !== "object") return invalid();
  const coverage = readCoverage(data.coverage);
  if (coverage?.targetMet === undefined) return invalid();
  const next = applyFleetRoute(project, data, plannerWorld, expected, true, purpose === "infill");
  return { ...next, capturePlan: { ...plan, edited: false, fixedCheck: { ...coverage, targetMet: coverage.targetMet } } };
}

export function applyNuavCaptureRoute(project: Project, input: unknown, frame: BuildingFrame, expected?: PlannerFlight[]): Project {
  const data = record(input);
  if (data.format === "drone-coverage-path-nuav/v2") return applyFleetRoute(project, data, frame, expected);
  if (expected && expected.length !== 1) return invalid();
  return parseNuavCaptureRoute(project, data, frame).project;
}

export function buildNuavOverlapRoute(project: Project, input: unknown, frame: BuildingFrame, overlap: OverlapOptions) {
  return parseNuavCaptureRoute(project, input, frame, overlap);
}

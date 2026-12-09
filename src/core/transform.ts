import { clearTiming } from "./project.ts";
import { recordCapturePlanEdit } from "./capture/planStatus.ts";
import { buildingOffsetFor, partRotation, unitScale, wholeBuilding, withBuildingOffset } from "./capture/buildingPlacement.ts";
import type { Project, Selection, Tool, Vec3 } from "./types.ts";
import { pushHistory, type History } from "./history.ts";

export type TransformTarget = "position" | "target";
export function supportsTransform(selection: Selection, tool: Tool) {
  const part = selection?.type === "captureBuilding" && selection.id !== wholeBuilding;
  if (tool === "scale") return selection?.type === "model" || part;
  if (tool === "rotate") return !selection || selection.type === "drone" || selection.type === "model" || part;
  return true;
}

export type TransformOptions = {
  target: TransformTarget;
  snap: number;
  lockHeight: boolean;
};
export type TransformSession = {
  base: Project;
  draft: Project;
  selection: NonNullable<Selection>;
  initialBuildingOffset?: Vec3;
  buildingPivot?: Vec3;
  options: TransformOptions;
};

function selectedItem(project: Project, selection: NonNullable<Selection>) {
  return selection.type === "model"
    ? project.models.find((item) => item.id === selection.id)
    : selection.type === "drone"
      ? project.drones.find((item) => item.id === selection.id)
      : project.viewpoints.find((item) => item.id === selection.id);
}

export function beginTransformSession(
  project: Project,
  selection: Selection,
  options: TransformOptions,
  buildingOffset?: Vec3,
  buildingPivot?: Vec3,
): TransformSession | null {
  if (!selection) return null;
  if (selection.type === "captureBuilding") {
    if (!buildingOffset || options.target !== "position") return null;
    return { base: project, draft: project, selection, options, initialBuildingOffset: buildingOffsetFor(project, selection.id, buildingOffset),
      buildingPivot: selection.id === wholeBuilding ? undefined : project.buildingPartTransforms?.[selection.id]?.pivot ?? buildingPivot };
  }
  const item = selectedItem(project, selection);
  if (!item || ("locked" in item && item.locked)) return null;
  if ("visible" in item && !item.visible) return null;
  if ("droneId" in item && !project.drones.some((d) => d.id === item.droneId && d.visible)) return null;
  if (options.target === "target" && selection.type !== "viewpoint") return null;
  return { base: project, draft: project, selection: { ...selection }, options: { ...options } };
}

const sameNumber = (a: number, b: number) => Math.abs(a - b) < 1e-6;
const sameVector = (a: Vec3, b: Vec3) => a.every((value, i) => sameNumber(value, b[i]));
function readVector(value: unknown): Vec3 | null {
  return Array.isArray(value) && value.length === 3 && value.every((n) => typeof n === "number" && Number.isFinite(n))
    ? [...value] as Vec3
    : null;
}
function constrainedPosition(value: Vec3, initial: Vec3, options: TransformOptions, minHeight = 0): Vec3 {
  return value.map((n, index) => {
    if (sameNumber(n, initial[index])) return initial[index];
    if (index === 1 && options.target === "position" && options.lockHeight) return initial[1];
    const snapped = options.snap > 0 ? Math.round(n / options.snap) * options.snap : n;
    const min = index === 1 && options.target === "position" ? minHeight : -10000;
    return Math.max(min, Math.min(10000, snapped));
  }) as Vec3;
}

/** Update a transient copy only. Timing is invalidated when the edit is committed. */
export function updateTransformSession(session: TransformSession, values: Record<string, unknown>): TransformSession {
  const { selection, base, options } = session;
  if (session.initialBuildingOffset) {
    const value = readVector(values.position);
    if (value) {
      const offset = constrainedPosition(value, session.initialBuildingOffset, options, -10000);
      return { ...session, draft: sameVector(offset, session.initialBuildingOffset) ? base : withBuildingOffset(base, selection.id, offset) };
    }
    const { buildingPivot: pivot } = session;
    if (!pivot) return session;
    const initial = base.buildingPartTransforms?.[selection.id];
    const size = readVector(values.size);
    const scale = size ? size.map(n => Math.max(0.1, Math.min(10000, Math.abs(n)))) as Vec3 : initial?.scale ?? unitScale;
    const previous = partRotation(initial);
    const angles = readVector(values.rotationXYZ) ?? [...previous] as Vec3;
    if (typeof values.rotation === "number" && Number.isFinite(values.rotation)) angles[1] = values.rotation;
    const rotationXYZ = angles.map(n => Math.max(-10000, Math.min(10000, n))) as Vec3;
    if (sameVector(scale, initial?.scale ?? unitScale) && sameVector(rotationXYZ, previous)) return { ...session, draft: base };
    const pose = { pivot, scale, rotation: rotationXYZ[1], ...(rotationXYZ[0] !== 0 || rotationXYZ[2] !== 0 ? { rotationXYZ } : {}) };
    const transforms = { ...base.buildingPartTransforms, [selection.id]: pose };
    return { ...session, draft: { ...base, buildingPartTransforms: transforms } };
  }
  const initial = selectedItem(base, selection)!;
  const current = selectedItem(session.draft, selection)!;
  const next = { ...current };
  const vector = readVector(values[options.target]);
  if (options.target === "target" && "target" in next && "target" in initial) {
    if (vector) next.target = constrainedPosition(vector, initial.target, options);
  } else if (options.target === "position") {
    if (vector) next.position = constrainedPosition(vector, initial.position, options);
    if ("rotation" in next && typeof values.rotation === "number" && Number.isFinite(values.rotation))
      next.rotation = Math.max(-10000, Math.min(10000, values.rotation));
    const size = readVector(values.size);
    if ("size" in next && size)
      next.size = size.map((n) => Math.max(0.1, Math.min(10000, Math.abs(n)))) as Vec3;
  }
  const unchanged = sameVector(next.position, initial.position)
    && (!("target" in next) || !("target" in initial) || sameVector(next.target, initial.target))
    && (!("rotation" in next) || !("rotation" in initial) || sameNumber(next.rotation, initial.rotation))
    && (!("size" in next) || !("size" in initial) || sameVector(next.size, initial.size));
  if (unchanged) return { ...session, draft: base };
  const draft: Project = selection.type === "model"
    ? { ...base, models: base.models.map((m) => m.id === selection.id ? next as typeof m : m) }
    : selection.type === "drone"
      ? { ...base, drones: base.drones.map((d) => d.id === selection.id ? next as typeof d : d) }
      : { ...base, viewpoints: base.viewpoints.map((v) => v.id === selection.id ? next as typeof v : v) };
  return { ...session, draft };
}

/** Preserve the transit nodes, arrival times and shot dwell of a manually adjusted v2 plan. */
export function syncMovedFlightPoint(project: Project, droneId: string, time: number,
  changes: { position?: Vec3; target?: Vec3 }): Project {
  const drone = project.drones.find(d => d.id === droneId);
  const path = drone?.flightPath;
  if (!drone || !path) return project;
  const index = path.findIndex(point => point.time === time);
  if (index < 0) return project;
  const arrival = path[index], next = path[index + 1];
  if ((!changes.position || changes.position.every((v, i) => v === arrival.position[i])) &&
      (!changes.target || changes.target.every((v, i) => v === arrival.target[i]))) return project;
  const photoAt = (t: number) => project.viewpoints.some(v => v.droneId === droneId && v.time === t);
  const dwell = next && photoAt(time) && !photoAt(next.time) &&
    sameVector(arrival.position, next.position) && sameVector(arrival.target, next.target);
  const flightPath = path.slice();
  flightPath[index] = { ...arrival, ...changes };
  if (dwell) flightPath[index + 1] = { ...next, ...changes };
  return { ...project, source: "用户手动编排",
    drones: project.drones.map(d => d.id === droneId ? { ...d, position: flightPath[0].position, flightPath } : d),
    viewpoints: project.viewpoints.map(v => v.droneId === droneId && v.time === time ? { ...v, ...changes } : v) };
}

/** A null result means nothing changed, so history and imported times stay intact. */
export function finishTransformSession(session: TransformSession): Project | null {
  if (session.draft === session.base) return null;
  if (session.selection.type === "captureBuilding") return session.draft;
  const item = selectedItem(session.base, session.selection);
  if (item && "droneId" in item) {
    const moved = session.draft.viewpoints.find(v => v.id === item.id)!;
    if (item.time !== undefined && session.base.drones.find(d => d.id === item.droneId)?.flightPath)
      return syncMovedFlightPoint(session.draft, item.droneId, item.time, { position: moved.position, target: moved.target });
    return clearTiming(session.draft, [item.droneId]);
  }
  if (item && "flightPath" in item && item.flightPath) {
    const position = selectedItem(session.draft, session.selection)!.position;
    if (!sameVector(position, item.position))
      return syncMovedFlightPoint(session.draft, item.id, item.flightPath[0].time, { position });
  }
  return { ...session.draft, source: "用户手动编排" };
}

/** Reject stale or cancelled completions and append exactly one history entry. */
export function commitTransformHistory(history: History, session: TransformSession | null, label = "调整对象"): History {
  if (!session || history.present.project !== session.base) return history;
  const project = finishTransformSession(session);
  if (!project) return history;
  if (session.selection.type === "captureBuilding") {
    const id = session.selection.id;
    const old = session.base.buildingPartTransforms?.[id], next = project.buildingPartTransforms?.[id];
    label = next === old ? "移动采集建筑" : sameVector(partRotation(next), partRotation(old)) ? "缩放采集建筑" : "旋转采集建筑";
  }
  return pushHistory(history, recordCapturePlanEdit(session.base, project), label);
}

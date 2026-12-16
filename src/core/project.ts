import type {
  Drone,
  Model,
  ModelKind,
  Project,
  Vec3,
  Viewpoint,
} from "./types.ts";
import { ProjectValidationError, UserInputError } from "./feedback.ts";
import { validateBackground } from "./background.ts";
export const uid = () => crypto.randomUUID();
export const droneColors = ["#55c4c0", "#f2a35a", "#a78bfa", "#ec8aa6"];
export function makeModel(kind: ModelKind, n: number): Model {
  return {
    id: uid(),
    kind,
    name: `${{ box: "长方体", cylinder: "圆柱塔", building: "教学楼" }[kind]} ${n}`,
    position: [0, 0, 0],
    rotation: 0,
    size:
      kind === "building"
        ? [24, 18, 14]
        : kind === "cylinder"
          ? [8, 20, 8]
          : [12, 10, 12],
    color: "#bdc5d2",
    visible: true,
    locked: false,
  };
}
export function makeDrone(n: number): Drone {
  return {
    id: uid(),
    name: `无人机 ${String(n).padStart(2, "0")}`,
    position: [-24, 14, 22],
    rotation: 0,
    color: droneColors[(n - 1) % droneColors.length],
    fov: 60,
    visible: true,
  };
}
export function emptyProject(): Project {
  return {
    version: 1,
    name: "未命名项目",
    models: [],
    drones: [],
    viewpoints: [],
    source: "用户手动编排",
  };
}
export function exampleProject(): Project {
  const a = makeDrone(1),
    b = makeDrone(2);
  a.position = [-27, 15, 24];
  b.position = [30, 22, -22];
  const building = makeModel("building", 1);
  building.name = "教学楼 A";
  const tower = makeModel("cylinder", 1);
  tower.name = "观测塔";
  tower.position = [27, 0, -12];
  tower.size = [7, 24, 7];
  const annex = makeModel("box", 1);
  annex.name = "实验楼";
  annex.position = [-25, 0, -16];
  annex.size = [13, 9, 12];
  annex.color = "#8998ac";
  const routes: Vec3[][] = [
    [
      [-27, 15, 24],
      [-6, 18, 30],
      [22, 20, 25],
      [30, 22, 8],
    ],
    [
      [30, 22, -22],
      [8, 24, -30],
      [-20, 22, -28],
      [-32, 18, -6],
    ],
  ];
  return {
    version: 1,
    name: "校园航拍 · 方案 01",
    models: [building, tower, annex],
    drones: [a, b],
    source: "内置示例",
    viewpoints: [a, b].flatMap((d, i) =>
      routes[i].map((position, j) => ({
        id: uid(),
        droneId: d.id,
        name: `拍摄点 ${j + 1}`,
        position,
        target: [0, 10, 0],
      })),
    ),
  };
}
const fail = (msg: string): never => {
  throw new ProjectValidationError(msg);
};
const finite = (n: unknown, min = -10000, max = 10000): number =>
  typeof n === "number" && Number.isFinite(n) && n >= min && n <= max
    ? n
    : fail("数值超出支持范围");
const str = (s: unknown): string =>
  typeof s === "string" && s.trim().length > 0 && s.length <= 160
    ? s
    : fail("名称或标识无效");
const vec = (v: unknown, positive = false, limit = 10000): Vec3 =>
  Array.isArray(v) && v.length === 3
    ? (v.map((n) => finite(n, positive ? 0.1 : -limit, limit)) as Vec3)
    : fail("三维坐标无效");
function orientation(value: Record<string, unknown>) {
  return { rotation: finite(value.rotation), ...(value.rotationXYZ !== undefined && { rotationXYZ: vec(value.rotationXYZ) }) };
}
const color = (c: unknown) =>
  typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c) ? c : fail("颜色格式无效");
const bool = (x: unknown) =>
  typeof x === "boolean" ? x : fail("显隐或锁定设置无效");
const record = (x: unknown): Record<string, unknown> =>
  x && typeof x === "object" && !Array.isArray(x)
    ? (x as Record<string, unknown>)
    : fail("对象格式无效");
const array = (x: unknown, limit: number): unknown[] =>
  Array.isArray(x) && x.length <= limit ? x : fail("对象数量或列表格式无效");
export function validateProject(input: unknown): Project {
  const p = record(input);
  if (p.version !== 1) fail("不支持此项目版本");
  const models: Model[] = array(p.models, 500).map((x) => {
    const m = record(x);
    if (!["box", "cylinder", "building"].includes(String(m.kind)))
      fail("未知内置模型");
    return {
      id: str(m.id),
      name: str(m.name),
      kind: m.kind as ModelKind,
      position: vec(m.position),
      ...orientation(m),
      size: vec(m.size, true),
      color: color(m.color),
      visible: bool(m.visible),
      locked: bool(m.locked),
    };
  });
  const drones: Drone[] = array(p.drones, 50).map((x) => {
    const d = record(x);
    const flightPath = d.flightPath === undefined ? undefined : array(d.flightPath, 100000).map((item) => {
      const point = record(item);
      return { position: vec(point.position), target: vec(point.target), time: finite(point.time, 0, 86400) };
    });
    if (flightPath && (!flightPath.length || flightPath[0].time !== 0 ||
        flightPath.some((point, i) => i > 0 && point.time <= flightPath[i-1].time))) fail("完整航线时间无效");
    return {
      id: str(d.id),
      name: str(d.name),
      position: vec(d.position),
      ...orientation(d),
      ...(d.scale !== undefined && { scale: vec(d.scale, true) }),
      color: color(d.color),
      fov: finite(d.fov, 10, 120),
      visible: bool(d.visible),
      ...(flightPath && { flightPath }),
    };
  });
  const viewpoints: Viewpoint[] = array(p.viewpoints, 2000).map((x) => {
    const v = record(x);
    const out: Viewpoint = {
      id: str(v.id),
      name: str(v.name),
      droneId: str(v.droneId),
      position: vec(v.position),
      target: vec(v.target),
    };
    if (v.time !== undefined) out.time = finite(v.time, 0, 86400);
    return out;
  });
  const ids = [...models, ...drones, ...viewpoints].map((o) => o.id);
  if (new Set(ids).size !== ids.length) fail("对象标识重复");
  if (viewpoints.some((v) => !drones.some((d) => d.id === v.droneId)))
    fail("拍摄点引用了不存在的无人机");
  for (const d of drones) {
    const route = viewpoints.filter((v) => v.droneId === d.id),
      timed = route.filter((v) => v.time !== undefined);
    if (timed.length && timed.length !== route.length)
      fail("同一航线的时间信息必须完整");
    if (timed.some((v, i) => i > 0 && v.time! <= timed[i - 1].time!))
      fail("航线时间必须严格递增");
    if (d.flightPath) {
      const arrivals = new Map(d.flightPath.map(point => [point.time, point]));
      if (d.position.some((n, i) => n !== d.flightPath![0].position[i]) ||
          route.some(shot => {
            const node = shot.time === undefined ? undefined : arrivals.get(shot.time);
            return !node || shot.position.some((n, i) => n !== node.position[i]) ||
              shot.target.some((n, i) => n !== node.target[i]);
          })) fail("拍摄点或起点与完整航线不匹配");
    }
  }
  const source = ["内置示例", "用户手动编排", "导入的算法结果"].includes(
    String(p.source),
  )
    ? (p.source as Project["source"])
    : fail("方案来源无效");
  const project: Project = { version: 1, name: str(p.name), models, drones, viewpoints, source };
  function coverageRatios(report: Record<string, unknown>) {
    const multi = report.multiView === undefined ? undefined : record(report.multiView);
    return { overall: finite(report.overall, 0, 1), effective: finite(report.effective, 0, 1),
      ...(multi && { multiView: { ratio: finite(multi.ratio, 0, 1), minAngleDeg: finite(multi.minAngleDeg, Number.MIN_VALUE, 180) } }) };
  }
  if (p.reportedCoverage !== undefined) {
    const report = record(p.reportedCoverage);
    project.reportedCoverage = { ...coverageRatios(report),
      ...(report.targetMet !== undefined && { targetMet: bool(report.targetMet) }) };
  }
  function partOffsets(value: unknown) {
    return Object.fromEntries(Object.entries(record(value)).map(([id, offset]) => [id, vec(offset)]));
  }
  function partTransforms(value: unknown) {
    return Object.fromEntries(Object.entries(record(value)).map(([id, raw]) => {
      const part = record(raw);
      return [id, { pivot: vec(part.pivot, false, Number.MAX_VALUE), ...orientation(part), scale: vec(part.scale, true) }];
    }));
  }
  if (p.buildingPartOffsets !== undefined) project.buildingPartOffsets = partOffsets(p.buildingPartOffsets);
  if (p.buildingPartTransforms !== undefined) project.buildingPartTransforms = partTransforms(p.buildingPartTransforms);
  if (p.capturePlan === "edited") project.capturePlan = "edited";
  else if (p.capturePlan !== undefined) {
    const plan = record(p.capturePlan);
    if (typeof plan.proxySha256 !== "string" || !/^[0-9a-f]{64}$/.test(plan.proxySha256) ||
        (plan.upAxis !== "y" && plan.upAxis !== "z")) return fail("采集航线的规划记录无效");
    project.capturePlan = { proxySha256: plan.proxySha256, upAxis: plan.upAxis, offset: vec(plan.offset) };
    const saved = project.capturePlan;
    if (plan.gapShots !== undefined) {
      const ids = new Set(project.viewpoints.map(v => v.id));
      saved.gapShots = [...new Set(array(plan.gapShots, 400).filter((id): id is string => typeof id === "string" && ids.has(id)))];
    }
    if (plan.partOffsets !== undefined) saved.partOffsets = partOffsets(plan.partOffsets);
    if (plan.partTransforms !== undefined) saved.partTransforms = partTransforms(plan.partTransforms);
    if (plan.coverageGoal !== undefined) saved.coverageGoal = finite(plan.coverageGoal, 0.01, 1);
    if (plan.demoLimits !== undefined) saved.demoLimits = bool(plan.demoLimits);
    if (plan.edited !== undefined) saved.edited = bool(plan.edited);
    if (plan.flights !== undefined) saved.flights = array(plan.flights, 2).map(value => {
      const flight = record(value);
      return { start: vec(flight.start), goal: vec(flight.goal) };
    });
    if (plan.fixedCheck === "pending") saved.fixedCheck = "pending";
    else if (plan.fixedCheck !== undefined) {
      const check = record(plan.fixedCheck);
      saved.fixedCheck = { ...coverageRatios(check), targetMet: bool(check.targetMet) };
    }
  }
  if (p.buildingOffset !== undefined) project.buildingOffset = vec(p.buildingOffset);
  if (p.background !== undefined) project.background = validateBackground(p.background);
  return project;
}
export function parseProject(text: string): Project {
  return validateProject(parseFile(text));
}
function parseFile(text: string): unknown {
  if (new TextEncoder().encode(text).byteLength > 5_000_000)
    throw new UserInputError("文件超过 5 MB，请选择较小的文件。");
  try { return JSON.parse(text); }
  catch { throw new UserInputError("文件内容无法识别，请选择完整的 JSON 文件。"); }
}
export function routeFor(p: Project, id: string) {
  return p.viewpoints.filter((v) => v.droneId === id);
}
export function timing(p: Project) {
  const timed =
    (p.viewpoints.length > 0 || p.drones.some(d => d.flightPath?.length)) && p.viewpoints.every(v => v.time !== undefined);
  let duration = timed ? 1 : 10;
  for (const d of p.drones) {
    const shots = routeFor(p, d.id);
    const end = d.flightPath?.at(-1)?.time ?? (timed ? shots.at(-1)?.time ?? 0 : (shots.length - 1) * 6);
    duration = Math.max(duration, end);
  }
  return { timed, duration };
}
export function poseAt(
  p: Project,
  drone: Drone,
  progress: number,
): { position: Vec3; target: Vec3 } {
  const route = drone.flightPath ?? routeFor(p, drone.id);
  if (!route.length) return { position: drone.position, target: [0, 0, 0] };
  const { timed, duration } = timing(p),
    cursor = Math.max(0, Math.min(1, progress)) * duration;
  const timeAt = (i: number) => drone.flightPath || timed ? route[i].time! : i * 6;
  if (cursor <= timeAt(0))
    return { position: route[0].position, target: route[0].target };
  if (cursor >= timeAt(route.length - 1))
    return { position: route.at(-1)!.position, target: route.at(-1)!.target };
  let lo = 0, next = route.length - 1;
  while (next - lo > 1) {
    const mid = (lo + next) >>> 1;
    if (timeAt(mid) <= cursor) lo = mid;
    else next = mid;
  }
  const t = (cursor - timeAt(lo)) / (timeAt(next) - timeAt(lo));
  const mix = (a: Vec3, b: Vec3): Vec3 =>
    a.map((n, i) => n + (b[i] - n) * t) as Vec3;
  return {
    position: mix(route[next - 1].position, route[next].position),
    target: mix(route[next - 1].target, route[next].target),
  };
}
export function removeObject(p: Project, type: string, id: string): Project {
  if (type === "model")
    return { ...p, models: p.models.filter((m) => m.id !== id) };
  if (type === "drone")
    return {
      ...p,
      drones: p.drones.filter((d) => d.id !== id),
      viewpoints: p.viewpoints.filter((v) => v.droneId !== id),
    };
  return { ...p, viewpoints: p.viewpoints.filter((v) => v.id !== id) };
}
export function clearTiming(p: Project, affected = p.drones.map(d => d.id)): Project {
  const drones = p.drones.map(d => {
    if (!d.flightPath || !affected.includes(d.id)) return d;
    const { flightPath, ...manualDrone } = d;
    return manualDrone;
  });
  const keepTimes = new Set(drones.filter(d => "flightPath" in d).map(d => d.id));
  return {
    ...p,
    drones,
    source: "用户手动编排",
    viewpoints: p.viewpoints.map(v => {
      if (keepTimes.has(v.droneId)) return v;
      const { time, ...untimed } = v;
      return untimed;
    }),
  };
}
// Distance in metres from each path point to its camera target along the normal.
export const PATH_TARGET_DISTANCE = 10;
// Path files are a bare array of { id, x, y, z, normal: { x, y, z } } points, ordered by id.
// They carry no drone, so the route goes to the first drone (created if the scene has none);
// other drones keep their routes.
function importPath(input: unknown[], p: Project): Project {
  if (!input.length) throw new UserInputError("路径中没有拍摄点。");
  const points = array(input, 2000).map((x) => {
    const v = record(x), n = record(v.normal);
    const position: Vec3 = [finite(v.x), finite(v.y), finite(v.z)];
    const normal: Vec3 = [finite(n.x), finite(n.y), finite(n.z)];
    const length = Math.hypot(...normal);
    if (length < 1e-6) fail("镜头朝向无效");
    return {
      id: finite(v.id, -1e9, 1e9),
      position,
      target: position.map((c, i) => c + (normal[i] / length) * PATH_TARGET_DISTANCE) as Vec3,
    };
  });
  if (new Set(points.map((x) => x.id)).size !== points.length) fail("对象标识重复");
  points.sort((a, b) => a.id - b.id);
  let drones = p.drones;
  if (!drones.length) {
    const drone = makeDrone(1);
    drone.position = points[0].position;
    drones = [drone];
  }
  const droneId = drones[0].id;
  return validateProject({
    ...p,
    capturePlan: undefined,
    reportedCoverage: undefined,
    drones: drones.map(d => d.id === droneId ? { ...d, flightPath: undefined } : d),
    viewpoints: [
      ...p.viewpoints.filter((v) => v.droneId !== droneId),
      ...points.map((x, i) => ({ id: uid(), droneId, name: `拍摄点 ${i + 1}`, position: x.position, target: x.target })),
    ],
    source: "导入的算法结果",
  });
}
export function importPlan(text: string, p: Project): Project {
  const parsed = parseFile(text);
  if (Array.isArray(parsed)) return importPath(parsed, p);
  const result = record(parsed);
  if (result.version !== 1) fail("不支持此方案版本");
  return validateProject({
    ...p,
    capturePlan: undefined,
    reportedCoverage: undefined,
    drones: p.drones.map(d => ({ ...d, flightPath: undefined })),
    viewpoints: result.viewpoints,
    source: "导入的算法结果",
  });
}
export function reorderPoint(p: Project, id: string, delta: number): Project {
  const v = p.viewpoints.find((v) => v.id === id);
  if (!v) return p;
  const route = routeFor(p, v.droneId),
    idx = route.findIndex((v) => v.id === id),
    next = idx + delta;
  if (next < 0 || next >= route.length) return p;
  route.splice(next, 0, route.splice(idx, 1)[0]);
  let i = 0;
  return clearTiming({
    ...p,
    viewpoints: p.viewpoints.map((x) =>
      x.droneId === v.droneId ? route[i++] : x,
    ),
  }, [v.droneId]);
}

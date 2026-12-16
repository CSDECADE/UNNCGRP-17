export type Vec3 = [number, number, number];
/** XYZ Euler angles in degrees. Older projects store only their Y heading. */
export type Orientation = { rotation: number; rotationXYZ?: Vec3 };
export type PartOffsets = Record<string, Vec3>;
/** Source GLB pivot, local scale and intrinsic XYZ rotation in degrees in the Y-up frame. */
export type PartTransform = Orientation & { pivot: Vec3; scale: Vec3 };
export type PartTransforms = Record<string, PartTransform>;
export type ModelKind = "box" | "cylinder" | "building";
export type Model = Orientation & {
  id: string;
  kind: ModelKind;
  name: string;
  position: Vec3;
  size: Vec3;
  color: string;
  visible: boolean;
  locked: boolean;
};
export type FlightPoint = { position: Vec3; target: Vec3; time: number };
export type Drone = Orientation & {
  id: string;
  name: string;
  position: Vec3;
  /** Visual scale of the aircraft body relative to the original asset. */
  scale?: Vec3;
  color: string;
  fov: number;
  visible: boolean;
  flightPath?: FlightPoint[];
};
export type Viewpoint = {
  id: string;
  droneId: string;
  name: string;
  position: Vec3;
  target: Vec3;
  time?: number;
};
export type Source = "内置示例" | "用户手动编排" | "导入的算法结果";
export type SceneBackground = {
  mode: "color" | "image";
  color: string;
  grid: boolean;
  image?: {
    name: string;
    dataUrl: string;
    width: number;
    height: number;
  };
};
export type RouteCoverage = {
  overall: number; effective: number; targetMet?: boolean;
  multiView?: { ratio: number; minAngleDeg: number };
};
export type Project = {
  version: 1;
  name: string;
  models: Model[];
  drones: Drone[];
  viewpoints: Viewpoint[];
  source: Source;
  background?: SceneBackground;
  /** World offset shared by the capture reference and planning proxy, in metres. */
  buildingOffset?: Vec3;
  /** Per-node translations in app axes, keyed by the capture asset identities and GLB node name. */
  buildingPartOffsets?: PartOffsets;
  buildingPartTransforms?: PartTransforms;
  /** Surface coverage reported in a v2 route file, including local full-planner output. */
  reportedCoverage?: RouteCoverage;
  /** Local planner inputs, or an edit made since the route was calculated/imported. */
  capturePlan?: "edited" | {
    proxySha256: string; upAxis: "y" | "z"; offset: Vec3;
    partOffsets?: PartOffsets;
    partTransforms?: PartTransforms;
    gapShots?: string[];
    coverageGoal?: number; demoLimits?: boolean; edited?: boolean;
    flights?: { start: Vec3; goal: Vec3 }[];
    fixedCheck?: "pending" | (RouteCoverage & { targetMet: boolean });
  };
};
export type Selection = {
  type: "model" | "drone" | "viewpoint" | "captureBuilding";
  id: string;
} | null;
export type Tool =
  "select" | "translate" | "rotate" | "scale" | "point" | "target";
export type CameraView = "perspective" | "top" | "side" | "front" | "drone";

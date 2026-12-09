// Parse .glb bytes held in the session (no network), with the bundled Draco decoder.
import { GLTFLoader, type GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { OBJExporter } from "three/examples/jsm/exporters/OBJExporter.js";
import { Box3, Group, Matrix4, Vector3, MeshBasicMaterial, MeshStandardMaterial, type Material, type Mesh, type Object3D } from "three";
import type { BuildingFrame, MeshAsset } from "../core/reconstruction";
import type { PartOffsets, PartTransform, PartTransforms, Vec3 } from "../core/types";
import { partRotation, wholeBuilding } from "../core/capture/buildingPlacement.ts";
import { eulerFromDegrees } from "./dragMath.ts";

let loader: GLTFLoader | null = null;
function gltfLoader() {
  if (!loader) {
    const draco = new DRACOLoader();
    draco.setDecoderPath(`${import.meta.env.BASE_URL}draco/`);
    loader = new GLTFLoader().setDRACOLoader(draco);
  }
  return loader;
}

const cache = new Map<string, Promise<GLTF>>();
/** Parsed once per content hash; callers must clone before adding to a scene. */
export function loadGlb(asset: MeshAsset): Promise<GLTF> {
  let pending = cache.get(asset.sha256);
  if (!pending) {
    const { bytes } = asset;
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    pending = gltfLoader().parseAsync(buffer, "");
    pending.catch(() => cache.delete(asset.sha256));
    cache.set(asset.sha256, pending);
  }
  return pending;
}

/** Rotation that maps the model's up axis onto the app's +Y. */
export function frameMatrix(frame: BuildingFrame): Matrix4 {
  const m = frame.upAxis === "z" ? new Matrix4().makeRotationX(-Math.PI / 2) : new Matrix4();
  return m.premultiply(new Matrix4().makeTranslation(...frame.offset));
}

type BuildingNode = { index: number; key: string; bounds: Box3 };
const layouts = new WeakMap<GLTF, BuildingNode[]>();

/** Each named top-level mesh or group is one unit. Keep its walls, materials and other children together. */
export function buildingNodes(gltf: GLTF): BuildingNode[] {
  const cached = layouts.get(gltf);
  if (cached) return cached;
  gltf.scene.updateMatrixWorld(true);
  const nodes: BuildingNode[] = [];
  for (const [index, child] of gltf.scene.children.entries()) {
    const bounds = new Box3().setFromObject(child);
    if (bounds.isEmpty()) continue;
    const name: unknown = child.userData.name;
    nodes.push({ index, key: typeof name === "string" && name.trim() ? "node:" + name : "", bounds });
  }
  const keys = new Set(nodes.map(node => node.key));
  const result = nodes.length >= 2 && !keys.has("") && keys.size === nodes.length ? nodes : [];
  layouts.set(gltf, result);
  return result;
}

export function canSelectBuildingParts(a: GLTF, b: GLTF = a) {
  const keys = new Set(buildingNodes(a).map(n => n.key));
  const other = buildingNodes(b);
  return keys.size > 0 && keys.size === other.length && other.every(n => keys.has(n.key));
}

/** Apply local scale, then XYZ rotation about the shared pivot, then translation. */
function partMatrix(axes: Matrix4, offset?: Vec3, transform?: PartTransform) {
  const matrix = new Matrix4();
  if (offset) matrix.makeTranslation(...offset);
  if (transform) {
    const c = new Vector3(...transform.pivot).applyMatrix4(axes);
    matrix.multiply(new Matrix4().makeTranslation(c.x, c.y, c.z))
      .multiply(new Matrix4().makeRotationFromEuler(eulerFromDegrees(partRotation(transform))))
      .multiply(new Matrix4().makeScale(...transform.scale))
      .multiply(new Matrix4().makeTranslation(-c.x, -c.y, -c.z));
  }
  return matrix;
}

class BuildingInstance extends Group {
  readonly parts = new Map<string, Group>();
  private readonly axes: Matrix4;
  private readonly translation: Matrix4;
  private readonly parentToApp: Matrix4;
  private readonly appToParent: Matrix4;

  constructor(gltf: GLTF, frame: BuildingFrame, offsets?: PartOffsets, transforms?: PartTransforms) {
    super();
    this.matrixAutoUpdate = false;
    this.translation = new Matrix4().makeTranslation(...frame.offset);
    const model = gltf.scene.clone(true);
    this.add(model);
    if (model.matrixAutoUpdate) model.updateMatrix();
    this.axes = frameMatrix({ upAxis: frame.upAxis, offset: [0, 0, 0] });
    this.parentToApp = this.axes.clone().multiply(model.matrix);
    this.appToParent = this.parentToApp.clone().invert();
    const children = model.children.slice();
    for (const { index, key } of buildingNodes(gltf)) {
      const part = new Group();
      part.matrixAutoUpdate = false;
      part.name = key;
      model.add(part);
      part.add(children[index]);
      this.parts.set(key, part);
    }
    this.setPlacement(offsets, transforms);
    this.updateMatrixWorld(true);
  }

  setPlacement(offsets?: PartOffsets, transforms?: PartTransforms) {
    this.matrix.copy(this.translation).multiply(partMatrix(this.axes, undefined, transforms?.[wholeBuilding])).multiply(this.axes);
    this.matrixWorldNeedsUpdate = true;
    for (const [key, part] of this.parts) {
      if (offsets?.[key] || transforms?.[key]) {
        part.matrix.copy(this.appToParent).multiply(partMatrix(this.axes, offsets?.[key], transforms?.[key])).multiply(this.parentToApp);
      } else part.matrix.identity();
      part.matrixWorldNeedsUpdate = true;
    }
  }
}

function placedBounds(gltf: GLTF, frame: BuildingFrame, offsets?: PartOffsets, transforms?: PartTransforms) {
  const axes = frameMatrix({ upAxis: frame.upAxis, offset: [0, 0, 0] });
  const root = new Matrix4().makeTranslation(...frame.offset).multiply(partMatrix(axes, undefined, transforms?.[wholeBuilding]));
  const nodes = buildingNodes(gltf);
  const bounds = new Box3();
  if (nodes.length) {
    for (const node of nodes) {
      const placed = root.clone().multiply(partMatrix(axes, offsets?.[node.key], transforms?.[node.key])).multiply(axes);
      const box = node.bounds.clone().applyMatrix4(placed);
      bounds.union(box);
    }
  } else {
    const { min, max } = modelBounds(gltf);
    bounds.set(new Vector3(...min), new Vector3(...max)).applyMatrix4(root.multiply(axes));
  }
  return bounds;
}

export function placedModelBounds(gltf: GLTF, frame: BuildingFrame, offsets?: PartOffsets, transforms?: PartTransforms) {
  const bounds = placedBounds(gltf, frame, offsets, transforms);
  return { min: bounds.min.toArray(), max: bounds.max.toArray() };
}

/** World-space vector from the editable translation to the displayed geometry's center. */
export function buildingPivotOffset(gltf: GLTF, frame: BuildingFrame, partKey?: string, offsets?: PartOffsets, transforms?: PartTransforms) {
  if (partKey !== undefined) {
    const pose = transforms?.[partKey];
    if (pose) return new Vector3(...pose.pivot).applyMatrix4(frameMatrix(frame));
    const part = buildingNodes(gltf).find(node => node.key === partKey);
    return part?.bounds.getCenter(new Vector3()).applyMatrix4(frameMatrix(frame));
  }
  // The whole asset's editable translation already includes the frame offset.
  const assembly = transforms?.[wholeBuilding];
  if (assembly) return new Vector3(...assembly.pivot).applyMatrix4(frameMatrix({ upAxis: frame.upAxis, offset: [0, 0, 0] }));
  const bounds = placedBounds(gltf, { upAxis: frame.upAxis, offset: [0, 0, 0] }, offsets, transforms);
  if (!bounds.isEmpty()) return bounds.getCenter(new Vector3());
}

/** Put the proxy, endpoints and the planner's Z=0 ground in the same metre-scale ENU frame. */
export function plannerObj(gltf: GLTF, frame: BuildingFrame, offsets?: PartOffsets, transforms?: PartTransforms): string {
  const root = new Group();
  root.rotation.x = Math.PI / 2;
  root.add(new BuildingInstance(gltf, frame, offsets, transforms));
  root.updateMatrixWorld(true);
  return new OBJExporter().parse(root);
}
const sourceBounds = new WeakMap<GLTF, Box3>();
/** Model-space bounds of the immutable source, used for initial placement and undivided models. */
export function modelBounds(gltf: GLTF): { min: [number, number, number]; max: [number, number, number] } {
  let box = sourceBounds.get(gltf);
  if (!box) {
    box = new Box3().setFromObject(gltf.scene);
    sourceBounds.set(gltf, box);
  }
  return { min: box.min.toArray(), max: box.max.toArray() };
}

/**
 * Clone for display or capture. Photogrammetry textures already contain the lighting, so the
 * reference is drawn unlit; the proxy gets a uniform light-grey lit material.
 */
export function instantiate(gltf: GLTF, frame: BuildingFrame, style: "reference" | "proxy", offsets?: PartOffsets, transforms?: PartTransforms) {
  const root = new BuildingInstance(gltf, frame, offsets, transforms);
  const converted = new Map<Material, Material>();
  root.traverse((o: Object3D) => {
    if (!("isMesh" in o)) return;
    const mesh = o as Mesh;
    const convert = (m: Material) => {
      let next = converted.get(m);
      if (!next) {
        const map = (m as MeshStandardMaterial).map ?? null;
        next = style === "reference"
          ? new MeshBasicMaterial({ map, color: map ? 0xffffff : (m as MeshStandardMaterial).color })
          : new MeshStandardMaterial({ color: 0xdfe2e8, roughness: 0.9, metalness: 0 });
        converted.set(m, next);
      }
      return next;
    };
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map(convert) : convert(mesh.material);
    mesh.castShadow = style === "proxy";
    mesh.receiveShadow = style === "proxy";
  });
  return root;
}

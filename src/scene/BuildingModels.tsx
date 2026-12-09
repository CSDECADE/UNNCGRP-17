// The reference and proxy use the same editable building identities whenever their named roots agree.
import { useEffect, useLayoutEffect, useMemo, useState, type RefObject } from "react";
import type { ThreeEvent } from "@react-three/fiber";
import { Vector3, type Group, type Object3D } from "three";
import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { useEditor } from "../core/editor";
import { activePartOffsets, activePartTransforms, buildingPartPrefix, wholeBuilding } from "../core/capture/buildingPlacement";
import type { MeshAsset } from "../core/reconstruction";
import { buildingNodes, buildingPivotOffset, canSelectBuildingParts, frameMatrix, instantiate, loadGlb } from "./meshLoader";
import { useSceneInput } from "./sceneInput";
import { useBuildingHighlight } from "./BuildingSelection";
import { FrustumSurface } from "./FrustumSurfaces";

function useAsset(asset?: MeshAsset) {
  const [loaded, setLoaded] = useState<{ hash: string; gltf: GLTF }>();
  useEffect(() => {
    if (!asset) return;
    let live = true;
    loadGlb(asset).then(gltf => {
      if (live) setLoaded({ hash: asset.sha256, gltf });
    }).catch(error => console.error("Model loading failed", error));
    return () => { live = false; };
  }, [asset]);
  return asset && loaded?.hash === asset.sha256 ? loaded.gltf : undefined;
}

export function BuildingModels({ mode = "scene", modelRef }: { mode?: "scene" | "reference" | "hidden"; modelRef: RefObject<Group | null> }) {
  const e = useEditor(), input = useSceneInput(), setup = e.reconstruction;
  const proxy = useAsset(setup?.proxy), reference = useAsset(setup?.reference);
  const showReference = mode === "reference" || (!!setup?.reference && (!setup.proxy || setup.showReference));
  const mesh = mode === "hidden" ? undefined : showReference ? reference : proxy;
  const upAxis = setup?.frame.upAxis ?? "y";
  const shown = useMemo(() => mesh && instantiate(mesh, { upAxis, offset: [0, 0, 0] }, showReference ? "reference" : "proxy"),
    [mesh, upAxis, showReference]);
  const ready = (!setup?.reference || !!reference) && (!setup?.proxy || !!proxy);
  const split = useMemo(() => ready && !!mesh && canSelectBuildingParts(mesh, showReference ? proxy : reference),
    [ready, mesh, reference, proxy, showReference]);
  const prefix = setup ? buildingPartPrefix(setup) : "";
  const offsets = useMemo(() => activePartOffsets(e.project, setup), [e.project.buildingPartOffsets, prefix]);
  const transforms = useMemo(() => activePartTransforms(e.project, setup), [e.project.buildingPartTransforms, prefix]);
  useLayoutEffect(() => { shown?.setPlacement(offsets, transforms); }, [shown, offsets, transforms]);
  const id = e.selection?.type === "captureBuilding" ? e.selection.id : undefined;
  const selected = id === prefix + wholeBuilding ? shown : id?.startsWith(prefix) && split ? shown?.parts.get(id.slice(prefix.length)) : undefined;
  const frame = setup?.frame;
  const pivotRef = e.buildingPartPivot;
  useLayoutEffect(() => {
    if (!id || !mesh || !frame || !selected) return;
    const source = proxy ?? mesh;
    const key = selected === shown ? undefined : selected.name;
    const offset = buildingPivotOffset(source, frame, key, offsets, transforms);
    if (!offset) return;
    const center = key ? transforms?.[key]?.pivot ?? buildingNodes(source).find(n => n.key === key)?.bounds.getCenter(new Vector3()).toArray()
      : transforms?.[wholeBuilding]?.pivot ?? offset.clone().applyMatrix4(frameMatrix({ upAxis, offset: [0, 0, 0] }).invert()).toArray();
    if (center) pivotRef.current = { id, center };
    input.setBuildingPivot?.({ id, offset });
    return () => { pivotRef.current = null; input.setBuildingPivot?.(null); };
  }, [input, id, mesh, proxy, frame, selected, shown, offsets, transforms, pivotRef, upAxis]);
  useLayoutEffect(() => {
    modelRef.current = selected ?? null;
    return () => { modelRef.current = null; };
  }, [modelRef, selected]);
  useBuildingHighlight(selected ?? null, !e.preview && !e.candidate && e.view !== "drone");

  function pick(object: Object3D) {
    if (split && shown) {
      for (let node: Object3D | null = object; node && node !== shown; node = node.parent) {
        if (shown.parts.get(node.name) === node) return { type: "captureBuilding", id: prefix + node.name } as const;
      }
    }
    return { type: "captureBuilding", id: prefix + wholeBuilding } as const;
  }
  const click = (ev: ThreeEvent<MouseEvent>) => {
    if (ev.delta > 2 || input.suppressClick()) return;
    ev.stopPropagation();
    if (e.tool === "point") {
      e.addPoint([ev.point.x, Math.max(12, ev.point.y + 5), ev.point.z]);
    } else if (e.tool === "target" && e.selection?.type === "viewpoint") {
      e.patch("viewpoint", e.selection.id, { target: ev.point.toArray() });
      e.setTool("select");
    } else if (ready && !e.preview && !e.candidate) e.select(pick(ev.object));
  };
  return (
    <group position={setup?.frame.offset} onPointerDown={ev => { if (ready) input.begin(ev, pick(ev.object)); }} onClick={click}
      onDoubleClick={ev => {
        ev.stopPropagation();
        if (!ready || e.tool !== "select" || e.preview || e.candidate || e.view === "drone" || ev.delta > 2) return;
        e.select(pick(ev.object));
        e.focus();
      }}>
      {shown && <FrustumSurface><primitive object={shown} /></FrustumSurface>}
    </group>
  );
}

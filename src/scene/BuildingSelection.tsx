import { useLayoutEffect } from "react";
import { Edges } from "@react-three/drei";
import { Color, Mesh, type Material, type Object3D } from "three";
import type { Vec3 } from "../core/types";

const blue = new Color("#368dff");

/** Highlight only the displayed instance. Other instances can share its original materials. */
export function useBuildingHighlight(object: Object3D | null, selected: boolean) {
  useLayoutEffect(() => {
    if (!object || !selected) return;
    const originals = new Map<Mesh, Material | Material[]>();
    const highlights = new Map<Material, Material>();
    function tint(material: Material) {
      if (!("color" in material) || !(material.color instanceof Color)) return material;
      const cached = highlights.get(material);
      if (cached) return cached;
      const copy = material.clone() as Material & { color: Color };
      copy.color.lerp(blue, 0.78);
      highlights.set(material, copy);
      return copy;
    }
    object.traverse(node => {
      if (!(node instanceof Mesh)) return;
      originals.set(node, node.material);
      node.material = Array.isArray(node.material) ? node.material.map(tint) : tint(node.material);
    });
    return () => {
      originals.forEach((material, mesh) => { mesh.material = material; });
      highlights.forEach(material => material.dispose());
    };
  }, [object, selected]);
}

export function SelectionBox({ center, size }: { center: Vec3; size: Vec3 }) {
  return (
    <mesh position={center} raycast={() => null} userData={{ editorOverlay: true }}>
      <boxGeometry args={size} />
      <meshBasicMaterial colorWrite={false} depthWrite={false} />
      <Edges color="#4d9dff" lineWidth={2} depthTest={false} depthWrite={false} renderOrder={10} />
    </mesh>
  );
}

import { createContext, useContext } from "react";
import type { ThreeEvent } from "@react-three/fiber";
import type { Vector3 } from "three";
import type { Selection } from "../core/types";
type Pick = NonNullable<Selection>;
type Field = "position" | "target";
export type BuildingPivot = { id: string; offset: Vector3 };
export type SceneInput = {
  begin: (event: ThreeEvent<PointerEvent>, selection: Pick, field?: Field) => void;
  suppressClick: () => boolean;
  setBuildingPivot?: (pivot: BuildingPivot | null) => void;
};
export const InputContext = createContext<SceneInput>({ begin: () => {}, suppressClick: () => false });
export const useSceneInput = () => useContext(InputContext);


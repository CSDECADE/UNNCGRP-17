import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import type { Group, Object3D } from "three";

type Surfaces = { roots: Map<Object3D, string | undefined>; revision: number };
const Context = createContext<Surfaces | null>(null);

export function FrustumSurfaceProvider({ children }: { children: ReactNode }) {
  const surfaces = useMemo<Surfaces>(() => ({ roots: new Map(), revision: 0 }), []);
  return <Context.Provider value={surfaces}>{children}</Context.Provider>;
}

export function useFrustumSurfaces() {
  const surfaces = useContext(Context);
  if (!surfaces) throw new Error("Missing frustum surface provider");
  return surfaces;
}

/** Register only the rendered body. A camera must ignore its own aircraft. */
export function FrustumSurface({ children, droneId }: { children: ReactNode; droneId?: string }) {
  const surfaces = useFrustumSurfaces(), ref = useRef<Group>(null);
  // Recheck intersections after this body's geometry or placement has been committed.
  useLayoutEffect(() => {
    const root = ref.current!;
    surfaces.roots.set(root, droneId);
    surfaces.revision++;
    return () => { surfaces.roots.delete(root); surfaces.revision++; };
  });
  return <group ref={ref}>{children}</group>;
}

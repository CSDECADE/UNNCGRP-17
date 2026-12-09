import {
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  Component,
  Fragment,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Canvas,
  events as canvasEvents,
  useFrame,
  useThree,
  type ThreeEvent,
} from "@react-three/fiber";
import {
  Line,
  OrbitControls,
  OrthographicCamera,
  PerspectiveCamera,
  useGLTF,
  useProgress,
} from "@react-three/drei";
import {
  Box3,
  CanvasTexture,
  MOUSE,
  Group,
  SRGBColorSpace,
  Vector3,
  PerspectiveCamera as PreviewCamera,
  type Sprite,
  type Object3D,
  type Mesh,
} from "three";
import type { OrbitControls as OrbitImpl } from "three-stdlib";
import { useEditor } from "./core/editor";
import { poseAt, routeFor } from "./core/project";
import type { Drone, Model, Selection, Vec3, Viewpoint } from "./core/types";
import { useSceneInput } from "./scene/sceneInput";
import { cameraUp, eulerFromDegrees } from "./scene/dragMath";
import { cameraFrustumSegments } from "./scene/cameraFrustum";
import { FrustumSurface, FrustumSurfaceProvider, useFrustumSurfaces } from "./scene/FrustumSurfaces";
import { DEFAULT_CAPTURE } from "./core/reconstruction";
import { objectRotation, unitScale } from "./core/objectPose";
import { DEFAULT_SCENE_BACKGROUND } from "./core/background";
import { SceneBackground } from "./scene/SceneBackground";
import { fitBackground } from "./scene/backgroundTexture";
import type { Shot } from "./scene/captureRenderer";
import type { SparseCloud } from "./core/capture/sparseCloud";
import { SparsePoints } from "./scene/SparsePoints";
import { BuildingModels } from "./scene/BuildingModels";
import { SelectionBox, useBuildingHighlight } from "./scene/BuildingSelection";

function Label({
  text,
  position,
  color = "#e7e9ee",
  selected = false,
}: {
  text: string;
  position: Vec3;
  color?: string;
  selected?: boolean;
}) {
  const { camera, viewport, size } = useThree();
  const ref = useRef<Sprite>(null);
  const texture = useMemo(() => {
    const canvas = document.createElement("canvas"),
      ctx = canvas.getContext("2d")!;
    ctx.font = "500 26px sans-serif";
    canvas.width = Math.ceil(ctx.measureText(text).width) + 28;
    canvas.height = 44;
    ctx.font = "500 26px sans-serif";
    ctx.fillStyle = selected ? "#174773" : "#2c2c2c";
    ctx.beginPath();
    ctx.roundRect(0, 0, canvas.width, 44, 7);
    ctx.fill();
    ctx.strokeStyle = selected ? "#4d9dff" : "#59616d";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.textBaseline = "middle";
    ctx.fillText(text, 14, 23);
    const texture = new CanvasTexture(canvas);
    texture.colorSpace = SRGBColorSpace;
    return texture;
  }, [text, color, selected]);
  useEffect(() => () => texture.dispose(), [texture]);
  const ratio = texture.image.width / texture.image.height;
  useFrame(() => {
    if (!ref.current) return;
    const height = viewport.getCurrentViewport(camera, ref.current.getWorldPosition(new Vector3())).height / size.height * 22;
    ref.current.scale.set(height * ratio, height, 1);
  });
  return (
    <sprite
      position={position}
      ref={ref}
      renderOrder={20}
      userData={{ editorOverlay: true, pickPriority: 1 }}
    >
      <spriteMaterial
        map={texture}
        transparent
        depthTest={false}
        sizeAttenuation
      />
    </sprite>
  );
}

function Asset({ kind, highlight = false }: { kind: "building" | "drone"; highlight?: boolean }) {
  const { scene } = useGLTF(`/models/${kind}.glb`);
  const instance = useMemo(() => {
    const g = scene.clone(true);
    g.traverse((o) => {
      if ("isMesh" in o) {
        (o as Mesh).castShadow = true;
        (o as Mesh).receiveShadow = true;
      }
    });
    return g;
  }, [scene]);
  useBuildingHighlight(instance, highlight);
  return <primitive object={instance} dispose={null} />;
}
function Transformable({
  selection,
  position,
  rotation,
  locked = false,
  children,
}: {
  selection: NonNullable<Selection>;
  position: Vec3;
  rotation?: Vec3;
  locked?: boolean;
  children: ReactNode;
}) {
  const e = useEditor(), input = useSceneInput();
  const click = (event: ThreeEvent<MouseEvent>) => {
    event.stopPropagation();
    if (event.delta > 2 || input.suppressClick()) return;
    if (e.tool === "target") {
      if (e.selection?.type === "viewpoint") {
        e.patch("viewpoint", e.selection.id, { target: event.point.toArray() });
        e.setTool("select");
      }
      return;
    }
    if (e.tool === "point") {
      e.addPoint([
        event.point.x,
        Math.max(12, event.point.y + 5),
        event.point.z,
      ]);
      return;
    }
    e.select(selection);
  };
  return (
    <>
      <group
        position={position}
        rotation={rotation && eulerFromDegrees(rotation)}
        userData={{ editorOverlay: selection.type !== "model", pickPriority: selection.type === "viewpoint" ? 2 : 0 }}
        onPointerDown={(event) => { if (!locked) input.begin(event, selection); }}
        onClick={click}
        onDoubleClick={(ev) => {
          ev.stopPropagation();
          e.select(selection);
          e.focus();
        }}
      >
        {children}
      </group>
    </>
  );
}
function ModelObject({ model: m }: { model: Model }) {
  const e = useEditor(),
    selected = e.selection?.id === m.id;
  if (!m.visible) return null;
  return (
    <Transformable
      selection={{ type: "model", id: m.id }}
      position={m.position}
      rotation={objectRotation(m)}
      locked={m.locked}
    >
      <FrustumSurface>{m.kind === "building" ? (
        <group scale={[m.size[0] / 24, m.size[1] / 18, m.size[2] / 14]}>
          <Asset kind="building" highlight={selected && !e.preview && !e.candidate && e.view !== "drone"} />
        </group>
      ) : (
        <mesh
          position={[0, m.size[1] / 2, 0]}
          scale={
            m.kind === "cylinder" ? [1, 1, m.size[2] / m.size[0]] : [1, 1, 1]
          }
          castShadow
          receiveShadow
        >
          {m.kind === "cylinder" ? (
            <cylinderGeometry
              args={[m.size[0] / 2, m.size[0] / 2, m.size[1], 48]}
            />
          ) : (
            <boxGeometry args={m.size} />
          )}
          <meshStandardMaterial color={m.color} roughness={0.8} />
        </mesh>
      )}</FrustumSurface>
      {selected && !e.preview && !e.candidate && e.view !== "drone" && (
        <>
          <SelectionBox center={[0, m.size[1] / 2, 0]} size={m.size} />
          <Label
            text={`${m.name} · ${m.size[1].toFixed(1)} m`}
            position={[0, m.size[1] + 1.5, 0]}
            selected
          />
        </>
      )}
    </Transformable>
  );
}
function CameraFrustum({
  position,
  target,
  fov,
  color,
  droneId,
}: {
  position: Vec3;
  target: Vec3;
  fov: number;
  color: string;
  droneId: string;
}) {
  const capture = useEditor().reconstruction?.capture ?? DEFAULT_CAPTURE;
  const aspect = capture.width / capture.height;
  const surfaces = useFrustumSurfaces(), lastRevision = useRef(-1);
  const [{ solid, dashed }, setSegments] = useState<{ solid: Vec3[]; dashed: Vec3[] }>({ solid: [], dashed: [] });
  useLayoutEffect(() => { lastRevision.current = -1; }, [position, target, fov, aspect, droneId]);
  useFrame(() => {
    if (lastRevision.current === surfaces.revision) return;
    lastRevision.current = surfaces.revision;
    setSegments(cameraFrustumSegments(position, target, fov, aspect, surfaces.roots, droneId));
  });
  if (!solid.length) return null;
  return (
    <group userData={{ editorOverlay: true }}>
      <Line segments points={solid} color={color} lineWidth={1}
        transparent opacity={0.45} depthWrite={false} raycast={() => null} />
      {dashed.length > 0 && <Line segments points={dashed} color={color} lineWidth={1}
        dashed dashSize={0.8} gapSize={0.5} transparent opacity={0.55} depthWrite={false} raycast={() => null} />}
    </group>
  );
}
function DroneObject({ drone: d }: { drone: Drone }) {
  const e = useEditor(),
    pose = poseAt(e.project, d, e.progress),
    selected = e.selection?.id === d.id;
  const position = e.preview ? pose.position : d.position;
  const following = e.preview && !!(d.flightPath?.length || e.project.viewpoints.some(v => v.droneId === d.id));
  const heading = following ? Math.atan2(position[0] - pose.target[0], position[2] - pose.target[2]) : 0;
  const bodyScale = d.scale ?? unitScale, markerScale = Math.max(...bodyScale);
  if (!d.visible || e.view === "drone")
    return null;
  return (
    <>
      <Transformable
        selection={{ type: "drone", id: d.id }}
        position={position}
      >
        <group rotation={[0, heading, 0]}>
          <group rotation={eulerFromDegrees(following ? d.rotationXYZ ?? [0, 0, 0] : objectRotation(d))}
            scale={bodyScale}>
            <FrustumSurface droneId={d.id}><Asset kind="drone" /></FrustumSurface>
          </group>
        </group>
        <mesh
          rotation={[-Math.PI / 2, 0, 0]}
          position={[0, -0.5 * markerScale, 0]}
          scale={markerScale}
          raycast={() => null}
        >
          <ringGeometry args={[2.3, selected ? 2.5 : 2.37, 64]} />
          <meshBasicMaterial color={d.color} transparent opacity={0.8} />
        </mesh>
        <Label
          text={d.name}
          position={[0, 2 * markerScale, 0]}
          color={d.color}
          selected={selected}
        />
      </Transformable>
      {(selected || e.preview) && (
        <CameraFrustum
          droneId={d.id}
          position={position}
          target={pose.target}
          fov={d.fov}
          color={d.color}
        />
      )}
    </>
  );
}
function PointMarker({ color, selected = false }: { color: string; selected?: boolean }) {
  const ref = useRef<Group>(null);
  const { camera, viewport, size } = useThree();
  useFrame(() => {
    if (!ref.current) return;
    const pixel = viewport.getCurrentViewport(camera, ref.current.getWorldPosition(new Vector3())).height / size.height;
    ref.current.scale.setScalar(pixel * (selected ? 7 : 5));
  });
  return <group ref={ref} userData={{ editorOverlay: true }}>
    <mesh><sphereGeometry args={[1, 16, 12]} /><meshBasicMaterial color={color} depthTest={false} /></mesh>
    <mesh><sphereGeometry args={[2.1, 12, 8]} /><meshBasicMaterial transparent opacity={0} depthWrite={false} /></mesh>
  </group>;
}
function PointObject({
  point: v,
  index,
  color,
}: {
  point: Viewpoint;
  index: number;
  color: string;
}) {
  const e = useEditor(), input = useSceneInput(),
    selected = e.selection?.id === v.id,
    d = e.project.drones.find((d) => d.id === v.droneId)!;
  return (
    <>
      <Transformable
        selection={{ type: "viewpoint", id: v.id }}
        position={v.position}
      >
        <PointMarker selected={selected} color={selected ? "#fff" : color} />
        <Label
          text={String(index + 1).padStart(2, "0")}
          position={[0, 1.5, 0]}
          color={color}
          selected={selected}
        />
      </Transformable>
      {selected && (
        <>
          <CameraFrustum
            droneId={d.id}
            position={v.position}
            target={v.target}
            fov={d.fov}
            color={color}
          />
          <Line
            userData={{ editorOverlay: true }}
            points={[v.position, v.target]}
            color={color}
            dashed
            dashSize={0.6}
            gapSize={0.5}
            raycast={() => null}
          />
          <group position={v.target} userData={{ editorOverlay: true, pickPriority: 2 }}
            onPointerDown={(event) => input.begin(event, { type: "viewpoint", id: v.id }, "target")}
            onDoubleClick={event => {
              event.stopPropagation();
              if (e.tool !== "select" || e.preview || e.candidate || e.view === "drone" || event.delta > 2) return;
              e.setTransformTarget("target");
              e.focus();
            }}
            onClick={(event) => { event.stopPropagation(); if (!input.suppressClick() && event.delta < 2) e.setTransformTarget("target"); }}>
            <PointMarker selected={e.transformTarget === "target"} color="#f0be65" />
            <Label text="镜头目标" position={[0, 1.8, 0]} color="#f0be65" selected={e.transformTarget === "target"} />
          </group>
        </>
      )}
    </>
  );
}
function CameraRig({ building }: { building: RefObject<Group | null> }) {
  const e = useEditor(),
    { camera, size } = useThree(),
    controls = useRef<OrbitImpl>(null);
  useEffect(() => {
    const c = controls.current;
    if (!c || e.view === "drone") return;
    const selected = e.selection?.type === "model" ? e.project.models.find(x => x.id === e.selection?.id)
      : e.selection?.type === "drone" ? e.project.drones.find(x => x.id === e.selection?.id)
      : e.project.viewpoints.find(x => x.id === e.selection?.id);
    const center = new Vector3(...(selected?.position ?? [0, 6, 0] as Vec3));
    camera.up.set(0, 1, 0);
    if (e.view === "top") {
      camera.position.copy(center).add(new Vector3(0, 100, 0));
      camera.up.set(0, 0, -1);
    } else if (e.view === "side") camera.position.copy(center).add(new Vector3(100, 0, 0));
    else if (e.view === "front") camera.position.copy(center).add(new Vector3(0, 0, 100));
    else camera.position.copy(center).add(new Vector3(68, 50, 76));
    c.target.copy(center);
    camera.lookAt(c.target);
    camera.updateProjectionMatrix();
    c.update();
  }, [camera, e.view]);
  useEffect(() => {
    if (!e.focusTick || !controls.current || e.view === "drone") return;
    if (e.selection?.type === "captureBuilding") {
      if (!building.current) return;
      building.current.updateWorldMatrix(true, false);
      const bounds = new Box3().setFromObject(building.current);
      if (bounds.isEmpty()) return;
      const orbit = controls.current;
      const direction = camera.position.clone().sub(orbit.target).normalize();
      const radius = Math.max(1, bounds.getSize(new Vector3()).length() / 2) * 1.12;
      let distance = radius * 2;
      if ("getEffectiveFOV" in camera) {
        const halfVertical = camera.getEffectiveFOV() * Math.PI / 360;
        const halfHorizontal = Math.atan(Math.tan(halfVertical) * camera.aspect);
        distance = radius / Math.sin(Math.min(halfVertical, halfHorizontal));
      } else {
        camera.zoom = Math.min(camera.right - camera.left, camera.top - camera.bottom) / (2 * radius);
      }
      distance = Math.max(orbit.minDistance, distance);
      orbit.maxDistance = Math.max(orbit.maxDistance, distance);
      camera.far = Math.max(camera.far, distance + radius);
      bounds.getCenter(orbit.target);
      camera.position.copy(orbit.target).addScaledVector(direction, distance);
      camera.updateProjectionMatrix();
      orbit.update();
      return;
    }
    const item =
      e.selection?.type === "model"
        ? e.project.models.find((x) => x.id === e.selection?.id)
        : e.selection?.type === "drone"
          ? e.project.drones.find((x) => x.id === e.selection?.id)
          : e.project.viewpoints.find((x) => x.id === e.selection?.id);
    const pos = item && "target" in item && e.transformTarget === "target" ? item.target : item?.position ?? [0, 6, 0];
    const center = new Vector3(...pos);
    const radius = item && "size" in item ? Math.max(...item.size) :
      item && "fov" in item ? 12 * Math.max(...(item.scale ?? unitScale)) : 12;
    if (item && "size" in item) center.add(new Vector3(0, item.size[1] / 2, 0).applyEuler(eulerFromDegrees(objectRotation(item))));
    const direction = camera.position.clone().sub(controls.current.target).normalize();
    controls.current.target.copy(center);
    camera.position.copy(center).addScaledVector(direction, Math.max(25, radius * 3));
    if ("zoom" in camera && camera.type === "OrthographicCamera") {
      camera.zoom = Math.min(size.width, size.height) / (radius * 3);
      camera.updateProjectionMatrix();
    }
    controls.current.update();
  }, [e.focusTick]);
  return (
    <OrbitControls
      ref={controls}
      makeDefault
      enabled={e.view !== "drone" && !e.isTransforming}
      enableRotate={e.view === "perspective"}
      enableDamping={false}
      mouseButtons={{ LEFT: e.view === "perspective" ? MOUSE.ROTATE : MOUSE.PAN, MIDDLE: MOUSE.PAN, RIGHT: MOUSE.PAN }}
      minDistance={3}
      maxDistance={350}
      maxPolarAngle={e.view === "perspective" ? Math.PI / 2 - 0.04 : Math.PI}
    />
  );
}
function World({ buildingMode }: { buildingMode?: "scene" | "reference" | "hidden" }) {
  const e = useEditor(), input = useSceneInput();
  const building = useRef<Group>(null);
  return (
    <>
      <SceneBackground />
      {e.view === "top" || e.view === "side" || e.view === "front" ? (
        <OrthographicCamera
          makeDefault
          position={[0, 100, 0]}
          zoom={7}
          near={0.1}
          far={1000}
        />
      ) : (
        <PerspectiveCamera
          makeDefault
          position={[68, 56, 76]}
          fov={45}
          near={0.1}
          far={1000}
        />
      )}
      <CameraRig building={building} />
      <BuildingModels mode={buildingMode} modelRef={building} />
      <ambientLight intensity={1.2} />
      <hemisphereLight args={["#d6e5ff", "#505562", 1.3]} />
      <directionalLight
        position={[25, 60, 30]}
        intensity={2.7}
        castShadow
        shadow-mapSize={[2048, 2048]}
        shadow-camera-left={-70}
        shadow-camera-right={70}
        shadow-camera-top={70}
        shadow-camera-bottom={-70}
        shadow-bias={-0.0005}
      />
      <mesh
        rotation={[-Math.PI / 2, 0, 0]}
        receiveShadow
        onClick={(ev) => {
          ev.stopPropagation();
          if (ev.delta > 2 || input.suppressClick()) return;
          if (e.tool === "point") e.addPoint([ev.point.x, 15, ev.point.z]);
          else if (e.tool === "target" && e.selection?.type === "viewpoint") {
            e.patch("viewpoint", e.selection.id, {
              target: ev.point.toArray(),
            });
            e.setTool("select");
          } else e.select(null);
        }}
      >
        <planeGeometry args={[600, 600]} />
        <shadowMaterial transparent opacity={0.22} depthWrite={false} />
      </mesh>
      <gridHelper
        visible={(e.project.background ?? DEFAULT_SCENE_BACKGROUND).grid}
        userData={{ editorOverlay: true }}
        args={[400, 200, "#4c5159", "#343941"]}
        position={[0, 0.04, 0]}
        raycast={() => null}
      />
      <Suspense fallback={null}>
        {e.project.models.map((m) => (
          <ModelObject key={m.id} model={m} />
        ))}
        {e.project.drones.map((d) => (
          <DroneObject key={d.id} drone={d} />
        ))}
      </Suspense>
      {e.project.drones
        .filter((d) => d.visible)
        .map((d) => {
          const route = routeFor(e.project, d.id);
          const track = d.flightPath ?? route;
          return (
            <group key={d.id}>
              {track.length > 1 && (
                <Line
                  userData={{ editorOverlay: true }}
                  points={track.map((v) => v.position)}
                  color={d.color}
                  lineWidth={1.3}
                  transparent
                  opacity={0.7}
                  dashed
                  dashSize={0.6}
                  gapSize={0.4}
                  raycast={() => null}
                />
              )}
              {!e.playing &&
                route.map((v, i) => (
                  <PointObject key={v.id} point={v} index={i} color={d.color} />
                ))}
            </group>
          );
        })}
    </>
  );
}
function CameraPreview({ shot, fullView }: { shot?: Shot; fullView: boolean }) {
  const previewCamera = useMemo(() => new PreviewCamera(60, 16 / 9, 0.1, 1000), []);
  useFrame(({ gl, scene, camera, size }) => {
    gl.setScissorTest(false);
    gl.setViewport(0, 0, size.width, size.height);
    fitBackground(scene.background, size.width, size.height);
    if (!fullView || !shot) gl.render(scene, camera);
    if (!shot) return;
    const width = fullView ? size.width : Math.min(240, size.width * 0.32);
    const height = fullView ? size.height : width * 9 / 16;
    previewCamera.position.set(...shot.position);
    previewCamera.up.copy(cameraUp(shot.position, shot.target));
    previewCamera.lookAt(...shot.target);
    previewCamera.fov = shot.fov;
    previewCamera.aspect = width / height;
    previewCamera.updateProjectionMatrix();
    const hidden: Object3D[] = [];
    scene.traverseVisible(object => {
      if (object.userData.editorOverlay) { hidden.push(object); object.visible = false; }
    });
    try {
      if (!fullView) {
        gl.setViewport(size.width - width - 16, size.height - height - 66, width, height);
        gl.setScissor(size.width - width - 16, size.height - height - 66, width, height);
        gl.setScissorTest(true);
      }
      fitBackground(scene.background, width, height);
      gl.render(scene, previewCamera);
    }
    finally {
      fitBackground(scene.background, size.width, size.height);
      hidden.forEach(object => { object.visible = true; });
      gl.setScissorTest(false);
      gl.setScissor(0, 0, size.width, size.height);
      gl.setViewport(0, 0, size.width, size.height);
    }
  }, 1);
  return null;
}
class CanvasBoundary extends Component<
  { children: ReactNode },
  { error: boolean }
> {
  state = { error: false };
  static getDerivedStateFromError() {
    return { error: true };
  }
  componentDidCatch(error: Error) {
    console.error("Scene rendering failed", error);
  }
  render() {
    return this.state.error ? (
      <div className="scene-error">
        <strong>场景暂时无法显示</strong>
        <p>请重新加载场景。若仍无法显示，请保存项目后重启应用。</p>
        <button onClick={() => this.setState({ error: false })}>
          重新加载场景
        </button>
      </div>
    ) : (
      this.props.children
    );
  }
}
export function Scene({ Controls = Fragment, sparseCloud, buildingMode }: { Controls?: ComponentType<{ children: ReactNode }>; sparseCloud?: SparseCloud | null; buildingMode?: "scene" | "reference" | "hidden" }) {
  const { active } = useProgress();
  const e = useEditor();
  const fullView = e.view === "drone";
  const point = !e.preview && e.selection?.type === "viewpoint" ? e.project.viewpoints.find(v => v.id === e.selection?.id) : undefined;
  const drone = e.preview || fullView ? e.cameraDrone : point && e.project.drones.find(d => d.id === point.droneId);
  const pose = drone && (point?.droneId === drone.id ? point : poseAt(e.project, drone, e.progress));
  const shot = drone && pose ? { position: pose.position, target: pose.target, fov: drone.fov } : undefined;
  const pick = useRef({ tool: e.tool, fullView });
  pick.current = { tool: e.tool, fullView };
  return (
    <CanvasBoundary>
      <Canvas shadows="basic" dpr={[1, 1.8]} gl={{ antialias: true }} events={(state) => ({
        ...canvasEvents(state),
        filter: (hits) => {
          if (pick.current.fullView) return [];
          if (pick.current.tool === "point" || pick.current.tool === "target") return hits.filter(hit => {
            for (let node: Object3D | null = hit.object; node; node = node.parent)
              if (node.userData.editorOverlay) return false;
            return true;
          });
          const priority = (object: Object3D | null): number => {
            let value = 0;
            for (let node = object; node; node = node.parent) value = Math.max(value, node.userData.pickPriority ?? 0);
            return value;
          };
          return hits.sort((a, b) => priority(b.object) - priority(a.object) || a.distance - b.distance);
        },
      })}>
        <Controls><FrustumSurfaceProvider><World buildingMode={buildingMode} /></FrustumSurfaceProvider>{sparseCloud && <SparsePoints cloud={sparseCloud} />}<CameraPreview shot={shot} fullView={fullView} /></Controls>
      </Canvas>
      {drone && !fullView && (
        <>{e.preview ? (
            <select className="camera-preview-label camera-select" aria-label="预演相机" value={drone.id}
              onChange={event => e.setCameraDroneId(event.currentTarget.value)}>
              {e.project.drones.map(d => <option key={d.id} value={d.id}>{d.name} 相机</option>)}
            </select>
          ) : <div className="camera-preview-label">拍摄点取景 · 16:9</div>}
          <div className="camera-preview-surface" role="img" aria-label={e.preview ? `${drone.name} 实时取景` : "当前拍摄点的相机取景"}
            onPointerDown={event => event.stopPropagation()} onWheel={event => event.stopPropagation()} />
        </>
      )}
      {active && (
        <div className="scene-loading-status" role="status">
          正在加载模型…
        </div>
      )}
    </CanvasBoundary>
  );
}

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  clearTiming,
  emptyProject,
  exampleProject,
  makeDrone,
  makeModel,
  removeObject,
  uid,
  serializeProject,
  validateProject,
} from "./project";
import type {
  CameraView,
  ModelKind,
  Project,
  Selection,
  Tool,
  Vec3,
} from "./types";
import type { AutosaveStatus } from "./feedback";
import {
  jumpHistory,
  pushHistory,
  redoHistory,
  startHistory,
  timeline,
  undoHistory,
  type Checkpoint,
  type History,
  type Session,
} from "./history";
import { defaultReconstruction, type ReconstructionSetup } from "./reconstruction";
import {
  beginTransformSession,
  beginMeshTransformSession,
  updateTransformSession,
  commitTransformHistory,
  type TransformSession,
  type TransformTarget,
} from "./transform";
import { prepareObjImport } from "../features/obj-import/obj";
import { UserInputError } from "./errors";
import { clearElement, editableObj, resolveElement, selectionElements, updateMeshSelection, type MeshElementSelection, type MeshSelection, type MeshSelectionMode } from "./mesh-edit";

function useEditorState() {
  const [vertexSelection, setVertexSelectionState] = useState<MeshSelection | null>(null);
  const vertexSelectionRef = useRef(vertexSelection);
  // Nothing is shown or autosaved until a session is started from the start screen.
  const [active, setActive] = useState(false);
  const [history, setHistory] = useState<History>(() => startHistory(emptyProject(), "新建项目")),
    [checkpoints, setCheckpointsState] = useState<Checkpoint[]>([]),
    [reconstruction, setReconstructionState] = useState<ReconstructionSetup | undefined>(undefined),
    [selection, setSelectionState] = useState<Selection>(null);
  const [tool, setToolState] = useState<Tool>("select"),
    [view, setViewState] = useState<CameraView>("perspective");
  const [progress, setProgress] = useState(0),
    [playing, setPlayingState] = useState(false),
    [speed, setSpeed] = useState(1),
    [preview, setPreviewState] = useState(false);
  const [candidate, setCandidateState] = useState<Project | null>(null),
    [message, setMessage] = useState(""),
    [recoveryNotice, setRecoveryNotice] = useState(""),
    [autosaveStatus, setAutosaveStatus] = useState<AutosaveStatus>("saved"),
    [focusTick, setFocusTick] = useState(0);
  const [transientDraft, setTransientDraft] = useState<Project | null>(null),
    [transformTarget, setTransformTargetState] = useState<TransformTarget>("position"),
    [snap, setSnapState] = useState(0),
    [lockHeight, setLockHeightState] = useState(false);
  // Event callbacks can run before React renders again; these refs cancel or finish synchronously.
  const historyRef = useRef(history), checkpointsRef = useRef(checkpoints), reconstructionRef = useRef(reconstruction), selectionRef = useRef(selection),
    toolRef = useRef(tool), viewRef = useRef(view), previewRef = useRef(preview),
    playingRef = useRef(playing), candidateRef = useRef(candidate),
    transformTargetRef = useRef(transformTarget), snapRef = useRef(snap),
    lockHeightRef = useRef(lockHeight), transformSessionRef = useRef<TransformSession | null>(null);
  const project = candidate ?? transientDraft ?? history.present.project;
  // Native canvas events can arrive before the separate R3F root receives context updates.
  function readProject() {
    return candidateRef.current ?? transformSessionRef.current?.draft ?? historyRef.current.present.project;
  }
  useEffect(() => {
    if (!message) return;
    const id = setTimeout(() => setMessage(""), 4500);
    return () => clearTimeout(id);
  }, [message]);
  function writeHistory(update: (h: History) => History) {
    const next = update(historyRef.current);
    if (next === historyRef.current) return;
    historyRef.current = next;
    setAutosaveStatus("saving");
    setHistory(next);
  }
  function writeCheckpoints(update: (list: Checkpoint[]) => Checkpoint[]) {
    const next = update(checkpointsRef.current);
    checkpointsRef.current = next;
    setAutosaveStatus("saving");
    setCheckpointsState(next);
  }
  /** Reset transient UI state whenever the committed state jumps (undo, redo, restore, open). */
  function settle() {
    cancelTransform();
    setPlaying(false);
    setCandidate(null);
    setProgress(0);
  }
  function cancelTransform() {
    transformSessionRef.current = null;
    setTransientDraft(null);
  }
  function exitEditMode() {
    cancelTransform();
    vertexSelectionRef.current = null;
    setVertexSelectionState(null);
  }
  function enterEditMode() {
    const target = editableObj(historyRef.current.present.project, selectionRef.current, {
      preview: previewRef.current, playing: playingRef.current, candidate: !!candidateRef.current, droneView: viewRef.current === "drone",
    });
    if (!target) { setMessage("请选择可见、未锁定的 OBJ，并退出预演或候选方案。"); return false; }
    cancelTransform();
    const next = { modelId: target.model.id, meshId: target.resource.meshes[0].id, vertexId: null };
    vertexSelectionRef.current = next; setVertexSelectionState(next);
    toolRef.current = "select"; setToolState("select");
    return true;
  }
  function selectVertex(meshId: string, vertexId: string | null) {
    const selected = vertexSelectionRef.current;
    if (!selected) return;
    selectMeshElement({ modelId: selected.modelId, meshId, vertexId });
  }
  function selectMeshElement(next: MeshSelection) {
    if (!vertexSelectionRef.current || next.modelId !== vertexSelectionRef.current.modelId) return;
    const resolved = resolveElement(readProject(), next);
    const empty = selectionElements(next).length === 0;
    if (!resolved || (!empty && !resolved.pivot)) return;
    cancelTransform();
    vertexSelectionRef.current = next; setVertexSelectionState(next);
  }
  function pickMeshElement(picked: MeshElementSelection, toggle = false) {
    const current = vertexSelectionRef.current;
    if (current) selectMeshElement(updateMeshSelection(current, picked, toggle));
  }
  function setMeshSelectionMode(mode: MeshSelectionMode) {
    if (!vertexSelectionRef.current) return;
    selectMeshElement(clearElement(vertexSelectionRef.current, mode));
  }
  useEffect(() => {
    const selected = vertexSelectionRef.current;
    if (selected && (selection?.type !== "model" || selected.modelId !== selection.id ||
      !resolveElement(history.present.project, selected) || preview || playing || candidate || view === "drone")) exitEditMode();
  }, [history.present, selection, preview, playing, candidate, view]);
  function select(next: Selection) {
    const previous = selectionRef.current;
    if (previous?.id !== next?.id || previous?.type !== next?.type) {
      exitEditMode();
      cancelTransform();
      transformTargetRef.current = "position";
      setTransformTargetState("position");
    }
    selectionRef.current = next;
    setSelectionState(next);
    if (next?.type === "viewpoint" && !candidateRef.current && !previewRef.current) {
      toolRef.current = "translate";
      setToolState("translate");
    }
  }
  function setTool(next: Tool) {
    if (vertexSelectionRef.current && !["select", "translate"].includes(next)) return;
    if (next !== toolRef.current) cancelTransform();
    toolRef.current = next;
    setToolState(next);
  }
  function setView(next: CameraView) {
    if (next === "drone") exitEditMode();
    if (next !== viewRef.current) cancelTransform();
    viewRef.current = next;
    setViewState(next);
  }
  function setPreview(next: boolean) {
    if (next) exitEditMode();
    if (next !== previewRef.current) cancelTransform();
    previewRef.current = next;
    setPreviewState(next);
  }
  function setPlaying(next: boolean) {
    if (next) exitEditMode();
    if (next) cancelTransform();
    playingRef.current = next;
    setPlayingState(next);
  }
  function setCandidate(next: Project | null) {
    if (next) exitEditMode();
    cancelTransform();
    candidateRef.current = next;
    setCandidateState(next);
  }
  function setTransformTarget(next: TransformTarget) {
    if (next !== transformTargetRef.current) cancelTransform();
    transformTargetRef.current = next;
    setTransformTargetState(next);
  }
  function setSnap(next: number) {
    if (![0, 0.1, 1].includes(next)) return;
    if (next !== snapRef.current) cancelTransform();
    snapRef.current = next;
    setSnapState(next);
  }
  function setLockHeight(next: boolean) {
    if (next !== lockHeightRef.current) cancelTransform();
    lockHeightRef.current = next;
    setLockHeightState(next);
  }
  function beginTransform(next: Selection): boolean {
    if (vertexSelectionRef.current) return false;
    if (transformSessionRef.current || candidateRef.current || previewRef.current || playingRef.current) return false;
    if (viewRef.current === "drone" && next?.type === "model") return false;
    const session = beginTransformSession(historyRef.current.present.project, next, {
      target: transformTargetRef.current, snap: snapRef.current, lockHeight: lockHeightRef.current,
    });
    if (!session) return false;
    transformSessionRef.current = session;
    setTransientDraft(session.draft);
    return true;
  }
  function updateTransform(values: Record<string, unknown>) {
    const session = transformSessionRef.current;
    if (!session) return;
    try {
      const next = updateTransformSession(session, values);
      transformSessionRef.current = next;
      setTransientDraft(next.draft);
      return true;
    } catch (error) {
      setMessage(error instanceof UserInputError ? error.message : "本次移动无效，已保留最近的有效位置。");
      return false;
    }
  }
  function beginMeshTransform(): boolean {
    const selected = vertexSelectionRef.current;
    if (!selected || transformSessionRef.current || candidateRef.current || previewRef.current || playingRef.current || viewRef.current === "drone") return false;
    if (selectionRef.current?.type !== "model" || selectionRef.current.id !== selected.modelId) return false;
    const session = beginMeshTransformSession(historyRef.current.present.project, selected);
    if (!session) return false;
    transformSessionRef.current = session; setTransientDraft(session.draft);
    return true;
  }
  function finishTransform() {
    const session = transformSessionRef.current;
    cancelTransform();
    if (candidateRef.current) return false;
    const next = commitTransformHistory(historyRef.current, session, session?.mesh ? "移动网格元素" : "调整对象");
    if (next === historyRef.current) return false;
    if (session?.selection.type === "model") {
      const committed = next.present.project;
      try {
        if (committed.version === 2) serializeProject(committed);
        else validateProject(committed);
      } catch (error) {
        setMessage(error instanceof UserInputError ? `变换未应用：${error.message}` : "变换未应用，项目数据无效。");
        return false;
      }
    }
    setPlaying(false);
    setProgress(0);
    writeHistory(() => next);
    return true;
  }
  function commit(next: Project | ((p: Project) => Project), manual = true, label?: string) {
    cancelTransform();
    if (candidateRef.current) return;
    setPlaying(false);
    setProgress(0);
    writeHistory((h) => {
      const p = typeof next === "function" ? next(h.present.project) : next;
      if (p === h.present.project) return h;
      return pushHistory(h, manual ? { ...p, source: "用户手动编排" } : p, label);
    });
  }
  function patch(
    type: NonNullable<Selection>["type"],
    id: string,
    values: Record<string, unknown>,
  ) {
    if (candidateRef.current) return;
    commit((p) => {
      if (type === "model")
        return {
          ...p,
          models: p.models.map((m) =>
            m.id === id && !m.locked ? { ...m, ...values } : m,
          ),
        };
      if (type === "drone")
        return {
          ...p,
          drones: p.drones.map((d) => (d.id === id ? { ...d, ...values } : d)),
        };
      return clearTiming({
        ...p,
        viewpoints: p.viewpoints.map((v) =>
          v.id === id ? { ...v, ...values } : v,
        ),
      });
    }, true, "修改属性");
  }
  function addModel(kind: ModelKind) {
    if (candidateRef.current) return;
    setPreview(false);
    if (view === "drone") setView("perspective");
    const m = makeModel(kind, historyRef.current.present.project.models.length + 1);
    commit((p) => ({ ...p, models: [...p.models, m] }), true, `添加${m.name}`);
    select({ type: "model", id: m.id });
    setTool("translate");
  }
  function importObj(text: string, name: string) {
    if (candidateRef.current) throw new UserInputError("请先应用或取消候选方案，再导入 OBJ。");
    const imported = prepareObjImport(historyRef.current.present.project, text, name);
    // Parsing and the full-project capacity check must finish before changing editor state.
    commit(imported.project, true, `导入 OBJ：${name.slice(0, 152)}`);
    setPreview(false);
    if (viewRef.current === "drone") setView("perspective");
    setTool("select");
    select({ type: "model", id: imported.model.id });
    focus();
  }
  function addDrone() {
    if (candidateRef.current) return;
    setPreview(false);
    if (view === "drone") setView("perspective");
    const d = makeDrone(historyRef.current.present.project.drones.length + 1);
    commit((p) => ({ ...p, drones: [...p.drones, d] }), true, `添加${d.name}`);
    select({ type: "drone", id: d.id });
    setTool("translate");
  }
  function chosenDrone(source = project) {
    const selected = selectionRef.current;
    if (selected?.type === "drone")
      return source.drones.find((d) => d.id === selected.id);
    if (selected?.type === "viewpoint")
      return source.drones.find(
        (d) =>
          d.id ===
          source.viewpoints.find((v) => v.id === selected.id)?.droneId,
      );
    return source.drones[0];
  }
  function addPoint(position?: Vec3) {
    if (candidateRef.current) return;
    cancelTransform();
    const current = historyRef.current.present.project;
    const d = chosenDrone(current);
    if (!d) {
      setMessage("请先添加一架无人机。");
      return;
    }
    const v = {
      id: uid(),
      droneId: d.id,
      name: `拍摄点 ${current.viewpoints.filter((v) => v.droneId === d.id).length + 1}`,
      position: position ?? ([...d.position] as Vec3),
      target: [0, 8, 0] as Vec3,
    };
    commit((p) => clearTiming({ ...p, viewpoints: [...p.viewpoints, v] }), true, `添加${v.name}`);
    select({ type: "viewpoint", id: v.id });
    setTool("translate");
    setMessage("拍摄点已添加，可调整高度或指定镜头目标。");
  }
  function undo() {
    settle();
    writeHistory(undoHistory);
  }
  function redo() {
    settle();
    writeHistory(redoHistory);
  }
  /** Jump to any entry of the timeline returned by `historyEntries`. */
  function jumpTo(index: number) {
    settle();
    writeHistory((h) => jumpHistory(h, index));
  }
  function createCheckpoint(name?: string): Checkpoint {
    const list = checkpointsRef.current;
    const checkpoint: Checkpoint = {
      id: uid(),
      name: name?.trim().slice(0, 160) || `检查点 ${list.length + 1}`,
      createdAt: Date.now(),
      project: historyRef.current.present.project,
    };
    writeCheckpoints((all) => [...all, checkpoint]);
    setMessage(`已创建「${checkpoint.name}」。`);
    return checkpoint;
  }
  /** Restoring is itself an undoable edit, so no history is lost. */
  function restoreCheckpoint(id: string) {
    const checkpoint = checkpointsRef.current.find((c) => c.id === id);
    if (!checkpoint) return;
    settle();
    select(null);
    writeHistory((h) => pushHistory(h, checkpoint.project, `恢复「${checkpoint.name}」`.slice(0, 160)));
    setMessage(`已恢复到「${checkpoint.name}」，可撤销。`);
  }
  function renameCheckpoint(id: string, name: string) {
    const clean = name.trim().slice(0, 160);
    if (!clean) return;
    writeCheckpoints((all) => all.map((c) => (c.id === id ? { ...c, name: clean } : c)));
  }
  function deleteCheckpoint(id: string) {
    writeCheckpoints((all) => all.filter((c) => c.id !== id));
  }
  /** Reconstruction settings are not undoable; they change rarely and hold large model files. */
  function setReconstruction(update: (r: ReconstructionSetup) => ReconstructionSetup | undefined) {
    const next = update(reconstructionRef.current ?? defaultReconstruction());
    reconstructionRef.current = next;
    if (active) setAutosaveStatus("saving");
    setReconstructionState(next);
  }
  /** Snapshot of the committed session, used for .aeproj packages and autosave. */
  function exportSession(): Session {
    const session: Session = { history: historyRef.current, checkpoints: checkpointsRef.current };
    if (reconstructionRef.current) session.reconstruction = reconstructionRef.current;
    return session;
  }
  /** Replace the whole session, e.g. after opening a package. */
  function loadSession(session: Session) {
    settle();
    select(null);
    setTool("select");
    setPreview(false);
    historyRef.current = session.history;
    setHistory(session.history);
    writeCheckpoints(() => session.checkpoints);
    reconstructionRef.current = session.reconstruction;
    setReconstructionState(session.reconstruction);
    setActive(true);
  }
  function remove() {
    if (vertexSelectionRef.current) { setMessage("编辑模式暂不支持删除网格元素；请先返回对象模式。"); return; }
    const selected = selectionRef.current;
    if (!selected || candidateRef.current) return;
    const m = historyRef.current.present.project.models.find((m) => m.id === selected.id);
    if (m?.locked) {
      setMessage("请先解锁对象。");
      return;
    }
    commit((p) => clearTiming(removeObject(p, selected.type, selected.id)), true, "删除对象");
    select(null);
  }
  function duplicate() {
    if (vertexSelectionRef.current) return;
    const selected = selectionRef.current;
    if (!selected || candidateRef.current) return;
    const source = historyRef.current.present.project;
    if (selected.type === "model") {
      const m = source.models.find((m) => m.id === selected.id);
      if (!m || m.locked) return;
      const copy = {
        ...structuredClone(m),
        id: uid(),
        name: (m.kind === "obj" ? m.name.slice(0, 157) : m.name) + " 副本",
        position: [m.position[0] + 5, m.position[1], m.position[2] + 5] as Vec3,
      };
      commit((p) => ({ ...p, models: [...p.models, copy] }), true, `复制${m.name}`.slice(0, 160));
      select({ type: "model", id: copy.id });
    }
    if (selected.type === "drone") {
      const d = source.drones.find((d) => d.id === selected.id);
      if (!d) return;
      const copy = { ...structuredClone(d), id: uid(), name: d.name + " 副本" };
      commit((p) => ({
        ...p,
        drones: [...p.drones, copy],
        viewpoints: [
          ...p.viewpoints,
          ...p.viewpoints
            .filter((v) => v.droneId === d.id)
            .map((v) => ({
              ...structuredClone(v),
              id: uid(),
              droneId: copy.id,
            })),
        ],
      }), true, `复制${d.name}`);
      select({ type: "drone", id: copy.id });
    }
  }
  function replace(p: Project, label = "替换场景") {
    setCandidate(null);
    commit(p, false, label);
    select(null);
    setTool("select");
    setPreview(false);
  }
  function focus() {
    cancelTransform();
    setFocusTick((n) => n + 1);
  }
  return {
    editMode: vertexSelection ? "edit" as const : "object" as const,
    vertexSelection,
    meshSelection: vertexSelection,
    selectMeshElement,
    pickMeshElement,
    setMeshSelectionMode,
    enterEditMode,
    exitEditMode,
    selectVertex,
    project,
    readProject,
    committedProject: history.present.project,
    isTransforming: transientDraft !== null,
    beginTransform,
    beginMeshTransform,
    beginVertexTransform: beginMeshTransform,
    updateTransform,
    finishTransform,
    cancelTransform,
    transformTarget,
    setTransformTarget,
    snap,
    setSnap,
    lockHeight,
    setLockHeight,
    selection,
    select,
    tool,
    setTool,
    view,
    setView,
    progress,
    setProgress,
    playing,
    setPlaying,
    speed,
    setSpeed,
    preview,
    setPreview,
    candidate,
    setCandidate,
    message,
    setMessage,
    autosaveStatus,
    setAutosaveStatus,
    recoveryNotice,
    setRecoveryNotice,
    /** False until a project has been opened, created or resumed. */
    active,
    /** Committed history and checkpoints; changes whenever either changes. */
    history,
    dismissRecoveryNotice: () => setRecoveryNotice(""),
    focusTick,
    focus,
    commit,
    patch,
    addModel,
    importObj,
    addDrone,
    addPoint,
    chosenDrone,
    undo,
    redo,
    remove,
    duplicate,
    replace,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    historyEntries: timeline(history),
    jumpTo,
    checkpoints,
    createCheckpoint,
    restoreCheckpoint,
    renameCheckpoint,
    deleteCheckpoint,
    exportSession,
    loadSession,
    reconstruction,
    setReconstruction,
    newProject: () => loadSession({ history: startHistory(emptyProject(), "新建项目"), checkpoints: [] }),
    example: () => loadSession({ history: startHistory(exampleProject(), "打开示例"), checkpoints: [] }),
  };
}
const EditorContext = createContext<ReturnType<typeof useEditorState> | null>(
  null,
);
export function EditorProvider({ children }: { children: ReactNode }) {
  return (
    <EditorContext.Provider value={useEditorState()}>
      {children}
    </EditorContext.Provider>
  );
}
export function useEditor() {
  const value = useContext(EditorContext);
  if (!value) throw new Error("EditorProvider missing");
  return value;
}

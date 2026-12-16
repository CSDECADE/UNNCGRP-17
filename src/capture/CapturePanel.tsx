import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useEditor } from "../core/editor";
import { fileErrorMessage } from "../core/feedback";
import { centredOffset, meshAsset, type ReconstructionSetup } from "../core/reconstruction";
import { activePartOffsets, activePartTransforms } from "../core/capture/buildingPlacement";
import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { applyRoute, DEFAULT_ORBIT, orbitShots, type OrbitOptions } from "../core/capture/orbit";
import { capturePlanStatus } from "../core/capture/planStatus";
import { applyFixedShotResult, fixedShotRequest, applyNuavCaptureRoute, plannerWorld, type PlannerFlight } from "../core/capture/nuav";
import { appToEnu, captureFrames } from "../core/capture/format";
import { parseSparseCloud, type SparseCloud } from "../core/capture/sparseCloud";
import type { PartOffsets, PartTransforms, Project, Vec3 } from "../core/types";
import { loadGlb, modelBounds, placedModelBounds, plannerObj } from "../scene/meshLoader";
import { NumberField } from "../ui/Controls";
import { Icon } from "../ui/Icon";
import { exportCapture, type CaptureProgress } from "./exportCapture";
import { useFixedShotReplan } from "./useFixedShotReplan";
import { createPortal } from "react-dom";
import { RouteOverview, coveragePercent } from "./RouteOverview";

const headings = {
  model: "建筑模型",
  route: "规划航线",
  photos: "模拟拍摄",
  result: "重建结果",
};
type CaptureStep = keyof typeof headings;

function captureSignature(project: Project, setup?: ReconstructionSetup) {
  return JSON.stringify([project.viewpoints, project.drones.map(d => [d.id, d.fov]),
    setup?.reference?.sha256, setup?.proxy?.sha256, setup?.frame, activePartOffsets(project, setup), activePartTransforms(project, setup), setup?.capture, setup?.attribution]);
}

const DEMO_ATTRIBUTION = "Drone Building Scans — Matthew Guertin, 2026. CC BY 4.0. https://github.com/Matt1Up/drone-building-scans-dataset";
const mb = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** Bounds of the proxy (or the reference) in app coordinates. */
function useBuildingBounds(r: ReconstructionSetup | undefined, offsets?: PartOffsets, transforms?: PartTransforms) {
  const [local, setLocal] = useState<{ hash: string; gltf: GLTF } | null>(null);
  const asset = r?.proxy ?? r?.reference;
  useEffect(() => {
    if (!asset) return;
    let live = true;
    loadGlb(asset)
      .then(gltf => { if (live) setLocal({ hash: asset.sha256, gltf }); })
      .catch(() => { if (live) setLocal(null); });
    return () => { live = false; };
  }, [asset?.sha256]);
  return useMemo(() => {
    if (!r || !local || local.hash !== asset?.sha256) return null;
    return placedModelBounds(local.gltf, r.frame, offsets, transforms);
  }, [local, asset?.sha256, r?.frame, offsets, transforms]);
}

export function CapturePanel({ hidden, viewport, hasCloud, sparsePanel, onCloud }: {
  hidden: boolean;
  viewport: HTMLElement | null;
  hasCloud: boolean;
  sparsePanel: (primaryImport: boolean) => ReactNode;
  onCloud: (cloud: SparseCloud) => void;
}) {
  const e = useEditor();
  const r = e.reconstruction;
  const locked = !!e.candidate || e.preview;
  const [error, setError] = useState("");
  const [selectedStep, setSelectedStep] = useState<CaptureStep | null>(null);
  const pendingFocus = useRef<CaptureStep | null>(null);

  function goTo(step: CaptureStep) {
    pendingFocus.current = step;
    setError("");
    setSelectedStep(step);
  }
  const [busy, setBusy] = useState<"reference" | "proxy" | null>(null);
  const [orbit, setOrbit] = useState<OrbitOptions>(DEFAULT_ORBIT);
  const [progress, setProgress] = useState<CaptureProgress | null>(null);
  const abort = useRef<AbortController | null>(null);
  const partOffsets = useMemo(() => activePartOffsets(e.committedProject, r),
    [e.committedProject.buildingPartOffsets, r?.proxy?.sha256, r?.reference?.sha256]);
  const partTransforms = useMemo(() => activePartTransforms(e.committedProject, r),
    [e.committedProject.buildingPartTransforms, r?.proxy?.sha256, r?.reference?.sha256]);
  const bounds = useBuildingBounds(r, partOffsets, partTransforms);
  const refInput = useRef<HTMLInputElement>(null), proxyInput = useRef<HTMLInputElement>(null);
  const routeInput = useRef<HTMLInputElement>(null);
  const update = (fn: (r: ReconstructionSetup) => ReconstructionSetup) => e.setReconstruction(fn);

  const desktop = window.p15Desktop;
  const [capabilities, setCapabilities] = useState({ plan: false, sparse: false, gapPlan: false });
  const [job, setJob] = useState<"plan" | "capture" | "sparse" | null>(null);
  const fixed = useFixedShotReplan(e, capabilities.plan, job !== null);
  const [requestedCount, setRequestedCount] = useState(2);
  const [endpoints, setEndpoints] = useState<Record<string, Partial<PlannerFlight>>>({});
  const [fileWorld, setFileWorld] = useState(false);
  const [coverage, setCoverage] = useState(100);
  const [infillSeconds, setInfillSeconds] = useState(60);
  const [gapLimit, setGapLimit] = useState(3);
  const [analysis, setAnalysis] = useState<{ signature: string; text: string } | null>(null);
  const [demoLimits, setDemoLimits] = useState(false);
  const [ready, setReady] = useState<{ token?: string; signature: string; count: number } | null>(null);
  const [registered, setRegistered] = useState<{ token: string; images: number; total: number } | null>(null);
  const signature = () => {
    const session = e.exportSession();
    return captureSignature(session.history.present.project, session.reconstruction);
  };
  const savedSignature = useMemo(() => (ready || analysis) && captureSignature(e.committedProject, r), [ready, analysis, e.committedProject, r]);
  const gapNotice = analysis && analysis.signature === savedSignature ? analysis.text : "";
  const currentCapture = ready?.signature === savedSignature ? ready : null;
  const aircraftCount = Math.max(Math.min(e.project.drones.length, 2), requestedCount);
  const flights = Array.from({ length: aircraftCount }, (_, i) => {
    const drone = e.project.drones[i];
    const key = drone?.id ?? `new-${i}`;
    const suggested: Vec3 = bounds
      ? [Math.floor(bounds.min[0] - 10), Math.ceil(bounds.min[1] + 12 + 4*i),
          Math.round(i === 0 ? bounds.max[2] : bounds.min[2])]
      : [-24, 12 + i * 4, i === 0 ? 18 : -18];
    const start = endpoints[key]?.start ?? drone?.position ?? suggested;
    const goal = endpoints[key]?.goal ?? drone?.flightPath?.at(-1)?.position ?? start;
    return { key, name: drone?.name ?? `无人机 ${i + 1}`, start, goal };
  });

  useEffect(() => {
    void window.p15Desktop?.captureCapabilities?.().then(setCapabilities).catch(console.error);
  }, []);

  async function computeRoute(keepExisting = false, fromCloud = false) {
    if (!desktop || !r?.proxy || job || e.project.drones.length > 2) return;
    setError("");
    setJob("plan");
    const snapshot = signature();
    const original = e.committedProject;
    try {
      const mesh = await loadGlb(r.proxy);
      const obj = plannerObj(mesh, r.frame, partOffsets, partTransforms);
      const fixedRequest = keepExisting ? fixedShotRequest(original, "infill") : undefined;
      const requested = fixedRequest?.flights ?? flights.map(({ start, goal }) => ({ start: appToEnu(start), goal: appToEnu(goal) }));
      const request = { obj, flights: requested, coverage: coverage / 100, demoLimits, infillSeconds,
        ...fixedRequest, ...(fixedRequest && { fleetFovFloor: Math.min(...original.drones.map(d => d.fov)) }) };
      const result: Awaited<ReturnType<typeof desktop.captureGapPlan>> = fromCloud
        ? await desktop.captureGapPlan({ ...request, gapCapture: { width: r.capture.width, height: r.capture.height, maxShots: gapLimit } })
        : await desktop.capturePlan(request);
      if (result.canceled) return;
      if (signature() !== snapshot || e.readProject() !== original) throw new Error("场景已更改，请重新计算航线。");
      const region = result.gaps?.scoped === undefined ? "" : `指定区域内有 ${result.gaps.scoped} 个，已启用原照片特征评分。`;
      const scan = result.gaps ? `已检查 ${result.gaps.cells} 个表面米格，发现 ${result.gaps.missing} 个缺格。${region}提交 ${result.gaps.submitted} 个。` : "";
      if (scan) setAnalysis({signature: snapshot, text: scan});
      if (!result.error && result.gaps?.submitted === 0) { e.setMessage(scan); return; }
      if (result.error || !result.text) throw new Error(result.error ?? "规划器没有返回航线。");
      const route = JSON.parse(result.text);
      if (fixedRequest) {
        const next = applyFixedShotResult(original, route, requested, "infill");
        if (!route.infill?.shots) {
          if (scan) setAnalysis({signature: snapshot, text: scan + "当前限制内未找到可加入的补拍机位。"});
          e.setMessage(route.coverage?.targetMet ? "当前预算内未找到可增加多视角覆盖的补拍机位。" : "当前航线未达到原覆盖目标，请先重新规划。");
          return;
        }
        if (typeof next.capturePlan === "object") {
          const oldIds = new Set(original.viewpoints.map(v => v.id));
          if (fromCloud) next.capturePlan.gapShots = next.viewpoints.filter(v => !oldIds.has(v.id)).map(v => v.id);
          else delete next.capturePlan.gapShots;
        }
        const paired = route.infill.pairActions;
        const pairNote = fromCloud && Number.isInteger(paired) && paired > 0 ? `（含 ${paired} 组双机位）` : "";
        const summary = `保留 ${original.viewpoints.length} 个原机位，新增 ${route.infill.shots} 个补拍点${pairNote}，增加 ${route.infill.added_s.toFixed(2)} 秒。`;
        setAnalysis(scan ? {signature: captureSignature(next, r), text: scan + summary} : null);
        e.commit(next, false, fromCloud ? "根据重建缺格补拍" : "自动补拍");
        e.setMessage(summary);
        goTo("photos");
        return;
      }
      setAnalysis(null);
      const next = applyNuavCaptureRoute(original, route, plannerWorld, requested);
      e.commit({ ...next, capturePlan: { proxySha256: r.proxy.sha256, upAxis: r.frame.upAxis, offset: r.frame.offset,
        ...(partOffsets && { partOffsets }), ...(partTransforms && { partTransforms }), coverageGoal: coverage / 100, demoLimits, flights: flights.map(({ start, goal }) => ({ start, goal })) } },
        false, "计算采集航线");
      const multiView = next.reportedCoverage?.multiView;
      const shotCount = `${next.viewpoints.length} 个拍摄点` + (route.infill ? `（含 ${route.infill.shots} 个补拍点）` : "");
      const viewSummary = multiView ? ` · 多视角覆盖率 ${coveragePercent(multiView.ratio)}` : "";
      e.setMessage(`航线已生成 · ${shotCount}${viewSummary}`);
      setEndpoints({});
      goTo("photos");
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法计算航线。");
    } finally {
      setJob(null);
    }
  }

  async function reconstruct() {
    if (!desktop || !currentCapture?.token || job) return;
    const { token, signature: snapshot } = currentCapture;
    setError("");
    setJob("sparse");
    try {
      const result = await desktop.captureReconstruct(token);
      if (result.error || !result.text) throw new Error(result.error ?? "重建没有返回点云。");
      if (signature() !== snapshot) throw new Error("场景已更改，请重新生成照片。");
      const cloud = parseSparseCloud(result.text);
      onCloud(cloud);
      setRegistered({ token, images: cloud.registeredImages, total: cloud.totalImages });
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法完成稀疏重建。");
    } finally {
      setJob(null);
    }
  }

  async function loadModel(role: "reference" | "proxy", file?: File) {
    if (!file) return;
    setError("");
    setBusy(role);
    try {
      const asset = await meshAsset(file.name, new Uint8Array(await file.arrayBuffer()));
      const gltf = await loadGlb(asset); // fail early on files three.js cannot read
      const first = !e.reconstruction?.reference && !e.reconstruction?.proxy;
      update((current) => {
        const next = { ...current, [role]: asset };
        if (first) {
          // Guess: a building is wider than it is tall, so the smallest of Y/Z extents is "up".
          const { min, max } = modelBounds(gltf);
          const upAxis = max[2] - min[2] < max[1] - min[1] ? "z" : "y";
          next.frame = { upAxis, offset: centredOffset(min, max, upAxis) };
        }
        return next;
      });
      e.setMessage(`已加载${role === "reference" ? "参考模型" : "白模"}「${file.name}」。`);
      if (role === "reference") goTo("route");
    } catch (err) {
      console.error(err);
      setError(fileErrorMessage(err, "open"));
    } finally {
      setBusy(null);
    }
  }
  async function centre() {
    const asset = r?.proxy ?? r?.reference;
    if (!asset || !r) return;
    const { min, max } = placedModelBounds(await loadGlb(asset), { upAxis: r.frame.upAxis, offset: [0, 0, 0] }, partOffsets, partTransforms);
    e.setBuildingOffset(centredOffset(min, max, "y"));
  }
  function generateRoute() {
    if (!bounds) return;
    const shots = orbitShots(bounds, orbit);
    e.commit((p) => applyRoute(p, shots), false, `生成环绕航线（${shots.length} 个拍摄点）`);
    e.setMessage(`已为第一架无人机生成 ${shots.length} 个拍摄点，可撤销。`);
    goTo("photos");
  }
  async function importNuavRoute(file?: File) {
    if (!file || !r) return;
    setError("");
    const original = e.committedProject;
    try {
      if (file.size > 5_000_000) throw new Error("规划结果超过 5 MB。");
      const snapshot = signature();
      const data: unknown = JSON.parse(await file.text());
      if (signature() !== snapshot || e.readProject() !== original) throw new Error("场景已改变，请重新选择规划文件。");
      e.commit((current) => {
        if (current !== original) throw new Error("项目已改变，请重新选择规划文件。");
        return applyNuavCaptureRoute(current, data, fileWorld || r.frame.upAxis === "y" ? plannerWorld : r.frame);
      }, false, "导入采集航线");
      goTo("photos");
    } catch (err) {
      setError(err instanceof SyntaxError ? "无法读取规划 JSON。" : err instanceof Error ? err.message : "无法导入规划结果。");
    }
  }
  async function runCapture(useOriginal = false) {
    if (!r || job) return;
    setError("");
    setJob("capture");
    const snapshot = signature();
    let token: string | undefined;
    const controller = new AbortController();
    abort.current = controller;
    try {
      const result = await exportCapture(e.committedProject, r, setProgress, controller.signal, capabilities.sparse ? (value) => { token = value; } : undefined, useOriginal ? gapShots : undefined);
      if (result) {
        setReady({ token, signature: snapshot, count: frames });
        if (token) goTo("result");
        e.setMessage(`照片包已生成：${result}`);
      }
    } catch (err) {
      if ((err as Error)?.name === "AbortError") e.setMessage("已取消生成照片包。");
      else {
        console.error(err);
        setError(fileErrorMessage(err, "export"));
      }
    } finally {
      abort.current = null;
      setProgress(null);
      setJob(null);
    }
  }

  const frames = captureFrames(e.committedProject).frames.length;
  const cap = r?.capture;
  const running = job !== null || fixed.checking;
  const blocked = locked || running || busy !== null;
  const step = selectedStep ?? (hasCloud ? "result" : r?.reference ? frames ? "photos" : "route" : "model");
  const previousStep: CaptureStep = !r?.reference || step === "route" ? "model" :
    step === "photos" || !frames ? "route" : "photos";
  const scrollRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const canPlan = capabilities.plan && !!r?.proxy && e.project.drones.length <= 2;
  const tooManyDrones = capabilities.plan && e.project.drones.length > 2;
  const rebuilt = !!registered && registered.token === currentCapture?.token;
  const readyToRebuild = capabilities.sparse && !!currentCapture?.token;
  const plan = e.committedProject.capturePlan;
  const computed = typeof plan === "object" && plan.flights && capturePlanStatus(e.committedProject, r) === "computed";
  const gapShots = computed && typeof plan === "object" ? plan.gapShots : undefined;
  const gapAction = capabilities.gapPlan && canPlan && computed && frames > 0 && <div>
    <NumberField label="缺格补拍上限" unit="张" value={gapLimit} min={1} max={400} disabled={blocked} onChange={n => setGapLimit(Math.round(n))} />
    <button className="secondary-button full" disabled={blocked || infillSeconds <= 0}
      onClick={() => void computeRoute(true, true)}>根据重建缺口补拍</button>
    <p className="note">选择与当前白模对齐的完整 ENU 稠密 PLY。使用航线设置中的额外预算（{infillSeconds} 秒）。</p>
  </div>;
  const checked = typeof plan === "object" && typeof plan.fixedCheck === "object" ? plan.fixedCheck : null;

  useEffect(() => {
    if (hidden || pendingFocus.current !== step) return;
    pendingFocus.current = null;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    headingRef.current?.focus({ preventScroll: true });
  }, [hidden, step]);

  const modelRow = (role: "reference" | "proxy", label: string, hint: string) => {
    const asset = r?.[role];
    return (
      <div className="capture-model">
        <div>
          <strong>{label}</strong>
          <small>{asset ? `${asset.name} · ${mb(asset.bytes.byteLength)}` : hint}</small>
        </div>
        <button className="secondary-button" disabled={locked || running || busy !== null} onClick={() => (role === "reference" ? refInput : proxyInput).current?.click()}>
          {busy === role ? "加载中…" : asset ? "更换" : "加载 .glb"}
        </button>
        {asset && (
          <button className="icon-button" aria-label={`移除${label}`} disabled={blocked} onClick={() => update((c) => ({ ...c, [role]: undefined, showReference: role === "reference" ? false : c.showReference }))}>
            <Icon name="close" size={12} />
          </button>
        )}
      </div>
    );
  };

  return (
    <div ref={scrollRef} className="capture-scroll" hidden={hidden}>
      {viewport && createPortal(<RouteOverview planning={!e.candidate && job === "plan"}
        checking={!e.candidate && fixed.checking} error={e.candidate ? "" : fixed.error} />, viewport)}
      <input ref={refInput} type="file" accept=".glb" hidden onChange={(ev) => { void loadModel("reference", ev.target.files?.[0]); ev.target.value = ""; }} />
      <input ref={proxyInput} type="file" accept=".glb" hidden onChange={(ev) => { void loadModel("proxy", ev.target.files?.[0]); ev.target.value = ""; }} />
      <div className="capture-body">
        {step !== "model" && <button className="capture-back" type="button" disabled={blocked}
          onClick={() => goTo(previousStep)}>
          <Icon name="chevron" size={12} />
          {headings[previousStep]}
        </button>}
        <h3 ref={headingRef} tabIndex={-1}>{headings[step]}</h3>
        {(step === "route" || step === "photos") && e.capturePlanStatus !== "none" &&
          <p role="status" className={`capture-plan-status ${e.capturePlanStatus}`}>
            {fixed.checking ? "正在按当前拍摄点重新计算航线…" :
              fixed.error ? <>固定拍摄点重算失败：{fixed.error} <button className="link-button" onClick={fixed.retry}>重试</button></> :
              e.capturePlanStatus === "computed" && checked ? `固定拍摄点航线已重算。整体覆盖率 ${coveragePercent(checked.overall)}，有效覆盖率 ${coveragePercent(checked.effective)}${checked.multiView ? `，多视角覆盖率 ${coveragePercent(checked.multiView.ratio)}` : ""}。${checked.targetMet ? "" : "未达到分栋覆盖目标。"}` :
              e.capturePlanStatus === "computed" ? "当前航线由规划器计算生成。" :
              e.capturePlanStatus === "edited" ? "航线已手动修改，尚未重新校验。" :
              e.capturePlanStatus === "scene-changed" ? "规划白模或放置方式已更改，航线尚未重新校验。" :
              "已载入航线，未记录当前场景的规划校验结果。"}
          </p>}
        {error && <p className="file-error" role="alert">{error}</p>}

        <section hidden={step !== "model"}>
          <p className="capture-caption">{r?.reference ? r.reference.name : "选择带贴图的 .glb 文件，开始规划航拍。"}</p>
          <button className="primary-button" disabled={blocked}
            onClick={() => r?.reference ? goTo("route") : refInput.current?.click()}>
            {r?.reference ? "继续规划" : busy === "reference" ? "正在导入…" : "导入建筑模型"}
          </button>
          {(r?.reference || r?.proxy) && <details className="capture-settings">
            <summary>模型设置</summary>
            {r.reference && modelRow("reference", "建筑模型", "")}
            {modelRow("proxy", "白模", "用于自动规划航线")}
            {r && (r.reference || r.proxy) && (
              <>
                <div className="background-modes" role="group" aria-label="模型朝上方向">
                  {(["y", "z"] as const).map((axis) => (
                    <button key={axis} aria-pressed={r.frame.upAxis === axis} disabled={running} onClick={() => update((c) => ({ ...c, frame: { ...c.frame, upAxis: axis } }))}>
                      {axis.toUpperCase()} 轴朝上
                    </button>
                  ))}
                </div>
                <div className="capture-fields">
                  {(["X", "Y", "Z"] as const).map((axis, i) => (
                    <NumberField key={axis} label={`偏移 ${axis}`} unit="m" value={r.frame.offset[i]} disabled={running}
                      min={-10000} max={10000} onChange={(n) => {
                        const offset = [...r.frame.offset] as Vec3;
                        offset[i] = n;
                        e.setBuildingOffset(offset);
                      }} />
                  ))}
                  <button className="secondary-button" disabled={running} onClick={() => void centre()}>居中落地</button>
                </div>
                {r.reference && r.proxy && (
                  <label className="check-row">
                    <input type="checkbox" checked={r.showReference} onChange={(ev) => update((c) => ({ ...c, showReference: ev.target.checked }))} />
                    在场景中显示参考模型（代替白模）
                  </label>
                )}
                <label className="capture-label" htmlFor="capture-attribution">数据来源署名</label>
                <textarea id="capture-attribution" className="capture-attribution" rows={3} maxLength={500} value={r.attribution} disabled={running}
                  placeholder="例如：Drone Building Scans — Matthew Guertin, 2026. CC BY 4.0."
                  onChange={(ev) => update((c) => ({ ...c, attribution: ev.target.value }))} />
                {!r.attribution && (
                  <button className="link-button" onClick={() => update((c) => ({ ...c, attribution: DEMO_ATTRIBUTION }))}>填入演示数据署名</button>
                )}
                {bounds && (
                  <p className="note">
                    建筑范围 {(bounds.max[0] - bounds.min[0]).toFixed(1)} × {(bounds.max[2] - bounds.min[2]).toFixed(1)} m，高 {(bounds.max[1] - bounds.min[1]).toFixed(1)} m
                  </p>
                )}
              </>
            )}
          </details>}
          <button className="capture-text-action" disabled={blocked}
            onClick={() => goTo("result")}>查看已有点云</button>
        </section>

        <section hidden={step !== "route"}>
          <p className="capture-caption">{frames ? `共 ${frames} 个拍摄点` : tooManyDrones ?
            "本机规划支持最多两架无人机。" : bounds && capabilities.plan ?
            "在航线设置中加载白模，分别设置每架无人机的起终点。" : bounds ?
            "可生成环绕航线，或在航线设置中导入规划 JSON。" : "导入建筑后即可生成航线。"}</p>
          <button className="primary-button" disabled={blocked || (!frames && tooManyDrones)}
            onClick={() => {
              if (frames) goTo("photos");
              else if (canPlan) void computeRoute();
              else if (bounds && capabilities.plan) proxyInput.current?.click();
              else if (bounds) generateRoute();
              else goTo("model");
            }}>
            {job === "plan" ? "正在生成航线…" : frames ? "继续拍摄" : canPlan ? "计算规划航线" :
              bounds ? capabilities.plan ? "选择规划白模" : "生成环绕航线" : "选择建筑模型"}
          </button>
          {bounds && <details className="capture-settings">
            <summary>航线设置</summary>
            {capabilities.plan && <>
              {modelRow("proxy", "规划白模", "与参考模型位置、单位一致的封闭建筑网格")}
              <label className="capture-label">规划机数
                <select aria-label="规划机数" value={aircraftCount} disabled={blocked || e.project.drones.length >= 2}
                  onChange={ev => setRequestedCount(Number(ev.target.value))}>
                  <option value={1}>单机</option><option value={2}>双机</option>
                </select>
              </label>
              <p className="note">使用场景坐标（米），Y 为高度。每架飞机的终点默认与其起点相同。</p>
              {flights.map(flight => <div key={flight.key}>
                <h4>{flight.name}</h4>
                {(["start", "goal"] as const).map(kind => <fieldset className="capture-endpoint" key={kind}
                  aria-label={`${flight.name} ${kind === "start" ? "起点" : "终点"}`}>
                  <legend>{kind === "start" ? "起点" : "终点"}（m）</legend>
                  {(["X", "Y", "Z"] as const).map((axis, i) => <NumberField key={axis}
                    label={axis}
                    value={flight[kind][i]} disabled={blocked} onChange={value => {
                      const next = [...flight[kind]] as Vec3;
                      next[i] = value;
                      setEndpoints(current => ({ ...current, [flight.key]: { ...current[flight.key], [kind]: next } }));
                    }} />)}
                </fieldset>)}
              </div>)}
              <NumberField label="基础覆盖目标" unit="%" value={coverage} min={1} max={100} disabled={blocked} onChange={setCoverage} />
              <NumberField label="额外补拍预算" unit="s" value={infillSeconds} min={0} max={Number.MAX_SAFE_INTEGER}
                disabled={blocked} onChange={setInfillSeconds} />
              <p className="note">规划时会增加多角度拍摄。预算按所有无人机新增的飞行和拍摄时间合计，设为 0 秒仅规划基础覆盖。</p>
              {canPlan && frames > 0 && typeof plan === "object" && plan.flights && capturePlanStatus(e.committedProject, r) === "computed" &&
                <button className="secondary-button full" disabled={blocked || infillSeconds <= 0}
                  onClick={() => void computeRoute(true)}>保留现有机位并自动补拍</button>}
              {gapAction}
              {gapNotice && <p role="status" className="note">{gapNotice}</p>}
              <label className="check-row"><input type="checkbox" checked={demoLimits} disabled={blocked} onChange={(ev) => setDemoLimits(ev.target.checked)} />放宽转弯和爬升限制（仅仿真）</label>
              {e.project.drones.length > 2 && <p className="note">本次集成支持含零至两架无人机的项目。</p>}
              {canPlan && frames > 0 && <button className="secondary-button full" disabled={blocked}
                onClick={() => void computeRoute()}>重新规划（替换现有机位）</button>}
            </>}
            <h4>环绕航线</h4>
            <div className="capture-fields">
              <NumberField label="层数" value={orbit.rings} min={1} max={10} onChange={(n) => setOrbit({ ...orbit, rings: Math.round(n) })} />
              <NumberField label="每层" value={orbit.perRing} min={3} max={120} onChange={(n) => setOrbit({ ...orbit, perRing: Math.round(n) })} />
              <NumberField label="离墙" unit="m" value={orbit.standoff} min={2} max={200} onChange={(n) => setOrbit({ ...orbit, standoff: n })} />
              <NumberField label="最低" unit="m" value={orbit.minHeight} min={0} max={200} onChange={(n) => setOrbit({ ...orbit, minHeight: n })} />
            </div>
            <label className="check-row">
              <input type="checkbox" checked={orbit.topRing} onChange={(ev) => setOrbit({ ...orbit, topRing: ev.target.checked })} />
              增加屋顶俯视环
            </label>
            <button className="secondary-button full" disabled={!bounds || locked || running} onClick={generateRoute}>
              生成环绕航线（{(orbit.rings + (orbit.topRing ? 1 : 0)) * orbit.perRing} 个拍摄点）
            </button>
            <p className="note">环绕航线会替换第一架无人机的拍摄点。</p>
            <input ref={routeInput} type="file" accept=".json,application/json" hidden onChange={(ev) => {
              void importNuavRoute(ev.target.files?.[0]);
              ev.target.value = "";
            }} />
            {r?.frame.upAxis === "z" && <label className="check-row">
              <input type="checkbox" checked={fileWorld} disabled={blocked} onChange={ev => setFileWorld(ev.target.checked)} />
              JSON 使用 Aero 世界 ENU 坐标（已应用模型偏移）
            </label>}
            <button className="secondary-button full" disabled={!r?.reference || blocked || e.project.drones.length > 2}
              onClick={() => routeInput.current?.click()}>
              导入 C 规划航线 JSON
            </button>
            <p className="note">规划文件为 Z 轴朝上。v2 保留途经点，只在标记的拍摄点采图。</p>
          </details>}
        </section>

        <section hidden={step !== "photos"}>
          <p className="capture-caption">{currentCapture ? `${currentCapture.count} 张照片已保存。` :
            frames && r?.reference ? `将从 ${frames} 个拍摄点生成照片，可先在画布检查航线。` :
            !r?.reference ? "先导入用于拍摄的参考模型。" : "先为建筑添加拍摄点。"}</p>
          {progress ? (
            <div className="capture-progress" role="status">
              <progress max={progress.total || 1} value={progress.done} />
              <span>
                {progress.stage === "prepare" ? "正在准备参考模型…" : progress.stage === "finish" ? "正在写入元数据…" : `${progress.done} / ${progress.total}`}
              </span>
              <button className="secondary-button" onClick={() => abort.current?.abort()}>取消</button>
            </div>
          ) : (
            <button className="primary-button" disabled={blocked}
              onClick={() => {
                if (!r?.reference) goTo("model");
                else if (!frames) goTo("route");
                else if (currentCapture) goTo("result");
                else void runCapture(!!gapShots?.length);
              }}>
              {job === "capture" ? "正在准备拍摄…" : !r?.reference ? "准备模型" : !frames ? "规划航线" :
                currentCapture ? "继续重建" : gapShots?.length ? `复用原照片，仅拍新增 ${gapShots.length} 张` : "生成照片"}
            </button>
          )}
          {gapNotice && <p role="status" className="note">{gapNotice}</p>}
          {cap && <details className="capture-settings">
            <summary>照片设置</summary>
            <div className="capture-fields">
              <NumberField label="宽" unit="px" value={cap.width} min={64} max={8192} disabled={blocked} onChange={(n) => update((c) => ({ ...c, capture: { ...c.capture, width: Math.round(n) } }))} />
              <NumberField label="高" unit="px" value={cap.height} min={64} max={8192} disabled={blocked} onChange={(n) => update((c) => ({ ...c, capture: { ...c.capture, height: Math.round(n) } }))} />
              <NumberField label="GPS 水平" unit="m" value={cap.gpsNoise.horizontal} min={0} max={100} disabled={blocked} onChange={(n) => update((c) => ({ ...c, capture: { ...c.capture, gpsNoise: { ...c.capture.gpsNoise, horizontal: n } } }))} />
              <NumberField label="GPS 垂直" unit="m" value={cap.gpsNoise.vertical} min={0} max={100} disabled={blocked} onChange={(n) => update((c) => ({ ...c, capture: { ...c.capture, gpsNoise: { ...c.capture.gpsNoise, vertical: n } } }))} />
              <NumberField label="纬度" value={cap.origin.lat} min={-90} max={90} disabled={blocked} onChange={(n) => update((c) => ({ ...c, capture: { ...c.capture, origin: { ...c.capture.origin, lat: n } } }))} />
              <NumberField label="经度" value={cap.origin.lon} min={-180} max={180} disabled={blocked} onChange={(n) => update((c) => ({ ...c, capture: { ...c.capture, origin: { ...c.capture.origin, lon: n } } }))} />
            </div>
            {(currentCapture || !!gapShots?.length) && <button className="secondary-button full" disabled={blocked}
              onClick={() => void runCapture()}>重新生成全部照片</button>}
          </details>}
        </section>

        <section hidden={step !== "result"}>
          {gapAction}
          {gapNotice && <p role="status" className="note">{gapNotice}</p>}
          {!hasCloud && <p className="capture-caption">{readyToRebuild ? `${currentCapture?.count} 张照片已就绪。` :
            "导入已有点云，在画布中查看结果。"}</p>}
          {readyToRebuild && !hasCloud &&
            <button className="primary-button" disabled={blocked} onClick={() => void reconstruct()}>
              {job === "sparse" ? "正在重建…" : "生成点云"}
            </button>
          }
          {sparsePanel(!readyToRebuild && !hasCloud)}
          {readyToRebuild && hasCloud && <button className="capture-text-action" disabled={blocked}
            onClick={() => void reconstruct()}>{job === "sparse" ? "正在重建…" : rebuilt ? "重新生成点云" : "生成点云"}</button>}
        </section>
      </div>
    </div>
  );
}

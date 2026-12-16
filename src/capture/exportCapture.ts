// Simulated flight: render every viewpoint from the reference model and write an aero-capture
// photo package (desktop: a new folder; browser: a .zip download).
import { productName, version } from "../../package.json";
import { buildCapturePackage } from "../core/capture/format";
import { UserInputError } from "../core/feedback";
import type { ReconstructionSetup } from "../core/reconstruction";
import type { Project } from "../core/types";
import { writeZip, type ZipEntry } from "../core/aeproj/zip";
import { loadGlb, plannerObj } from "../scene/meshLoader";
import { createCaptureRenderer } from "../scene/captureRenderer";
import { activePartOffsets, activePartTransforms } from "../core/capture/buildingPlacement";

export type CaptureProgress = { done: number; total: number; stage: "prepare" | "render" | "finish" };
type Sink = { token?: string; write(path: string, bytes: Uint8Array): Promise<void>; finish(): Promise<string>; abort(): Promise<void> };

const encode = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value, null, 2));

async function openSink(name: string, onDesktopComplete?: (token: string) => void): Promise<Sink | null> {
  const desktop = window.p15Desktop;
  if (desktop) {
    const begun = await desktop.captureBegin(name);
    if (!begun) return null;
    return {
      token: begun.token,
      write: (path, bytes) => desktop.captureWrite(begun.token, path, bytes),
      finish: async () => {
        await desktop.captureEnd(begun.token, !onDesktopComplete, !!onDesktopComplete);
        onDesktopComplete?.(begun.token);
        return begun.folderName;
      },
      abort: () => desktop.captureEnd(begun.token, false),
    };
  }
  // Browser build: everything is zipped in memory and downloaded at the end.
  const entries: ZipEntry[] = [];
  return {
    write: async (path, bytes) => {
      entries.push({ name: `${name}/${path}`, data: bytes });
    },
    finish: async () => {
      const zip = await writeZip(entries, { store: (n) => /\.(jpg|glb)$/.test(n) });
      const url = URL.createObjectURL(new Blob([zip as Uint8Array<ArrayBuffer>], { type: "application/zip" }));
      const a = Object.assign(document.createElement("a"), { href: url, download: `${name}.zip` });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return `${name}.zip`;
    },
    abort: async () => {
      entries.length = 0;
    },
  };
}

/** Returns the folder / file name written, or null when the user cancelled the location dialog. */
export async function exportCapture(
  project: Project,
  setup: ReconstructionSetup,
  onProgress: (p: CaptureProgress) => void,
  signal: AbortSignal,
  onDesktopComplete?: (token: string) => void,
  newShotIds?: readonly string[],
): Promise<string | null> {
  if (!setup.reference) throw new UserInputError("请先加载参考模型（代表真实建筑）。");
  if (!project.viewpoints.length) throw new UserInputError("当前没有拍摄点，请先生成或导入航线。");
  const { capture, groundTruth, colmap, frames } = buildCapturePackage(project, setup.capture, {
    createdAt: new Date().toISOString(),
    generator: { name: productName, version },
    attribution: setup.attribution,
    hasReferenceModel: true,
  });
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
  const sink = await openSink(`${project.name.replace(/[\\/:*?"<>|]/g, "-")}-capture-${stamp}`, onDesktopComplete);
  if (!sink) return null;
  const { width, height, jpegQuality } = setup.capture;
  const offsets = activePartOffsets(project, setup);
  const transforms = activePartTransforms(project, setup);
  let renderer: Awaited<ReturnType<typeof createCaptureRenderer>> | null = null;
  try {
    let toRender = frames;
    if (newShotIds) {
      if (!sink.token || !window.p15Desktop || !newShotIds.length) throw new UserInputError("增量拍摄需要桌面版和有效的补拍机位。");
      const newIds = new Set(newShotIds);
      toRender = frames.filter(f => newIds.has(f.viewpoint.id));
      if (toRender.length !== newIds.size) throw new UserInputError("补拍机位已更改，请重新分析缺格。");
      const reused = await window.p15Desktop.captureReuse(sink.token, {
        crs: capture.crs, reference: {sha256: setup.reference.sha256, ...setup.frame, partOffsets: offsets, partTransforms: transforms},
        frames: capture.frames.flatMap((f, i) => newIds.has(f.viewpointId) ? [] : [{viewpointId: f.viewpointId,
          file: f.file, droneId: f.droneId, center: groundTruth.frames[i].center, qvec: groundTruth.frames[i].qvec,
          camera: capture.cameras.find(c => c.id === f.camera)!}]),
      });
      if (!reused) { await sink.abort(); return null; }
      const priors = new Map(reused.map(f => [f.viewpointId, f]));
      for (const f of capture.frames) Object.assign(f, priors.get(f.viewpointId));
    }
    onProgress({ done: 0, total: toRender.length, stage: "prepare" });
    renderer = await createCaptureRenderer(setup.reference, setup.frame, width, height, offsets, transforms);
    for (const [index, frame] of toRender.entries()) {
      if (signal.aborted) throw new DOMException("cancelled", "AbortError");
      const bytes = await renderer.shoot({ position: frame.viewpoint.position, target: frame.viewpoint.target, fov: frame.drone.fov }, jpegQuality);
      await sink.write(frame.file, bytes);
      onProgress({ done: index + 1, total: toRender.length, stage: "render" });
    }
    onProgress({ done: toRender.length, total: toRender.length, stage: "finish" });
    // Metadata last: a folder with capture.json is complete.
    await sink.write("ground_truth/poses.json", encode(groundTruth));
    await sink.write("ground_truth/colmap/cameras.txt", encode(colmap.camerasTxt));
    await sink.write("ground_truth/colmap/images.txt", encode(colmap.imagesTxt));
    await sink.write("ground_truth/colmap/points3D.txt", encode(colmap.points3DTxt));
    await sink.write("ground_truth/reference.glb", setup.reference.bytes);
    await sink.write(
      "ground_truth/reference_frame.json",
      encode({
        model: setup.reference.name,
        sha256: setup.reference.sha256,
        upAxis: setup.frame.upAxis,
        offset: setup.frame.offset,
        ...(offsets && { partOffsets: offsets, partOffsetRule: "Keys are node: followed by a top-level GLB node name. Add its translation in app metres after axis conversion." }),
        ...(transforms && { partTransforms: transforms, partTransformRule: "node: keys identify named top-level GLB nodes. The capture-building key applies to the whole asset after node placement. Convert vertices and the source pivot to app axes. About that pivot, apply local scale then intrinsic XYZ rotation in degrees (rotationXYZ, or [0, rotation, 0] when absent). Apply each node offset after its transform, and the shared frame offset after the whole-asset transform." }),
        note: "For Z-up models, convert (x, y, z) to (x, z, -y). Apply any part transform, then the part offset and frame offset. App coordinates map to ENU as E = x, N = -z, U = y.",
        attribution: setup.attribution,
      }),
    );
    if (setup.proxy) {
      let proxyBytes: Uint8Array | undefined;
      try {
        const proxy = await loadGlb(setup.proxy);
        const obj = plannerObj(proxy, setup.frame, offsets, transforms);
        if (obj.length <= 8_000_000) proxyBytes = encode(obj);
      } catch (err) {
        console.warn("Could not export the planning proxy for photo pairing.", err);
      }
      if (signal.aborted) throw new DOMException("cancelled", "AbortError");
      if (proxyBytes && proxyBytes.byteLength <= 8_000_000) await sink.write("planning/proxy.obj", proxyBytes);
    }
    await sink.write("capture.json", encode(capture));
    return await sink.finish();
  } catch (error) {
    await sink.abort().catch(() => {});
    throw error;
  } finally {
    renderer?.dispose();
  }
}

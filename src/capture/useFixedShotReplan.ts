import { useEffect, useRef, useState } from "react";
import type { useEditor } from "../core/editor";
import { applyFixedShotResult, fixedShotRequest } from "../core/capture/nuav";
import { loadGlb, plannerObj } from "../scene/meshLoader";
import type { Project } from "../core/types";
import { activePartOffsets, activePartTransforms } from "../core/capture/buildingPlacement";
import { samePartOffsets, samePartTransforms } from "../core/capture/planStatus";

export function useFixedShotReplan(editor: ReturnType<typeof useEditor>, enabled: boolean, busy: boolean) {
  const live = useRef(editor);
  live.current = editor;
  const serial = useRef(Promise.resolve());
  const [failure, setFailure] = useState<{ project: Project; message: string } | null>(null);
  const project = editor.committedProject, plan = project.capturePlan;
  const setup = editor.reconstruction, proxy = setup?.proxy, axis = setup?.frame.upAxis, offset = setup?.frame.offset;
  const eligible = enabled && typeof plan === "object" && plan.fixedCheck === "pending" &&
    proxy && proxy.sha256 === plan.proxySha256 && axis === plan.upAxis && offset?.every((v, i) => v === plan.offset[i]) &&
    samePartOffsets(plan.partOffsets, activePartOffsets(project, setup)) &&
    samePartTransforms(plan.partTransforms, activePartTransforms(project, setup));
  const paused = busy || editor.preview || !!editor.candidate || editor.isTransforming;
  const error = failure?.project === project ? failure.message : "";

  useEffect(() => {
    if (!eligible || paused || error || !proxy || !axis || !offset) return;
    let active = true;
    const current = () => active && live.current.readProject() === project;
    // Native jobs run one at a time. Drop obsolete queued edits before allocating a mesh or starting C.
    const timer = setTimeout(() => {
      serial.current = serial.current.then(async () => {
        if (!current()) return;
        try {
          const request = fixedShotRequest(project);
          const mesh = await loadGlb(proxy);
          if (!current()) return;
          const result = await window.p15Desktop!.capturePlan({ ...request, obj: plannerObj(mesh, { upAxis: axis, offset }, plan.partOffsets, plan.partTransforms) });
          if (!current()) return;
          if (result.error || !result.text) throw new Error(result.error || "规划器没有返回固定拍摄点航线。");
          const next = applyFixedShotResult(project, JSON.parse(result.text), request.flights);
          if (live.current.finishFixedShotCheck(project, next)) live.current.setMessage("已按当前拍摄点重算航线。");
        } catch (err) {
          if (!current()) return;
          const message = err instanceof Error ? err.message : "固定拍摄点重算失败。";
          setFailure({ project, message });
          live.current.setMessage(message);
        }
      });
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [project, eligible, paused, error, proxy, axis, offset]);
  return { checking: !!eligible && !paused && !error, error, retry: () => setFailure(null) };
}

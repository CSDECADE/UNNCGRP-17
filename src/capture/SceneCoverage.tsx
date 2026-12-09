import { useId, useState } from "react";
import { useEditor } from "../core/editor";
import { routeCoverage } from "../core/capture/planStatus";
import { Icon } from "../ui/Icon";

const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });
export const coveragePercent = (ratio: number) => percent.format(ratio);

export function SceneCoverage({ planning, checking, error }: { planning: boolean; checking: boolean; error: string }) {
  const e = useEditor();
  const [expanded, setExpanded] = useState(true);
  const contentId = useId();
  if (e.candidate) return null;
  const status = e.capturePlanStatus;
  const editing = e.isTransforming && e.selection?.type !== "model";
  const report = planning || checking || error || editing ? undefined : routeCoverage(e.committedProject, status);
  let note = "";
  if (planning || checking) note = checking ? "正在重算…" : "正在规划…";
  else if (editing) note = "编辑中";
  else if (error) note = `重算失败 · ${error}`;
  else if (status === "scene-changed" || status === "edited") note = "已修改，待校验";
  else if (report && status === "unverified") note = "来自导入文件，待校验";
  else if (report?.targetMet === false) note = "未达到分栋覆盖目标";
  else if (!report) note = status === "none" ? "尚无规划结果" : "航线未记录覆盖率";

  return <section className="scene-coverage" aria-label="航线覆盖率">
    <button type="button" className="scene-coverage-toggle" aria-expanded={expanded} aria-controls={contentId}
      onClick={() => setExpanded(!expanded)}>
      航线覆盖率 <Icon name={expanded ? "up" : "down"} size={13} />
    </button>
    <div hidden={!expanded} id={contentId} role="status" aria-live="polite" aria-atomic="true">
      <dl>
        <div><dt>整体覆盖率</dt><dd>{report ? coveragePercent(report.overall) : "—"}</dd></div>
        <div><dt>有效覆盖率</dt><dd>{report ? coveragePercent(report.effective) : "—"}</dd></div>
      </dl>
      {note && <p className={error || report?.targetMet === false ? "coverage-warning" : undefined}>{note}</p>}
    </div>
  </section>;
}

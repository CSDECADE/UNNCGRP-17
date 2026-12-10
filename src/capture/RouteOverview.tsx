import { useId, useMemo, useState } from "react";
import { useEditor } from "../core/editor";
import { capturePlanStatus, routeCoverage, routeOverviewMetrics } from "../core/capture/planStatus";
import { Icon } from "../ui/Icon";

const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });
export const coveragePercent = (ratio: number) => percent.format(ratio);

export function RouteOverview({ planning, checking, error }: { planning: boolean; checking: boolean; error: string }) {
  const e = useEditor();
  const [expanded, setExpanded] = useState(true);
  const contentId = useId();
  const project = e.project;
  const { shotCounts, completionTime } = useMemo(() => routeOverviewMetrics(project), [project]);
  const status = e.candidate ? capturePlanStatus(e.candidate, e.reconstruction) : e.capturePlanStatus;
  const editing = e.isTransforming && e.selection?.type !== "model";
  const busy = planning || checking || !!error || editing;
  const report = busy ? undefined : routeCoverage(project, status);
  const time = busy || status === "edited" || status === "scene-changed" ? undefined : completionTime;
  let note = "";
  if (planning || checking) note = checking ? "正在重算…" : "正在规划…";
  else if (editing) note = "编辑中";
  else if (error) note = `重算失败 · ${error}`;
  else if (status === "scene-changed" || status === "edited") note = "已修改，待校验";
  else if (report && status === "unverified") note = "来自导入文件，待校验";
  else if (report?.targetMet === false) note = "未达到分栋覆盖目标";
  else if (!report) {
    if (completionTime !== undefined) note = "航线未记录覆盖率";
    else note = project.viewpoints.length ? "航线未记录覆盖率和完成时间" : "尚无规划结果";
  }

  return <section className="route-overview" aria-label="航线概览">
    <button type="button" className="overview-toggle" aria-expanded={expanded} aria-controls={contentId}
      onClick={() => setExpanded(!expanded)}>
      航线概览 <Icon name={expanded ? "up" : "down"} size={13} />
    </button>
    <div hidden={!expanded} id={contentId} role="status" aria-live="polite" aria-atomic="true">
      <dl className="coverage-ratios">
        <div><dt>整体覆盖率</dt><dd>{report ? coveragePercent(report.overall) : "—"}</dd></div>
        <div><dt>有效覆盖率</dt><dd>{report ? coveragePercent(report.effective) : "—"}</dd></div>
        <div className="multi-view-coverage">
          <dt>多视角覆盖率{report?.multiView && <small> · ≥{report.multiView.minAngleDeg}°</small>}</dt>
          <dd>{report?.multiView ? coveragePercent(report.multiView.ratio) : "—"}</dd>
        </div>
      </dl>
      <dl className="overview-details">
        <div><dt>{project.drones.length === 2 ? "双机完成时间" : "任务完成时间"}</dt>
          <dd>{time === undefined ? "—" : `${time.toFixed(2)} 秒`}</dd></div>
      </dl>
      {project.drones.length > 0 && <dl className="overview-details overview-aircraft" aria-label="各机拍摄点数">
        {project.drones.map(d => <div key={d.id}>
          <dt title={d.name}>{d.name}</dt><dd>{shotCounts.get(d.id) ?? 0} 个拍摄点</dd>
        </div>)}
      </dl>}
      {note && <p className={error || report?.targetMet === false ? "coverage-warning" : undefined}>{note}</p>}
    </div>
  </section>;
}

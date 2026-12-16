import { useRef, useState } from "react";
import { MAX_SPARSE_CLOUD_BYTES, parseSparseCloud, type SparseCloud } from "../core/capture/sparseCloud";

export function SparseCloudPanel({ clouds, active, hasReference, primaryImport, onSelect, onImport, onRemove }: {
  clouds: Partial<Record<SparseCloud["kind"], SparseCloud>>;
  active: SparseCloud["kind"] | "reference";
  hasReference: boolean;
  primaryImport: boolean;
  onSelect: (kind: SparseCloud["kind"] | "reference") => void;
  onImport: (cloud: SparseCloud) => void;
  onRemove: () => void;
}) {
  const cloud = active === "reference" ? undefined : clouds[active];
  const quality = cloud?.poseQuality;
  const review = quality?.registrationReview;
  const warnOnErrors = quality && quality.outliers.length > 0 && (!review || quality.reference === "simulated-truth");
  const needsReview = warnOnErrors || (!review && !!quality?.unregistered.length);
  const picker = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function load(file: File) {
    setError("");
    setLoading(true);
    try {
      if (file.size > MAX_SPARSE_CLOUD_BYTES) throw new Error("点云文件超过 12 MB。");
      onImport(parseSparseCloud(await file.text()));
    } catch (err) {
      setError(err instanceof SyntaxError ? "无法读取点云 JSON。" :
        err instanceof Error ? err.message : "无法导入点云。");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="capture-cloud">
      <input ref={picker} type="file" accept=".json,application/json" hidden onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (file) void load(file);
      }} />
      {((hasReference && (clouds.sparse || clouds.dense)) || (clouds.sparse && clouds.dense)) && (
        <div role="group" aria-label="重建结果对比" className="background-modes capture-comparison">
          {hasReference && <button aria-pressed={active === "reference"} onClick={() => onSelect("reference")}>参考建筑</button>}
          {clouds.sparse && <button aria-pressed={active === "sparse"} onClick={() => onSelect("sparse")}>稀疏</button>}
          {clouds.dense && <button aria-pressed={active === "dense"} onClick={() => onSelect("dense")}>稠密</button>}
        </div>
      )}
      {cloud && <>
        <p className="note" role="status">{cloud.kind === "dense" ? "稠密" : "稀疏"} · {cloud.positions.length / 3} 个显示点{cloud.sourcePointCount > cloud.positions.length / 3 ? ` / ${cloud.sourcePointCount} 个融合点` : ""} · {cloud.registeredImages}/{cloud.totalImages} 张照片已注册</p>
        {quality && <>
          {review && <p className={review.flagged.length || quality.unregistered.length ? "note pose-warning" : "note"} role="status">
            自动机位复核 · 已检查 {review.assessed}/{cloud.registeredImages} 个已注册机位 · {review.flagged.length} 个疑似错位
            {quality.unregistered.length > 0 && ` · ${quality.unregistered.length} 张未注册`}
            {review.assessed < cloud.registeredImages && " · 部分机位缺少可用的复核数据"}
          </p>}
          <p className={needsReview ? "note pose-warning" : "note"} role="status">
            {needsReview && "机位需复核 · "}
            {quality.reference === "simulated-truth" ? "相对模拟真值" : "相对定位先验"} · {quality.outliers.length}/{cloud.registeredImages} 个已注册机位偏差超过 {quality.thresholdM} 米
            {!review && quality.unregistered.length > 0 && ` · ${quality.unregistered.length} 张未注册`}
          </p>
          <details className="capture-settings pose-quality">
            <summary>机位误差详情</summary>
            {review && review.flagged.length > 0 && <ul aria-label="自动识别的疑似错位机位">
              {review.flagged.map(r => <li key={r.file}>
                {r.file} · {r.reason === "large-prior-residual" ? "与定位先验严重不符" : "定位偏差较大且多视角支持不足"}
                <br />距 GPS {r.priorDistanceM.toFixed(2)} m · 归一化偏差 {r.normalizedDistance?.toFixed(2)}
                <br />{r.trackedPoints} 个重建点中，{r.threeViewPoints} 个可由至少三张照片观测
              </li>)}
            </ul>}
            <p className="note">均方根 {quality.rmseM.toFixed(2)} m · 中位数 {quality.medianM.toFixed(2)} m · 最大 {quality.maxM.toFixed(2)} m</p>
            {quality.outliers.length > 0 && <ul aria-label="超限机位">
              {quality.outliers.map(({ file, errorM }) => <li key={file}>{file} · {errorM.toFixed(2)} m</li>)}
            </ul>}
            {quality.unregistered.length > 0 && <>
              <p className="note">未注册的照片（{quality.unregistered.length} 张）</p>
              <ul>{quality.unregistered.map(file => <li key={file}>{file}</li>)}</ul>
            </>}
          </details>
        </>}
        {cloud.kind === "sparse" && !quality && <p className="note">此点云未附逐张机位误差。</p>}
      </>}
      <button className={primaryImport ? "primary-button" : "capture-text-action"} disabled={loading} onClick={() => picker.current?.click()}>
        {loading ? "正在导入…" : "导入点云"}
      </button>
      {cloud && <details className="capture-settings">
        <summary>点云管理</summary>
        <button className="secondary-button" disabled={loading} onClick={onRemove}>移除点云</button>
      </details>}
      {error && <p className="note" role="alert">{error}</p>}
    </div>
  );
}

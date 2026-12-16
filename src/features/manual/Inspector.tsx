import { useEditor } from "../../core/editor";
import { buildingOffsetFor, isWholeBuilding } from "../../core/capture/buildingPlacement";
import { objectRotation, unitScale } from "../../core/objectPose";
import { sizeMode } from "../../core/transform";
import { reorderPoint, routeFor } from "../../core/project";
import type { Orientation, Vec3 } from "../../core/types";
import { Icon } from "../../ui/Icon";
import { NumberField, TextField, ToolButton } from "../../ui/Controls";
import { shortcuts } from "../../platform";
import { Inspector as SceneInspector } from "../../Inspector";
export function Inspector() {
  const e = useEditor(),
    s = e.selection;
  const model =
    s?.type === "model"
      ? e.project.models.find((m) => m.id === s.id)
      : undefined;
  const drone =
    s?.type === "drone"
      ? e.project.drones.find((d) => d.id === s.id)
      : undefined;
  const point =
    s?.type === "viewpoint"
      ? e.project.viewpoints.find((v) => v.id === s.id)
      : undefined;
  const item = model ?? drone ?? point;
  const disabled = !!e.candidate || e.preview || !!model?.locked || model?.visible === false || drone?.visible === false ||
    (!!point && !e.project.drones.some(d => d.id === point.droneId && d.visible));
  const update = (values: Record<string, unknown>) => {
    if (s?.type === "captureBuilding") e.setBuildingOffset(values.position as Vec3, s.id);
    else if (s) e.patch(s.type, s.id, values);
  };
  const vector = (value: Vec3, field: "position" | "target") => (
    <div className="vector-fields">
      {(["X", "Y", "Z"] as const).map((axis, i) => (
        <NumberField
          key={axis}
          label={`${field === "target" ? "目标 " : ""}${axis}`}
          value={value[i]}
          unit="m"
          min={i === 1 && field === "position" && s?.type !== "captureBuilding" ? 0 : -10000}
          disabled={disabled || (field === "position" && i === 1 && e.lockHeight)}
          onChange={(n) => {
            const next = [...value] as Vec3;
            next[i] = n;
            update({ [field]: next });
          }}
        />
      ))}
    </div>
  );
  function shapeFields(pose?: Orientation, scale = unitScale) {
    if (!s || sizeMode[s.type] === "point") return null;
    const selection = s;
    const angles = objectRotation(pose);
    const fields = (values: Vec3, rotation: boolean) => (
      <div className="vector-fields">{values.map((value, i) =>
        <NumberField key={i} label={rotation ? "旋转 " + "XYZ"[i] : "XYZ"[i] + " 比例"}
          value={value} min={rotation ? -10000 : 0.1} unit={rotation ? "°" : "×"} disabled={disabled}
          onChange={n => {
            const next: Vec3 = [...values];
            next[i] = n;
            e.setObjectShape(selection, rotation ? { rotationXYZ: next } : { size: next });
          }} />)}</div>
    );
    return <>
      <h3>旋转</h3>{fields(angles, true)}
      {sizeMode[s.type] === "scale" && <><h3>缩放比例</h3>{fields(scale, false)}</>}
    </>;
  }
  if (s?.type === "captureBuilding" && e.reconstruction) {
    const pose = e.project.buildingPartTransforms?.[s.id];
    return (
      <div className="inspector-scroll"><section className="property-section">
        <h3>{isWholeBuilding(s.id) ? "采集建筑 · 整体变换" : s.id.slice(s.id.indexOf("/node:") + 6) + " · 单栋变换"}</h3>
        {vector(buildingOffsetFor(e.project, s.id, e.reconstruction.frame.offset), "position")}
        {shapeFields(pose, pose?.scale)}
        <p className="note">参考模型与规划白模同步调整。更改建筑后，请重新计算航线。</p>
      </section></div>
    );
  }
  if (!item)
    return <SceneInspector />;
  const owner = point
    ? e.project.drones.find((d) => d.id === point.droneId)
    : drone;
  const route = owner ? routeFor(e.project, owner.id) : [];
  return (
    <div className="inspector-scroll">
      <section className="property-section">
        <div className="section-heading">
          <h3>{model ? "模型" : drone ? "无人机" : "拍摄点"}</h3>
          <div className="inline-buttons">
            <ToolButton icon="target" label="聚焦对象 F" onClick={e.focus} />
            <ToolButton
              icon="copy"
              label="复制对象"
              disabled={disabled || !!point}
              onClick={e.duplicate}
            />
            <ToolButton
              icon="trash"
              label="删除对象"
              disabled={disabled}
              onClick={e.remove}
            />
          </div>
        </div>
        <TextField
          label="对象名称"
          value={item.name}
          disabled={disabled}
          onChange={(name) => {
            if (name !== item.name) update({ name });
          }}
        />
        {model?.locked && (
          <p className="note">对象已锁定。可在左侧列表解锁。</p>
        )}
      </section>
      {point && (
        <section className="property-section">
          <div className="edit-target-tabs" aria-label="编辑拍摄点">
            <button aria-pressed={e.tool === "translate" && e.transformTarget === "position"} disabled={disabled}
              onClick={() => { e.setPreview(false); e.setTransformTarget("position"); e.setTool("translate"); if (e.view === "drone") e.setView("perspective"); }}>移动位置</button>
            <button aria-pressed={e.tool === "translate" && e.transformTarget === "target"} disabled={disabled}
              onClick={() => { e.setPreview(false); e.setTransformTarget("target"); e.setTool("translate"); if (e.view === "drone") e.setView("perspective"); }}>调整朝向</button>
          </div>
          <p className="note">{e.tool === "translate"
            ? (e.transformTarget === "target" ? "拖动金色目标点调整朝向。" : "拖动拍摄点或编号定位，拖动竖轴调整高度。") + "按住 Shift 精细移动，Esc 取消。"
            : "按 M 或点击上方按钮，开始拖动调整。"}</p>
        </section>
      )}
      <section className="property-section">
        <h3>位置</h3>
        {vector(item.position, "position")}
        {owner?.flightPath && <p className="note">
          {drone ? "移动无人机会调整航线起点，原时间保留。可在「采集」重新规划。" :
            window.p15Desktop && e.reconstruction?.proxy ? "桌面规划器可用时，松开拍摄点或确认坐标将重算航线。在「采集」查看覆盖率或失败原因。" :
            "拍摄位置和镜头目标会同步到航线。自动重算需要桌面规划器和规划白模。"}
        </p>}
        <div className="position-views">
          {([ ["top", "俯视"], ["front", "正视"], ["side", "侧视"] ] as const).map(([view, name]) => (
            <button key={view} aria-pressed={e.view === view} onClick={() => { e.setView(view); e.focus(); }}>{name}</button>
          ))}
        </div>
        {"rotation" in item && shapeFields(item, drone?.scale)}
        {drone && <p className="note">旋转和缩放调整机身外观。预演时机身跟随航线转向，拍摄镜头仍对准拍摄点的目标。</p>}
      </section>
      <section className="property-section transform-options">
        <label>移动吸附
          <select aria-label="移动吸附" value={e.snap} disabled={disabled} onChange={ev => e.setSnap(Number(ev.target.value))}>
            <option value="0">关闭</option><option value="0.1">0.1 m</option><option value="1">1 m</option>
          </select>
        </label>
        <label><input type="checkbox" checked={e.lockHeight} disabled={disabled} onChange={ev => e.setLockHeight(ev.target.checked)} />锁定位置高度</label>
        {e.lockHeight && <p className="note">位置的 Y 坐标保持不变，不影响镜头目标。</p>}
      </section>
      {model && (
        <>
          <section className="property-section">
            <h3>尺寸</h3>
            <div className="two-fields">
              {(model.kind === "cylinder" ? ["直径 X", "高度", "直径 Z"] : ["宽度", "高度", "深度"]).map((label, i) =>
                <NumberField key={label} label={label} value={model.size[i]} unit="m" min={0.1} disabled={disabled}
                  onChange={n => {
                    const size: Vec3 = [...model.size];
                    size[i] = n;
                    e.setObjectShape({ type: "model", id: model.id }, { size });
                  }} />)}
            </div>
            {model.kind === "building" && (
              <p className="note">调整高度会拉伸整个模型。</p>
            )}
          </section>
          <section className="property-section">
            <h3>外观</h3>
            {model.kind === "building" ? (
              <div className="property-line">
                <span>材质</span>
                <span>默认材质</span>
              </div>
            ) : (
              <label className="color-editor">
                <input
                  aria-label="模型颜色"
                  type="color"
                  value={model.color}
                  disabled={disabled}
                  onChange={(ev) => update({ color: ev.target.value })}
                />
                <span>{model.color.slice(1).toUpperCase()}</span>
                <span>100%</span>
              </label>
            )}
            <div className="property-line">
              <span>资源</span>
              <span>
                {model.kind === "building" ? "教学楼" : "基础形状"}
              </span>
            </div>
          </section>
        </>
      )}
      {drone && (
        <>
          <section className="property-section">
            <h3>相机</h3>
            <label className="select-label">
              预设
              <select
                aria-label="相机预设"
                value={String(drone.fov)}
                disabled={disabled}
                onChange={(ev) => update({ fov: Number(ev.target.value) })}
              >
                <option value="45">标准 · 45°</option>
                <option value="60">广角 · 60°</option>
                <option value="90">超广角 · 90°</option>
                {![45, 60, 90].includes(drone.fov) && (
                  <option value={drone.fov}>自定义 · {drone.fov}°</option>
                )}
              </select>
            </label>
            <NumberField
              label="垂直视场角"
              value={drone.fov}
              min={10}
              max={120}
              unit="°"
              disabled={disabled}
              onChange={(fov) => update({ fov })}
            />
            <button
              className="secondary-button full"
              onClick={() => {
                e.setPreview(true);
                e.setCameraDroneId(drone.id);
                e.setView("drone");
              }}
            >
              <Icon name="camera" />
              相机视角
            </button>
            <label className="color-editor">
              <input
                aria-label="无人机标识颜色"
                type="color"
                value={drone.color}
                disabled={disabled}
                onChange={(ev) => update({ color: ev.target.value })}
              />
              <span>标识颜色</span>
            </label>
          </section>
          <section className="property-section">
            <div className="section-heading">
              <h3>
                拍摄点 <span className="muted">{route.length}</span>
              </h3>
              <ToolButton
                icon="plus"
                label="添加拍摄点"
                disabled={disabled}
                onClick={() => {
                  e.setTool("point");
                  if (e.view === "drone") e.setView("perspective");
                  e.setPreview(false);
                }}
              />
            </div>
            {route.length === 0 && (
              <p className="note">添加拍摄点，指定位置与镜头目标。</p>
            )}
            {route.map((v, i) => (
              <button
                className="route-item"
                key={v.id}
                onClick={() => e.select({ type: "viewpoint", id: v.id })}
              >
                <span className="point-index" style={{ color: drone.color }}>
                  {String(i + 1).padStart(2, "0")}
                </span>
                <span>{v.name}</span>
                <small>{v.position[1]} m</small>
                <Icon name="chevron" size={12} />
              </button>
            ))}
            <p className="note">航线按拍摄顺序连接，未检查障碍物或无人机间的碰撞。</p>
          </section>
        </>
      )}
      {point && (
        <>
          <section className="property-section">
            <h3>所属无人机</h3>
            <select
              className="full-select"
              aria-label="所属无人机"
              disabled={disabled}
              value={point.droneId}
              onChange={(ev) => update({ droneId: ev.target.value })}
            >
              {e.project.drones.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </section>
          <section className="property-section">
            <div className="section-heading">
              <h3>镜头目标</h3>
              <ToolButton
                icon="target"
                label="在场景中指定镜头目标"
                disabled={disabled}
                active={e.tool === "target"}
                onClick={() => {
                  e.setPreview(false);
                  e.setView("perspective");
                  e.setTool(e.tool === "target" ? "select" : "target");
                }}
              />
            </div>
            {vector(point.target, "target")}
            <p className="note">按 M 后可拖动金色目标点调整朝向，也可点击准星并选取建筑表面。</p>
          </section>
          <section className="property-section">
            <h3>拍摄顺序</h3>
            <div className="order-controls">
              <span>
                {route.findIndex((v) => v.id === point.id) + 1} / {route.length}
              </span>
              <button
                disabled={disabled || route[0]?.id === point.id}
                onClick={() => e.commit((p) => reorderPoint(p, point.id, -1))}
              >
                <Icon name="up" />
                上移
              </button>
              <button
                disabled={disabled || route.at(-1)?.id === point.id}
                onClick={() => e.commit((p) => reorderPoint(p, point.id, 1))}
              >
                <Icon name="down" />
                下移
              </button>
            </div>
            {point.time !== undefined && (
              <div className="property-line">
                <span>方案时间</span>
                <span>{point.time} s</span>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

# 重建时实时显示点云

在「采集 → 重建结果」中点「生成点云」后，画布会实时显示 COLMAP 当前已重建出的点云。和平时一样，可以拖动旋转、平移、缩放，从任意角度查看。重建完成后，换成带照片颜色的最终点云。

## 显示内容

| 阶段 | 面板显示 | 画布 |
| --- | --- | --- |
| 读取照片、提取特征、匹配特征 | 当前阶段 | 不变（还没有 3D 点） |
| 建图，注册不到 4 张 | 已注册张数、点数，「对齐后显示点云」 | 不变 |
| 建图，注册 4 张及以上 | 已注册 n / N 张 · 点数，进度条 | 白模变为半透明，彩色点云逐步增多 |
| 完成 | 原有的点云信息 | 最终点云（照片颜色），白模保持半透明 |

- 点云要按无人机位置先验（`capture.json` 里的 `position`）对齐到场景坐标，至少需要 4 张已注册照片。在这之前，COLMAP 的模型位置、比例、朝向都是任意的，所以不显示。
- 实时点云的颜色取自第一张看到该点的照片，每张照片只读一次。最终点云的颜色是所有看到该点的照片的平均值，所以两者略有差别。
- 画布上有点云时（包括完成后和导入的点云），白模和场景里的模型都变为半透明，不遮挡点云。移除点云后恢复。
- 每次最多发送 20,000 个点（超过时随机抽样），间隔至少 0.5 秒。最后一张照片注册后，一定会再发送一次。
- 重建过程中，实时点云会临时替换画布上已有的点云；重建失败时，恢复为原来的点云。

## 实现

- `tools/colmap/reconstruct-sparse.py --progress`：
  - 不再调用 `pycolmap.incremental_mapping`，改为自己运行 `IncrementalPipeline`，在「初始像对注册」和「每注册一张照片」时回调，取当前最大的模型。
  - 每一行输出一个 JSON 对象，前缀为 `@aero `，形如 `{"stage":"map","total":32,"registered":11,"points3D":6374,"cloud":[[x,y,z,r,g,b],…]}`。`cloud` 使用 Aero 的 y 轴朝上坐标，未对齐时为 `null`。
  - 不加 `--progress` 时，输出和以前一样。
- `desktop/capture-workflow.cjs`：重建改用 `spawn`，逐行读取 stdout，把 `@aero` 行传给 `onProgress`。重建的超时为 60 分钟，错误提示不变。
- `desktop/main.cjs` / `preload.cjs`：通过 `p15:capture-progress` 事件转发给窗口，渲染进程用 `p15Desktop.onCaptureProgress(cb)` 订阅。
- `src/capture/CapturePanel.tsx` 显示阶段和进度，用 `liveSparseCloud()`（`src/core/capture/sparseCloud.ts`）校验点云并转换为 `SparseCloud`，交给 `App` 的 `liveCloud` 状态。画布优先显示 `liveCloud`。

## 演示和实测

`npm run demo:live` 启动真正的桌面应用，用演示建筑自动走完整个流程，见 `tools/live-demo/README.md`。

实测（Tesla V100，自带运行时，96 张 1024×768 模拟照片，Xvfb 软件渲染）：

| 项目 | 结果 |
| --- | --- |
| 注册照片 / 最终点数 | 96 / 96，50,233 个点 |
| 用时 | 290 s：提取特征 127 s，匹配 7 s，建图 156 s |
| 点云首次出现 | 约 136 s，注册 5 张时（第 4 张时还无法可靠对齐） |
| 相机位置误差（与真值相比，RMSE） | 0.59 m；输入的模拟 GPS 为 3.43 m |

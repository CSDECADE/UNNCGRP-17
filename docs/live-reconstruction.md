# 重建时实时显示点云

在「采集 → 重建结果」中点「生成点云」后，画布会实时显示 COLMAP 当前已重建出的点云。和平时一样，可以拖动旋转、平移、缩放，从任意角度查看。重建完成后，换成带照片颜色的最终点云。

## 显示内容

| 阶段 | 面板显示 | 画布 |
| --- | --- | --- |
| 读取照片、提取特征、匹配特征 | 当前阶段 | 不变（还没有 3D 点） |
| 建图，注册不到 4 张 | 已注册张数、点数，「注册 4 张后显示点云」 | 不变 |
| 建图，注册 4 张及以上 | 已注册 n / N 张 · 点数，进度条 | 浅蓝色点云，逐步增多 |
| 完成 | 原有的点云信息 | 最终点云（照片颜色） |

- 点云要按无人机位置先验（`capture.json` 里的 `position`）对齐到场景坐标，至少需要 4 张已注册照片。在这之前，COLMAP 的模型位置、比例、朝向都是任意的，所以不显示。
- 实时点云统一用浅蓝色：照片颜色要在建图结束后才提取。
- 每次最多发送 20,000 个点（超过时随机抽样），间隔至少 0.5 秒。最后一张照片注册后，一定会再发送一次。
- 重建过程中，实时点云会临时替换画布上已有的点云；重建失败时，恢复为原来的点云。

## 实现

- `tools/colmap/reconstruct-sparse.py --progress`：
  - 不再调用 `pycolmap.incremental_mapping`，改为自己运行 `IncrementalPipeline`，在「初始像对注册」和「每注册一张照片」时回调，取当前最大的模型。
  - 每一行输出一个 JSON 对象，前缀为 `@aero `，形如 `{"stage":"map","total":32,"registered":11,"points3D":6374,"cloud":[[x,y,z,r,g,b],…]}`。`cloud` 使用 Aero 的 y 轴朝上坐标，未对齐时为 `null`。
  - 不加 `--progress` 时，输出和以前一样。
- `desktop/capture-workflow.cjs`：重建改用 `spawn`，逐行读取 stdout，把 `@aero` 行传给 `onProgress`。超时（10 分钟）和错误提示不变。
- `desktop/main.cjs` / `preload.cjs`：通过 `p15:capture-progress` 事件转发给窗口，渲染进程用 `p15Desktop.onCaptureProgress(cb)` 订阅。
- `src/capture/CapturePanel.tsx` 显示阶段和进度，用 `liveSparseCloud()`（`src/core/capture/sparseCloud.ts`）校验点云并转换为 `SparseCloud`，交给 `App` 的 `liveCloud` 状态。画布优先显示 `liveCloud`。

## 实测

用 32 张合成照片（V100，自带运行时）：从开始建图到完成，共报告 30 多次进度。注册到第 4 张时出现第一批约 3,300 个点，最终约 2 万个点。渲染端用回放录制进度的方法，在 Electron 窗口中检查过：点云逐步增多，可以旋转查看，完成后换成最终点云。

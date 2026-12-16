# CPU 稀疏重建

使用 Python 虚拟环境安装 `pycolmap==4.2.1`，从仓库根目录运行：

```sh
python tools/colmap/reconstruct-sparse.py /path/to/photos.zip /path/to/new-output
```

输入是 Aero 导出的照片目录或 ZIP，所有照片共享一组 PINHOLE 内参。基础策略为每张照片选取同机随后最多三张，并用带噪定位先验寻找折返和跨机的邻近机位。折返取双方最近两张候选的交集，跨机取双方最近六张的交集。邻近距离上限为 6 米和两条航线较小中位相邻间距的 1.5 倍中的较大值。折返还要求中间飞过至少两倍距离上限。

照片包提供 `planning/proxy.obj` 和 `frames[].plannedDirectionEnu` 时，脚本从带噪机位按指令朝向投射 32 × 24 个采样射线，用最先命中的白模表面估计两张图的共同可见面积。两侧各有至少 1% 画面重叠时，保留每张照片重叠最大的 16 个候选和满足条件的基础配对。这个阈值用于筛选候选，不代表摄影测量所需的航向或旁向重叠率。缺少可用朝向或白模命中不足 5% 的照片沿用基础配对。

候选对保存到 `photo-pairs.txt`。SIFT 双向匹配的描述子距离比上限为 0.65，关闭几何引导的二次匹配。COLMAP 完成双视图验证后，脚本进一步检查对应像素。当两个像素都清晰命中白模，且表面朝向相反或落点间距超过定位及指向误差容差时，剔除该对应。该容差使用包内的位置不确定度和假设的 3° 指向误差；真实设备、粗略白模和大姿态偏差下的效果仍待验证。背景像素继续由图像匹配判别。COLMAP 再进行稀疏重建，并用定位先验对齐到米制 ENU。

完成对齐后，「机位误差详情」显示已注册机位的位置均方根误差、中位数、最大值、超过 5 米的照片和未注册照片。模拟照片包优先使用 `ground_truth/poses.json` 的相机中心进行独立评估。真值只在重建与对齐完成后读取。真机或缺少完整机位真值的照片包显示相对定位先验的残差，该值受 GPS 噪声和对齐拟合影响。5 米是提示阈值，所有已注册机位都参与统计。

「自动机位复核」在读取模拟真值前检查每个已注册机位。将 ENU 三轴的位置残差分别除以该轴的 GPS 标准差（下限 0.5 米），再计算向量长度。机位与 GPS 相距超过 5 米，且归一化偏差达到 5 时，标为疑似错位。归一化偏差达到 3 时，还要求该机位可被至少三张不同照片观测的重建点少于 10 个，才会标记。这些是工程阈值。定位先验或全局对齐误差也可能触发提示，跨多张照片的一致错配仍可能漏检。没有有效定位不确定度的机位计为未检查。展开「机位误差详情」可查看文件名和触发原因；提示只供复核，照片和点云保持参与重建。

在 Aero 的「采集 → 导入点云」选择输出目录的 `aero-sparse-cloud.json`。
点云用于当前应用会话预览。输出还包含 ENU 坐标下的 `sparse-enu.ply`、
COLMAP 原生模型 `sparse-enu/` 和原始稀疏模型 `sparse/`。

## CUDA 稠密重建与对比

从已对齐的 ENU 稀疏模型生成 COLMAP 工作区。在 Python 里用
`pycolmap.undistort_images(workspace, aligned_sparse, images)`，
其中 `aligned_sparse` 是上一步生成的 `sparse-enu/`。

在配有 NVIDIA GPU 和 CUDA 版 COLMAP CLI 的机器上运行：

```sh
sh tools/colmap/run-dense-cuda.sh /path/to/workspace
python tools/colmap/export-dense-preview.py /path/to/workspace/fused.ply /path/to/workspace /path/to/aero-dense-cloud.json
```

融合点云沿用工作区的米制 ENU 坐标。预览导出将坐标转换为 Aero 的 Y 轴朝上坐标，
默认最多抽样 150,000 个点。完整结果保存在 `fused.ply`。
在「采集 → 导入点云」分别载入稀疏和稠密 JSON，可保留当前镜头并切换查看。

## 在本地桌面版连着操作

运行桌面开发版前，给它设置以下绝对路径。照片包和计算中间文件可放在 NAS。

- `AERO_NUAV_EXE`：本机编译的 DronePathPlannerN。
- `AERO_COLMAP_PYTHON`：已安装 PyCOLMAP 的 Python。
- `AERO_CAPTURE_JOBS`：保存计算任务的目录。

执行 `npm run dev` 后，打开「采集」，加载同坐标的参考模型和白模 GLB。
确认拍摄点后生成照片包，再点击「生成点云」。
桌面版把当前照片目录传给 COLMAP，完成后直接显示点云。参考建筑和点云可以用同一镜头对比。

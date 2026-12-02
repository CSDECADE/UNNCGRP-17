# 随软件分发的 COLMAP 运行时（CUDA）

桌面版自带一份 COLMAP 运行时，用户不用安装 Python、COLMAP 或 CUDA Toolkit，只需要 NVIDIA 驱动。没有 N 卡时自动退回 CPU。

实现：`tools/colmap/runtime/environment.yml`、`scripts/build-colmap-runtime.mjs`、`desktop/capture-workflow.cjs`、`package.json` 的 `build` 字段。

## 内容

conda-forge 环境，版本全部固定：

| 组件 | 版本 |
| --- | --- |
| Python | 3.12 |
| PyCOLMAP / COLMAP（含命令行，供稠密重建） | 4.2.1，CUDA 12.9 的 LGPL 构建 |
| CUDA 运行库 | 12.9（cudart、curand 等，随包分发） |

- **为什么是 12.9 而不是 12.6**：conda-forge 没有 CUDA 12.6 的 PyCOLMAP 4.2.x。CUDA 12 的程序靠「小版本兼容」可以在任何 CUDA 12 驱动上运行，所以 12.9 运行时和 12.6 一样，只要求 Linux ≥ 525.60.13、Windows ≥ 528.33 的驱动。不用 CUDA 13：它不再支持 V100 等 Volta 及更早的显卡。
- **LGPL 构建**：不含 SuiteSparse 的 GPL 部分，便于和应用一起分发。
- **不包含的**：显卡驱动（`libcuda.so` / `nvcuda.dll`）。NVIDIA 只允许分发运行库，驱动由用户安装。
- **许可证**：构建时把每个包的许可证文件复制到运行时的 `licenses/<包名>/`，其中包括 NVIDIA CUDA 的 EULA。分发时这些文件必须保留。

## 构建

需要 micromamba、mamba 或 conda 之一（用 `MAMBA_EXE` 指定路径）。在要发布的平台上构建，只支持 linux-64 和 win-64：

```sh
npm run build:colmap-runtime
npm run dist        # 安装包：Linux AppImage / Windows NSIS，输出到 release/
npm run dist:dir    # 只生成未打包的目录，便于检查
```

- 运行时生成在 `build/colmap-runtime/`，下载的包缓存在 `build/conda-pkgs/`，两者都不进 Git。
- 脚本会删去头文件、静态库、CMake / pkg-config 文件和 `conda-meta/`（里面有构建机的路径），然后运行自检：导入 PyCOLMAP，确认它带 CUDA。
- 运行时根目录的 `aero-runtime.json` 记录平台、PyCOLMAP 和 CUDA 运行库版本，以及全部包的名称、版本、构建号和许可证。
- 没有构建运行时就打包也可以，只是安装包里没有 COLMAP，「生成点云」需要用户自己配置 Python。

## 桌面版如何使用

| 设置 | 未设置环境变量时的默认值 |
| --- | --- |
| `AERO_COLMAP_PYTHON` | 打包后：`resources/colmap-runtime` 里的 Python；开发时：`build/colmap-runtime` 里的 Python（如果已构建） |
| `AERO_CAPTURE_JOBS` | 用户数据目录下的 `capture-jobs/` |

- 设置了环境变量时以环境变量为准，原有的开发配置不受影响。
- 使用自带运行时时，以 `python -s -E` 启动，忽略用户的 `PYTHONPATH` 和 site-packages，并把运行时的目录放在 `PATH` 最前面（Windows 上包括 `Library/bin`，CUDA 和 Qt 的 DLL 在那里）。
- 打包后，`tools/colmap/*.py` 复制到 `resources/colmap/`：Python 读不了 `app.asar` 里的文件。
- `reconstruct-sparse.py` 新增 `--device auto|cpu|cuda`，默认 `auto`：PyCOLMAP 带 CUDA 且有可用 GPU 时，用 GPU 提取和匹配 SIFT 特征，否则用 CPU。

## 尚未覆盖

- Windows 版运行时只按规则写了路径处理，还没在 Windows 真机上构建和测试。
- macOS 没有 CUDA，暂不提供运行时。
- 运行时大约有几百 MB 到 1 GB 以上（Qt 等依赖），目前直接放进安装包。以后如果嫌大，可以改成首次使用时下载。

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

- **实测**：在驱动 560.35（对应 CUDA 12.6）的 Tesla V100 上，12.9 运行时可以直接用 GPU 提取 SIFT，`colmap` 命令行也识别 CUDA。
- **为什么是 12.9 而不是 12.6**：conda-forge 没有 CUDA 12.6 的 PyCOLMAP 4.2.x。CUDA 12 的程序靠「小版本兼容」可以在任何 CUDA 12 驱动上运行，所以 12.9 运行时和 12.6 一样，只要求 Linux ≥ 525.60.13、Windows ≥ 528.33 的驱动。不用 CUDA 13：它不再支持 V100 等 Volta 及更早的显卡。
- **LGPL 构建**：不含 SuiteSparse 的 GPL 部分，便于和应用一起分发。
- **不包含的**：显卡驱动（`libcuda.so` / `nvcuda.dll`）。NVIDIA 只允许分发运行库，驱动由用户安装。
- **许可证**：构建时把每个包的许可证文件复制到运行时的 `licenses/<包名>/`，其中包括 NVIDIA CUDA 的 EULA。分发时这些文件必须保留。

## 构建

需要 micromamba、mamba 或 conda 之一（用 `MAMBA_EXE` 指定路径）。只支持 linux-64 和 win-64：

```sh
npm run build:colmap-runtime
npm run dist        # 安装包：Linux AppImage / Windows NSIS，输出到 release/
npm run dist:dir    # 只生成未打包的目录，便于检查
```

在 Linux 上打 Windows 安装包（需要 Wine 和一个显示，没有显示时用 `xvfb-run`）：

```sh
npm run build:colmap-runtime -- --platform win-64
# 把 package.json 里 electron 版本对应的 electron-v<版本>-win32-x64.zip 放进 build/electron-win/
npm run dist:win    # 输出 release/Aero Setup <版本>.exe
```

- 运行时生成在 `build/colmap-runtime/`（Linux）或 `build/colmap-runtime-win/`（Windows），下载的包缓存在 `build/conda-pkgs/`，两者都不进 Git。
- 脚本会删去头文件、静态库、CMake / pkg-config 文件和 `conda-meta/`（里面有构建机的路径），然后运行自检：导入 PyCOLMAP，确认它带 CUDA。
- conda-forge 的求解器会检查**构建机**的驱动（`__cuda`），驱动低于 12.9 时拒绝安装。运行时是给用户机器用的，所以脚本默认设置 `CONDA_OVERRIDE_CUDA=12.9`。
- Linux 上还会按 `ldd` 只保留 Python、PyCOLMAP、NumPy 和 COLMAP 命令行实际链接的共享库，删掉 FFmpeg、OpenVINO、Faiss、Qt 插件、Mesa 驱动等用不到的部分：4.0 GB → 2.7 GB。其中 1.7 GB 是 cuBLAS / cuSPARSE / cuSOLVER，它们由 Ceres 的 CUDA 支持直接链接，删不掉。
- Windows 上按 DLL 的导入表（含延迟加载和导出转发）做同样的精简：5.3 GB → 2.9 GB，安装包 1.5 GB。NSIS 安装包不能超过 2 GB，所以这一步不能省。MKL 的各 CPU 内核和 CUDA 的 JIT 库是运行时按名字加载的，在脚本里单独列出。
- 运行时根目录的 `aero-runtime.json` 记录平台、PyCOLMAP 和 CUDA 运行库版本，以及全部包的名称、版本、构建号和许可证。
- 没有构建运行时就打包也可以，只是安装包里没有 COLMAP，「生成点云」需要用户自己配置 Python。

## 桌面版如何使用

| 设置 | 未设置环境变量时的默认值 |
| --- | --- |
| `AERO_COLMAP_PYTHON` | 打包后：`resources/colmap-runtime` 里的 Python；开发时：`build/colmap-runtime`（Windows 为 `build/colmap-runtime-win`）里的 Python（如果已构建） |
| `AERO_CAPTURE_JOBS` | 用户数据目录下的 `capture-jobs/` |

- 设置了环境变量时以环境变量为准，原有的开发配置不受影响。
- 使用自带运行时时，以 `python -s -E` 启动，忽略用户的 `PYTHONPATH` 和 site-packages，并把运行时的目录放在 `PATH` 最前面（Windows 上包括 `Library/bin`，CUDA 和 Qt 的 DLL 在那里）。
- 打包后，`tools/colmap/*.py` 复制到 `resources/colmap/`：Python 读不了 `app.asar` 里的文件。
- `reconstruct-sparse.py` 新增 `--device auto|cpu|cuda`，默认 `auto`：PyCOLMAP 带 CUDA 且有可用 GPU 时用 GPU，否则用 CPU（由脚本判断：COLMAP 自己的 `auto` 在没有 GPU 的机器上会报错）。匹配时界面显示「GPU」或「CPU」。目前只有**特征匹配**在 GPU 上跑；特征提取开启了仿射形状估计和 DSP，COLMAP 只有 CPU 实现，会自动退回 CPU。

## 实测（Tesla V100，驱动 560.35）

用打包后的目录（`release/linux-unpacked/resources/`）测试，运行时搬到别的路径后照常能用。合成的 32 张 640×480 照片：

| 方式 | 注册照片 | 稀疏点 | 用时 |
| --- | --- | --- | --- |
| 桌面模块 `reconstruct()`（自带运行时，`auto`） | 32 / 32 | 17,452 | 87 s |
| 脚本 `--device cuda` | 32 / 32 | 20,635 | 70 s |
| 脚本 `--device cpu` | 32 / 32 | 19,929 | 228 s |

## 尚未覆盖

- Windows 安装包只在 Wine 里测试过（安装、启动、CPU 重建、中文路径和代码页 936）。Wine 里没有 CUDA，Windows 上的 GPU 匹配还要在真机上确认。
- macOS 没有 CUDA，暂不提供运行时。
- Linux 运行时精简后仍有 2.7 GB，目前直接放进安装包。以后如果嫌大，可以改成首次使用时下载，或者自己编译不带 Ceres CUDA 的 COLMAP（可省掉约 1.7 GB 的 CUDA 数学库）。

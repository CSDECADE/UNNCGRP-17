# 实时重建演示

启动真正的桌面应用，自动完成：新建项目 → 把低精度白模放在场景中央 → 生成环绕航线（96 个拍摄点）→ 用高精度贴图模型模拟拍照 → COLMAP 重建。重建时白模变为半透明，彩色点云实时增多，视角缓慢旋转。

```sh
npm run demo:live
```

需要：

- 演示数据 `../GRP-data/drone-building-scans/flat-roof/`，包含 `flat-roof.glb` 和 `proxy/proxy.glb`，准备方法见 `tools/demo-building/README.md`。
- COLMAP 运行时：`npm run build:colmap-runtime`，或设置 `AERO_COLMAP_PYTHON`。

照片、计算结果和演示专用的用户配置都在 `build/live-demo/`，不影响自己的项目和暂存。脚本只代替用户回答「选择照片包的保存位置」对话框，其他步骤都是应用本身的流程。

| 环境变量 | 作用 |
| --- | --- |
| `AERO_DEMO_DATA` | 演示数据目录 |
| `AERO_DEMO_OUT` | 输出目录，默认 `build/live-demo` |
| `AERO_DEMO_SIZE` | 照片尺寸，默认 `1024x768` |
| `AERO_DEMO_SOFTWARE_GL=1` | 没有可用显卡时用软件渲染 WebGL |
| `AERO_DEMO_RECORD` | 把画面逐帧存到该目录，结束后自动退出 |

在没有显示器的服务器上录制：

```sh
AERO_DEMO_SOFTWARE_GL=1 AERO_DEMO_RECORD=build/live-demo/frames xvfb-run -a -s "-screen 0 1600x1000x24" npm run demo:live
ffmpeg -framerate 12 -i build/live-demo/frames/%05d.png -vf "crop=trunc(iw/2)*2:trunc(ih/2)*2" -pix_fmt yuv420p build/live-demo/demo.mp4
```

演示建筑来自 Drone Building Scans — Matthew Guertin, 2026, CC BY 4.0，https://github.com/Matt1Up/drone-building-scans-dataset 。公开视频或截图时请保留署名。

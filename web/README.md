# AERO Model Studio

Three.js + Vite 本地资产验收页。支持两款车型、DRS 与液压杆联动、四轮自转、前轮转向，以及整车/侧面/尾翼/底板观察。

前轮使用主销轴与固定长度转向拉杆求解；DRS 使用固定长度活塞杆与实际插入量，详细说明见 [机构研究与修复](../docs/research/mechanical-rig-2026-11-09.md)。在 `web/` 执行 `npm run validate:mechanisms` 可检查导出层级、网页驱动、连接误差和液压行程；Blender 网格表面碰撞检查由 `tools/blender/verify_mechanical_clearance.py` 逐辆运行。

## 启动

```bash
cd /Users/louis/Suep/Project/AERO/web
npm ci
npm run dev
```

默认地址 http://127.0.0.1:5173/ 。`npm run build` 生成 `dist/`，`npm run preview` 本地预览静态构建。

## 生成资源

在项目根目录逐辆运行，避免多个 Blender 同时占内存：

```bash
/Applications/Blender.app/Contents/MacOS/Blender --background --disable-autoexec --python tools/blender/build_web_assets.py -- rb19 --skip-renders
/Applications/Blender.app/Contents/MacOS/Blender --background --disable-autoexec --python tools/blender/build_web_assets.py -- rb16b --skip-renders
cd web
npm run pack:assets
npm run validate:assets
npm run build
```

每个 Blender 命令结束后自动退出。去掉 `--skip-renders` 才生成比较渲染图。脚本会覆盖 `*-web.blend`，手工制作请另存文件。

`pack:assets` 保留贴图分辨率，将 16 位 PNG 转为 8 位，清理未用 UV 属性，并修复少量退化 UV 处的零切线。两个 GLB 是本地生成文件，未加入 Git；换电脑需复制资产或重新生成。

模型控制由 `src/rig.js` 驱动，接入示例与文件位置见 [交付说明](../docs/web-model-handoff.md)。GLB 没有自动播放动画。

## 双车交互气流与环境（当前实现）

网页采用纯风洞 4 控件物理模型，以实际物理工况坐标（风洞风速 / 对地车速、偏航角、前轮转角、实际 DRS 尾翼开度 `drsCurrent`）统一选场，核心模块为：

- `src/flow-condition.js`：纯风洞工况坐标采集与归一化（兼容旧字段结构，当前纯风洞模式下风洞来流与地面/车轮纯滚动速度同步，偏航角直接对应转台与侧风角）。
- `src/flow-catalog.js`：读取 `public/flow/<车型>/display/manifest.json`，进行 SHA-256 校验与缓存、实算节点 / 已校验插值区间匹配、按动压 $v^2$ 归一化的气动力插值，以及缺力值节点的邻近/近似兜底。
- `src/flow-jobs.js` & `src/flow-worker.js`：在独立 Web Worker 内基于同一速度场分别为整车、底板、侧箱、风洞烟雾流、PIV 激光切面与空间虚拟皮托管探针计算几何与采样，并做 BVH 几何碰撞追踪；DRS 开闭动画期间按实际尾翼姿态 `drsCurrent` 平滑过渡。

默认参数为纯风洞 4 控件（`RB16B`、风洞场景、左前方 `hero` 机位、风洞风速 / 车速 `180 km/h` 同步纯滚动、偏航角 `0°`、前轮转向 `0°`、DRS 关闭）；风洞转台与侧风流场随偏航角同步旋转，风扇与地面履带响应风洞风速，底栏点击「转向」按 `0° → +18° → -18°` 循环（滑块保持 `1°` 精调）。双车当前共含 **335** 个实算节点（RB16B **167** 个 + RB19 **168** 个，其中每车 10 个核心主干节点已升级为 4 层棱柱边界层精算）与 **50** 个已校验插值区间（RB16B **24** 个 + RB19 **26** 个；RB16B 的 `air-155`、`yaw-m060`、`yaw-m080` 3 个节点暂缺原始 `forces` 字段，运行时按邻近实算/近似兜底）。命中实算节点与已校验区间时显示绿色「已求解 CFD 工况 / 相邻 CFD 工况插值」；其余任意转向、±90° 侧风及多参数组合自动基于已求解场、±90° 侧风库与单轴差分实时合成（标为蓝色「CFD 组合近似」），保证除静止（`0 km/h`）外任意参数位置均呈现连续流线与气动力。打包与校验规则详见 [网页 CFD 工况库说明](../cfd/library/display/README.md)。

场景共 **6 项**：2 个实验环境（「风洞」「纯白影棚」）与 4 条 F1 实景赛道（「斯帕 · 艾尔罗格 Eau Rouge」「蒙扎 · 主大直道」「银石 · 高速 S 弯」「摩纳哥 · 发卡弯」）。Eau Rouge 默认从谷底车辆后方望向上坡与盲顶，地形来自 SPW 瓦隆地区 LiDAR 高程采样，中心线与路宽来自 TUMFTM 赛道库，树林采用 CC0 三维松树烘焙与分层 LOD；蒙扎、银石、摩纳哥按真实弯道几何与路宽比例重建并与经典弯道剧本联动。风洞内显示自由外流算例，不包含房间壁面效应，赛道也不代表真实过弯载荷。自由观察时 `WASD` 移动、`Q`/空格上升、`E` 下降、`Shift` 加速。

## 统一验证入口（只读回归与浏览器 E2E）

以下脚本均为**只读验证**，不会改写 `docs/research/` 下受版本追踪的报告文件：

- `npm run validate:all`：综合只读验证入口，顺序执行 `validate:worker`、`validate:compare`、`validate:expansion`、`validate:experiments`、`validate:slice-diff`、`validate:probe-controller`、`validate:circuits`、`validate:spa`。
- `npm run validate:worker`：流场任务调度、manifest 校验、三层流线覆盖、BVH 碰撞、动压插值与容错回归。
- `npm run validate:compare`：双车 180 km/h 工程量级标定锚点、DRS 减阻、速度与 ±90° 偏航极曲线有限性检查。
- `npm run validate:expansion`：Worker 烟雾耙、PIV 速度/涡量切片与虚拟皮托管探针（含近壁 marching）回归。
- `npm run validate:experiments`：`#aero=` 工况快照 URL hash 编解码白名单校验、畸形/未知版本拒绝与四轴离散自动扫参取消检查。
- `npm run validate:slice-diff`：卷帘 PIV 速度差分（`metric=delta`、±20 m/s 红正蓝负、异网格物理坐标重采样、掩码取交、旧帧拒绝与双车 Worker 实算）检查。
- `npm run validate:probe-controller`：单/双车探针控制器状态、停风清理与恢复逻辑回归。
- `npm run validate:circuits`：蒙扎、银石、摩纳哥三条 F1 赛道的路宽边界、弯道曲率与转向符号及四轮接地检查。
- `npm run validate:spa`：斯帕 Eau Rouge 赛道场景列表（6 场景）、道路连续性、四轮接地与路面穿插检查。
- `PLAYWRIGHT_MODULE=<path-to-playwright-esm> npm run validate:e2e`：可复用只读浏览器 E2E 验证（使用外部已安装的 Playwright，不向仓库新增依赖或硬编码本机路径；默认自启隔离本地服务于 `E2E_PORT=59444`，每个用例使用独立浏览器上下文，覆盖 180 km/h 烟雾重复显示、探针钉住 `180→0→180` 恢复、切车阻断 `rb19.web.glb` 回滚、390px/320px 按钮中心可点、`flowDensity=0` 进入 `idle`、双车卷帘进入与退出、极曲线负值与指针/键盘交互、`#studio-reset` 复位、清单失败回滚与 `#retry` 重试、同车基准独立、自动扫参手动停止、分享链接不污染 `localStorage`、双探针停风恢复、差分切片变动/退出及 2K 摄影导出复原）。

> 注意：`validate:assets`、`validate:motion`、`validate:mechanisms`、`validate:flow-geometry` 属于资产与机构建档检查，运行后会覆写 `docs/research/*.json` 受追踪报告，未计划更新报告时请勿随手运行；`validate:airflow`、`validate:underbody`、`validate:sidepod`、`validate:rolling`、`validate:sweep` 仅保留作 2026-11-10 至 2026-11-12 历史单轴脚本复现。

> 以下章节保留 2026-11-10 至 2026-11-12 的阶段演进记录（旧独立自然风、旧单轴叠加与旧三场景说明仅作历史留档，不再代表当前线上实现）。

## 2026-11-10 验收补充

两车当前模型版本为 `2026-11-10-tail-detail1`；尾翼支座和细尺度碳纤维纹理见 [尾翼支座记录](../docs/research/drs-mount-detail-2026-11-10.md)。在 `web/` 运行 `npm run validate:fairing` 可额外检查 RB19 网页连杆外壳的真实切口连续性；它不由原有刚性机构检查替代。

### 2026-11-12 独立来流与对地速度

相对来流、对地车速分开控制，均为 0–350 km/h、每格 5 km/h。轮速由对地速度自动计算，风洞风扇随来流、地面履带随对地速度。8 个新 CFD 种子已发布；每车 277 个单轴节点的队列正在本地逐项计算，页面显示当前覆盖率并读取新增结果，尚未算到的档位明确使用近似预览。完整说明与恢复命令见 `cfd/library/sweep/README.md`。同时变化多个参数与底盘/侧箱加密场仍为代理近似。

滑块性能修复：流场混合、三组流线积分与碰撞检查已移到独立 Web Worker，主线程只提交最新参数并接收几何；拖动不启动新的 OpenFOAM 求解。`npm run validate:worker` 验证线程前后结果一致；测量和限制见 `docs/research/slider-performance-2026-11-12.md`。

### 2026-11-12 Eau Rouge 场地重建

接边修复：`src/spa-surface.js` 统一缓冲区、辅路与地形横断面，修复俯视时的铺装穿插；涂层和相机另处理远距离深度精度。`validate:spa` 包含三角面穿透回归检查，详见 [接边修复记录](../docs/research/spa-2026-11-12/seams-fix.md)。

几何与素材来源、重建方式和误差见 [场景记录](../docs/research/spa-2026-11-12/brief.md)。135 个道路节点、1,881 个独立地形采样，单位统一为米；车辆处路宽 8.379m、两车宽约 2.04m。`npm run validate:spa` 核对场景数量、道路连续性、路宽、双车尺度与轮胎接地偏差。地形与周边建筑用于视觉展示，不参与弯道 CFD。Blender 原始处理文件保存于 `assets/working/spa/`，针叶烘焙脚本与可重跑处理位于 `scripts/environments/`；本地源资产未纳入 Git。

# AERO / 01

红牛 F1 赛车的三维展示与气动交互项目，当前车型目标为 RB16B 和 RB19。模型几何优先，贴图、材质和网页体验逐步完善。

## 项目目录

```text
AERO/
├── assets/                 三维资产制作与管理
│   ├── archives/           四个原始下载文件，按车型归档
│   ├── source/             解压后的源模型和配套贴图
│   ├── working/            可编辑的 Blender 工作副本
│   ├── exports/            优化后导出的网页模型
│   ├── environments/       风洞、车库、赛道等环境资产
│   ├── textures/           后续制作、调整的贴图
│   ├── references/         外形、结构和场景参考资料
│   └── previews/           模型预览、渲染图和检查截图
├── web/                    网页应用
│   ├── src/                页面、交互与三维场景代码
│   └── public/             网页实际发布的模型、贴图和环境资源
├── tools/                  资产处理和开发辅助脚本
│   └── blender/            模型导入与官方 MCP 连接脚本
└── docs/                   项目说明、调研和署名信息
    └── research/           模型候选、导入记录和文件清单
```

## 模型文件

当前可编辑制作基线为 `2026-11-10-tail-detail1`：

- [RB19](assets/working/rb19/rb19-web.blend)
- [RB16B](assets/working/rb16b/rb16b-web.blend)

初次导入副本为各车型目录的 `<车型>.blend`。带统一灯光和材质预览的检查副本：[RB19](assets/working/rb19/rb19-review.blend)、[RB16B](assets/working/rb16b/rb16b-review.blend)。检查脚本会覆盖检查副本，生成脚本会覆盖 `*-web.blend`；后续手工制作请另存版本。操作时一次只运行一个 Blender，保存后退出（见 [AGENTS.md](AGENTS.md)）。

原下载文件完整保存在 `assets/archives/<车型>/`，解压后的资源在 `assets/source/<车型>/`。文件名、大小和 SHA-256 校验值见 [模型文件清单](docs/research/model-files.json)。原始资产保持原样，后续编辑在工作副本中进行。

资产流程为：原始下载 → 源文件 → Blender 工作副本 → 优化导出（普通 GLB + WebP/Meshopt 压缩 `.web.glb`）→ `web/public/models/`。线上站点部署于 `https://red-bull-racing.par73e.cn/`。

## 当前状态（2026-12-13）

- **模型与机构**：两车制作基线为 `2026-11-10-tail-detail1`，支持 DRS 液压联动（二态开关与过渡动画）、四轮自转与前轮转向，RB19 含简化底板通道，RB16B 含驾驶舱安全带与尾部碳纤维/排气细节。网页默认加载压缩后的 `.web.glb`（约 6.8 MB/车）。
- **三维场景（6 场景）**：提供 2 个实验环境（「风洞（11 叶翼型风机 + 联动转台）」「纯白影棚」）与 4 条 F1 实景赛道（「斯帕 · 艾尔罗格 Eau Rouge（含曲面阴影与 LiDAR 地形）」「蒙扎 · 主大直道 Monza」「银石 · 高速 S 弯 Silverstone」「摩纳哥 · 发卡弯 Monaco」），支持自由观察与车体部位预设机位、双车及同车基准 3D 实时卷帘对照、PIV 激光切面（速度/涡量/卷帘差分）与虚拟皮托管探针、可复现 `#aero=` 工况快照分享链接、四轴离散自动扫参、2K 摄影导出、`localStorage` 状态保持及自动/手动隐藏 HUD。
- **纯风洞 4 控件与统一实算 CFD 流场**：统一采用纯风洞 4 控件（风洞风速 / 车速 `0–350 km/h` 同步纯滚动、偏航角 `-90° ~ +90°`、前轮转向 `-18° ~ +18°`、DRS 尾翼开关），整车、底板与侧箱共享当前工况的速度场（详见 [cfd/library/display/README.md](cfd/library/display/README.md)）。双车当前共收录 **335** 个 OpenFOAM 实算节点（RB16B **167** 个 + RB19 **168** 个）与 **50** 个已校验插值区间（RB16B **24** 个 + RB19 **26** 个；其中 RB16B 有 `air-155`、`yaw-m060`、`yaw-m080` 3 个节点暂缺原始 `forces` 字段，运行时按邻近实算/近似口径兜底）。双车核心主干 **20** 例（每车 10 例：`base / open / low / high / left / right / yaw-±15° / yaw-±45°`）已升级为 135–189 万网格 + 4 层棱柱边界层 + 二阶 `linearUpwind` + SIMPLEC 1000 步精算；命中实算节点或已校验区间时直接使用精确 CFD 与动压（$v^2$）归一化插值力值，其余任意转向、±90° 侧风及多参数组合基于已求解场与 ±90° 侧风库实时合成（标为「CFD 组合近似」），确保除静止（`0 km/h`）外任意滑块位置均有连续流线与气动力响应。
- **气动力与调试验收入口**：网页气动力采用 F1 工程量级校准 + OpenFOAM 实算趋势驱动（180 km/h 基准：RB19 下压力 `6355 N` / 阻力 `1920 N`，RB16B `5895 N` / `1860 N`），并在右上角卡片透明披露展示几何的 OpenFOAM 原始求解积分。前端启动与只读统一验证入口见 [web/README.md](web/README.md)；浏览器控制台可通过 `window.aeroStudio`（含 `airflow`、`forces`、`extensions`、`metrics`、`runKinematicChecks()` 等）复核姿态、已显示工况与来源。
- **科学边界**：核心主干 20 例已含 4 层棱柱边界层精算，其余单轴扫描与侧风库节点仍为展示几何的粗网格稳态 RANS（无近壁棱柱边界层）；全部算例均基于体素封闭展示代理几何而非车队 CAD，风洞为自由外流无壁面效应，赛道背景亦不代表真实过弯瞬态载荷。

Node.js 版本记录在 `.node-version`。在项目中执行 `fnm use` 可切换到对应版本。

## Git 与素材许可

代码和说明文档由 Git 管理。原始下载、解压模型、Blender 工作文件、导出文件和预览图目前只保存在本地，已加入 `.gitignore`；它们没有随远程仓库备份。

第三方模型的作者和许可见 [模型署名记录](docs/research/model-attributions.md)。根目录 `LICENSE` 不替代第三方资产自身的许可。正式发布前，按需要选定版本管理方式并补齐发布资源的署名。

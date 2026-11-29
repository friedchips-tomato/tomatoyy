# 《乐游蓬江 AI 智慧导览小程序》代码全景导读与模块架构

> 本文档旨在为项目评审、代码走查与后续工程维护人员提供全景式的代码导读地图。
> 涵盖导览、接诉即办、停车预测三大子系统及其验证入口。

---

## 一、系统全景拓扑与数据流向

乐游蓬江平台由三大相对独立又紧密咬合的子系统组成，整体架构拓扑如下：

```text
┌─────────────────────────────────────────────────────────────────────────────┐
│                              1. 导览原型层 (H5 / 小程序)                      │
│   ┌───────────────────────────────┐     ┌───────────────────────────────┐   │
│   │ prototype-paper/ (游客主版本)   │     │ prototype-paper/ops.html (运营)│   │
│   │ 平面/3D · 路线续游 · 三语讲解  │     │ 值班大屏 · 预约调度 · 车场预警  │   │
│   └───────────────┬───────────────┘     └───────────────────────────────┘   │
└───────────────────┼─────────────────────────────────────────────────────────┘
                    │ 游客匿名诉求提交
                    ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│                              2. 接诉即办协同平台                             │
│   ┌─────────────────────────────────────────────────────────────────────┐   │
│   │ changdi-intake/guide-bridge/ (接入网关，端口 8932)                   │   │
│   │ ▪ 路由校验与限流 ▪ 凭证掩码与会话隔离 ▪ 离线存储降级                   │   │
│   └──────────────────────────────────┬──────────────────────────────────┘   │
│                                      │ 本地环回代理 (Loopback)              │
│                                      ▼                                      │
│   ┌─────────────────────────────────────────────────────────────────────┐   │
│   │ changdi-intake/server/ (业务中枢，端口 3400)                          │   │
│   │ ▪ SQLite 持久化与迁移   ▪ 回执、权限与业务状态流转                       │   │
│   └──────────────────────────────────▲──────────────────────────────────┘   │
│                                      │                                      │
│   ┌──────────────────────────────────┴──────────────────────────────────┐   │
│   │ changdi-intake/miniprogram/ (微信小程序端：游客/商户/管理方三合一)   │   │
│   │ ▪ 匿名表单与加密回执 ▪ 移动端工作台 ▪ 照片多图上传与审计             │   │
│   └─────────────────────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────────────┘
                                       ▲
                                       │ 停车状态读取与建议注入
┌──────────────────────────────────────┴──────────────────────────────────────┐
│                              3. 停车智能预测系统                             │
│   ┌─────────────────────────────────────────────────────────────────────┐   │
│   │ parking-forecast/ (离线训练管线 + 零依赖 Node 预测运行时)             │   │
│   │ ▪ 岭回归训练与合成数据回测          ▪ D0–D4 降级链                      │   │
│   └─────────────────────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## 二、子系统模块与核心代码索引

### 1. 导览原型与运营调度（`prototype-paper/`）

该模块采用高性能原生现代 JavaScript 实现，零外部运行时依赖，开箱即用。

| 模块 / 文件 | 代码职责 | 关键内部函数 / 数据结构 |
| :--- | :--- | :--- |
| `prototype-paper/app.js` | 游客端交互主逻辑 | `initMap()` 初始化平面地图，`switchMap()` 切换 3D，`sync3dMap()` 同步路线与点亮状态，`generateRoutes()` 按条件生成候选，`restoreRoute()` 恢复站序和 flowId，`startGuide()` 启动三语讲解 |
| `prototype-paper-3d-full-coarse/` | 整街 3D 地图与独立演示 | `scene3d.js` 与 `atlas.js` 提供体素模型、纹理、镜头、缩放和点位投影。嵌入时由外层导览控制行程与服务，3D 点位卡可打开外层导览卡。 |
| `prototype-paper/ops.js` | 本机运营演示 | `views.overview()` 展示值班总览，`views.tickets()` 展示演示工单，`views.parking()` 展示车场示范状态 |
| `prototype-paper/data/points.js` | 导览内容数据 | 点位、路线、故事线与普通话、粤语、英语讲解文本 |
| `prototype-paper/check.mjs`、`prototype-paper-3d-full-coarse/check.mjs` | 导览端静态自检门禁 | 检查点位、路线、故事线及相关资源 |

---

### 2. 接诉即办协同平台（`changdi-intake/`）

平台采用分层解耦架构，包含服务端、网关桥接层与小程序端。

#### (1) 服务端（`changdi-intake/server/`）
使用 Node.js 原生 HTTP 与 `node:sqlite`。接单、回执、权限和状态变更由服务端处理。

- **数据库迁移体系（`migrations/`，共 14 份有序 DDL）**：
  - `001-initial.sql`：主工单表 `cases`、事件记录表 `case_events`
  - `002-owner-workflow.sql`：当事人凭证与隐私校验字段
  - `003-merchants.sql`：商户账号与协同关联表
  - `004`～`008`：工单补充说明与照片附件表（游客/商户/管理人员分别隔离）
  - `009-wechat-receipt-codes.sql`：微信端专用加密回执码映射
  - `010-public-submissions.sql`：免登录匿名诉求公共池
  - `011-contact-access-audit.sql`：联系方式严格脱敏与调阅审计日志
  - `012`～`014`：监督评价、代表月报与文旅联动事件扩展

- **核心代码结构（`src/`）**：
  - `src/main.js` 读取启动配置并监听端口，`src/server.js` 组装 HTTP 服务与路由
  - `src/store.js` 打开 SQLite 数据库并组装持久化及事务逻辑
  - `src/workflow.js`：**核心业务状态机**。定义了工单在“待受理 → 待分派 → 处理中 → 待复核 → 已办结”各状态间的跃迁条件
  - `src/routes/`：
    - `intake.js`：合作方接单入口
    - `public.js`：游客匿名诉求提交、凭据发放与公开时间线查询
    - `merchant.js`：商户端协办反馈、送审与月度协商
    - `staff.js`：管理方队列、处置动作及报表入口
    - `parking.js`：停车预测数据代理与缓存

#### (2) 导览接入层（`changdi-intake/guide-bridge/`）
专为将导览 H5 接入接诉即办而设计的轻量化安全网关（端口 8932）。
- `server.js` 托管游客主页面和 3D 运行资源，在主页面注入接诉脚本，并将提交转发给回环后端。
- `client.js` 展示服务端回执并保留同一页的重试状态。`tourism.js` 验证和转发行程等匿名行为事件。

#### (3) 微信小程序前端（`changdi-intake/miniprogram/`）
- `pages/`：
  - `submit/` 与 `public/`：游客端匿名诉求提交与公开回执查询
  - `merchant/`：商户端身份核验与协办任务送审
  - `staff/`：管理端工作台及报表
- `api-environment.js`：严格的运行环境感知（仅允许 HTTPS 或受信任的开发回环地址）。

---

### 3. 停车智能预测系统（`parking-forecast/`）

采用“离线训练 + 在线零依赖轻量预测”方案：

- **离线管线（Python）**用 `src/pf/train.py` 训练与回测，导出合成数据对应的 `artifacts/model.json` 等产物。
- **Node.js 运行时**用 `runtime/forecast.mjs` 进行线性推理。D0 使用模型，D1 与 D2 使用同时间槽、同星期基线，D3 使用最后一次已知观测，D4 返回不可用。
- **导览接入**通过 `changdi-intake/server/src/parking/service.js` 为接诉服务加载停车产物，`scripts/export_browser.mjs` 生成静态原型所需的浏览器资源。

---

## 三、接诉即办主流程

角色权限、协办、延期、督办及复办以代码和接口契约为准。见[接诉接口契约](../changdi-intake/docs/openapi.yaml)。

```text
已提交 → 受理 → 分派 → 办理 → 复核 → 办结 → 回访评价
```

---

## 四、自动化测试与工程门禁

全系统测试分为三层金字塔体系，确保所有改动均可安全回归：

| 模块层级 | 运行命令 | 测试用例数 | 覆盖核心范围 |
| :--- | :--- | :---: | :--- |
| **微信小程序端** | `npm.cmd --prefix changdi-intake/miniprogram test` | 253 项 | 匿名表单校验、草稿与回执脱敏、管理端流转 |
| **服务端中枢** | `npm.cmd --prefix changdi-intake/server test` | 147 项 | 迁移、权限、并发流转、真实回执与幂等 |
| **导览网关接入层** | `npm.cmd --prefix changdi-intake/guide-bridge test` | 28 项 | 回环代理、故障降级、回执字段与 3D 资源 |
| **导览静态自检** | `node prototype-paper/check.mjs` 等 | 3 套 | 主原型、整街 3D、像素基线的点位、路线和资源 |

---

## 五、开发者与审阅者快速上手指引

在 Windows PowerShell 从仓库根目录运行。静态预览打开 `http://127.0.0.1:8931/prototype-paper/`，首轮导览默认展示平面视图。停用该预览用 Ctrl+C。

```powershell
python -m http.server 8931 --bind 127.0.0.1
```

接诉闭环打开答辩启动器打印的「接诉闭环 H5」地址。用新检出和合成凭据演示，从[接入层说明](../changdi-intake/guide-bridge/README.md)及[项目 README](../README.md)查看配置与端口参数。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/答辩启动.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/演示前自检.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/答辩停止.ps1
```

浏览器验收需要在根目录执行 `npm.cmd ci`，脚本默认查找本机 Edge，亦可用 `CHROMIUM_PATH` 指定浏览器。静态站启动后，在另一窗口运行以下命令。接诉脚本自行创建隔离端口和临时库。

```powershell
$env:GUIDE_QA_OUTPUT_DIR = Join-Path $env:TEMP 'leyou-guide-qa'
New-Item -ItemType Directory -Force $env:GUIDE_QA_OUTPUT_DIR | Out-Null
$guide = 'http://127.0.0.1:8931/prototype-paper/'
$map3d = 'http://127.0.0.1:8931/prototype-paper-3d-full-coarse/'
node prototype-paper/tests/route-filter.cjs $guide
node prototype-paper/tests/resume.cjs $guide
node prototype-paper/tests/resume-flowid.cjs $guide
node prototype-paper/tests/acceptance.cjs $guide
node prototype-paper/tests/parking.cjs $guide
node prototype-paper-3d-full-coarse/tests/verify-full-coarse.cjs $map3d
node prototype-paper-3d-full-coarse/tests/verify-r2-hit-targets.cjs $map3d
node changdi-intake/guide-bridge/browser-check.cjs
node changdi-intake/guide-bridge/acceptance-feedback.cjs
node parking-forecast/scripts/export_browser.mjs --check
```

3D 验收默认输出当前版本的截图和指标。历史对照需提供 `--baseline-url=URL`，录屏需加 `--record-video` 并准备 FFmpeg。

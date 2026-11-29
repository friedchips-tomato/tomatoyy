# 反馈流接口事实清单（给前端）

> **数据边界**：本文描述的是**本地联调环境**下后端「接诉即办」反馈流的实际行为（仓库 `changdi-intake/server`，分支 `feature/intake-public-submission`，HEAD `863cc14`）。正式上线前以服务端实际配置为准；本文不是需求文档，只回答「后端现在到底怎么表现」。

本文只讲**反馈流**（诉求提交 / 回执 / 公开状态查询）。停车、文旅等其它域（例如停车余量字段 `current_free` 之类）不在此范围内，不要在反馈流页面里混用。

---

## 1. 三条提交链路的事实对照表

| 链路 | 入口 | 是否产生真实工单 | 是否拿得到后端回执 | 现状表现 |
| --- | --- | --- | --- | --- |
| 静态 H5（仅演示） | `prototype-paper/app.js` 的表单，无网络请求 | **否**。只把文字和本地 blob 预览写进本机 `state` | **否**。没有任何后端回执 | **有缺陷**：提交后直接显示「反馈已受理」标题和「已受理」印章，并用本地拼的 `CD-YYYY-MM-DD-序号` 当作「工单编号」（`app.js` 约第 1042–1048 行）。这是**前端要改的文案问题**，不是后端能力。 |
| 接入层版（guide-bridge） | `guide-bridge` 页面表单 → `POST /bridge/submit`（桥接层）→ 后端 `POST /api/v1/integrations/intake/cases` | **是** | **是**。拿到合法回执才进入成功态 | 已正确：`client.js` 校验 `caseNumber` / `publicLookupCode` / `privateLookupToken` 三段格式都合法后才显示「诉求已提交」+ 工单编号；结果未知时锁表单提示「结果未知，请按原内容重试」；**不落本地假回执**。桥接层带凭据 `Authorization: Bearer <GUIDE_INTAKE_TOKEN>`，幂等键是 `externalCaseId`（前端用 `crypto.randomUUID()` 生成）。 |
| 微信小程序 | `POST /api/v1/public/cases`（公开匿名） | **是** | **是** | 已正确：`miniprogram/pages/merchant/merchant.js` 已有 `submitted: '已提交'`、`accepted: '已受理'` 映射；幂等键是 `clientRequestId`。 |

**一句话铁律**：只有拿到后端返回的回执（三段标识齐全）才叫「提交成功」。静态 H5 目前「提交即显示已受理」是假成功，需改成与接入层版/小程序一致的口径。

---

## 2. 回执字段语义

公开提交 `POST /api/v1/public/cases` 与接入层提交 `POST /api/v1/integrations/intake/cases` 成功后的回执字段相同（接入层回执由桥接层原样透传）。

| 字段 | 含义 | 格式 / 校验 | 是否可缺省 |
| --- | --- | --- | --- |
| `caseNumber` | 工单编号，全局唯一 | `CD-` + 32 位大写十六进制（`/^CD-[0-9A-F]{32}$/`） | 否 |
| `publicLookupCode` | 公开查询码，用于匿名查进度 | 24 位 `[A-Za-z0-9_-]`（`/^[A-Za-z0-9_-]{24}$/`） | 否 |
| `privateLookupToken` | 本人私密凭证，标识提交人本人 | 43 位 `[A-Za-z0-9_-]`（`/^[A-Za-z0-9_-]{43}$/`） | 否 |
| `wechatCode` | 小程序查询码（图片） | 对象 `{ envVersion, mediaType, base64 }`；仅启用微信小程序码配置时才出现 | **可能缺省**，缺省时前端不得报错 |

> 私密凭证 `privateLookupToken` 只应停留在内存与当前页面用于展示，**禁止写入任何持久化存储**（guide-bridge 与小程序本机回执夹都只存工单编号、公开查询码、提交时间三样）。

---

## 3. 状态词表

后端内部状态原值（`GET /api/v1/public/cases/{publicLookupCode}` 返回的 `status`，除 `awaiting_review` 外均为原值）：

| 内部状态 | 含义 | 对外 `status` 实际取值 |
| --- | --- | --- |
| `submitted` | 已提交 · 等待值班台受理 | `submitted` |
| `accepted` | 已受理（值班台已 accept） | `accepted` |
| `assigned` | 已分派 | `assigned` |
| `processing` | 处理中 | `processing` |
| `awaiting_review` | 待复核 | **对外显示为 `processing`**（`case-details.js` 的 `externalStatus` 只把 `awaiting_review` 映射成 `processing`，不美化其它状态） |
| `awaiting_evaluation` | 待评价 | `awaiting_evaluation` |
| `closed` | 已办结 | `closed` |
| `rejected` | 已退回 | `rejected` |
| `awaiting_supplement` | 待补充材料 | `awaiting_supplement` |
| `reopen_pending` | 待重办 | `reopen_pending` |

> **铁律：「已受理」只在 `status = accepted` 时出现；`submitted` 只能显示「已提交」。** 新提交的工单公开状态一定是 `submitted`，在值班台执行 accept 之前，公开状态、里程碑里都不允许出现 `accepted`。（后端已有回归测试 `test/public-receipt-truth.test.js` 锁死这条。）

---

## 4. 幂等键与重复提交

- 公开小程序提交的幂等键是 **`clientRequestId`**；接入层提交的幂等键是 **`externalCaseId`**。两者都落到工单表 `(source, external_case_id)` 唯一约束上，语义相同。
- **同键同内容重复提交** → 返回 `200` 和**同一份回执**，不会产生第二个工单、不会重复计一条、不重复扣额度。
- **同键但内容不一致**（改了描述、照片增删/换图等）→ 返回 **`409`**，body 为 `{ "error": "submission_conflict" }`，原工单与附件保持不变。

其它常见错误码（供前端判断分支，勿臆测）：

| 状态码 | `error` 值 | 触发条件 |
| --- | --- | --- |
| `400` | `invalid_field` / `invalid_timestamp` / `unknown_field` / `invalid_multipart` | 缺字段、时间格式非法、未知字段、multipart 解析失败 |
| `409` | `submission_conflict` | 同幂等键内容不一致 |
| `413` | `too_many_photos` / `photo_too_large` | 照片超过 3 张 / 单张超过 5 MiB |
| `415` | `invalid_photo_type` / `expected_multipart` | 照片类型不是 jpeg/png/webp（或签名不匹配）/ 不是 multipart |
| `429` | `too_many_requests` | 公开提交触发限流（带 `Retry-After`） |

---

## 5. 失败语义

- **网络中断 / 结果未知** → 前端**不得提示成功**；应保留用户已填写的原内容，让用户按原内容重试（避免重复新建）。
- **后端不可用**：
  - 通过桥接层（guide-bridge）访问时，上游不可达/超时 → 桥接层返回 **`502`**（body `{"error":"unavailable"}`）。
  - 后端自身数据库繁忙 / 上传并发打满 → 后端返回 **`503`**（`database_busy` / `intake_busy`，带 `Retry-After`）。
- **前端不得本地兜底成「已提交」**，不得在没有后端回执时伪造「工单编号」「已受理」印章或任何进度节点。

---

## 6. 前端文案对照表

每个状态该显示的字，一一对应：

| 状态 | 显示文案 |
| --- | --- |
| `submitted` | 已提交 |
| `accepted` | 已受理 |
| `assigned` | 已分派 |
| `processing` | 处理中 |
| `awaiting_review` | 待复核（对外 `status` 已被后端映射为 `processing`，若前端拿到原值按「处理中」展示即可） |
| `awaiting_evaluation` | 待评价 |
| `closed` | 已办结 |
| `rejected` | 已退回 |
| `awaiting_supplement` | 待补充材料 |
| `reopen_pending` | 待重办 |

> 与现状差异提醒：当前 `miniprogram/pages/merchant/merchant.js` 和 `guide-bridge/client.js` 的本地映射里，`rejected` 显示「不予受理」、`reopen_pending` 显示「补办待审核」。若统一成上表口径，请前端一并核对改动范围（后端 `status` 原值不受影响）。

### 禁止项

- **禁止**在没有后端回执时显示「已提交」「已受理」或伪造工单编号（静态 H5 当前正是这个问题）。
- **禁止**把 `submitted` 显示成「已受理」；「已受理」只允许出现在 `accepted`。
- **禁止**在结果未知（网络中断/超时/502/503）时本地兜底成「已提交」。
- **禁止**把 `privateLookupToken` 写入任何持久化存储。
- **禁止**臆造里程碑 / 进度节点；只展示后端返回的 `milestones`。
- **禁止**在反馈流里混入停车等其它域的状态与字段（例如 `current_free` 之类的停车内容不在本文范围内，也不应出现在反馈流页面）。

# vas-api SSO 登录 · 后端需求单（按本地实测契约）

> 面向：vas-api（生产 https://vas-api.nioint.com，本地 API http://localhost:8003 / 前端 http://localhost:9528）
> 来自：zzwork 桌面客户端
> 日期：2026-12-04
> 范围：**仅身份登录（OAuth2 授权 + 令牌 + 用户信息）**，本期**不含**模型推理对接。
> 说明：本文已按本地环境（`:8003` 后端 + `:9528` 前端）实测结果校准，所有接口均在 **`/api/`** 前缀下。

---

## 1. 背景与目标

zzwork 是 Electron 桌面应用。需要新增「厂商 SSO 登录」能力，当前只接入 NIO。
交互方式与 VS Code 一致：客户端打开系统默认浏览器完成认证，认证后浏览器跳回客户端（本地回环回调），客户端用授权码换 token 并本地保存。

**本期目标**：应用内「使用 NIO 登录」，登录后展示账号身份、支持退出与 token 自动刷新。
**本期不做**：用该 token 调用模型推理。

客户端形态：**公共客户端（public client）**，无 client_secret，使用 **PKCE(S256)**。

---

## 2. 总体流程（本地实测）

```
桌面客户端                     系统浏览器 / VAS SPA                        vas-api 后端(:8003)
  |  1. 生成 state + PKCE verifier/challenge
  |  2. 起本地回环 http://127.0.0.1:<port>/callback
  |  3. open browser  ──►  GET /api/oauth/authorize?...
  |                          | 校验 client_id/redirect_uri/参数
  |                          | ├ 未知 client → 401 invalid_client（JSON，不回跳）
  |                          | ├ 参数/challenge 非法 → 302 回环 ?error=...&state=...
  |                          | └ 成功 → 302 到 SPA 中转页  /#/oauth/authorize?<params>
  |                      4. SPA 中转页：
  |                          ├ 未登录 → 跳 /login，登录后回中转页
  |                          └ 已登录 → POST /api/oauth/authorize/confirm（带 SPA 会话）
  |                                       ← {code:0,data:{redirect_url}}
  |                      5. window.location.replace(redirect_url)
  |  6. 回环 ?code=...&state=...  ◄──┘
  |  7. 校验 state → POST /api/oauth/token (code+verifier) → access_token/refresh_token
  |  8. 保存 token（本机 safeStorage），关闭回环
  |  9.（可选）GET /api/oauth/userinfo → 展示账号
```

> **关键**：最终跳回回环的 `302` 由 **SPA 中转页**（前端）通过 `window.location.replace(redirect_url)` 完成，不是 `authorize` 直接回环。
> **现状**：中转页已登录时**自动确认**（`onMounted` 直接调 confirm，无点击）。这保留了后端先前提出的「静默 CSRF」面——见 §6。

---

## 3. 客户端登记信息（本地已确认）

| 项 | 值 |
|----|----|
| client_id | `zzwork-desktop`（本地已登记，实测可用；生产需登记） |
| 客户端类型 | Public（无 client_secret） |
| 授权方式 | `authorization_code` + PKCE(`S256`)，支持 `refresh_token` |
| scope | `openid profile`（实测可用） |
| 回调地址 | `http://127.0.0.1:{port}/callback`（动态端口，实测放行） |

---

## 4. 端点契约（均在 `/api/` 下，已实测）

### 4.1 `GET /api/oauth/authorize` —— 授权入口

**请求参数（query）**：`response_type=code`、`client_id`、`redirect_uri`、`code_challenge`、`code_challenge_method=S256`、`scope`（可选 `state`）。

**实测行为**

| 情况 | 结果 |
|------|------|
| 未知 `client_id` | `401` JSON `{"error":"invalid_client","error_description":"未知的 client_id"}`，**不回跳** |
| `code_challenge` 格式非法（如 `abc`） | `302` 到 `redirect_uri?error=invalid_request&error_description=code_challenge 非法&state=...` |
| 合法 | `302` 到 **SPA 中转页**：`{spaBase}/#/oauth/authorize?<原参数>`（本地为 `http://localhost:9528/#/oauth/authorize?...`），**不直接回环、不下发 code** |

> 即：`authorize` 只做校验 + 跳转中转页；真正的授权码在 4.2 的中转页确认后才产生。

### 4.2 `POST /api/oauth/authorize/confirm` —— 中转页确认（浏览器端，非桌面客户端直接调）

**调用方**：VAS SPA 中转页（携带用户已登录的 SPA 会话）。
**请求体（JSON）**：与 4.1 相同的参数集合 `{response_type, client_id, redirect_uri, scope, state, code_challenge, code_challenge_method}`。
**响应**：沿用 SPA 信封 `{code, msg, error_detail, data}`，成功 `data.redirect_url` 即回环地址（含 `code&state`）。
**未登录**：`401 {"code":401,"msg":"Unauthorized",...}`（中转页会先跳 `/login`）。

> 桌面客户端**不直接调用**此接口；它是浏览器里 SPA 用登录态完成「换 code」的一步。

### 4.3 `POST /api/oauth/token` —— 换 token / 刷新

**请求**：实测 **同时接受 JSON 与 `application/x-www-form-urlencoded`**（响应头 `cache-control: no-store`）。

`grant_type=authorization_code` 字段：`client_id`、`code`、`redirect_uri`、`code_verifier`。
`grant_type=refresh_token` 字段：`client_id`、`refresh_token`。

**实测错误（校验顺序）**

| 输入 | 返回 |
|------|------|
| 缺 client_id | `400 invalid_request` 「缺少 client_id」 |
| grant_type 缺失/不支持 | `400 unsupported_grant_type` |
| 缺 code | `400 invalid_request` 「缺少 code」 |
| code_verifier 格式非法 | `400 invalid_request` 「code_verifier 非法」 |

**成功响应**（预期结构，待一次真实换码确认字段名）
```json
{ "access_token": "...", "token_type": "Bearer", "expires_in": 3600, "refresh_token": "...", "scope": "openid profile" }
```
错误遵循 OAuth2：`{ "error": "...", "error_description": "..." }`，HTTP `400/401`。

### 4.4 `GET /api/oauth/userinfo` —— 用户身份

**请求**：`Authorization: Bearer <access_token>`
**实测**：无效 token → `401 {"error":"invalid_token","error_description":"记录不存在或已使用"}`，带 `WWW-Authenticate: Bearer`。
**成功响应**（字段以实际为准）：`{ sub, name, email, employee_no?, department?, avatar_url? }`。

### 4.5（可选）撤销 / 登出

若无 revoke/登出端点，客户端「退出登录」仅本地清除 token。若已有统一登出，请给地址与调用方式。

---

## 5. 回环 redirect_uri 规则

- 客户端固定 `scheme=http`、`host=127.0.0.1`、`path=/callback`，**仅端口随机**（实测 `:53100` 等动态端口被接受并原样回跳）。
- 后端对未知 `client_id` **不得**按传入 `redirect_uri` 回跳（当前实测为 401 直接拒绝，符合预期，避免开放重定向）。
- 生产环境仍需确认：`https://vas-api.nioint.com` 侧允许 `http://127.0.0.1:*` 回环。

---

## 6. 安全与通用约定

- **PKCE**：强制 `S256`；token 端校验 `code_verifier`（实测）。
- **state**：authorize 校验失败时也原样带回环（实测）；客户端会校验 state 防 CSRF。
- **授权码**：一次性、短时效、绑定 `client_id + redirect_uri + code_challenge`。
- **token 不入 URL**：仅 code 走 URL；token 经 POST body/响应。
- **公共客户端无 secret**。
- **CORS**：token/userinfo 由桌面主进程原生 HTTP 调用，**无需 CORS**。
- **时效建议**：access_token 1h；refresh_token 30d（可轮换）；code ≤ 60s。
- **刷新并发（客户端配合）**：refresh 轮换语义下并发刷新会产生一次 `invalid_grant`；**客户端保证 single-flight 串行刷新**。
- **静默 CSRF（待后端决定）**：当前中转页「已登录即自动确认」，第三方站点可静默触发已登录浏览器换取落向本机回环的授权码（PKCE + state 下攻击者仍无法兑换，但存在静默授权语义）。可选加固：
  - 中转页加一次「**继续登录/授权**」显式点击；或
  - `authorize` 签发一次性**服务端 ticket** 再由客户端换取。
  请后端确认是否要做；不做则客户端按「无点击自动确认」对接。

---

## 7. 联调现状与仍需提供

**已确认**：`client_id=zzwork-desktop` 可用；`scope=openid profile` 可用；动态回环端口放行；token 端点接受 JSON/表单并校验 PKCE；userinfo 存在。

**仍需提供**：
1. 生产 `https://vas-api.nioint.com` 下 `/api/oauth/*` 是否同样可用（本地为 `:8003`）。
2. `access_token`/`refresh_token` **有效期** 与 refresh 是否轮换。
3. `userinfo` **实际字段名**。
4. **测试账号**（SPA 网页登录用）与是否需内网/VPN——用于跑通一次完整「登录→回环换码→token→userinfo」。
5. 是否有 revoke/登出端点。
6. §6 静默 CSRF 加固是否要做。

---

## 8. 验收标准（按真实流程）

1. 浏览器打开 `GET {api}/api/oauth/authorize`（合法 `client_id=zzwork-desktop`、回环 `redirect_uri`、合法 `code_challenge`）→ `302` 到 **SPA 中转页** `/ #/oauth/authorize?<params>`。
2. 中转页：未登录 → 跳 `/login`，登录后回到中转页；已登录 → `POST /api/oauth/authorize/confirm` 返回 `data.redirect_url`，前端 `replace` 后浏览器落到 `127.0.0.1:{port}/callback?code=...&state=...`，`state` 原样。
3. 用该 code + 正确 `code_verifier` `POST /api/oauth/token` → `access_token/expires_in/refresh_token`。
4. 篡改 `code_verifier` 或复用 code → `invalid_request`/`invalid_grant`。
5. 未知 client_id → `401 invalid_client`，不回跳；非法 redirect_uri（host 非 127.0.0.1）→ 拒绝，不回跳。
6. 过期后 `refresh_token` 刷新 → 新 `access_token`；并发两次刷新仅一次成功（验证轮换语义，客户端串行）。
7. `GET /api/oauth/userinfo` 带有效 token → 200 含用户标识；无效 token → 401 `invalid_token`。
8. `cache-control: no-store` 出现在 authorize/token 响应。

---

## 9. 附：实测报文

**authorize 成功（302 到中转页）**
```
GET /api/oauth/authorize?response_type=code&client_id=zzwork-desktop
  &redirect_uri=http%3A%2F%2F127.0.0.1%3A53100%2Fcallback
  &code_challenge=<43位base64url>&code_challenge_method=S256&state=xyz&scope=openid%20profile

302 Location: http://localhost:9528/#/oauth/authorize?response_type=code&client_id=zzwork-desktop&redirect_uri=http%3A%2F%2F127.0.0.1%3A53100%2Fcallback&scope=openid%20profile&code_challenge=...&code_challenge_method=S256&state=xyz
```

**未知 client（401，不回跳）**
```
{"error":"invalid_client","error_description":"未知的 client_id"}
```

**challenge 非法（302 回环报错）**
```
302 Location: http://127.0.0.1:53100/callback?error=invalid_request&error_description=code_challenge%20%E9%9D%9E%E6%B3%95&state=xyz
```

**换 token（错误示例）**
```
POST /api/oauth/token  (form 或 JSON 均可)
{"error":"invalid_request","error_description":"code_verifier 非法"}
```

**userinfo（无效 token）**
```
401 {"error":"invalid_token","error_description":"记录不存在或已使用"}
```

---

## 10. 非目标（本期不做）

- 用登录 token 调用模型 `chat/completions`（推理对接）。
- 单点登出强一致（无 revoke 则客户端本地清除）。
- 自定义 `zzwork://` 协议回调（本期统一本地回环）。

---

## 11. 对齐记录

| # | 事项 | 结论 |
|---|------|------|
| 1 | 最终 302 由前端中转页完成 | 实测确认：authorize→SPA `/#/oauth/authorize`→confirm→`replace(redirect_url)`→回环 |
| 2 | 无 consent、静默 CSRF | 当前**自动确认无点击**；加固方案（继续登录点击 / 服务端 ticket）待后端定 |
| 3 | 回环固定 http/127.0.0.1//callback | 客户端一致；仅端口随机，实测放行 |
| 4 | 刷新轮换需客户端串行 | 客户端 single-flight；验收含并发用例 |
| 5 | 接口前缀 `/api/` | 全文已按 `/api/oauth/*` 校准 |

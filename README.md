# sub-worker

一个部署在 **Cloudflare Workers + KV** 上的轻量化、低消耗**固定订阅聚合入口**：多台机器将各自节点上报到 Worker，客户端通过一个固定不变的 URL 获取单机或合并订阅，并提供零外部依赖的现代化 WebUI 进行可视化管理。

> 解决临时隧道（如 `*.trycloudflare.com`）重启后域名变化、多机节点分散、以及不同代理客户端格式不兼容的问题。

**v2.3.2：** 按客户端 `User-Agent` 精确门控 Otter 协议节点下发——仅当 UA 为 **OTTO X**（如 `OTTO/0.1.1 (clash-meta)`、`OTTO X`、`OTTO-X`）时在订阅中完整下发 Otter 节点，其他代理客户端在 `clash` / `singbox` / `base64` / `links` 所有格式下默认自动过滤 Otter 节点（仍支持 `?otter=1` / `?otter=0` 显式调试覆盖）；同时完成多轮协议边界修复与 Worker 热路径性能优化。升级说明见 [UPGRADE-v2.3.2.md](./UPGRADE-v2.3.2.md)。

**v2.3.1：** Otter 节点在单机订阅、聚合订阅与 WebUI 中统一使用机器名生成标签，并同步更新分享链接片段。v2.3.0 同时修复 Manager 的 pcs 证书指纹与 Otter-only 订阅，兼容下划线机器名，补全 IPv6/XUDP，增加零 KV 能力查询和显式清空自动报告。升级说明见 [UPGRADE-v2.3.1.md](./UPGRADE-v2.3.1.md)。

---

## 核心特性

- **固定订阅入口**：无论后端节点如何变更或 Worker 重新部署，客户端订阅地址保持不变；支持 `workers.dev` 与自定义域名（自动从请求 `Origin` 推断，无需配置 `PUBLIC_BASE_URL`）。
- **低消耗 Cloudflare Workers 架构**：
  - **一次分页索引扫描**：避免按不同前缀重复扫描；数据超过一页时继续分页，超过安全上限或缺少 cursor 返回 503，避免发布不完整聚合结果；
  - **按索引精准读取 + 限流并发**：仅读取实际存在的 key，跳过缺失记录与已手动覆盖机器的 `report:`，并以并发上限 8 拉取；
  - **内容去重与空写跳过**：上报按 SHA-256 去重、机器顺序未变化跳过写入、静态上报密钥免查 KV；
  - **减少重复计算**：读路径与列表计数跳过逐节点 SHA-256，解析缓存不可变，使用 O(1) LRU 淘汰，同时限制 2048 条和 512 Ki 个 key 字符，使用分块 Base64 编解码与最多 8 路并发节点 ID 计算；无需新增运行时依赖。
- **现代化高速 WebUI（v2.2.0）**：
  - 主从双栏工作台，支持浅色 / 深色 / 跟随系统三态主题与移动端自适应；
  - 节点内存缓存秒切、本地增量状态更新（保存/新增/删除/重置不再全量重拉机器列表）、事件委托与就地 DOM 排序，彻底告别卡顿；
  - 实时搜索机器与节点、协议彩色徽章、批量追加/覆盖导入、自定义密钥/确认弹窗、`If-Match` 冲突提示与 `Ctrl+S` 快捷保存。
- **权限分离**：独立 `ADMIN_TOKEN`（管理）、`READ_TOKEN`（只读订阅）与每机独立上报密钥（KV 仅存 SHA-256）；兼容旧共享 `TOKEN`，并支持通过 `ALLOW_LEGACY_TOKEN=0` 一键收口。
- **多协议与多客户端适配**：
  - 自动按 `User-Agent` 或 `?format=` 输出 **Base64**、**Clash / Mihomo YAML**、**sing-box JSON** 与 **原始链接（`links`）**；
  - 支持 `vless`（含 Reality / WS / gRPC）、`anytls`、`hysteria2`、`tuic`、`trojan`、`ss`、`socks5`、`vmess`、Surge 风格 `snell` 行以及 `otter://`（仅 OTTO X 支持，按 UA 或显式参数决定是否输出）；
  - 跨机器同名节点自动追加机器前缀防撞名，目标格式不支持的节点单独跳过并在 `X-Unsupported-Nodes` 响应头标注数量，绝不静默降级或拖垮整份订阅。
- **可选 API v2**：通过 `ENABLE_V2=1` 开启，支持 inline / machine / remote 来源、`filter / rename / sort / dedupe` 流水线与 7 天 TTL 产物，详见 [UPGRADE-v2.1.0.md](./UPGRADE-v2.1.0.md)。
- **单文件免构建部署**：根目录提供自包含的 [worker.single.js](./worker.single.js)，可直接粘贴至 Cloudflare Dashboard 部署。

---

## 架构概览

```text
多台节点机器 (singbox-manager / scripts/report.py)
        │  POST /api/v1/report/:machine  (Base64，SHA-256 去重)
        ▼
Cloudflare Worker + KV (SUBS)
  ├─ GET /ui                     → 嵌入式 WebUI（ADMIN_TOKEN 登录）
  ├─ GET /sub/:token             → 全部机器合并订阅（READ_TOKEN）
  ├─ GET /sub/:machine/:token    → 单机订阅（READ_TOKEN）
  └─ /api/v2/*                   → 可选来源 / 流水线 / 产物接口
        ▼
客户端（Clash / Mihomo / OTTO X / sing-box / v2rayN / Shadowrocket）
```

---

## 快速部署

### 方式一：Wrangler CLI（推荐）

```bash
git clone https://github.com/famintt/sub-worker.git
cd sub-worker
pnpm install
```

1. **创建并绑定 KV Namespace**：

```bash
pnpm exec wrangler kv namespace create SUBS
```

将返回的 `id` 填入 `wrangler.toml`：

```toml
[[kv_namespaces]]
binding = "SUBS"
id = "你的 KV namespace id"
```

2. **配置密钥（推荐权限分离，建议均使用随机 UUID v4）**：

```bash
pnpm exec wrangler secret put ADMIN_TOKEN  # 管理 WebUI / 管理 API
pnpm exec wrangler secret put READ_TOKEN   # 客户端订阅 URL
```

3. **部署**：

```bash
pnpm exec wrangler deploy
```

4. **绑定自定义域名（可选）**：
   在 Cloudflare Dashboard 进入 `Workers & Pages → 你的 Worker → Settings → Domains & Routes → Add Custom Domain` 填入域名（例如 `sub.example.com`）即可，无需修改代码或环境变量。

### 方式二：Cloudflare Dashboard 单文件部署

1. 在 Cloudflare Dashboard 创建新 Worker；
2. 复制仓库根目录的 [worker.single.js](./worker.single.js) 全文粘贴到编辑器；
3. 在 `Settings → Bindings` 绑定一个 KV Namespace，变量名填 `SUBS`；
4. 在 `Settings → Variables and Secrets` 添加 Secret：`ADMIN_TOKEN` 与 `READ_TOKEN`；
5. 点击 Deploy，按需绑定自定义域名。

---

## 凭据与环境变量

### 配置项总览

| 名称 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `SUBS` | KV binding | 是 | 存储机器上报快照、手工覆盖、排序与密钥哈希 |
| `ADMIN_TOKEN` | Secret | 是 | 管理密钥（WebUI、`/api/v1/*` 管理接口及 `/api/v2/*`） |
| `READ_TOKEN` | Secret | 是 | 订阅读取密钥（仅用于 `/sub/*`，无管理与写入权限） |
| `REPORT_TOKEN` | Secret | 否 | 全局上报密钥（迁移期使用，推荐优先使用每机独立密钥） |
| `TOKEN` | Secret | 否 | 旧版共享密钥（仅兼容 v1，迁移完成后建议删除） |
| `ALLOW_LEGACY_TOKEN` | Var | 否 | 默认 `1`；设为 `"0"` 后彻底禁用旧 `TOKEN` |
| `ENABLE_V2` | Var | 否 | 设为 `"1"` 启用 `/api/v2/*`，默认关闭 |
| `SOURCE_ALLOWED_HOSTS` | Var | 否 | v2 远程来源精确 HTTPS 域名白名单（逗号分隔），缺省禁用 |
| `SUB_STORE_DATA` | KV binding | 否 | v2 独立 KV 绑定；缺省复用 `SUBS` 的 `sw2:*` 前缀 |

### 凭据作用域与迁移建议

| 凭据 | 权限范围 | 是否出现在订阅 URL |
|---|---|---|
| `ADMIN_TOKEN` | WebUI、全部 v1 管理接口、v2 接口、上报 | 否 |
| `READ_TOKEN` | 只读订阅 `/sub/*` | 是 |
| 每机上报密钥 | 仅限向对应 `machine` 上报（明文仅创建时返回一次） | 否 |
| `REPORT_TOKEN` | 全部机器上报 | 否 |
| `TOKEN`（旧版） | 兼容期 v1 全权限 | 是 |

- **推荐格式**：使用 UUID v4、32 字节 base64url（`A-Za-z0-9_-`）或 hex；避免 `+`、`=`、`/`、`?`、`#`、`&`、`%` 等需 URL 编码的字符。请求头 `Authorization: Bearer <原始密钥>` 不做 URL 编码，订阅路径中的密钥如含特殊字符需 URL 编码。
- **平滑关闭旧 `TOKEN` 顺序**：先在 WebUI 为各机器生成独立上报密钥并更新上报端 → 将客户端订阅 URL 切换为 `READ_TOKEN` → 设置变量 `ALLOW_LEGACY_TOKEN = "0"`（通过 Dashboard Text 变量或 `wrangler.toml` `[vars]`）→ 最后 `wrangler secret delete TOKEN`，访问 `/health` 确认 `roles.legacy_token` 为 `false`。
- **单人极简模式**：若不想记忆多串密钥，可将 `ADMIN_TOKEN`、`READ_TOKEN`、`TOKEN` 设为同一个随机 UUID，但泄露后读写与上报权限会同时暴露。

---

## WebUI 使用说明

访问 `https://<你的域名>/ui`，使用 `ADMIN_TOKEN` 登录（凭据仅保存在当前浏览器 `sessionStorage`，不会出现在 URL 中；旧路径 `/ui/<ADMIN_TOKEN>` 仍兼容）。

主要能力：
- **机器管理**：新增机器（可同时粘贴初始节点或先建空机）、搜索筛选、调整合并订阅中的机器先后顺序、删除机器、一键刷新全量列表；
- **每机密钥**：在侧栏或顶栏打开密钥弹窗，生成/轮换/吊销该机器的独立上报密钥；
- **节点编辑**：实时筛选节点、按协议展示徽章、就地修改链接与显示名称、上移/下移/删除、批量追加或覆盖导入、`Ctrl+S` 保存；
- **订阅中心**：一键复制全部机器合并订阅及当前单机订阅（Base64 / Clash / sing-box / 原始链接）；
- **手动覆盖规则**：
  - 保存**非空**节点列表后进入「手动配置」状态，机器继续自动上报不会覆盖手动节点；
  - 保存**空**列表或点击「恢复自动上报」，即清除手动覆盖并自动回到最近一次上报快照。

---

## 订阅格式与客户端适配

### 订阅路径

| 路径 | 说明 |
|---|---|
| `GET /sub/:token` | 全部机器合并订阅（推荐） |
| `GET /sub/all/:token` | 全部机器合并订阅（兼容路径） |
| `GET /sub/:machine/:token` | 单机订阅 |

### 格式协商

默认根据客户端 `User-Agent` 自动识别，也可通过查询参数显式指定：

| 客户端 / 参数 | 输出格式 | Content-Type |
|---|---|---|
| 默认、v2rayN、Shadowrocket、`?format=base64` / `?b64` | Base64 URI 列表 | `text/plain; charset=utf-8` |
| Clash、Mihomo、Meta、OTTO X、`?format=clash` / `?clash` | Clash / Mihomo YAML（含 `PROXY` 与 `自动选择` 策略组） | `text/yaml; charset=utf-8` |
| sing-box、`?format=singbox` / `?singbox` | sing-box JSON (`outbounds`) | `application/json; charset=utf-8` |
| `?format=links` / `?format=raw` | 纯文本逐行链接（含 Surge Snell 行；Otter 同样受 UA / 参数控制） | `text/plain; charset=utf-8` |

### 协议与特殊能力说明

- **标准 URI**：`vless://`、`anytls://`、`hysteria2://` / `hy2://`、`tuic://`、`trojan://`、`ss://`（SIP002 与旧式整段 Base64）、`socks5://`、`vmess://`。`raw` 按 TCP 别名处理；Trojan / VLESS / VMess 支持 WS / gRPC。保留 ALPN、TLS 指纹及 insecure 语义，国际化服务器域名按 IDNA 规范化；不支持的安全/传输选项明确跳过而不是静默降级。
- **Snell（Surge 风格行）**：自动解析 `NAME = snell, HOST, PORT, psk=..., version=N`。
  - 明确的 Mihomo ≥ 1.19.34 核心 UA 自动允许 v6；旧版或不明核心默认最高 **v5**。确认客户端支持后可加 `?snell=6` 或 `?snell=all`；前端程序版本不会当作核心版本；
  - sing-box 仅在 UA 明确 ≥ `1.14.0` 时输出 v4/v5/v6（v5 按 `version: 4` 输出），v1/v2/v3 与旧客户端明确跳过；v6 PSK 须为 12–255 个 UTF-8 字节，不合规时不拖垮整份结构化订阅；
  - Base64 订阅默认剔除 Snell 行以免 v2ray 系客户端解析出错；也可用 `?snell=off` 全局关闭。
- **OTTER (`otter://`)**：
  - 仅 **OTTO X** 支持，Clash / Mihomo / Stash / sing-box / v2rayN / Shadowrocket / Surge 等客户端均不支持。实际 UA `OTTO/0.1.1 (clash-meta)` 以及 `OTTO X`、`OTTO-X`、`OTTO_X`、独立 `OTTO` 产品标识均可识别；`BottomClient`、`Risotto` 等子串不算 OTTO；
  - 默认仅向 OTTO X 输出：自动协商为 Clash YAML，以 `x-otter: |` 块标量内嵌邀请；显式指定 `base64` 或 `links` 时保留 `otter://` 行。其他 UA 的 Clash / Base64 / links 均隐藏 Otter；
  - `?otter=1|on|embed|true` 可手动导出，`?otter=0|off|false|none` 强制隐藏（优先于 UA，已有查询参数时使用 `&otter=...`）。显式导出不会让其他客户端获得 Otter 协议支持；sing-box 始终不输出 Otter，只有 Otter 时仍返回 `501`；
  - 只有 Otter、但被 UA / 参数策略隐藏时，Clash / Base64 / links 返回合法空订阅（`200`），不是转换错误。管理 API / WebUI 始终保留 Otter 节点，过滤不写回 KV；
  - 所有订阅格式返回 `Vary: User-Agent`；省略的节点计入 `X-Unsupported-Nodes`。v2 compose 使用相同 UA / 参数策略，支持 `base64`、`links`、`clash`、`singbox`；保存后的管理产物是固定快照，不随下载 UA 重新生成。
- **证书指纹**：识别 Manager 的 `pcs` 和 `pinSHA256`，只接受完整证书 SHA-256，Clash 输出 `fingerprint`；非法或冲突值明确拒绝转换，不丢失 pin，也不自动改为跳过验证。
- **不兼容节点处理**：当前转换器不输出 `xhttp` 等无法表示的传输，也不向基线 sing-box 1.14 输出证书指纹字段；仅跳过该节点并在响应头返回 `X-Unsupported-Nodes: <数量>`。整份订阅没有可表达节点且存在真实转换错误时返回 `501`；已内嵌的 Otter 邀请计入可表达内容，仅按策略隐藏 Otter 不触发 Clash 的 `501`。错误响应同样保留订阅元信息、`no-store` 与 `Vary`。
- **默认排序**：
  - 机器：`HK → KR → JP → SG → 其他亚洲 → US → DE → 其他欧洲 → 其他美洲 → 其他`（内置完整 ISO 3166-1 国家码与常见城市别名）；
  - 节点：`Reality → AnyTLS → Argo WS → CDN WS → HY2 → TUIC → SOCKS5 → Trojan → Snell → 其他`；
  - 跨机器同名节点自动加机器前缀防撞名，同一客户端下重名节点自动追加 ` (2)` 后缀保证配置合法。

---

## API 速查（v1）

管理接口均需请求头 `Authorization: Bearer <ADMIN_TOKEN>`；`machine` 名称格式为 `^[a-z0-9][a-z0-9_-]{0,63}$`，不把下划线改成连字符。公开的能力查询不需要管理密钥。

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| `GET` | `/health` | 公开 | 健康检查、版本号与凭据角色状态 |
| `POST` | `/api/v1/report/:machine` | 按机密钥 / `REPORT_TOKEN` / 管理员 | 上报 Base64 节点内容（相同内容 SHA-256 去重不写 KV） |
| `DELETE` | `/api/v1/report/:machine` | 按机密钥 / `REPORT_TOKEN` / 管理员 | 显式清空自动快照，保留手工覆盖、机器凭据及顺序；重复清空不写 KV |
| `GET` | `/api/v1/capabilities` | 公开 | 静态格式、限额、摘要与权限契约，不读取 KV，不返回密钥或机器数据 |
| `GET` | `/api/v1/settings` | 管理员 | 获取版本号、`read_token` 与 `legacy_token` 状态 |
| `GET` | `/api/v1/machines` | 管理员 | 获取全部机器列表、节点数与排序 |
| `POST` | `/api/v1/machines/:machine` | 管理员 | 注册新机器（不写入空 manual） |
| `DELETE` | `/api/v1/machines/:machine` | 管理员 | 删除机器及其节点与上报密钥 |
| `GET` / `PUT` | `/api/v1/machines/order` | 管理员 | 读取 / 保存合并订阅的机器顺序 |
| `POST` | `/api/v1/machines/:machine/reset` | 管理员 | 清除手动覆盖，恢复自动上报 |
| `POST` / `GET` / `DELETE` | `/api/v1/machines/:machine/token` | 管理员 | 生成/轮换、查询、吊销每机上报密钥 |
| `GET` / `PUT` | `/api/v1/nodes/:machine` | 管理员 | 读取 / 保存节点配置（支持 `If-Match: <updated_at>` 冲突检测） |

> API v2（`/api/v2/*`）的完整接口与安全模型请参见 [UPGRADE-v2.1.0.md](./UPGRADE-v2.1.0.md)。

### 节点上报示例

```bash
BODY=$(printf 'vless://example\nanytls://example2' | base64 -w0)

curl -X POST \
  -H "Authorization: Bearer $MACHINE_REPORT_TOKEN" \
  -H "Content-Type: text/plain" \
  --data-binary "$BODY" \
  https://<你的域名>/api/v1/report/hk-01
```

### 多机批量上报脚本

仓库内置 [scripts/report.py](./scripts/report.py)，可从本地映射文件或命令行参数拉取订阅并上报（强制 HTTPS，经由 `curl` 发送且不在命令行暴露凭据）：

```bash
python3 scripts/report.py \
  --base https://<你的域名> \
  --token "$REPORT_TOKEN" \
  --file machines.json
```

`machines.json` 示例：

```json
{
  "hk-01": "https://sub-a.example.com/sub.txt",
  "jp-01": "https://sub-b.example.com/sub.txt"
}
```

---

## 本地开发与验证

```bash
pnpm install
pnpm test                 # 全部 Node 内置测试（含 KV 预算、缓存隔离与转换回归）
pnpm run build:single     # 使用 esbuild 打包 worker.single.js 与 dist/build-manifest.json
pnpm run verify:runtime   # 在本机 Miniflare / workerd 中做端到端运行时验证
pnpm run check            # Wrangler dry-run 检查
pnpm dev --local --var ADMIN_TOKEN:admin-token --var READ_TOKEN:read-token
```

## 目录结构

```text
src/
  index.js              Worker 入口、嵌入式 WebUI、v1 API、KV 索引与格式转换
  v2.js                 可选 API v2（来源 / 流水线 / 产物管理）
  pipeline.js           纯函数节点流水线引擎（filter / rename / sort / dedupe）
  source-fetch.js       受限远程来源抓取（域名白名单、超时与字节限额）
scripts/
  build-single.mjs      生成可粘贴至 Dashboard 的 worker.single.js
  verify-runtime.mjs    本地 workerd / Miniflare 集成验证脚本
  report.py             多机订阅自动上报脚本
test/                   v1 兼容、KV 预算、流水线、远程抓取、v2 与打包一致性测试
worker.single.js        自包含单文件部署产物
wrangler.toml           Wrangler 配置模板
UPGRADE-v2.1.0.md       API v2 升级、能力边界与回滚文档
```

## License

MIT

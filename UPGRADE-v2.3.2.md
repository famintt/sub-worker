# v2.3.2：按 OTTO X UA 精确门控 Otter 节点下发、多轮 Bug 修复与性能优化

## 核心变更

### 1. Otter 协议按 OTTO X User-Agent 精确门控

由于目前只有 [OTTO X](https://github.com/famintt/OTTO-X) 支持 `otter://` 私有协议，其他主流代理客户端（Clash / Mihomo / Clash Verge / Stash / sing-box / v2rayN / Shadowrocket / Surge 等）均不支持该协议，此前 `format=links` 会无条件输出 `otter://`，且旧版 `ua.includes("otto")` 存在误匹配风险。

v2.3.2 统一了全链路 Otter 下发策略：

- **精确 UA 识别**：仅匹配完整产品标识 `OTTO/<ver>...`（兼容 OTTO X v0.1.1 实际发送的 `OTTO/0.1.1 (clash-meta)`）、`OTTO X`、`OTTO-X`、`OTTO_X` 及独立 `OTTO` token（不区分大小写），避免 `BottomClient` / `Grotto` / `Risotto` / `ottobar` / `my-otto` 等子串误命中。
- **全格式一致门控**：覆盖单机 `/sub/:machine`、聚合 `/sub/all`、旧版别名路径与 `/api/v2/compose`：
  - **OTTO X UA**：默认下发完整节点列表（Clash YAML 内嵌 `x-otter: |`，`base64` 与 `links` 包含 `otter://` 链接）。
  - **其他客户端 UA**：在 `clash` / `singbox` / `base64` / `links` 及自动协商格式下默认不输出 `otter://` 节点；纯 Otter 机器在非 OTTO 客户端请求 `clash` / `base64` / `links` 时返回 200 干净空订阅（避免报错），`singbox` 保持 501 明确拒绝且永不生成 Otter 出站。
  - **显式调试参数**：支持 `?otter=1` / `on` / `embed` / `true` 手动导出，或 `?otter=0` / `off` / `false` / `none` 强制隐藏。
  - **管理面不变**：WebUI 与 `/api/v1/nodes/:machine` 仍完整展示并管理 Otter 节点。
- 响应头统一补充 `Vary: User-Agent`，并更新 `/api/v1/capabilities` 与 WebUI 订阅提示。

### 2. 多轮审查修复的 Bug 与安全边界

- **防异常崩溃**：修复聚合订阅遇到损坏旧版 `vmess://` 链接或异常 UTF-16 代理对时可能抛错导致 500 的问题；非法 URL 路径编码（如 `/sub/%`）统一返回 400。
- **协议与转换健壮性**：
  - 修复 VMess 大小写、base64url、fragment、非法端口/`aid`/非字符串字段、IPv6 与聚合重命名（更新 JSON `ps` 而非拼接无效 `#` 片段）。
  - 修复 Trojan WS/gRPC 传输与含冒号密码（`trojan`/`anytls`/`hy2`）以及传统整段 Base64 Shadowsocks UTF-8/保留字符密码解析。
  - 保留 TUIC `congestion_control`/`udp_relay_mode`、TLS `alpn` 与 uTLS `fingerprint`，支持 VLESS/VMess `raw` 作为 TCP 别名。
  - 防止 Clash 节点名与内置/代理组名冲突；禁止控制字符及 Unicode 行分隔符（`\u0085`/`\u2028`/`\u2029`）注入 `x-otter` 或 YAML；不再将不支持的传输层、残缺 Reality 配置或旧版 Snell v1~v3 静默降级。
  - 完善全协议 IDN 域名规范化与首次自动上报保留旧版 `sub:` 手工覆盖的兼容性。
  - 修复远程拉取流取消、Reader 释放与超时响应清理。

### 3. 性能优化（Cloudflare Workers 低消耗）

- 不可变冻结（`Object.freeze`）+ O(1) LRU 淘汰的解析缓存（上限 2048 条 / 512 Ki 字符），重命名直接复用已解析结果。
- 消除重复节点命名、多余哈希/KV 读取，500 重名节点 O(1) 唯一后缀分配，单遍过滤 raw/base64 链接，优化 pipeline 过滤/排序与流式增量解码。

## 升级方式

无破坏性存储变更，无需迁移 KV 数据：

1. Wrangler 部署：`wrangler deploy`
2. Dashboard 单文件部署：直接粘贴本版本发布产物中的 `worker.single.js`

## 验证记录

- 自动化测试：**240 项单元测试与契约/回归测试全部通过**（含源码与 `worker.single.js` 双入口校验）。
- 运行时验证：`pnpm verify:runtime`（workerd / Miniflare）通过全量 Otter UA/覆盖矩阵与 v2 管道检查。
- 真机内核校验：使用 Mihomo Meta v1.19.34（`mihomo -t`）验证 OTTO X（含 `x-otter`）与非 OTTO（不含 Otter 及纯 Otter 空订阅）Clash YAML 语法全通。
- 压力基准：500 节点 / 25 机器 `/sub/all` 平均耗时 **1.45 ~ 3.00 ms/req**，单次请求仅 **1 次 KV list + 26 次 KV get**。

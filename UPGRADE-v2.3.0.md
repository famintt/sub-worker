# v2.3.0：Manager 兼容修复与低消耗升级

## 范围

本版本升级 sub-worker，保持 v1 POST 的请求体、hash、manual 和重复回执字段兼容，继续使用现有 SUBS、可选 SUB_STORE_DATA 与订阅 URL。不需要迁移整个 KV，也不引入新的运行时 npm 依赖。现有 v2 开关和旧 TOKEN 策略由部署配置继续控制。

三个 Manager 的 worker 模式使用 /api/v1/report；substore 模式不是本服务的兼容 API。

## 兼容性修复

- Singbox/Mihomo 自签 WS 的 pcs 与 HY2 的 pinSHA256 统一识别为“证书 SHA-256”。支持完整的 64 位 hex，以及冒号分隔的同值表达；冲突、空值、截断和非法值拒绝结构化转换。raw/Base64 保留原始链接。
- Clash/Mihomo 保留 fingerprint；当前 sing-box 转换以 1.14 客户端为兼容基线，明确跳过证书 hash 节点，绝不冒充 SPKI 公钥 hash，也不改为 insecure。新版核心可能支持更多字段，需要独立版本协商后扩展。
- 仅有 Otter 的订阅，在 OTTO UA 或 format=clash&otter=1 时返回带 x-otter 的有效 YAML；普通 Mihomo 不因此获得 Otter 原生协议支持。
- Worker、WebUI 和 v2 machine source 接受下划线机器名。hk_01 与 hk-01 保持两个独立 key；仍不接受点、空格或大写 API 名称。这是对现有 Mihomo 的增量兼容，不静默重写远端身份。
- IPv6 在结构化 server 字段移除 URI 方括号，原始分享链接保持不变。
- 历史 VLESS packetEncoding=xudp / packetaddr 映射到目标字段，packet 别名规范化为 packetaddr；未知值明确拒绝转换。
- 明确的 Mihomo/1.19.34 及以上核心 UA 自动放开 Snell6。旧版和无法确定核心的客户端保持保守上限，snell=5/off/all 等显式参数继续优先。

仅 XHTTP 的 Clash/sing-box 输出仍返回 501；raw/Base64 保留 mode/extra。包含部分无法转换节点时，保留其他节点并用 X-Unsupported-Nodes 表明跳过数量。

## 能力查询

GET /api/v1/capabilities 公开返回静态契约，不访问 KV，也不返回部署密钥、机器清单或节点。Manager 可在配置或诊断时查询，无需每次同步前额外请求。

返回信息包括：

- Worker 版本、report_contract=v1、机器名正则；
- 请求体 512 KiB、输入最多 500 条、单链接最多 8192 字符；
- hash 是“去掉空白的 Base64 请求体”的 SHA-256；重复 POST 回执省略 nodes；
- manual=true 表示自动快照已保存、当前手工覆盖仍生效；
- READ_TOKEN 是全局机器读取范围，专属上报 token 只限制写入范围。

512 KiB 是 Base64 请求体限制，不能理解为保证接受同大小明文。原始文件末尾换行也会影响请求体 hash，应继续校验实际 payload 的回执。

## 显式清空自动报告

DELETE /api/v1/report/:machine 接受与 POST 同范围的 Bearer 凭据；机器 A token 无法清机器 B，只读 token 无法清报告。

该操作发布一个空自动快照作为 tombstone，防止旧 sub:<machine> 数据重新回退生效；保留 tokenhash、machine_order、manual 与旧数据。旧格式的非空手工覆盖会先保存到独立 manual 记录，避免被清空动作遮蔽。重复清空不更新快照、不写 KV，后续正常 POST 可以重新发布自动节点。

典型回执：

~~~json
{
  "ok": true,
  "saved": true,
  "cleared": true,
  "changed": true,
  "machine": "hk_01",
  "hash": "<空字符串的SHA-256>",
  "manual": false,
  "effective": "report",
  "updated_at": "<ISO时间>"
}
~~~

若 manual=true / effective=manual，则客户端仍读取手工节点。需要取消覆盖时由管理员明确 reset。不要因本地节点生成失败就调用 DELETE；只有用户明确删除最后一个节点或要求清空时调用。

## 资源约束

- 保留相同 POST 内容零 KV put、单机器读取不扫描索引，以及聚合的一次分页索引扫描。
- 解析缓存原有 2048 项上限之外，再限制 key 总字符数为 512 Ki。该值是缓存 key 字符预算，不是整个 isolate 的实测内存。
- 聚合分页达到 100 页安全上限或缺失必需 cursor 时返回 503，避免输出看似成功的部分订阅。
- 不新增定时任务、KV 心跳、完整 Sub-Store 引擎或共享多写者索引。并发上限暂沿用现有值，真实环境测量后再调整。

## 发布前验证

~~~text
pnpm install --frozen-lockfile
pnpm build:single
pnpm test
pnpm verify:runtime
pnpm check
~~~

test/manager-contract.test.js 对源码与生成的 single bundle 使用相同 fixtures，覆盖真实 Manager 输出、证书 pin、Otter、机器名、IPv6/XUDP、清空权限与 legacy、分页上限及零写重复上报。

可选核心语法检查：设置 MIHOMO_BIN、SING_BOX_BIN 为可信的已安装核心路径，执行 node scripts/verify-client-configs.mjs。脚本只检查合成配置，不启动代理服务、不连接真实节点。此次验证使用 Mihomo 1.19.34、sing-box 1.14.3；核心语法检查不等于网络握手验证。

## 部署与回退

更新已有 Worker 时使用实际 Worker 名称、账户及 KV 绑定；部署前保存当前 settings、代码与 deployment/version ID。通过 Wrangler --keep-vars 保留 Dashboard 配置，Secret 会沿用；不要用模板的占位 namespace ID 覆盖生产 KV，也不要无意关闭现有 ENABLE_V2 或遗留 TOKEN。

替换代码后核对自定义域名及 workers.dev 的 /health 与 /api/v1/capabilities，检查绑定名称与变量摘要保持一致，验证没有凭据的管理和写入请求仍被拒绝。业务订阅可使用已配置的 READ_TOKEN 在进程内验证，避免把含 token 的 URL 输出到日志。

部署是代码升级，不自动调用清空或迁移生产节点。回退可重新部署 v2.2.0 的原版本；若升级后已经使用下划线机器名，旧版不识别这些名称。若已执行显式清空，新版写入的空报告仍保留清空语义；不要通过删除 tombstone 试图回退，否则可能恢复旧节点。

## Manager 后续衔接

本次没有修改三个 Manager 仓库。它们后续仍应分别完善：内容摘要 + 目标/凭据摘要的同步判断、Mihomo 的未变化同步去重与持久机器身份、独立 read/report 预检、manual=true 的保存/生效状态区分，以及显式清空入口。Worker 端的新能力为这些后续升级提供契约，不能替代 Manager 调用逻辑。

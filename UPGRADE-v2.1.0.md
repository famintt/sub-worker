# sub-worker v2.1.0 升级与 API v2 使用说明

本轮在 v2.0.6 基线上加入独立的来源、流水线和产物接口。新功能由 ENABLE_V2=1 显式开启；旧订阅 URL、上报、机器管理和 WebUI 继续使用 v1 规则。当前 WebUI 仍只管理旧机器；v2 使用下面的管理 API。

实现采用独立编写的 MIT 代码，参考的是功能目标，没有复制 Sub-Store / AGPL 引擎源码。本轮未引入外置引擎、脚本沙箱、分享令牌、Cron、Gist 或备份恢复。

## 启用与凭据

1. 保留现有 SUBS KV 绑定和旧机队的上报配置。
2. 配置独立且不可猜的 ADMIN_TOKEN；v2 只接受这一 Secret 的 Bearer 值。READ_TOKEN、REPORT_TOKEN、每机上报密钥和旧 TOKEN 均不能单独管理 v2。如果把多个变量设成同一值，实际权限仍会合并，建议各用不同值。
3. 增加普通变量 ENABLE_V2，值必须恰好为字符串 1；删除该变量或设为 0 即关闭新接口。
4. 需要远程来源时，额外设置 SOURCE_ALLOWED_HOSTS，例如 feeds.example.com,other.example.com，只允许精确主机名，不支持通配符、URL 或端口。
5. 可以额外绑定独立 KV，名称为 SUB_STORE_DATA；没有绑定时，v2 使用 SUBS 中的 sw2: 前缀。显式提供但无效的独立绑定会报 503，不会悄悄退回旧 KV。

Wrangler 普通变量示例：

~~~toml
[vars]
ENABLE_V2 = "1"
SOURCE_ALLOWED_HOSTS = "feeds.example.com"
# 完成旧机队和客户端的密钥迁移后，才设置：
# ALLOW_LEGACY_TOKEN = "0"
~~~

绑定独立 KV 时，追加下面的配置并填写自己创建的 namespace ID：

~~~toml
[[kv_namespaces]]
binding = "SUB_STORE_DATA"
id = "你的新 namespace ID"
~~~

所有 v2 管理调用均使用 HTTPS 和 Authorization: Bearer <ADMIN_TOKEN>。不要把管理密钥放到客户端订阅地址或公开分享的链接中。读取或生成产物会接触节点密码，应限制这些管理调用的日志留存。

## API 合约

全部接口位于 /api/v2/，返回错误时正文为 {"ok":false,"error":"固定错误码"}。有正文的创建、修改和 compose 请求需要 Content-Type: application/json。来源和流水线 ID 由服务器生成，使用小写 UUID v4。

| 方法 | 路径 | 行为 |
|---|---|---|
| GET | /api/v2/status | 返回版本、能力开关、上限和存储一致性；不枚举环境 Secret，也不进行远程自检 |
| GET / POST | /api/v2/sources | 分页列出元数据 / 创建来源 |
| GET / PUT / DELETE | /api/v2/sources/:id | 读取元数据 / 全量替换可编辑字段 / 删除来源 |
| POST | /api/v2/sources/:id/refresh | 只刷新 remote 来源，抓取并保存最近成功快照 |
| GET / POST | /api/v2/pipelines | 分页列出流水线 / 保存流水线 |
| GET / PUT / DELETE | /api/v2/pipelines/:id | 读取 / 全量替换 / 删除流水线 |
| POST | /api/v2/compose | 使用已保存流水线或临时配置生成产物 |
| GET | /api/v2/artifacts/:id | 读取已持久化产物的原始正文，仍需 ADMIN_TOKEN |

列表支持 limit=1..50，默认 25，以及上一页返回的 cursor。每次只读取一页 KV；遇到删除墓碑或并发变化时，一页可能少于 limit 条，继续使用返回的 cursor，而不是依赖总数。不存在的记录或已删除记录返回 404。

来源元数据隐藏远程 URL、内联链接和节点凭据；创建或修改来源时请在自己的安全位置保留原始定义。PUT 是完整替换，来源 type 不可改变。

### 三种来源

内联来源：

~~~json
{
  "name": "手工来源",
  "type": "inline",
  "nodes": [
    "trojan://PASSWORD@server.example.com:443?sni=server.example.com#Node-A",
    {"link":"trojan://PASSWORD@other.example.com:443#Node-B","name":"自定义名称"}
  ]
}
~~~

机器来源：

~~~json
{"name":"旧机器","type":"machine","machine":"machine-a"}
~~~

机器来源只读旧 report/manual/sub 记录，沿用非空手工覆盖优先的规则。读取 v2 不会清理旧机器的空手工记录，也不会迁移旧键。machine slug 继续使用旧规则 [a-z0-9][a-z0-9-]{0,63}，不会改写节点显示名称的大小写。不存在或暂无上报的机器可得到空节点列表。

远程来源：

~~~json
{"name":"远程来源","type":"remote","url":"https://feeds.example.com/sub?token=PRIVATE"}
~~~

创建远程来源不联网。先 POST /api/v2/sources/:id/refresh，再 compose。刷新只支持每行一条 URI，或整份 UTF-8 URI 列表的标准 base64；不支持直接导入 Clash YAML、sing-box JSON 或 Sub-Store 导出数据。未知协议或部分无效链接会使整次刷新失败，不会静默丢弃。inline 和 machine 来源无需刷新；调用 refresh 会返回 422 refresh_not_supported。

远程抓取使用 GET、HTTPS 默认端口、精确域名白名单和 manual 重定向策略。拒绝 IP 字面量、另类数字 IP、localhost、本地后缀、用户信息、fragment、反斜线、控制字符、非默认端口以及过长 URL。不会转发管理 Authorization 或 Cookie；只发送固定 Accept。3xx 不跟随，整个请求加正文读取共享 5 秒期限，正文按流限制为 512 KiB。Content-Type 仅允许缺省、text/plain 或 application/octet-stream。

域名白名单依赖管理员对该域名及其 DNS 的信任；没有 DNS 解析结果锁定，不能声称防住 DNS 重绑定。远程 URL 的 query 可能含订阅凭据；它存于 KV，不会进入列表或状态响应。

刷新失败时，保留此前成功快照。compose 从缓存快照读取，绝不现场抓取远程 URL；尚无快照或来源 URL 已变更时返回 409 source_refresh_required。快照最多保存 7 天，届满后需要再次显式刷新。删除来源时先写删除墓碑，再清理对应快照。

### 流水线操作

操作按数组顺序执行，不运行正则、脚本、网络请求或用户提供的代码。

| 操作 | 字段 | 语义 |
|---|---|---|
| filter | field=name 或 protocol；mode=include 或 exclude；values=字符串数组 | name 为字面包含，protocol 为精确匹配；多个值取任一命中，区分大小写 |
| rename | prefix、suffix、replace={from,to} 均可选 | 先作字面全量替换，再加前后缀；from 不可为空 |
| sort | by=name 或 protocol；descending 可选布尔值 | 按 UTF-16 字面序稳定排序，同值保留当前顺序 |
| dedupe | by=link 或 name | 保留当前顺序中的第一项 |

名称长度按 JavaScript UTF-16 length 计数，上限 256。v2 输入与最终输出拒绝名称中的控制字符和孤立代理字符，链接也拒绝嵌入空白或控制字符。rename 同时更新 URI fragment 或 VMess JSON 的 ps，使 base64、Clash 和 sing-box 的名称保持一致；VMess 的传输、TLS 和身份字段保留。

保存流水线的 POST /api/v2/pipelines 示例，source_ids 替换为创建来源返回的 ID：

~~~json
{
  "name":"筛选与改名",
  "source_ids":["来源 UUID"],
  "operators":[
    {"type":"filter","field":"name","mode":"include","values":["HK","JP"]},
    {"type":"rename","prefix":"自用-"},
    {"type":"dedupe","by":"link"},
    {"type":"sort","by":"name"}
  ]
}
~~~

### 生成与保留产物

已保存流水线：

~~~json
{"pipeline_id":"流水线 UUID","format":"clash","persist":true}
~~~

临时流水线：

~~~json
{"source_ids":["来源 UUID"],"operators":[],"format":"base64","persist":false}
~~~

pipeline_id 与 source_ids/operators 不能同时出现。format 允许 base64、clash、singbox，默认 base64。响应 artifact 包含 body、hash、bytes、node_count、unsupported_nodes 等；hash 是最终正文的 SHA-256。node_count 是转换前流水线节点数，unsupported_nodes 是目标格式跳过的节点数。部分节点无法表达时，其余节点仍输出；全部无法表达时返回 501，不保存成功产物。

persist=true 的产物设置 7 天 KV TTL，可通过管理员读取接口下载；persist=false 仅返回正文，不写产物键。删除来源或流水线不会删除已生成产物；历史产物仍按原来的 7 天期限保留。这些产物含节点凭据，立即撤销的分享权限需要后续强一致令牌方案，本轮不提供公开分享入口。

## 上限与一致性

| 项目 | 上限 / 行为 |
|---|---|
| 单个 JSON 请求 / 远程正文 | 512 KiB |
| 单来源 / compose 输入节点 | 500；在 filter 前检查总量 |
| 单条链接 | 8192 UTF-16 单元 |
| 远程 URL | 4096 UTF-16 单元 |
| 来源 / 流水线名称 | 128 UTF-16 单元 |
| 单流水线来源 | 16，禁止重复 ID |
| 流水线操作 | 32 |
| 最终产物正文 | 1 MiB |
| 列表 | 每次一页，默认 25，最大 50 |
| 远程快照 / 持久化产物 | 7 天 TTL |

全部 v2 写入都在 sw2:source:*、sw2:pipeline:*、sw2:snapshot:*、sw2:artifact:*。旧机器数据与密钥键保持原结构。

KV 是最终一致存储，写入采用每记录 last-write-wins。PUT 不提供 CAS，也不宣称 If-Match 能解决跨副本竞态。刷新写入前会重读来源，能阻止当前副本已经看见的删除/修改；跨副本仍可能滞后或在最后一次检查后发生删除，最多留下受 7 天 TTL 约束的孤立快照。删除清理失败会返回错误，操作不能视作原子事务。需要严格撤销、精确计数或原子任务状态时，下一阶段应接入 Durable Objects。

没有实时客户端探活、网络测速、完整协议内核验证，也没有生产账户的 CPU/内存配额测量；实际上线前仍需灰度验证。来源和流水线记录本身没有 TTL，删除墓碑也会保留以标记状态，需要后续维护策略。

## 升级、验收与回滚

1. 保存当前 Worker 版本和 KV 的受保护备份。建议先在独立测试 Worker 与 KV 验证。
2. 锁文件安装和构建：

~~~bash
pnpm install --frozen-lockfile
pnpm build:single
pnpm test
pnpm check
pnpm verify:runtime
~~~

build:single 使用锁定 esbuild 打包完整模块，输出可粘贴到 Dashboard 的 [worker.single.js](./worker.single.js)，并在 dist/build-manifest.json 记录输入文件 SHA-256、产物 SHA-256 和字节数。该清单无时间戳和绝对路径；相同输入重复构建应一致。pnpm check 是 Wrangler deploy --dry-run，不发布。verify:runtime 在本机 workerd / Miniflare 中使用临时内存 KV 和测试凭据，执行后关闭实例，不使用生产绑定。

3. 先保持 ENABLE_V2 未设置，核对旧上报、订阅 URL、手工覆盖和 WebUI。再启用变量，使用新的 ADMIN_TOKEN 验证 status、来源、compose 和产物权限；旧订阅仍走 /sub/*。
4. 本轮没有使用 /sub/v2/:token 作为新路由，因为该路径已经表示名为 v2 的旧机器。v2 产物暂不提供可交给订阅客户端的公开 URL。
5. 回滚新功能时先将 ENABLE_V2 设为 0，旧 v1 路由继续工作；需要回滚整份代码时恢复先前 Worker 版本。保留现有 SUBS namespace，不要因回滚删除它；sw2:* 可暂时保留。清理新数据应先备份并明确只处理新前缀或独立 namespace。
6. 旧 TOKEN 的关闭是另一项迁移：先替换机队上报密钥和客户端 READ_TOKEN，再设置 ALLOW_LEGACY_TOKEN=0。仅删除变量不能恢复已经删除的 TOKEN Secret，回退凭据时还需重新配置它。

## 后续阶段

下一步可在这套独立接口上加入编辑 UI、强一致分享令牌/任务、受控外置转换引擎，以及备份恢复。AGPL 引擎引入前必须单独确定许可与可复现依赖，不能把本轮的 MIT 独立实现当成复用引擎的许可结论。

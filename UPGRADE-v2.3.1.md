# v2.3.1：统一 Otter 节点显示名称

## 修复内容

自动上报的 Otter 邀请链接常把 server_name 同时写入 URI 片段，例如 #www.apple.com。Worker 之前将这个服务器名称用作节点名。聚合订阅遇到跨机器重名时，才额外添加机器名前缀，导致单机订阅、聚合订阅与 WebUI 展示不一致。

现在 Worker 根据所属机器生成稳定节点名，例如 fra-amd-2 对应 FRA-AMD-2-otter。该名称同时用于 WebUI、单机订阅、聚合订阅和 OTTO 内嵌链接。已存在的手工自定义名称继续保留，Worker 返回的 Otter URI 片段会同步为实际显示名称。

本修复只在读取和输出时处理名称，不重写 KV 中的自动上报正文，也不修改 Otter 邀请负载、服务器名称、凭据或证书。

## 验证

- 回归测试覆盖单机 format=links、聚合订阅、OTTO 的 x-otter 内嵌链接、/api/v1/nodes/:machine WebUI 数据，以及保存旧名称后的返回值。
- 当前完整测试套件为 155 项。构建 worker.single.js 后，源码与单文件都会运行相同的 manager 契约检查。

如果把 otter:// 邀请链接本身脱离 Worker 订阅直接导入客户端，它会继续使用该链接原有的 # 片段。通过 Worker 机器订阅获取链接时，Worker 会按机器名输出统一名称。

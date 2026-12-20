# 点对点传输（P2P Transfer）

在两台设备之间通过浏览器建立 1 对 1 WebRTC 加密直连，实时互传文本消息与文件。服务端仅在配对阶段转发轻量信令（SDP / ICE 候选），**消息与文件内容绝不经过服务器存储或中转**。

## 主要功能

- **在线配对（默认）**：基于 Cloudflare SQLite Durable Object（`P2pSignalingHub`）与 WebSocket Hibernation。生成 6 位数字配对码、分享链接与 SVG 二维码，支持 `?code=XXXXXX` 自动填入。
- **无服务端手动配对（备选）**：使用紧凑二进制编解码（`P2P1:...`，约 110～170 字符）生成清晰的大格子二维码，支持手机系统相机扫码直达网页自动生成应答二维码，以及页内摄像头扫码 / 从截图图片识别二维码（兼容原始 JSON）。
- **网络策略与保活**：使用免费公共 STUN，不配置 TURN 中继，同一局域网优先走内网直连；提供 WebSocket 休眠心跳与 DataChannel 10 秒心跳（实时显示延迟），网络抖动或切网时自动通过 ICE Restart / 通道重建尽力续连。
- **文件传输保护**：
  - 单文件硬上限 **256 MB**（发送端与接收端双重校验）。
  - 接收方点击「接收」确认后才开始传输。
  - 支持页面内按字节偏移自动续传（重连后通过 `sync-state` 从已收位置继续）。
  - 传输期间尝试申请 `Screen Wake Lock` 减少手机误息屏中断。
- **6 位端到端安全校验码**：连接建立后在状态栏静默展示基于双方 DTLS 证书指纹独立哈希生成的 6 位码（如 `7K9-M2P`），肉眼核对一致即可排除包括信令服务器在内的中间人风险。
- **并发与防刷保护**：全站最多同时保持 10 对在线连接，单 IP 并发上限 6 个槽位，并对创建频率与加入失败次数限流；无人加入 5 分钟自动回收，断线后保留 60 秒重连宽限期。

## 本地开发与验证

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm run dev
```

独立运行类型检查、测试与构建：

```sh
corepack pnpm run typecheck
corepack pnpm run test
corepack pnpm run build
```

如需在根目录联调完整站点与 Worker：

```sh
# 仓库根目录
corepack pnpm dev
corepack pnpm run preview:workers
```

## 首次部署说明

本工具引入了新的 SQLite Durable Object 类 `P2pSignalingHub`（已在仓库根 `wrangler.json` 的 `durable_objects` 与 `migrations` 中声明）。按 Cloudflare 平台规则，**首次引入 Durable Object 迁移必须通过 `wrangler deploy` 生效**（例如合并到 `main` 自动部署或本地执行 `corepack pnpm run deploy`）。首次上线前，PR 预览的 `wrangler versions upload` 会因待执行 DO 迁移而被拒绝；首次生效后，后续代码更新可正常使用 PR 预览。

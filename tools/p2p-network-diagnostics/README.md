# P2P 网络诊断

面向游戏联机前的纯 UDP 直连路径诊断工具。穷举房间成员之间所有兼容的物理网卡、VPN、虚拟组网与 Cloudflare STUN 公网映射路径，并以统一包长分布（64–256 字节、每方向 300 包）比较各路径的双向 RTT P50、丢包率与抖动。

## 目录结构

- `shared/`：Web、Worker 与 CLI 共享的协议、常量（5 房间 / 8 人 / 5 分钟无活动销毁 / 30 秒重进复用）与统计口径。
- `worker/`：单实例 SQLite Durable Object（`P2pDiagHub`），负责房间协调、每设备并发槽位调度（默认上限 2）、逐条路径增量转发与自动过期清理。
- `cli/`：零运行时依赖 Node.js 全 TUI 探测包，通过 Cloudflare Static Assets 分发版本化 `.tgz`。
- `src/`：React + TypeScript 工作台（网状拓扑图、默认折叠延迟范围列表与展开明细）。

## 本地开发与检查

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm run dev
corepack pnpm run typecheck
corepack pnpm run test
corepack pnpm run build
```

## CLI 打包与 TUI 方案实测评估

本次采用**方案 B（零运行时依赖多文件编译 ESM + ANSI/VT100 自绘全屏 TUI）**：
- 生成版本化包：`dist-cli/p2p-diagnostics-cli-0.1.0.tgz`（构建站点时发布到 `/packages/p2p-diagnostics-cli-0.1.0.tgz`；13 个文件，gzip 体积约 19 KB）。
- 构建环境变量：`P2P_DIAG_SERVER_ORIGIN`（参考 `.env.example`）。在 Cloudflare Dashboard 的 **Settings → Build → Variables and secrets** 中配置后，构建 `.tgz` 时会自动将该域名内置为 CLI 默认服务地址，网页生成的 `npx` 命令无需携带 `--room` 或 `--server`。
- 不依赖外部 npm registry，不引入原生扩展或 bundler，堆栈与源码一一对应，便于排查。
- 实测支持 `tar -xzf` 解压后直接通过 `node package/bin/p2p-diag.mjs --version` 执行。

## 运维说明

首次引入 `P2pDiagHub`（`wrangler.json` 中的 `v2` SQLite Durable Object migration）时，需先通过 `corepack pnpm run deploy`（或合并到 `main` 由 Workers Builds 自动部署）生效。

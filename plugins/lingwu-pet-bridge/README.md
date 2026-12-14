# lingwu-pet-bridge（灵坞桌宠桥接）

open-vetta 插件：把会话的 8 态推给本机灵坞（`127.0.0.1:18731–18740`）。**只报状态，不选动作**；动作由灵坞按角色包场景规则决定。

## 安装

1. 构建：`npm install && npm run build`（产出 `release/lingwu-pet-bridge-0.1.0.vettapkg`）。
2. Vetta Desktop → 设置 → 插件 → 选择本地 `.vettapkg` 安装，按提示授予权限。
3. 打开插件的「灵坞桌宠桥接」状态页，粘贴灵坞面板「Agent 接入 → open-vetta 配对」里的配对码并保存。

## 权限

- `agent.hooks.register` / `agent.hookHandler.execute`：注册 12 个 Coding Agent 钩子
- `agent.session.read`：`ctx.conversation.on` 对话事件
- `network.fetch`：`ctx.network.request` 上报（`network.allowedHosts` 仅 `127.0.0.1`）
- `storage.read` / `storage.write`：保存配对码到 `pairing.json`
- `ui.slot.workspace-view`：配对与诊断状态页

## 行为约定

- 永不 `await` 网络在钩子返回之前：只入队，120ms 合并，只保留最新状态。
- 终态不重发：`done`/`error`/`paused` 由灵坞状态机 3s 回落；心跳只发当前非终态。
- 单次工具失败不升级 `error`：`PostToolUseFailure`（非中断）报 `working` + 失败证据；只有 `turn-end` 的错误值才报 `error`。
- `PermissionRequest` 只有在宿主实际触发时才会上报 `waiting`；若宿主未迁移该事件，不会伪造。
- 401 只代表当前端口不匹配，继续扫描其余端口（多实例场景）。

## 双宠提示

若同时保留 open-vetta 自带桌宠，请在 Vetta 的桌宠设置中关闭它，否则同一会话会被画两遍。

## 构建产物

`dist/mf-manifest.json`、`dist/remoteEntry.js`、`dist/style.css`；由 `@vetta-org/plugin-vite` 的 Module Federation 包装产出。

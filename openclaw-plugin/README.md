# Agent Notice for OpenClaw

把 OpenClaw 会话状态推送到 FoloToy AI Passport 看板。

> 实验性：基于 OpenClaw 插件 SDK 的 `definePluginEntry` / `api.on` 接口实现。
> 尚未在真实 OpenClaw 安装中加载验证；board 状态机与单测已通过。

## 安装

把 `openclaw-plugin/` 作为本地插件包安装，或在 OpenClaw 插件目录中引用：

```bash
openclaw plugins install <Agent-Notice 绝对路径>/openclaw-plugin
```

也可以复制到：

```text
~/.openclaw/plugins/agent-notice/
```

插件清单：

```text
openclaw.plugin.json
package.json        openclaw.extensions → ./index.js
index.js            definePluginEntry + api.on
lib/board.mjs       会话状态与快照
```

启用插件后启动 Gateway。

## 配置

创建：

```text
~/.openclaw/agent-notice.json
```

内容：

```json
{
  "deviceUrl": "http://192.168.3.78:8080",
  "token": ""
}
```

`deviceUrl` 必须可被 OpenClaw Gateway 访问；`token` 可留空。
没有配置文件时插件不发请求，也不会阻塞 OpenClaw。

## 事件映射

```text
session_start      → idle（不上屏）
before_agent_run   → running
agent_end          → done / error
session_end        → 移除
```

标签优先 `session_title`，没有则第一条 prompt，最多 11 字符。
项目名取 `cwd` 的 basename。

## 限制

- 每 5 秒推送一次完整快照；没有事件时依靠这个心跳维持看板。
- 事件字段做了兼容性提取（`sessionId` / `session_id`、`cwd` / `workingDirectory`），
  但 OpenClaw 版本变化可能改变 payload。
- 没有配网页；设备地址通过 JSON 配置。

## 测试

```bash
node --test openclaw-plugin/test/board.test.mjs
```

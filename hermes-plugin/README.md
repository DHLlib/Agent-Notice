# Agent Notice for Hermes

把 Hermes 会话状态推送到 FoloToy AI Passport 看板。

> 实验性：基于 Hermes 的 Python 插件系统与 `ctx.register_hook`。
> 尚未在真实 Hermes 安装中加载验证；board 状态机与 Python 单测已通过。

## 安装

Hermes 的插件目录：

```bash
hermes plugins install <Agent-Notice 绝对路径>/hermes-plugin
```

也可以复制到：

```text
~/.hermes/plugins/agent-notice/
```

把本目录内容放进去，然后在 `~/.hermes/config.yaml` 启用：

```yaml
plugins:
  enabled:
    - agent-notice
```

启动 Hermes。

## 配置

创建：

```text
~/.hermes/agent-notice.json
```

内容：

```json
{
  "deviceUrl": "http://192.168.3.78:8080",
  "token": ""
}
```

`token` 可留空。插件每 5 秒推送一次完整快照；设备离线时静默跳过，不阻塞 Hermes。

## 事件映射

```text
on_session_start  → idle（不上屏）
pre_llm_call      → running
post_llm_call     → done / error
on_session_end    → 移除
```

标签优先 `session_title`，没有则第一条用户 prompt，最多 11 字符。
项目名取 `cwd` / `working_directory` 的 basename。

## 限制

- Hermes 没有独立的“turn end”hook，这里用 `post_llm_call` 表示完成；
  工具循环中可能提前变绿。实验性阶段先接受这个近似。
- 没有配网页；设备地址通过 JSON 配置。
- 子 Agent 的 hook 可能共享 session；未做专门的子 Agent 过滤。

## 测试

```bash
cd hermes-plugin
PYTHONPATH=. python -m unittest discover -s test -v
```

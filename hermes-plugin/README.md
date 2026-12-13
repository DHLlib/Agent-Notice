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

三种方式，优先级从高到低：

**1. 环境变量（最高）**

```bash
AGENT_NOTICE_DEVICE_URL=http://192.168.3.78:8080
AGENT_NOTICE_TOKEN=            # 设备没设 token 就留空
```

设置后不再读配置文件，也不再自动发现。

**2. 自动发现**

首次启动时如果没有配置文件，插件会在心跳线程里扫描本机 `/24` 网段：

```text
GET http://<ip>:8080/api/v1/health
找到 device = "AI Passport"
→ 自动创建 ~/.hermes/agent-notice.json
```

没找到就每 30 秒重试一次。扫描只在心跳线程里跑，不会阻塞任何 hook。

**3. 手动创建**

```text
~/.hermes/agent-notice.json
```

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
项目名取 `cwd` / `working_directory` 的最后一段，同时识别 `\` 与 `/`，所以 Windows 与 POSIX 路径结果一致。

## 限制

- Hermes 没有独立的“turn end”hook，这里用 `post_llm_call` 表示完成；
  工具循环中可能提前变绿。实验性阶段先接受这个近似。
- 没有配网页；设备地址走环境变量、自动发现或 JSON 配置。
- 子 Agent 的 hook 可能共享 session；未做专门的子 Agent 过滤。

## 测试

```bash
cd hermes-plugin
PYTHONPATH=. python -m unittest discover -s test -v
```

看板行为还和 JS 宿主共用同一份用例（`packages/conformance/board-cases.json`）：

```bash
python packages/conformance/run_hermes.py --strict
```

`--strict` 要求 Hermes 的输出与 JS 宿主逐字段一致；保留期、排序、容量都在这份用例里。

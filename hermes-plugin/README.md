# Agent Notice for Hermes

把 Hermes 会话状态推送到 FoloToy AI Passport 看板。

> 实验性：基于 Hermes 的 Python 插件系统与 `ctx.register_hook`。
> 尚未在真实 Hermes 安装中加载验证；board 状态机、共享设备配置/配对、Python
> setup-server 与协议一致性由 Python 单测覆盖。

使用前确认 AI Passport 已刷入 Agent Notice **0.4.6+** 固件，并与宿主处于同一 2.4 GHz 局域网；配网页需要系统 Chrome/Edge。

## 安装

Hermes 的插件目录：

```bash
hermes plugins install <Agent-Notice 绝对路径>/hermes-plugin
```

如果 CLI 不可用，也可以复制到 Hermes 用户插件目录下的 `agent-notice/`：

```text
%LOCALAPPDATA%\hermes\plugins\agent-notice\    # Windows 默认
~/.hermes/plugins/agent-notice/                # POSIX 默认
```

如设置了 `HERMES_HOME`，使用 `%HERMES_HOME%\plugins\agent-notice\`（POSIX 为 `$HERMES_HOME/plugins/agent-notice/`）。把本目录内容放进去，然后在对应数据根的 `config.yaml`（Windows 默认 `%LOCALAPPDATA%\hermes\config.yaml`）启用：

```yaml
plugins:
  enabled:
    - agent-notice
```

启动 Hermes。

## 配置

六种宿主共用 `%USERPROFILE%\.ai-passport.json`（POSIX：`~/.ai-passport.json`）。
两种读取方式，优先级从高到低：

**1. 环境变量（完整绑定）**

```bash
AGENT_NOTICE_DEVICE_URL=http://192.168.3.78:8080
AGENT_NOTICE_TOKEN=            # 设备没设 token 就留空
```

只设 URL 或只设非空 token 都视为半截覆盖、未配置并显示警告，不会借用共享文件里另一台
设备的 token。完整覆盖时不再读共享配置。

**2. 共享当前设备**

每 5 秒重新读取共享配置的当前设备并推送完整快照；设备离线时静默跳过，不阻塞 Hermes。
旧的 `agent-notice.json`（`HERMES_HOME` 下以及 Windows 上遗留的 `~/.hermes/agent-notice.json`）
会迁移到共享配置并保留，不再自动发现 `/24` 或写旧文件。

## 配网页与命令

Hermes 使用 Python stdlib 实现与 JS 宿主协议兼容的 setup-server，页面资源由
`packages/shared/build.mjs` 从同一份 `src/web` 生成到 `hermes-plugin/setup-page/`：

```text
/agent-notice setup        # 会话内斜杠命令
hermes agent-notice setup  # 终端 CLI 子命令
/agent-notice status       # 只读共享配置摘要（不显示 token）
/agent-notice migrate      # 重试旧配置迁移
```

命令按需启动本机 loopback setup-server，并返回带 `#cap=...` 本次 setup 服务会话凭据的地址。
页面提供【识别 COM】/【网络扫描】、设备 token 状态、显式 token 选择、服务端代配对和短时 token 查看。
网络配对对设备 token 只读；生成/改写/清除设备 token 只能通过 USB 配网。
仅当未配置设备且全机级首次引导 marker 尚未被占用时，首个会话 hook 才会尝试自动打开配网页；否则用上面的命令手动打开。`register(ctx)` 不阻塞启动。

原生 Windows（`%LOCALAPPDATA%\hermes`，可用 `HERMES_HOME` 覆盖）是支持环境；
WSL2、Docker、Termux、SSH 远端和远端 Gateway 不共享用户目录、USB 与系统浏览器，
会明确提示不支持本机共享流程。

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
- setup-server 使用 Python 标准库；Python 标准库无法可靠识别虚拟/VPN 网卡名称，
  扫描时会提示用户核对网段。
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

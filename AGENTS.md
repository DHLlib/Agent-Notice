# Agent Notice 安装提示词

本文件写给被用户要求安装 Agent Notice 的 AI Agent。用户说“读取这个仓库并安装 Agent Notice（我的宿主插件）”时：

1. 先按下面「设备准备」确认设备的固件、Wi-Fi 和配对状态，并记下待补齐的步骤；
2. 再按「确认宿主」判断你运行在哪个 Agent 宿主里；
3. 只执行对应宿主的「安装」小节；
4. 完成后按「回报」返回结果。

如果用户只是让你阅读、开发或检查这个仓库，不要执行安装。

下文的 `<repo>` 指本仓库当前检出的绝对路径。各宿主的完整依赖、配置和排障说明见对应的 `*-plugin/README.md` 和 [`docs/AGENT-GUIDE.md`](docs/AGENT-GUIDE.md)。

## 通用规则

- 不要同时安装多个宿主的插件；不确定宿主就问用户。
- 不要索取、记录或写入 Wi-Fi 密码。配网由用户在本机系统浏览器 Chrome/Edge 中通过 USB Web Serial 完成（使用独立 `setup/` 页面或宿主配网页）。
- 不要提交、推送本仓库，不要刷固件，不要修改与安装无关的配置。
- 命令返回成功不等于插件已经加载。必须完成各小节的验证；失败时原样返回报错，不要只回复“安装成功”。
- 如果该宿主有配网页，把配网页 URL 返回给用户；没有配网页的宿主也要明确说明。
- 配网页 URL 中的 `#cap=...` 是本次 setup 服务启动时生成的本地会话凭据，只在该 setup 服务运行期间有效，不是一次性消费；只交给发起安装的用户用于本机浏览器，不要写入仓库、截图、长期保存，也不要转给无关人员。
- 设备地址、token 属于用户本地配置，不要写进仓库或聊天。六个宿主共享
  `%USERPROFILE%\.ai-passport.json`（macOS/Linux 为 `~/.ai-passport.json`），不要在宿主私有文件里新写设备配置。

## 设备准备（安装前确认现状，安装后验证）

- **固件**：AI Passport 必须刷入 **0.4.6 或更高版本**的 Agent Notice 固件。若尚未刷入或仍是旧固件，先提醒用户按 [`firmware/README.md`](firmware/README.md) 刷入；也可以让用户按 [`setup/README.md`](setup/README.md) 打开独立设置页刷机（不需要先安装宿主插件）。Agent 不要自行刷写，也不要在旧固件上继续配对或报告成功。
- **配网与配对**：确认设备是否已经连接 2.4 GHz Wi-Fi。未配网时，可先在独立 [`setup/`](setup/) 设置页完成 Wi-Fi，或在安装对应宿主插件后使用其配网页完成。设备 token 的生成、改写、清除必须在安装宿主插件后通过 USB 配网页完成；宿主配对也在安装后通过配网页完成，其中网络配对只读验证设备已有 token，不修改设备 token。不要索要、记录或代填 Wi-Fi 密码。
- **完成条件**：插件已加载、设备已刷入兼容固件，并且完成配网和配对，才能报告设备已就绪。无法直接读取设备状态时，请用户确认或在对应宿主配网页/设备 `/api/v1/health` 核对固件版本和 token 状态；任何一项未完成，都要在回报里明确写出缺少的步骤和下一步操作。

## 确认宿主

```text
当前在 DSH 里                        → DeepSeek Harness
使用 Kimi Code CLI                   → Kimi Code
使用 Claude Code                     → Claude Code
使用 OpenClaw Gateway               → OpenClaw
使用 Hermes                          → Hermes
使用 Codex CLI 或 ChatGPT 桌面版     → Codex
```

无法判断时问用户，不要猜。

---

## 1. DeepSeek Harness（DSH）

1. 用 `plugin_manager` 工具安装本地 bundle：
   - `action`: `install_bundle`
   - `target`: `<repo>/dsh-plugin` 的绝对路径

   如果当前 Agent 没有 `plugin_manager` 工具，不要绕过安装机制；告诉用户在 DSH 的 **Plugins → Add plugin** 中选择 `<repo>/dsh-plugin`。
2. 如果安装后 `passport_setup` 工具还没有出现，让用户新开一个 DSH 会话。
3. 调用 `passport_setup`。它会用系统浏览器打开配网页，并返回类似下面的文本：
   `Opened the AI Passport setup page: http://127.0.0.1:<port>/passport`

   把其中的 URL 返回给用户。
   这个 URL 由插件独立的本地 setup 服务提供，不需要 DSH 会话；不要把端口换成 DSH Web 端口后访问 `/passport`，那会得到 401。
   如果返回的 URL 带 `#cap=...` 片段，这是本次 setup 服务启动生成的访问凭据（只在该服务运行期间有效），必须完整交给当前用户用于本机浏览器，不要截掉，也不要长期保存或转发给无关人员。
4. 告诉用户必须使用系统 Chrome/Edge 完成 USB 配网；DSH 内置浏览器不能使用 Web Serial。不要代用户填写 Wi-Fi 密码。

## 2. Kimi Code

1. 在 Kimi Code 中安装并启用本插件：

   ```text
   /plugins install <repo>/kimi-code-plugin
   /plugins enable agent-notice
   /reload
   ```

   如果当前 Agent 不能执行斜杠命令，就把这三条原样交给用户执行。
2. 启动一个新的 Kimi 会话。仅当尚未配置设备且全机级首次引导 marker 尚未被占用时，安装后的首次会话才会尝试自动打开配网页；否则用 `/agent-notice:setup` 手动打开。
3. 如需把配网页地址返回给用户，等待后台 setup 服务启动后读取：

   ```text
   ~/.kimi-code/agent-notice/setup-web.json
   ```

   把其中的 `url` 字段返回给用户。
   `url` 可能带有 `#cap=...` 片段，必须完整返回（包含 fragment），否则 API 会拒绝。
4. 不要代用户填写 Wi-Fi 密码；设备配网必须在系统 Chrome/Edge 的配网页里完成。

## 3. Claude Code（实验性）

1. 注册本地 marketplace 并安装：

   ```bash
   claude plugin marketplace add <repo>
   claude plugin install agent-notice@agent-notice
   ```

   或在 Claude Code 会话中执行：

   ```text
   /plugin marketplace add <repo>
   /plugin install agent-notice@agent-notice
   ```
2. 启动新会话，或在当前会话执行 `/reload-plugins`。
3. 仅当尚未配置设备且全机级首次引导 marker 尚未被占用时，首次 `SessionStart` 才会尝试自动打开配网页；否则用 `/agent-notice:setup` 手动打开。配网页地址在：

   ```text
   $CLAUDE_PLUGIN_DATA/setup-web.json
   ```

   取其中的 `url` 字段；没有 `CLAUDE_PLUGIN_DATA` 时检查：

   ```text
   ~/.claude/plugins/data/agent-notice/setup-web.json
   ```

   把 URL 返回给用户。
   如果 URL 带 `#cap=...` 片段，必须完整返回。
4. 这是实验性宿主。如果 hook 没有加载或 `state.json` 不更新，返回错误并按 `claude-code-plugin/README.md` 检查。

## 4. OpenClaw（实验性）

1. 安装并启用：

   ```bash
   openclaw plugins install "<repo>/openclaw-plugin" --force --accept-capabilities
   openclaw plugins enable agent-notice
   ```

   注意：如果插件之前处于禁用状态，重新安装会保留禁用状态，第二步的 `enable` 不能省略。
2. 取得配网页地址并返回给用户：

   ```bash
   openclaw agent-notice url
   ```
   该命令会按需启动插件自己的 loopback setup-server 并打印带 `#cap=...` 会话能力的地址（本次 setup 服务运行期间有效）；配网页不再由 Gateway 路由提供。

3. 请求该 URL，确认返回的是 Agent Notice 配网页而不是 OpenClaw Control UI 兜底页：
   - 响应中包含 `name="passport-host"`；
   - 页面 `<title>` 是 `AI Passport · 配网`；
   - 如果命令失败或页面不是 Agent Notice，说明插件未加载、或在容器/远端 Gateway 中无法使用共享本机流程，不要报成功。
   - 不要再使用 `http://127.0.0.1:<gateway-port>/passport`：插件已不再在 Gateway 上注册该路由，以免把会话能力泄露给本机未经认证的调用方。

4. 把 URL 原样返回给用户，并说明需要在系统浏览器里完成 USB 配网。

## 5. Hermes（实验性）

1. 安装：

   ```bash
   hermes plugins install "<repo>/hermes-plugin"
   ```

   如果 CLI 不可用，把 `<repo>/hermes-plugin` 复制为 Hermes 用户插件目录下的 `agent-notice/`：原生 Windows 默认是 `%LOCALAPPDATA%\hermes\plugins\agent-notice/`，POSIX 默认是 `~/.hermes/plugins/agent-notice/`；设置了 `HERMES_HOME` 时使用 `%HERMES_HOME%\plugins\agent-notice/`（POSIX 为 `$HERMES_HOME/plugins/agent-notice/`）。确认对应数据根下的 `config.yaml`（原生 Windows 为 `%LOCALAPPDATA%\hermes\config.yaml`）的 `plugins.enabled` 包含 `agent-notice`，然后重启 Hermes。
2. Hermes 现在通过 Python setup-server 提供同一份 `/passport` 配网页（原生 Windows 使用 `%LOCALAPPDATA%\hermes` 数据根）。让用户在 Hermes 会话里执行 `/agent-notice setup`，或运行 `hermes agent-notice setup`；会返回带 `#cap=...` 的本地地址，需要完整交给用户。
3. 确认插件已启用并重启 Hermes；报告安装结果和设备是否已配置。仅当未配置设备且全机级首次引导 marker 尚未被占用时，首会话 hook 才会尝试自动打开配网页；否则用 `/agent-notice setup` 手动打开。没有配网时不要询问 Wi-Fi 密码。WSL2、Docker、Termux 和远端 Gateway 不支持本机共享配网，要明确告诉用户。

## 6. Codex

1. 在仓库根目录执行：

   ```bash
   node codex-plugin/install.mjs
   ```

   该脚本把本仓库注册为本地 Codex marketplace、安装 `agent-notice@agent-notice` 插件、授予插件 hook 信任，并清理旧版写在 `~/.codex/hooks.json` 里的 handler。安装完成后插件会出现在 ChatGPT 的插件页；如果没有看到，让用户重启 ChatGPT 应用。

   ChatGPT 桌面版也可以完全在界面里安装：**插件** → **添加** → **添加插件市场**，来源填 `<repo>` 的绝对路径；添加市场后在列表里点 **Agent Notice** 右侧的 **+**；进入插件详情页点**全部信任**；然后打开任意会话（新建或已有）发送消息。截图见 `codex-plugin/README.md` 的「手动安装」。

2. 在任意 Codex 会话（新建或已有）里发送一条消息；未配置且全机级首次引导 marker 尚未被占用时，安装后的首条 hook 事件会按全机器级 marker 自动在系统浏览器打开 `/passport` 配置页，让用户用 USB-C 数据线连接设备配网或保存地址。否则请用命令手动打开。之后想重新打开：

   ```bash
   node codex-plugin/setup-web.mjs --open
   ```

   也可以不用页面，做显式网络配对（只验证/保存已有 token，不修改设备端 token）：

   ```bash
   node codex-plugin/setup.mjs --url http://<device-ip>:8080
   ```

3. 配对不会自动写入宿主私有配置；写入的是共享 `~/.ai-passport.json`。`setup.mjs --clear` 只清除当前设备选择，保留已保存设备和 token。
4. 验证：真实 Codex 会话后，`~/.codex/agent-notice/state.json` 应存在并更新；如果没有更新，检查 `~/.codex/config.toml` 中 `[hooks.state."agent-notice@agent-notice:hooks/hooks.json:…"]` 是否带 `trusted_hash`（未信任的 hook 会被静默丢弃），并确认安装后重启过 ChatGPT。
5. 返回插件安装结果、设备配置结果和仍需用户完成的步骤。

---

## 回报

安装完成后，向用户简洁报告：

- 实际安装的宿主插件和使用的命令；
- 插件是否已启用；
- 配网页 URL（如果有）以及页面是否为 Agent Notice 页面；
- 设备是否已刷入兼容固件、完成 2.4 GHz Wi-Fi 配网并配对成功；任何一项未完成，都需要说明下一步用户要做什么；
- 任何失败或需要用户审批的错误信息。

完整步骤、设备 API、状态映射和排障见 [`docs/AGENT-GUIDE.md`](docs/AGENT-GUIDE.md)。

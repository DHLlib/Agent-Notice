# Agent Notice for Codex

把 OpenAI Codex 的会话状态推送到 FoloToy AI Passport 的实体看板。

**这是一个 Codex 插件包**：清单在 `.codex-plugin/plugin.json`，事件由随包的
`hooks/hooks.json` 采集，安装后在 ChatGPT 的插件页可见。仓库根目录的
`.agents/plugins/marketplace.json` 把它登记为本地 marketplace `agent-notice`。
不再向 `~/.codex/hooks.json` 写用户级 hook。

```text
Codex 插件 hooks
  → state.json
  → agent-notice daemon（5 秒心跳）
  → http://<device>:8080/api/v1/sessions
  → 看板：Codex/项目、会话、运行/完成/失败
```

状态机、看板协议、配置存储和设置服务器都复用 `packages/shared`，本插件只做 payload 映射、Codex 侧安装与配置页。

## 要求

- ChatGPT 桌面版（自带 Codex）或 Codex CLI 0.177+
- Node.js 18+（hook 命令用 `node`，必须能在 `PATH` 里找到）
- 已刷入固件 0.4.6+ 的 AI Passport，与电脑在同一 2.4 GHz 局域网（0.4.5+ 支持 8 个来源 / 16 个会话）

## 安装

在仓库根目录执行：

```bash
node codex-plugin/install.mjs
```

脚本依次：

1. 注册本地 marketplace（`codex plugin marketplace add <仓库根目录>`，已注册则跳过）；
2. 安装插件 `agent-notice@agent-notice`（已安装则跳过）；
3. 通过 Codex 自己的 app-server RPC 授予插件 hook 信任：`initialize` → `hooks/list` 取每个 hook 的 `key` 与 `currentHash` → `config/batchWrite` 写 `hooks.state.<key>.trusted_hash` → 再次 `hooks/list` 确认 `trustStatus == trusted`。**插件 hook 默认是 `untrusted`，Codex 会静默丢弃未信任的 hook**；ChatGPT 桌面版在插件详情页提供「全部信任」，CLI / 脚本用这份 RPC 等价地写信任；
4. 迁移：如果旧版曾把 handler 写进 `~/.codex/hooks.json`，把它们删掉（原文件备份为 `hooks.json.bak`），避免同一事件被触发两次。

脚本需要找到 `codex` 可执行文件；找不到时用 `CODEX_BIN` 指定路径。安装完成后插件会出现在 ChatGPT 的插件页；如果没有看到，重启 ChatGPT 应用。

## 手动安装（ChatGPT 桌面版）

不用终端也可以全部在 ChatGPT 桌面版里完成：

1. 打开**插件**页，点右上角**添加** → **添加插件市场**，来源填仓库的绝对路径（例如 `D:\Project\AI-passport\Agent-Notice`），点**添加市场**。

   ![添加插件市场](assets/install/01-add-marketplace.png)

2. 在市场列表里找到 **Agent Notice**，点右侧的 **+** 安装插件。

   ![安装 Agent Notice 插件](assets/install/02-install-plugin.png)

3. 安装完成后进入插件详情页，点**全部信任**，允许随包的 4 个 hook 运行。也可以稍后在**设置 → 钩子**里单独开关。

   ![全部信任 hooks](assets/install/03-trust-hooks.png)

4. 新建会话或继续一个旧会话，发送任意消息；仅当尚未配置设备且全机级首次引导 marker 尚未被占用时，安装后的第一条 hook 事件才会尝试自动打开 `/passport` 配置页；否则运行 `node codex-plugin/setup-web.mjs --open`。

   ![首次会话打开配置页](assets/install/04-open-setup.png)

> 截图中的项目列表来自开发机。插件版本 0.1.1 起，插件详情页会显示版本、开发者与 hook 数量。

## 卸载

ChatGPT 插件页或 `codex plugin remove` 的卸载只会移除 `[plugins."agent-notice@agent-notice"]` 和插件缓存，下面这些会留在本机：

- `[marketplaces.agent-notice]` 注册（marketplace 可以承载多个插件，Codex 不会判断能否一并删除）
- `[hooks.state."agent-notice@agent-notice:…"]` 信任记录
- `~/.codex/agent-notice/` 插件数据（旧设备配置、状态、daemon 文件）

用仓库里的卸载脚本一次清掉：

```bash
node codex-plugin/uninstall.mjs
```

它会停掉后台 daemon / 配置页服务、卸载插件、移除 marketplace、删掉信任记录、删掉插件缓存和 `~/.codex/agent-notice/`。它不会修改共享的 `~/.ai-passport.json`：设备选择、已保存地址和 token 仍可供其他宿主使用。只想保留旧版 `~/.codex/agent-notice/config.json` 时加 `--keep-data`；该选项仍会清理运行文件。

若要让本机停止使用该设备，可在配网页或运行 `node codex-plugin/setup.mjs --clear` 清除当前设备选择（已保存设备和 token 仍保留）。要彻底移除保存的 token，需先确认其他宿主不再使用，再编辑或删除共享配置中的对应条目，并通过 USB 重新生成或清除设备端 token。

## 配置设备

插件自带 `/passport` 配置页（`setup-web.mjs` + 生成到 `setup-page/` 的静态页面，页面与其它宿主的设置页同一份源）。

- **未配置且全机级首次引导 marker 尚未被占用时**，安装/更新后的第一条消息（新会话或旧会话里发都行）会在系统浏览器打开配置页：用 USB-C 数据线连接设备即可配网或保存设备地址；
- 想再次打开：在仓库根目录运行 `node codex-plugin/setup-web.mjs --open`；
- 也可以不用页面，做显式网络配对（只读验证 + 保存已有 token，不改写设备 token）：

```bash
node codex-plugin/setup.mjs --url http://<device-ip>:8080 [--token <token>]
node codex-plugin/setup.mjs --clear
```

设备配置保存在共享的 `~/.ai-passport.json`。插件不再在后台扫描 `/24` 或写
`~/.codex/agent-notice/config.json`；旧文件会被迁移并保留。`--clear` 只清除当前设备选择，
保留已保存设备和 token。环境变量必须成对使用；只设 URL 或只设非空 token 都视为半截覆盖/未配置并显示警告：

```text
AGENT_NOTICE_DEVICE_URL=http://<device-ip>:8080
AGENT_NOTICE_TOKEN=            # 设备没设 token 就留空
AGENT_NOTICE_NO_OPEN=1         # 跳过自动打开浏览器（CI / 测试用）
```

`CODEX_HOME` 覆盖 `~/.codex`，`AGENT_NOTICE_HOME` 覆盖数据目录 `~/.codex/agent-notice/`。
首次引导 marker 现在是全机器级的 `~/.ai-passport/onboarding.json`，避免同一台机器上的多个宿主各弹一次。

## 事件映射

| Codex 事件 | 看板状态 |
| --- | --- |
| `SessionStart` | 空闲（不上屏） |
| `UserPromptSubmit` | 运行中（橙色） |
| `Stop` | 完成（绿色） |
| `Interrupt` | 空闲（不上屏） |

- 会话标签：第一条 `UserPromptSubmit` 的 `prompt`，最多 11 个字符；之后不会覆盖。
- 项目名：`cwd` 的最后一段（`\` 与 `/` 都识别）。
- Codex 没有单独的错误事件，也没有 `SessionEnd`；`Stop` 之后按看板规则保留 15 分钟。

## 数据位置

```text
~/.codex/agent-notice/config.json     # 旧版 deviceUrl / token，只作迁移输入保留
~/.codex/agent-notice/state.json      # 会话状态
~/.codex/agent-notice/onboarding.json # 旧版宿主级记录（新引导用全机器级 marker）
~/.codex/agent-notice/daemon.pid      # 5 秒心跳进程
~/.codex/agent-notice/setup-web.json  # 配置页服务（运行时）
~/.ai-passport.json                   # 共享当前设备、已保存设备和 token
~/.codex/config.toml                  # [marketplaces.agent-notice]、[plugins."agent-notice@agent-notice"]、[hooks.state."…"] trusted_hash
~/.codex/hooks.json                   # 不再写入；旧版 handler 会被 install.mjs 清理
```

## 已知限制

- **Windows 上 hook 命令不能带引号**：Codex 按空格拆命令行且不剥引号；插件 hook 用 `node ${PLUGIN_ROOT}/hooks/agent-notice.mjs`，所以插件缓存路径（即用户目录）含空格时无法执行。
- **token 的环境覆盖**：若设置了 `AGENT_NOTICE_TOKEN`，Windows 后台启动会把必要环境写入随机临时 `.cmd`，启动后立即删除；文件存在期间，同账户的其他进程可能读取。`setup.mjs --token` 也会让 token 出现在命令行参数或历史中。优先使用配网页或共享配置；这些副本仍在同一 OS 账户威胁边界内。
- 没有错误事件，也没有 `SessionEnd`：`Stop` 无法区分成功和失败，插件无法把某次会话标成失败。
- 标签只能取首条 prompt；Codex hooks 不暴露会话标题。
- 子 Agent 的事件也会经过 hooks；目前无法区分，主会话与子会话会各自占一行。
- 安装插件后必须再跑一次 `install.mjs`（或等效的信任授予）——插件 hook 无法自签名信任。
- 修改插件目录里的任何文件都会改变 Codex 记录的插件内容哈希，使 hook 变回未信任；改完重新跑 `node codex-plugin/install.mjs` 即可。

## 实现说明：后台进程

daemon（5 秒心跳）和 `/passport` 配置页服务都必须在 hook 结束后继续运行。Windows 上 Codex 会把 hook 及其后代放进同一个 job：hook 里用 `detached: true` 直接 spawn 的子进程仍会被等到超时（`hook: … Failed`，耗时约等于 hook timeout）并随 job 一起杀掉。因此 `lib/background.mjs` 在 Windows 上先写一个 `.cmd` 包装脚本，再用 WMI 的 `Win32_Process.Create` 启动（`ShowWindow=0`，不弹 cmd 窗口；进程不属于 hook 的 job）；POSIX 仍然用 detached spawn。CI 在 Linux 上只验证共享代码和状态机，Windows 的这条启动路径需要在真机上验证。

## 测试

```bash
node --test codex-plugin/test/core.test.mjs
```

看板行为与其它宿主共用同一份 conformance 用例（`packages/shared/test/golden/codex.json`）；Codex 缺少的错误/结束分支会记录为 `supported: false`。

## 文件

```text
.codex-plugin/plugin.json   插件清单（名称、版本、interface、hooks 入口）
hooks/hooks.json            4 个事件 → node ${PLUGIN_ROOT}/hooks/agent-notice.mjs
hooks/agent-notice.mjs      hook 入口；读 stdin，写状态，必要时拉起 daemon；未配置且 marker 未占用时首次自动打开配置页
lib/core.mjs                payload → 统一事件；状态、配置、daemon 管理
lib/background.mjs          后台进程启动（Windows 走 WMI，POSIX 走 detached spawn）
lib/onboarding.mjs          未配置且 marker 未占用时，首次事件按全机级 marker 自动打开配置页
setup-web.mjs               /passport 配置页服务（shared/setup-server）
setup-page/                 配置页生成产物（build.mjs，勿手改）
setup.mjs                   显式网络配对 CLI（--url / --token / --clear / --status；不自动发现）
install.mjs                 marketplace 注册 + 插件安装 + hook 信任 + 旧版用户级 hooks 迁移
uninstall.mjs               卸载插件，并清理 marketplace、信任记录、缓存与插件数据
daemon.mjs                  thin launcher；5 秒循环在 shared/daemon.mjs
shared/                     由 build.mjs 从 packages/shared 复制（勿手改）
test/core.test.mjs          事件映射与标签/项目名规则
assets/install/             手动安装步骤截图（ChatGPT 桌面版）
```

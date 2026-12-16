# 共享设备配置、配对与 setup-server 方案

- 仓库：Agent-Notice
- 状态：历史设计基线（2026-12-15）；核心实现已落地，新流程的真实宿主/硬件端到端验收仍待完成
- 范围：六种宿主插件、setup-server、固件 HTTP/串口协议

本文整理讨论结论、整体审查发现的漏洞、已确认决策和默认项，保留设计语境。当前行为以 [`AGENTS.md`](../../AGENTS.md)、[`AGENT-GUIDE.md`](../AGENT-GUIDE.md)、共享代码和固件协议文档为准。

> **实现后偏离：** 当前固件版本为 0.4.6；通知队列满时返回 503，而不是丢弃旧通知；Hermes 原生 Windows 数据根为 `%LOCALAPPDATA%\hermes`；setup capability 在 setup 服务启动时生成，并在服务退出前有效，不是单次请求消费。

## 1. 目标与前提

目标：

1. 设备只配网一次；任何宿主都可能是第一个安装并完成配网的插件。
2. 同一台机器、同一个系统账户下的其他宿主安装后，不再需要 USB 或人工配对。
3. 局域网有多台 AI Passport 时，配置页能列出设备，并标明哪些设备需要 token。
4. 首次配网可选择是否为设备启用 token；不启用则同局域网机器无需 token 即可访问设备。
5. 配对成功自动发送测试通知；配对失败给出明确原因，不破坏本地配置。
6. 所有宿主共用同一份设备配置和同一套配对规则；五个 JS 宿主共用同一套 setup-server 实现，Hermes 使用协议和页面一致的 Python 适配（调研依据见第 15 节）。

前提与边界：

- 共享的是同一台机器、同一个系统用户下的 `.ai-passport.json`。不同机器各有自己的文件，不自动同步。
- 默认一台机器只有一个“活动设备”，该机器上的所有宿主都推送到它。每个宿主绑定不同设备不在本方案内。
- 局域网扫描按本机 IPv4 `/24` 进行；不承诺跨网段、IPv6 或 mDNS。
- 网页不能枚举 COM 口。必须由用户在页面上点击【识别COM】或【网络扫描】。
- Web Serial 需要 Chrome/Edge 及 `http://127.0.0.1` 安全上下文。DSH 内置 `app://` 浏览器不能用于 Web Serial。
- 共享场景只支持宿主、用户浏览器和 USB 设备在同一操作系统登录环境中运行；WSL、SSH/容器、远端 Gateway 等场景不会自动共享 USB 和用户目录，需要单独设计或明确不支持。
- 共享文件、多设备识别和 token 状态依赖带 `deviceId`/`tokenRequired` 的新固件。0.4.5 设备先通过现有独立刷机页/esptool（或 DSH 页面现有刷机入口）升级；宿主插件不新增刷机入口，未升级时明确提示不支持。
- 固件刷写要单独确认；本方案只定义要改什么，不代表已经刷入。

## 2. 术语

- **配网**：通过 USB 串口把 Wi-Fi 凭据写入设备，或通过串口修改设备 token。
- **配对**：在局域网里选定设备，验证身份和 token，把设备地址写入共享配置，并验证测试通知。
- **活动设备**：`.ai-passport.json` 中 `activeDeviceId` 指向的设备；所有宿主默认使用它。
- **已保存设备**：`.ai-passport.json` 的 `devices` 里记录过的设备，可以保留各自的 URL 和 token。
- **`deviceId`**：固件提供的稳定设备身份，建议使用设备 MAC。
- **`tokenRequired`**：设备当前是否启用了 HTTP token；只表示是否需要 token，不泄露 token。

## 3. 总体结构

```text
        ┌──────────────── 任一宿主插件 ────────────────┐
        │ 读取活动设备；启动配对内核；按需拉起 setup-server │
        └──────────────────┬────────────────────────────┘
                           │
                 ┌─────────▼──────────┐
                 │ ~/.ai-passport.json │
                 │ 活动设备 + 设备列表  │
                 └─────────┬──────────┘
                           │
              ┌────────────▼─────────────┐
              │ setup-server(按需启动)    │
              │ 页面 / 配对 / 扫描 / 测试  │
              └───────┬──────────┬───────┘
                      │          │
              Web Serial     服务端 HTTP
                      │          │
                 USB 设备     局域网设备（/24 扫描）
                      │
                WiFi / token（设备 NVS）
```

共享的是：

- `.ai-passport.json` 的格式和读写规则。
- 配对内核：设备解析、鉴权、局域网扫描、测试通知、token 状态机。
- JS 宿主的 setup-server HTTP handler；所有宿主统一的页面资源、协议和错误语义。Hermes 用 Python 实现同一协议，不共享 JS 进程代码。
- 页面与宿主通信的 API 契约。

**不把某一个宿主启动的常驻进程作为所有宿主共享的进程。** 原因：

- 各插件独立安装、升级、卸载，由一个插件目录托管常驻进程会在该插件升级/卸载后导致其他宿主失去服务。
- Hermes 的插件接口是 Python；它的安装器虽然通过 PM 管理 Node，但 Node 不是 Hermes 文档化的插件运行时（第 15 节）。不能把未文档化的 Node 调用当成跨宿主共享进程的基础。
- OpenClaw/Hermes 可能运行在远端或容器中，此时本机 USB 和系统浏览器不在同一侧。
- 一个进程服务多个宿主会引入版本协商、端口、PID 和升级时的所有权问题。

实现上，JS 宿主共享同一套 handler/配对内核，Hermes 使用协议一致的 Python 配对内核；各宿主按需启动自己的 loopback setup 服务，并用机器级锁和首次引导标记避免重复弹页、并发配对和重复测试。已确定不为 v1 设计跨宿主单例常驻服务；如果未来需要，必须先把服务安装到稳定位置并设计版本/租约机制，另立方案。

每个宿主按需启动的 setup 服务是独立实例，不承诺发现或复用另一个宿主正在运行的服务。它们通过机器级锁串行化配对和配置写入。不同宿主可能使用 8787、8788 等不同端口，而 Chrome 的 Web Serial 授权按 origin 记录；端口变化后用户需要在【识别COM】时重新选择串口。这是已确认的取舍；稳定 origin 只作为后续可选改进。

## 4. 共享设备配置

### 4.1 路径

默认路径是用户主目录下的 `.ai-passport.json`：

- Windows：`%USERPROFILE%\.ai-passport.json`
- macOS/Linux：`$HOME/.ai-passport.json`

代码必须用 `os.homedir()`，不能只依赖 `USERPROFILE`。测试和隔离环境需要允许环境变量覆盖路径，但不改变默认行为。

这个文件是每个系统用户一份，不是每台机器一份，也不是每个宿主一份。

### 4.2 结构

```json
{
  "version": 1,
  "activeDeviceId": "98:c3:77:f6:dd:a8",
  "devices": {
    "98:c3:77:f6:dd:a8": {
      "deviceUrl": "http://192.168.3.78:8080",
      "token": "",
      "firmware": "0.4.6",
      "lastSeenAt": "2026-12-15T22:00:00.000Z"
    }
  },
  "updatedAt": "2026-12-15T22:00:00.000Z"
}
```

规则：

- `token` 每个设备独立保存；没有 token 时是空字符串。
- 不保存 Wi-Fi SSID、Wi-Fi 密码、COM 口，也不保存串口权限信息。
- 不把 token 拼进 URL、日志或聊天内容。
- 原子写入；写入前校验 schema；文件损坏时进入错误状态，不自动当成“未配网”覆盖。
- 只有配对内核/setup-server 可以写入；宿主插件只能读取。迁移等特殊写入也必须走同一把文件锁。
- `version` 采用只增不改的兼容策略；读取到不支持的更高版本时拒绝写入并显示“配置版本不支持”，不能静默覆盖或降级写入。setup-server/API 也要带协议版本，配对前检查兼容性。
- 配置目录和文件在支持的系统上限制为仅当前用户可读写（POSIX 至少 0700/0600；Windows 需要验证用户目录 ACL 或显式收紧）。token 在主配置和 pending 文件中都是敏感数据，不能放到全局可读位置。
- `deviceId` 统一规范化为小写、冒号分隔的稳定 MAC（来自设备 eFuse/基础 MAC）；使用来自 health/串口的值前校验格式，不直接拿任意字符串当 JSON key。
- `activeDeviceId` 必须存在于 `devices` 中；若不存在，视为配置损坏或未选择设备，不猜测绑定。
- 文件里可以保存多台已配对设备，但宿主只使用 active 设备；切换设备必须是用户明确操作。
- 不支持给不同宿主绑定不同设备；需要时另行设计 override。

### 4.3 写入与恢复

使用进程间文件锁和原子替换；写入要持久化（写临时文件、flush/fsync 后 rename，按平台能力实现）。并发启动多个宿主时不能产生半个 JSON 或丢失 token。

首次配网、token 生成/清除、切换活动设备都必须有明确的提交顺序。token 已经写入设备但配置文件还没写入时，不能让设备 token 永久丢失。设计中增加版本化事务记录，例如：

```text
~/.ai-passport/pending/<txId>.json
```

记录至少包含：`version`、`txId`/nonce、`deviceId`、目标 `deviceUrl`/IP、操作类型（设置 token / 清除 token / 配网 / 切换活动设备）、阶段（intent / device-written / tested / committed）、创建与更新时间、owner、租约截止时间和 token。

规则：

1. 在向设备写入 token 前先持久化 intent 记录，再让页面通过串口写入设备；整个流程持有机器级租约/锁并心跳。
2. 同一设备只允许一个未完成事务；提交和删除 pending 使用幂等操作。事务按 deviceId 或事务 ID 分文件，不能由多个宿主互相覆盖。
3. 跨 Node/Python 使用一致的锁协议、stale 锁超时和清理规则；不能只依赖内存锁。
4. 页面中断或宿主退出时，下次启动通过 health/auth 探测设备当前 token 状态，再决定恢复、提交或取消；不能只看 pending 文件就丢弃。
5. 未向设备写入时可以取消；已经写入但状态不明的 token 必须保留给用户复制或要求通过 USB 重新验证，不能静默清除。
6. pending 记录权限和清理规则与主配置相同；不能把未完成生成的 token 只留在浏览器内存里。

### 4.4 旧配置迁移

现有各宿主有自己的配置位置；除了固定路径，还要按各宿主实际支持的环境变量覆盖查找：

- DSH：DSH credential record `passport-dsh/device`
- Kimi Code：`~/.kimi-code/agent-notice/config.json`（可被 `KIMI_CODE_HOME`、`AGENT_NOTICE_HOME` 覆盖）
- Claude Code：`~/.claude/plugins/data/agent-notice/config.json`（可被 `CLAUDE_CONFIG_DIR`、`CLAUDE_PLUGIN_DATA`、`AGENT_NOTICE_HOME` 覆盖）
- Codex：`~/.codex/agent-notice/config.json`（可被 `CODEX_HOME`、`AGENT_NOTICE_HOME` 覆盖）
- OpenClaw：`~/.openclaw/agent-notice.json`（可被 `OPENCLAW_HOME` 覆盖）
- Hermes：`HERMES_HOME` 下的数据根，未设置时 POSIX 为 `~/.hermes`、Windows 为 `%LOCALAPPDATA%\hermes`；现有 `hermes-plugin` 代码默认写 `~/.hermes/agent-notice.json`，在原生 Windows 可能不是 Hermes 实际数据根，需要核对并迁移。

迁移规则：

1. 由机器级迁移协调器（配对内核，以及当前宿主适配器上报的私有旧配置）在文件锁内执行，不能由每个宿主各自导入；第一个宿主写入共享文件后，其他宿主的旧 token 不能被永久忽略。
2. `.ai-passport.json` 存在且迁移已完成时，它对持久化设备配置是唯一权威来源，不回退到旧的宿主配置；带显式覆盖的宿主按第 7 条处理。
3. 迁移时扫描所有可读的旧文件位置，包括各宿主的标准路径和环境变量覆盖路径。DSH 的 credential store、其他升级后宿主才能读到的环境路径，由对应适配器启动后通过受控迁移入口补交。迁移状态使用机器级 marker；在用户确认完成或已升级宿主都完成上报之前，迁移保持打开，后续宿主仍可补充旧配置，但不能覆盖已有 active 设备或已确认的 token，冲突必须交给用户。
4. 多份旧配置按设备去重；尽可能通过 health 或串口取得 `deviceId`。如果出现多个设备或多个冲突 token，不自动决定活动设备，打开选择页面让用户确认。
5. 旧配置迁移后不自动删除，作为回滚保留；新版适配器不再写回旧位置。
6. 旧插件版本可能继续写旧文件；这是混合版本风险，升级说明中要明确所有宿主都应升级。
7. `AGENT_NOTICE_DEVICE_URL` / `AGENT_NOTICE_TOKEN` 必须作为完整绑定使用：只要 URL 被环境变量覆盖，token 也必须由环境变量给出，或先探测目标设备的 `deviceId` 并确认匹配，绝不能拿共享文件里另一台设备的 token 发送。建议废弃只有 URL 没有 token 的覆盖方式；带 override 的宿主跳过共享自动配对，也不通过 setup 页面修改覆盖。

旧固件没有 `deviceId` 时，迁移条目可能只能以 URL 作为弱身份。必须标记这种弱身份，不能在未确认设备身份时把 token 自动发给它；完整功能需要新固件。

## 5. 固件与协议变更

### 5.1 必要字段

`GET /api/v1/health` 保持无认证，因为局域网扫描和列表需要它。增加：

```json
{
  "device": "AI Passport",
  "apiVersion": 2,
  "deviceId": "98:c3:77:f6:dd:a8",
  "tokenRequired": true,
  "tokenState": "set",
  "firmware": "0.4.6"
}
```

串口 `ping` 或 `wifi.status` 也返回 `deviceId` 和 `tokenRequired`，让首次配网页面在设备还没联网时就能确定身份和 token 状态。

需要显式定义接口能力（例如 `apiVersion` 或 `capabilities`），客户端至少能区分“旧固件没有该字段/接口”和“字段存在且值为空”。`deviceId` 使用规范化后的稳定 MAC；`tokenRequired`/`tokenState` 必须能区分无 token、已启用 token 和 token 存储读取失败，不能把读取失败报告成“免 token”。

建议约定 `tokenState` 至少包含 `none`、`set`、`error`：`none` 表示无 token 且开放，`set` 表示启用，`error` 表示存储读取失败；`error` 时 `tokenRequired=true` 且鉴权接口返回 503。

### 5.2 token 鉴权检查

建议增加一个受 `X-Passport-Token` 保护的只读端点，例如 `GET /api/v1/auth`：

- token 正确或设备未启用 token：200
- token 错误：401
- token 存储读取失败等内部错误：503，不能返回 200 或把它当成 token 错误

理由：`/api/v1/notify` 有可见副作用，会入队并可能上屏。不能用它做每次启动鉴权，否则会产生大量测试消息。正式配对仍可以在鉴权成功后发送一次测试通知。

如果不接受新增端点，则只能用 notify 作为配对验证；此时必须把自动测试限制在实际配对事件，不能在每次宿主启动、每次心跳都发。

`/api/v1/notify` 返回 202 只表示“已入队”，不表示屏幕一定已经显示。当前固件在队列满时会丢弃最旧通知并仍返回成功，`503` 分支基本不可达；因此 UI 不能承诺能区分“队列满”。如果要求区分，固件需要返回被丢弃/队列满标记（或改为队列满返回失败）。配对成功应以鉴权成功和配置提交为准，测试通知作为后续尽力而为的动作。

### 5.3 token 写入与清除

- 首次生成的 token 通过现有串口 `config.set` 写入。生成使用密码学随机数（例如 32 随机字节 → base64url 43 字符），固定格式，不依赖浏览器的 `Math.random`。
- 明确最大长度和字符集：当前 `s_token[80]` 的上限是 79 字节，`config.set` 必须校验长度和允许字符集并拒绝超长/非 ASCII/非法值，不能依赖 `copy_text` 静默截断。生成 token 固定长度，手动 token 也按同一上限校验。
- 建议增加显式 `token.clear` 串口命令，不依赖空字符串在 NVS/`nvs_get_str` 中的语义；清除后设备 `tokenRequired=false`，同局域网无需 token 即可访问。
- token 存储在 NVS 时，`ESP_ERR_NVS_NOT_FOUND` 才表示“无 token”；其他读取错误必须 fail-closed（对外表现为需要 token/内部错误，保护接口返回错误），不能把 `s_token` 清空后让设备变成免 token。现有 `nvs_load_str()` 清空输出、`load_token()` 忽略返回值的 fail-open 行为要修。
- token 比较避免不必要的 leak/日志；HTTP header 和串口 JSON 中的 token 要严格校验编码。

### 5.4 NVS 被清除但本地仍有配置

完整刷写合并镜像会清空 NVS，但不会删除用户的 `.ai-passport.json`。之后可能出现：

- `deviceUrl` 仍然存在，但设备没有 Wi-Fi、没有 IP；
- `token` 仍然存在，但设备 `tokenRequired=false`；
- 设备在局域网中完全不可见，直到重新走 USB 配网。

因此**文件存在时仍必须始终提供【识别COM】**，不能把 NETWORK SCAN 作为唯一入口。重配后需要重新检查 token 状态，并处理“本地有 token、设备开放”的安全降级提示。

### 5.5 兼容性

完整的多设备列表、`deviceId` 匹配和 token 状态标记依赖新固件字段。

旧固件下的降级行为：

- 列表无法可靠标记 `tokenRequired`，显示“未知/需升级固件”。
- 没有 `deviceId` 时只能按保存的 IP 做弱匹配；多设备时不能安全自动配对。
- 固件至少要在串口和 health 中提供 `deviceId`/`tokenRequired`；只有能读到这些字段的版本才按正常流程使用，否则提示升级固件。
- 不把 `/api/v1/health` 改成 token 保护，否则扫描和列表无法工作。
- 客户端对缺失字段、`/api/v1/auth` 返回 404 或未知 `apiVersion` 应归类为“固件不支持”，不能显示成 token 错误或诱导用户重置 token。
- 0.4.5 设备没有这些字段，不能使用新的配对能力。已确定的升级方式是由用户在插件外升级固件（独立刷机页/esptool，或 DSH 页面现有的刷机入口）；宿主插件不新增刷机入口。旧固件需要明确提示“不支持/请先升级”，不能伪装成可用配对页。如果以后要求每个宿主都能直接刷机，再单独统一 flasher。

### 5.6 测试通知的语义和幂等

- 配对成功不等于测试通知一定可见：当前 `/api/v1/notify` 的 202 只承诺入队，队列满时会丢最旧通知。
- 测试通知应只在配对事件或用户显式操作时发送；超时后的自动重试可能产生重复测试并挤掉用户通知，不能对结果不确定的请求自动重试。
- 如需严格幂等，可给测试通知加事务/幂等标识，或由服务端只在本地记录发送状态，不依赖设备重复消费。

## 6. token 模型

### 6.1 首次配网

首次配网页在 `识别COM` 成功后，根据设备返回的 token 状态显示操作。**设备原本已有 token 时必须显式选择动作；不能用“未勾选生成”暗示清除：**

```text
设备当前没有 token：
  [ ] 为设备生成配对 token         不勾选 = 保持开放访问

设备当前已有 token：
  ( ) 保留现有 token                  需要输入当前 token 验证，成功后写入本机
  ( ) 重新生成 token                  旧 token 全部失效
  ( ) 清除 token                      设备变成开放访问
```

语义：

- 生成/重新生成：由 setup-server 使用密码学随机数生成 token，先写入 pending 记录，再让页面通过串口 `config.set` 写入设备，设备确认后提交到 `.ai-passport.json`；成功后页面显示一次并提供复制（不写入 localStorage）。重新生成会令其他机器的旧 token 失效，需要明确警告。
- 保留现有：不修改设备 token。用户必须提供当前 token 供服务端验证；验证成功后保存到本机。如果用户无法提供，只能重新生成、清除或取消，不能把“保留”伪装成已配对。
- 清除：通过显式的 `token.clear` 串口命令完成，不依赖空字符串的 NVS 语义。提示同局域网内其他机器无需 token 即可连接，并警告这是安全降级。
- 设备原本没有 token 时，保留原始“是否生成 token”复选框：不勾选表示保持开放访问。设备原本有 token 时，不设隐式默认；必须显式选择保留、重新生成或清除，绝不把“不勾选生成”当作清除；已有 token 且未做选择时页面不能提交。

token 写入顺序应放在 Wi-Fi 配置成功之后、保存文件之前；失败或中断时由 pending 记录保护。

串口 token 操作在首次配网和恢复流程中都适用；网络扫描/Pair 只能使用设备已有 token，不能通过局域网生成或清除 token。

### 6.2 其他机器

`.ai-passport.json` 是本机文件，不会被其他机器读取。因此：

- 无 token 设备：其他机器的配置页点击【网络扫描】后，可以在列表中选择并配对，不需要输入 token。
- 有 token 设备：其他机器没有这个文件，不能自动拿到 token，需要用户输入；配对成功后，该机器自己的 `.ai-passport.json` 再保存该设备的 token。
- 同一台机器的多个宿主共享 active 设备，无需每宿主配置 token。

“同局域网自由连接”指无需 token 授权，不自动等于“零点击自动绑定”；在有多台设备时，仍应由用户在设备列表里明确选择。

### 6.3 自动填充 token 的安全规则

token 按设备独立。不能把 A 设备的 token 自动发送给 B 设备。

- 选中设备的 `deviceId` 与本地文件里已保存的条目一致时，才可以自动使用该条目的 token。
- 选中另一台设备时，不自动填充其他设备的 token，要求手动输入。
- 自动尝试失败后提示手动输入；手动输入又返回 401 时继续提示，不自动循环重试。
- 推荐由服务端在内部使用本地保存的 token 发起鉴权，页面只显示“已使用本地保存的 token”，不把 token 返回给 DOM。这样“自动填充”在行为上等价，但避免同机其他进程通过 HTTP 读到 token。
- 宿主设置页/健康接口/Agent 工具不返回 token。已保存 token 的查看/复制只能是用户在 setup 页面上的显式操作，并使用短时/单次会话能力授权；不能通过通用 GET 配置接口暴露。
- 如果坚持把明文 token 填进页面输入框，需要接受同机本地进程或其他系统账户可通过回环 HTTP 读取 token 的风险（见 7.2）。

### 6.4 token 不一致与异常

`deviceId` 一致只证明设备身份；必须再做受 token 保护的操作才能证明鉴权。

四种主要状态：

| 本地 token | 设备 `tokenRequired` | 行为 |
|---|---|---|
| 空 | false | 免 token，健康检查/测试正常 |
| 非空且正确 | true | 配对成功，发送测试消息 |
| 空 | true | 要求用户输入 token；也可通过 USB 重新生成 |
| 非空但错误 | true | **token 不一致**：提示重输或 USB 重置，不覆盖本地配置 |

另外：

- 设备 `tokenRequired=false` 但本地有 token：属于设备已开放/安全降级，不应静默当作普通成功。提示用户选择“接受开放模式并清空本地 token”或“通过 USB 重新启用 token”。
- 设备报告 token 存储读取失败（例如 NVS 错误）：属于内部错误/fail-closed，不能当成“免 token”，也不能引导用户仅重输 token；应提示固件存储故障并通过串口清除/重写或修复。
- 自动重新生成/清除设备 token 不能作为错误恢复手段，因为会悄悄影响其他机器和现有安全策略；必须由用户明确操作。
- 设备 token 无法从设备读回。用户忘记 token 时只能通过 USB 重新生成/清除，或从原来保存的机器/文件取回。

token 不一致的完整状态机见第 8、9 节。

## 7. setup-server 接口与安全

### 7.1 页面和 API

setup-server 只绑定 `127.0.0.1`，按需启动，不暴露局域网。页面通过同源 API 调用服务，服务端负责扫描设备、发测试通知和写配置文件；浏览器不直接请求其他局域网设备的 HTTP。

建议的 API 角色（名称可在实现时调整）：

| API | 用途 |
| --- | --- |
| `GET /passport/api/health` | setup-server 存活、协议版本、配置状态 |
| `GET /passport/api/config` | 读取活动设备和已保存设备元数据；不返回明文 token |
| `POST /passport/api/scan` | 用户点击网络扫描后，扫描本机 `/24` 并返回所有候选设备 |
| `POST /passport/api/pair` | 对指定 `deviceId` 验证 token（可由服务端使用本地保存 token）、发送测试、成功后写入配置 |
| `POST /passport/api/provision/intent` | 建立一次性 USB 配网会话和 pending 记录，记录将写入设备的 token 操作 |
| `POST /passport/api/provision/complete` | 设备串口操作完成后，在会话限定的私有地址内提交配置 |
| `POST /passport/api/token/reveal` | 用户显式确认后临时显示/复制已保存 token；要求短时会话能力和单次使用 |
| `POST /passport/api/close` | 结束 setup-server |

所有候选设备原则上必须由服务端扫描得到，不能接受页面传入任意 IP/CIDR，避免 setup-server 被当成局域网探测代理。唯一例外是通过 USB 串口获得 IP 的首次配网：页面在已建立的 provisioning 会话内提交该 IP，服务端校验它是同网段的私网 IPv4、端口 8080，并绑定串口确认的 `deviceId`；该会话有短有效期、单次使用和速率限制。

### 7.2 安全要求

现有共享 setup-server 的 API 没有统一的 Origin/CSRF 校验；现有和新增的 scan、pair、token 写入等接口都必须补上。同时要明确：**Origin/CSRF 只防浏览器跨域，不构成对本机其他进程或其他系统账户的鉴权。**

- 只监听回环地址。
- 校验 `Host` 和 `Origin` 只允许 `127.0.0.1`/`localhost` 的当前服务 origin。
- 对写操作使用随机 CSRF token，页面 HTML 注入，请求必须携带；不能只依赖“浏览器跨域拿不到响应”。
- setup-server 为每次启动/会话生成高熵临时能力密钥，仅在打开浏览器时通过不落日志的 URL fragment 或一次性通道交给页面，页面通过 header 携带；API 除静态页面外都要求该能力，设置短有效期和单次使用。不能靠“本地同源”假设当成鉴权。
- 不接受 `text/plain` 等简单请求伪装；体大小有限制。
- CSP、`X-Content-Type-Options: nosniff`、`no-store`。已有规则继续保留。
- 扫描接口做并发限制和超时；扫描目标由服务端从本机网络接口决定，不允许页面传入任意目标。
- 扫描范围要排除或提示 VPN/虚拟网卡；不能默认扫描用户并不想暴露的工作网段。
- 不记录 token、串口数据、Wi-Fi 密码；日志中脱敏。
- 已保存 token 不通过通用配置 API 返回；自动配对由服务端内部完成。必须查看/复制时，使用显式用户操作、单次会话能力和短有效期。首次生成的 token 只交付给带会话能力的页面用于串口写入。
- 宿主设置页/Agent 工具不得向用户或模型展示 token。同一 OS 账户下的恶意进程和宿主插件可以读取用户目录里的 token 文件，这是本方案不试图防住的边界；要防止的是其他 OS 账户、网页 CSRF/DNS rebinding、把 token 发给错误设备以及日志泄露。

### 7.3 浏览器与串口

- 【识别COM】只能由用户点击，点击后浏览器弹出原生串口选择器；页面无法预先列出所有 COM 口。选中端口后再发 `@PASSPORT ping` 验证设备。
- 【网络扫描】同样由用户点击；由服务端执行 `/24` 扫描，返回带 `deviceId`、`tokenRequired`、固件版本的列表。
- COM 授权是按 origin 记录的。v1 不保证跨宿主复用 setup-server；8787 被占用或其他宿主启动服务后端口可能顺延，origin 变化会导致 Web Serial 已授权端口失效，用户需要在【识别COM】时重新选择串口。页面应始终使用一个规范化地址（例如 `http://127.0.0.1:<port>`），不要混用 `localhost` 和 `127.0.0.1`。要消除这一限制需要设计稳定的用户级服务/注册表。
- 自动打开浏览器时优先尝试 Chrome/Edge；默认浏览器不支持 Web Serial 时，要明确提示并允许复制 URL。无桌面会话时只输出 URL。
- 首次安装页面的自动打开、文件缺失时的自动打开，都需要全机器级 marker，避免每个宿主各弹一次。默认在未配置状态下首次自动打开一次；之后从设置/命令手动打开。

## 8. 配对状态机

建议至少区分这些状态：

```text
unconfigured                没有配置文件
resolving                   读取配置、探测活动设备
device-offline              保存的地址不可达
device-found-auth-ok        身份匹配，token 可用
device-found-token-required 身份匹配，设备需要 token，本地为空
device-found-token-invalid  身份匹配，token 被拒绝（401）
device-found-device-open    身份匹配，设备未启用 token，本地仍有 token
device-changed              IP 变化，需要按 deviceId 更新
ambiguous-devices           多设备且没有可靠身份
config-corrupt              配置文件损坏或不支持版本
pending-token               串口写 token 进行中，等待提交
device-token-storage-error  设备 token 读取失败；保护接口返回内部错误，不能当作开放
firmware-unsupported        缺少能力字段或鉴权端点返回 404；应提示升级固件
```

关键规则：

- `device-found-auth-ok` 才能更新 IP/token 并视为已配对。
- `device-found-token-invalid` 保留原文件，不自动改 token、不自动换设备、不自动重复请求。
- `device-found-device-open` 是安全降级状态，不静默清空本地 token，必须提示用户确认。
- 多设备时，只有 `deviceId` 匹配才自动接管；没有稳定身份时不自动选择。
- 活动设备切换必须明确写入文件；不能因为在旁边扫描到另一台免 token 设备就自动切换。
- 所有宿主共享 active 设备。其他宿主收到 401 时应该提示并引导到 setup 页面，不能自行删除配置或反复重试。
- 写文件只在成功或用户明确确认的转移里发生；pending 状态例外，必须先持久化。

## 9. 主要流程

### 9.1 首次配网（文件不存在）

1. 用户安装任一宿主插件；宿主在首个可用加载事件（安装事件或首个会话事件）调用配对内核，并先提交各宿主旧配置作为迁移输入（如果存在）。
2. 内核发现持久化配置里没有可用设备，启动 setup-server 并（在有图形桌面时）打开页面；全局引导标记显示已经提示过时不再重复弹页，用户仍可从宿主设置或工具手动打开。如果旧配置迁移得到唯一设备，则直接按 9.3 解析，不要求重新配网；迁移得到多个候选时进入选择页面。
3. 页面显示【识别COM】和【网络扫描】；此时不要求先填 Wi-Fi。
4. 用户点击【识别COM】，在浏览器串口选择器里选设备；页面发送 `ping`，取得 `deviceId`、`tokenRequired`、`tokenState` 和能力版本。
5. 页面显示 Wi-Fi 表单和 token 操作；根据设备当前 token 状态按 6.1 选择保留、重新生成或清除。只有设备验证通过后才允许提交。
6. 用户输入 2.4 GHz Wi-Fi 的 SSID 和密码；页面直接通过 Web Serial 发送 `wifi.set`，不把密码发给 setup-server。
7. 设备返回 IP；按选项保留、生成或清除 token：先把 token/操作写入 pending 记录，再通过串口 `config.set` 或 `token.clear` 写入设备。页面把串口返回的 IP 提交到本次 provisioning 会话，服务端校验私网地址和 `deviceId` 后接受。
8. 提交 `.ai-passport.json`：保存 active 设备、地址、token；清理 pending。
9. setup-server 通过 HTTP 做健康检查和 token 鉴权；成功后发送一次测试通知（尽力而为，不把“可见”作为配对成功条件）。
10. 页面显示结果。失败时保留已提交的配置；未完成的 token 操作保留 pending 记录，给出重试入口，不自动重新生成 token。

文件不存在但设备其实已经在局域网可达时，用户仍可选【网络扫描】走第 9.2 节；首次配网与网络配对不是互斥流程。

### 9.2 网络扫描与设备列表

1. 用户点击【网络扫描】。
2. setup-server 扫描本机各 IPv4 接口所在 `/24`，请求 `/api/v1/health`，只接受 `device: "AI Passport"`。
3. 页面显示所有结果：IP:端口、deviceId（可截短展示）、固件版本、当前/需要 token/免 token/未知/状态读取错误。
4. 用户选择一台设备：
   - 如果选中的设备 `deviceId` 与本地保存的设备一致，服务端可以使用该设备的本地 token 自动尝试（不把 token 返回给页面）；
   - 其他设备不自动带出 token，要求用户输入；
   - 设备报告 token 存储读取错误时，不能当作免 token，也不能直接进入普通配对；
   - 设备 `tokenRequired=false` 时不要求 token；
   - token 手动输入后先做鉴权检查。
5. 鉴权成功：
   - 如果是新设备，加入 `devices`；
   - 如果用户确认把它设为当前设备，更新 `activeDeviceId` 和地址；
   - 发送测试通知（尽力而为，不把可见性当作配对成功）；
   - 鉴权失败时不写文件，保留手动输入入口。
6. 如果存在多台候选设备，未选择/未鉴权前不自动改 active 设备。

### 9.3 文件存在时的启动检查

1. 宿主读取 active 设备并探测保存的 `deviceUrl`，验证 `/health` 和 `deviceId`。
2. 身份匹配后，用已保存 token 做只读鉴权检查（不产生通知）。
3. 成功则宿主开始/继续推送。**是否再次发送测试通知**要与“配对事件”区分：配对完成时自动发送；普通启动/心跳不应重复发送。接口缺失、404 或未知 `apiVersion` 应显示固件不支持，不能按 token 错误处理。
4. 保存 IP 失效且设备 ID 可用时，不自动切换到其他设备；提示用户打开配置页并点击【网络扫描】，按 `deviceId` 重新匹配，成功后更新 IP。
5. 已确定不做后台自动 `/24` 扫描：文件存在但保存 IP 失效时，由用户点击【网络扫描】触发，避免每次安装都扫描网段。

### 9.4 token 不一致

1. health 确认 `deviceId` 一致，本地 token 非空，设备 `tokenRequired=true` 且 token 状态可读取。
2. 静默鉴权检查返回 401（不是 404、503 或超时）。
3. setup-server 显示“同一设备但 token 无效”，保留文件，不写回。
4. 用户可选：
   - 手动输入新 token；校验通过后更新该设备 token 和地址，并发送测试；
   - 连接 USB，点击【识别COM】验证同一 `deviceId` 后重新生成 token 或清除 token；
   - 取消，保持状态。
5. 重新生成 token 要警告其他机器/其他保存副本会失效；清除 token 要警告设备变开放。清除必须通过显式 `token.clear`，不能用“不生成”隐式触发。
6. 输入错误 token 产生 401，不算测试成功；超时或 503 不等于 token 错误。

### 9.5 设备已关闭 token（本地有 token）

1. health 显示 `tokenRequired=false`，本地条目有非空 token。
2. 先做无 token 可达性检查；设备可能访问正常。
3. 显示安全降级警告，要求用户选择：
   - 接受当前开放模式，把本地 token 更新为空；
   - 通过 USB 重新启用 token；
   - 暂不处理，但保留明显警告。
4. 不自动把 token 发给其他设备，不自动忽略安全状态。

### 9.6 完整刷写/清空 NVS 后重新配网

1. 设备离线，但 `.ai-passport.json` 可能仍然存在且包含旧 IP/token。
2. 用户可从设置/工具打开配置页，页面必须仍提供【识别COM】。
3. 通过串口识别设备后，可重新写入 Wi-Fi；token 操作按 6.1 的状态显示生成/保持开放或保留/重新生成/清除，不因“不勾选”而误清除已有 token。
4. 更新活动设备的 `deviceUrl`/token；如果设备被清除而用户未重新启用 token，进入“设备开放”提示。
5. 不能因为文件存在就拒绝 USB 重新配网。

### 9.7 其他异常

- 配置文件损坏：显示错误，不自动进入首次配网；提供修复/重新配对入口。
- 多宿主并发：使用文件锁和租约；只有一个配对流程能提交；自动打开和自动测试有全局标记。
- setup-server 崩溃/关闭：宿主可重新拉起；pending 记录保留。
- 用户手工编辑文件：按 version/schema 校验；无效字段不静默丢弃。
- 固件不支持新字段或鉴权端点：显示升级指引并提供实际升级入口，不把它当 token 错误。
- 迁移尚未完成：保留迁移 marker；后续升级的宿主继续通过受控入口补充旧配置，不覆盖 active/已确认 token。

## 10. 页面要求

- 始终有两个明确按钮：【识别COM】和【网络扫描】。文件是否存在不改变按钮可用性。
- 【识别COM】旁说明“点击后由浏览器弹出串口选择器，页面无法自动列出 COM 口”。
- 串口识别通过前，Wi-Fi/token 表单不可提交。
- token 管理只通过 USB 串口，首次配网和恢复流程都可以进行；网络配对只接受设备已有 token，不能通过局域网直接给设备生成/清除 token。要启用、更换或清除设备 token，必须连接 USB。
- 设备无 token 时保留原始“是否生成 token”复选框（不勾选 = 保持开放）；设备已有 token 时必须显式选择保留、重新生成或清除，不能使用隐式默认值。网络发现/配对全流程对设备端 token 只读。
- 设备列表展示 `tokenRequired` 标记，并区分“当前设备”“已保存”“未知（旧固件）”“token 读取错误”。
- token 输入：仅对同一 `deviceId` 使用本地已保存 token 由服务端代配对（推荐不返回给页面）；其他设备要求手动输入；失败后保留手动入口。用户界面应说明“已使用本地保存的 token”或“token 不一致”，而不是显示明文 token。
- 已保存的 token 只能由本机 setup 页面在用户显式操作下临时查看/复制，要求带会话能力的短时权限；不能通过通用配置 API、宿主工具或日志返回。
- 明确警告：
  - 无 token 设备可被同局域网其他机器访问。
  - 重新生成 token 会让其他机器上的旧 token 失效。
  - 清除 token 会把设备变成开放访问。
- 测试结果区分鉴权/提交成功与测试通知结果；当前固件队列满会丢最旧通知并仍返回成功，因此不要把 HTTP 202 说成屏幕一定显示，也不能承诺区分“队列满”，除非固件增加相应返回。
- 页面应显示 setup-server 协议版本和固件兼容性提示；旧固件不支持 `deviceId`/`tokenRequired`/鉴权端点时不能假装具备完整列表能力。
- setup 页面使用每次启动的会话能力访问 API；token、Wi-Fi 密码不进入 URL query、localStorage 或日志。
- 页面不写日志中的 token、Wi-Fi 密码；Wi-Fi 密码输入框成功后清空。

## 11. 宿主集成

| 宿主 | 当前实现 | 本方案需要的改动 |
| --- | --- | --- |
| DSH | 目前有一个进程内 loopback setup 服务（临时修复），配置存 credential record | 改为共享配对内核/共享 handler；读写 `.ai-passport.json`；迁移 credential record；保留设置页入口和工具 |
| Kimi Code | 独立 setup-server，配置在 `~/.kimi-code/agent-notice/config.json`，首次 SessionStart 自动打开 | 改读共享文件；移除/改造自动发现；确保未配置时也能拉起配对流程；迁移旧配置 |
| Claude Code | 同上，路径在 `$CLAUDE_PLUGIN_DATA` | 同上 |
| Codex | 独立 setup-server，hook 首次自动打开，配置在 `~/.codex/agent-notice/config.json`，已有 `/24` 自动发现 | 改为共享配置/配对内核；取消自动选设备；迁移旧配置 |
| OpenClaw | Gateway 上插件路由，多设备时未处理，Node 宿主 | 改为共享配对或使用共享 handler；移除独立自动写入；说明 Gateway 远端场景限制 |
| Hermes | Python 插件（hook、工具、斜杠命令/CLI 命令）；没有配网页，自动发现写本机配置文件 | 用 Python 实现协议兼容的 setup-server（调研结论见第 15 节）；共享页面源和 API 契约；增加命令/首会话入口；去掉自动发现写入；迁移旧配置 |

通用要求：

- 宿主不得自行扫描多个设备后任选一台写入配置。所有配对由 setup-server/共享配对内核驱动。
- 宿主每次使用设备配置时都应读取共享文件的 active 设备，不能只在启动时缓存一次。文件变化后，后台推送进程要能重新读取。
- 未配置时宿主不能提前退出或跳过 setup 流程；现有 daemon “没有配置就退出”的行为需要调整。
- 宿主对 `AGENT_NOTICE_DEVICE_URL`/`AGENT_NOTICE_TOKEN` 的归一化必须改成完整覆盖语义；现有把 env URL 和文件 token 分开取值的实现会让 A 设备的 token 被发到 B 设备，需要修复并增加回归测试。
- 首次引导由各宿主在最早可执行时机调用（插件加载/注册或首个会话 hook）。Kimi/Claude/Codex 这类只有 hook 的宿主无法保证“安装瞬间”启动，只能保证首个会话事件；Codex 安装脚本可以额外提前拉起。
- 后台 setup-server 必须从 hook/工具进程中脱离并独立存活；Windows 上要沿用或统一现有 detached/WMI 启动方式（Codex 已专门处理 hook job 会杀掉子进程的问题），并且不能阻塞 hook。其他宿主在实现时必须逐个验证，不能只假设 `spawn` 可用。
- 没有图形界面的宿主只打印/返回 URL，不弹浏览器。
- OpenClaw/Hermes 若在远端运行，则 `%USERPROFILE%` 和 USB 都不在用户本机，本方案不成立；要么要求宿主本机运行，要么单独做远端配对页面（不在本方案内）。
- WSL、SSH 远端、容器中的 Claude Code、Codex 等也存在同样问题：文件系统、USB 和浏览器不在同一侧。实现时至少检测并明确拒绝/提示，不要静默创建不可用的共享文件。
- Hermes 原生 Windows（Windows 10/11）是 Tier 1 支持，可以作为 Python setup 适配的目标环境；Hermes 的 WSL2、Docker、Termux 和远端 Gateway 不在本共享本机流程范围内。Hermes 插件应通过斜杠命令或 CLI 子命令提供显式 setup 入口，首会话 hook 只负责首次引导；`register(ctx)` 有加载时限，不能同步阻塞启动 setup-server。
- DSH 当前临时实现（进程内 setup 服务）应作为过渡代码处理，后续统一到共享 handler；这一步要单独评审和迁移。
- 页面资源通过 `packages/shared/src/web` 生成，避免每个宿主手写一套页面。刷机不在宿主配对流程内：保留 DSH 页面现有 flasher，其他宿主不新增刷机入口，固件更新按外部步骤处理。

## 12. 实施顺序

1. **固件**
   - 增加 `deviceId`、`tokenRequired`/`tokenState`、`apiVersion`/能力字段到 health 和串口协议。
   - 增加只读鉴权检查端点（已确认采用）。
   - 修复 token 读取错误 fail-open，增加显式 `token.clear`、长度/字符集校验和失败返回；覆盖 0/79/80 字节、非 ASCII、NVS 错误。
   - 明确通知队列满/丢弃的返回语义，避免配对测试误报；补充幂等或禁止超时自动重试。
   - 构建、测试、验证；重新刷写需要单独授权。
2. **共享核心**
   - `.ai-passport.json` schema、读写、锁、原子替换、fsync、权限、pending 租约/事务。
   - 配对内核：解析、单设备 auth 检查、扫描全部设备、token 状态机、测试通知、能力/版本协商。
   - 机器级迁移协调器；覆盖各宿主环境变量路径、DSH credentials、URL-only 弱身份和冲突处理。
3. **setup-server**
   - 从当前 `setup-server.mjs` 提取可复用的 handler/server 工厂和独立启动包装器。
   - 增加 Origin/Host/CSRF 与会话能力、扫描、服务端代配对、受会话限制的 provisioning IP、pending、测试 API。
   - 不在通用配置 API 返回 token；增加用户确认的短时 token 查看/复制能力。
   - 页面增加识别 COM、网络扫描、列表、显式 token 动作（无隐式默认）、固件不支持和异常提示。
   - 为 Hermes 生成同一份页面资源并实现 Python setup-server，配套协议一致性测试；不依赖未文档化的 Node 插件运行时。
4. **宿主接入**
   - 五个 JS 适配器共享 JS 存储/配对内核，Hermes 使用协议一致的 Python 存储/配对内核；全部移除各宿主自己的设备自动发现写入。
   - 迁移每条旧配置；处理 DSH credentials、Kimi/Claude/Codex 数据目录、OpenClaw/Hermes。
   - 环境变量覆盖改成完整 URL+token 绑定；WSL/远端/容器检测；读写共享文件时重新读取 active 设备。
   - 处理启动触发、重新读取文件、未配置时不退出。
   - Hermes 采用 Python setup-server 适配；接入命令/首会话入口并验证原生 Windows 路径（Windows 默认数据根为 `%LOCALAPPDATA%\hermes`）。
5. **验证与文档**
   - 单测、接口安全测试、跨宿主集成、真机流程和文档。
   - 页面/安装文档和 AGENT-GUIDE 更新。

## 13. 验收场景

至少覆盖：

1. 文件不存在，首个宿主（每个宿主分别验证）能打开配置页；【识别COM】弹出浏览器串口选择器，Wi-Fi 配网成功；设备无 token 时复选框选择生成/保持开放，设备已有 token 时显式选择保留/重新生成/清除都能按预期工作；不会因“不勾选生成”误清除旧 token。
2. 文件包含 token，另一台同机器宿主安装后无需 USB、无需输入 token 即可使用。
3. 无 token 设备：另一台机器点击【网络扫描】能看到设备，选择后无需 token 即可配对。
4. 有 token 设备：另一台机器看到“需要 token”标记，手动输入正确 token 成功，错误 token 失败并能重试。
5. 多台 AI Passport：按 `deviceId` 显示正确列表；选中与已保存设备不一致时不会自动带出别人的 token；不会自动切换活动设备。
6. IP 变化：文件中的 IP 失效，通过【网络扫描】按 `deviceId` 找到并更新，成功后测试通知；失败时不覆盖旧配置。
7. ID 一致但 token 错误：401 显示 token 不一致，不自动修改文件/不自动改设备 token；手动正确 token 后修复；USB 重新生成/清除流程也验证。
8. 设备关闭 token：本地有 token 时出现安全降级提示，按用户选择更新。
9. 完整刷写清空 NVS 后文件仍在：可通过【识别COM】重新配网，不被误判为“已配置完成”。
10. 文件损坏、文件权限不足、磁盘写入失败、setup-server 中途退出、浏览器关闭：状态可恢复，设备 token 不丢失。
11. 旧固件缺少 `deviceId`/`tokenRequired`：页面明确显示未知/不支持；旧宿主配置迁移不误配对。
12. 多宿主并发启动、同时尝试配对或测试：不会写出半个 JSON、不会弹多个 onboarding 页面、不会重复刷测试通知。
13. 外部网页/恶意页面不能通过 HTTP 调用 setup-server 的扫描、配对、清空或关闭接口。
14. Wi-Fi 密码不出现在 `.ai-passport.json`、日志、HTTP 请求体、Agent 工具结果中；token 不出现在日志/宿主健康接口中。
15. 固件：NVS 读 token 返回 `NOT_FOUND` 以外错误时 fail-closed；非法/过长的 token 被拒绝而非截断；`token.clear` 和 0/79/80 字节边界均验证。
16. 本地 API：`GET /config` 不返回明文 token；没有会话能力的本地 HTTP 客户端不能扫描、配对、读取或修改配置；配置/待提交文件权限符合限制。
17. 多宿主升级迁移：旧配置分散在多个宿主和环境变量覆盖路径；逐个升级启动时都能补交旧配置，不丢失 token；URL-only 条目不会被自动发送 token 到未确认的设备。
18. 旧固件升级：Kimi/Claude/Codex/OpenClaw/Hermes 作为首个宿主时，旧固件被明确提示不支持，并给出外部刷机页/esptool 升级指引；宿主配对页不伪装成可用的新固件配对页。
19. 环境变量只设 URL、不设 token：不会借用共享文件里另一台设备的 token；完整 URL+token 覆盖行为符合文档。
20. 旧固件缺少 `apiVersion`/`deviceId` 或 `/auth` 返回 404：显示“固件不支持”，不显示 token 错误、不引导重置。
21. 串口配网返回的 IP 只在当前 provisioning 会话内被接受；其他任意 IP/CIDR 被拒绝，不能把 setup-server 当扫描代理。
22. 测试通知在队列满时的实际行为和 UI 文案一致；超时后不会自动重复发送测试通知造成额外干扰。
23. 宿主端口顺延导致 setup-server origin 变化时，页面正确提示重新选择串口；如果实现稳定服务/注册表，则验证跨宿主复用和版本不兼容处理。
24. WSL/SSH 远端/容器中的宿主被明确提示不支持本机共享配网，不会把共享文件写到错误位置或表现为已就绪。
25. 网络发现/配对流程对设备端 token 只读：不会调用 `config.set`/`token.clear` 或任何会改变设备 token 的路径；只有 COM 配网流程能执行 token 生成、清除或改写。
26. Hermes 在原生 Windows 上通过 Python setup-server 完成与 JS 宿主相同的页面/API 流程；同协议一致性测试通过，`register(ctx)` 不阻塞启动；WSL2/Docker/Termux/远端 Hermes 被明确排除。

## 14. 审查发现与决策记录

整体审查（包括一次独立的只读设计审查和对当前固件/插件相关代码的核对）发现并已纳入方案的问题：

| 严重度 | 问题 | 影响 | 方案中的处理 |
| --- | --- | --- | --- |
| 高 | 当前固件 token 读取 fail-open、写入可能截断：`nvs_load_str()` 对任何错误清空输出，`load_token()` 忽略返回值；`config.set` 不校验长度，`s_token[80]` 会静默截断 | NVS 错误或超长 token 会把设备变成开放访问；新增 `tokenRequired` 后可能误报“免 token” | 明确 `tokenState`、区分 NOT_FOUND 与其他错误、失败关闭；校验 1–79 字节和字符集；显式 `token.clear`；不能依赖截断；补边界测试 |
| 高 | 本机 setup-server 的 CSRF/Origin 只防浏览器；通用配置接口返回 token 时，本地进程或其他系统账户可绕过文件权限读取 | token 可能泄露给同机非授权进程 | 通用 API 不返回已有 token；配对由服务端代做；每次启动/会话用高熵能力密钥；token 查看/复制是短时、单次、需用户操作；文件/目录 0700/0600 或 Windows ACL；明确同账号进程威胁无法根治 |
| 高 | 把“不生成 token”定义为清除，缺少“保留现有 token”；文件不存在不代表设备没有 token | 误操作会清掉其他机器在用的 token，或把设备开放 | 无 token 时保留“生成”复选框（不勾选=保持开放）；已有 token 时强制显式选择保留/重新生成/清除；保留需输入现有 token 验证，清除必须显式确认 |
| 高 | 迁移没有唯一协调者：第一个宿主写入文件后，其他宿主旧 token 会被“文件存在即唯一权威”忽略；实际还有多个环境变量覆盖路径和 URL-only 条目 | 多宿主升级时丢失 token，或把 token 发给 IP 被复用的错误设备 | 机器级迁移协调器 + 适配器补交；迁移 marker 保持打开；环境变量路径全覆盖；URL-only 标记弱身份，未经确认不自动发送 token；冲突交给用户 |
| 高 | pending 事务和并发锁描述不足：缺少阶段、owner、租约、nonce、IP、幂等和跨 Node/Python 锁细节 | 设备 token 已写入但本地丢失时无法安全恢复；多个页面互相覆盖 pending | 版本化、按事务/设备分文件的 pending；先持久化再写设备；租约/心跳、stale 清理、幂等提交；通过 health/auth 核对恢复，不丢弃状态不明的 token |
| 高 | 0.4.5 固件没有新字段/鉴权端点；非 DSH 宿主没有 flasher，Hermes 没有页面 | 任一非 DSH 宿主首装时无法获得完整功能，也没有插件内升级入口 | 固件升级作为插件外前置步骤；保留现有独立刷机页/DSH flasher，不向所有宿主新增 flasher；旧固件明确提示不支持 |
| 高 | 每个宿主独立启动 setup-server 后无法发现/复用其他宿主的服务；端口顺延会改变 origin，Web Serial 授权按 origin 失效 | 多宿主安装时重复弹页/多个服务；串口要反复授权 | 已确认每宿主按需启动、不共享单例，并用锁/标记控制并发；接受端口变化后重新选择串口；稳定 origin 作为后续可选改进 |
| 高 | Hermes 的插件接口是 Python；Node 是 Hermes 管理的工具但未文档化为插件运行时；WSL/Docker/远端下共享文件、USB、浏览器不在同一侧 | 不能把 Hermes 当作 JS 宿主来复用 setup-server | 调研结论（第 15 节）：Hermes 用 Python setup-server 适配，原生 Windows 支持；不依赖未文档化的 Node 插件 API；WSL/Docker/Termux/远端 Gateway 不在本流程 |
| 中高 | 环境变量覆盖把 URL 和 token 分开取值：只设 `AGENT_NOTICE_DEVICE_URL` 指向设备 B 时会拿共享文件的设备 A token | token 发给错误设备，直接违反跨设备隔离 | 覆盖必须作为完整 URL+token 绑定，或先验证目标 `deviceId` 才允许使用共享 token；建议废弃 URL-only 覆盖；补回归测试 |
| 中高 | 缺少协议能力/版本协商和 `deviceId` 规范化；`/auth` 在旧固件返回 404，不能和 401 混淆；各宿主独立升级混合版本 | 误把不支持当成 token 错误并引导重置；IP-only 弱身份误配；文件 schema 冲突 | health/串口带 `apiVersion`/能力；404/缺字段/未知版本归为“不支持”；规范化 MAC；文件/API 版本兼容策略；旧版拒绝写入未知版本 |
| 中高 | 服务端扫描限制与串口配网得到的 IP 冲突：后者由浏览器从 `wifi.set` 返回，不能当作任意目标接受，也不能完全忽略 | 首装流程不可实现，或放松 SSRF 边界 | 由 `/provision/intent` 建立短时会话，允许页面提交绑定 `deviceId` 的私网 IPv4:8080，有限时/一次性/速率限制；其他 pair/scan 一律不接受任意目标 |
| 中 | 当前固件通知队列满时丢最旧通知仍返回成功，`503` 基本不可达；测试通知无幂等，超时重试可能重复 | UI 误报“队列满/已显示”；测试通知挤掉用户通知 | 配对成功以鉴权/配置提交为准；固件增加丢弃/队列状态或调整 UI 承诺；测试只在配对/显式操作发送；禁止结果不确定的自动重试 |
| 中 | 宿主继续各自自动发现并写设备配置，多设备时会自动选错 | 共享文件与宿主配置分叉，误配设备 | 取消宿主自主写入；所有扫描/配对走共享内核；宿主只读 active 设备并重新读取文件 |
| 中 | 合并镜像清空 NVS 但本地文件还在 | 误以为已配置，设备离线且无法恢复 USB 配网 | 始终提供【识别COM】；重配后重新判断 token/Wi-Fi；不因文件存在拒绝重配 |
| 中 | 同一 OS 账户的恶意进程/备份可读 token 文件；局域网 HTTP 明文可被冒充/抓包；设备身份只来自未认证 health | token 和通知/会话可被同机或同网段攻击者利用 | 作为明确的威胁边界和可信局域网假定；文件权限/日志脱敏/会话能力；需要更强安全时另做 TLS/设备身份证明方案 |
| 中 | 一机一 active 设备的设计 | 多设备用户可能需要不同宿主绑定不同设备 | 作为默认非目标；文件保存多设备 token 但宿主共用 active；如确需 per-host 绑定需另行设计 |
| 中 | 宿主 hook 生命周期和后台启动：安装不等于插件立刻运行；Windows hook job 可能杀后台进程；daemon 无配置会退出、旧配置缓存不刷新 | 首装不弹页、服务退出、宿主继续用旧 token | 各宿主最早可用触发；统一 detached/WMI 启动验证；未配置不退出；每次推送重读共享 active 设备 |

代码核对涉及：仓库内的 `packages/shared/src/setup-server.mjs`、`packages/shared/src/config.mjs`、`packages/shared/build.mjs`、各宿主适配器/hook/onboarding，以及固件检出的 `main/agent_notify.c`。

本轮已确认的决策（2026-12-15）：

1. **固件基线**：接受新增 `deviceId`/`tokenRequired`/`tokenState`/能力版本、只读鉴权端点、`token.clear`、通知队列返回语义修正，并接受重新烧录。固件升级作为插件外前置步骤；暂不把 flasher 统一进所有宿主页面。
2. **设备 token 改写边界**：只有通过 COM 配置设备时，才允许生成、清空或改写设备端 token；网络发现/配对流程对设备端 token 只读，不能生成、清除或改写。无 token 设备保留“是否生成 token”复选框；已有 token 设备必须显式选择保留、重新生成或清除，不设隐式默认。
3. **本机安全边界**：接受服务端代配对、不通过通用 API 返回已有 token、短时会话能力、目录权限和用户显式 token 查看/复制。同 OS 账户下的恶意进程仍视为不可防边界。
4. **setup-server 进程**：每个宿主按需启动自己的服务；不建立跨宿主常驻单例。接受端口顺延后 Web Serial 需要重新选择串口的限制。
5. **Hermes**：已按 GitHub/官方文档调研并在第 15 节记录。采用 Python setup-server 适配（共享页面和 HTTP 协议），不依赖未文档化的 Node 插件运行时。原生 Windows 是支持环境；WSL2、Docker、Termux、远端 Gateway 不属于本共享本机流程。

以下项在文档中先按默认处理，若不同意可再调整：

- 测试通知只在首次配网或网络配对成功时自动发送；普通宿主启动/心跳不重复发送。
- 一台机器只有一个 active 设备，所有宿主共享；不支持不同宿主绑定不同设备。
- 迁移和覆盖采用第 4.4 节策略：机器级迁移协调器、URL-only 弱身份需确认、环境变量覆盖必须完整 URL+token 绑定。
- 新版固件先通过现有独立刷机页/esptool 升级；宿主插件不新增刷机入口。

## 15. Hermes 运行时调研（2026-12-15）

调研来源：

- [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent)
- [Hermes Platform Support](https://hermesagent.com/docs/getting-started/platform-support)
- [Hermes Installation](https://hermesagent.com/docs/getting-started/installation)
- [Build a Hermes Plugin](https://hermesagent.com/docs/developer-guide/plugins)
- [Hermes Plugins overview](https://hermesagent.com/docs/user-guide/features/plugins)
- [Issue #151904: documented Node/JS plugin runtime](https://github.com/NousResearch/hermes-agent/issues/151904)

结论：

1. Hermes Agent 的扩展系统以 Python 插件为主。官方文档的插件接口是 `register(ctx)`、工具、hooks、斜杠命令和 CLI 命令；Python 依赖有明确声明和安装方式。
2. Hermes 的安装器会通过 PM 准备 Python、Node.js、npm 等工具，桌面包也自带运行时。但这是 Hermes 自己管理的工具链，不等于插件有公开、稳定的 Node/JS 运行时接口。
3. 截至 2026-12-15，[Issue #151904](https://github.com/NousResearch/hermes-agent/issues/151904) 仍处于 open 状态。它说明 `pm.ensure("node")` 可以工作、`pm` 也在已发布的插件导入列表里，但官方文档没有说明插件可以使用它，也没有 Node/TS 插件的依赖声明和验证规则。因此本方案不把这条未文档化路径作为核心功能的依赖。
4. Hermes 官方平台支持：原生 Windows 10/11（x64、ARM64）为 Tier 1；Linux、WSL2、Docker 也在支持范围内；Termux 为 Tier 2。Windows 默认数据根是 `%LOCALAPPDATA%\hermes`（可用 `HERMES_HOME` 覆盖），POSIX 默认是 `~/.hermes`。现有 Agent Notice Hermes 插件默认写 `~/.hermes/agent-notice.json`，在原生 Windows 上需要核对和迁移到实际数据根。
5. 结论是：**Hermes 使用 Python 实现 setup-server**，共享生成的页面资源和 HTTP 接口契约，并增加 JS/Python 协议一致性测试；不依赖 `pm.ensure("node")`。插件通过斜杠命令/CLI 命令提供显式 setup 入口，首个会话 hook 可以触发首次引导；`register(ctx)` 有加载时限，不能同步阻塞启动 setup-server。
6. 支持范围限定为原生 Windows 上的 Hermes 与用户浏览器/USB 处于同一登录环境。WSL2、Docker、Termux、SSH 远端或远端 Gateway 不共享 `%USERPROFILE%`、USB 和本机浏览器，检测到时应明确提示不支持本共享流程。若未来 Hermes 正式文档化 Node 插件运行时，可再评估让 Hermes 复用 JS setup-server。

本方案是设计审查，并核对了当前固件/插件中的相关代码行为；它不是完整的安全审计或实现验收。实施后仍需真实浏览器、真机串口、多设备、升级迁移和安全测试。

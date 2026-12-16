# AI Passport device setup

独立设备设置页。刷机、Wi-Fi 配网都不依赖 DSH、OpenClaw、Kimi、Claude、Hermes 或 Codex。

## 本地运行

在仓库根目录：

```bash
node setup/serve.mjs
```

启动器会打印并自动打开：

```text
http://127.0.0.1:8790/
```

Windows 没有 Node.js 时可以用 Python 兜底：

```bash
python -m http.server 8790 --bind 127.0.0.1 --directory setup
```

然后手动打开 `http://127.0.0.1:8790/`。Python 自带的服务器可能显示 `http://[::]:8790/`，
不要用那个地址，Web Serial 请使用 `127.0.0.1`。

## 静态部署

`setup/` 整个目录就是站点根目录，可以原样发布到 GitHub Pages、对象存储或任意 HTTPS 静态主机。

```text
setup/
  index.html          设置页（由 packages/shared/src/web 生成，勿手改）
  app.js              同上：USB / @PASSPORT / wifi.set 逻辑
  style.css           同上
  serve.mjs           本地静态服务器
  flasher/            ESP Web Install 页面
    manifest.json
    firmware/
      agent-notice.bin
      bootloader.bin
      partition-table.bin
      BUILD.txt        产物来源：固件提交 + 三个文件的 sha256
    esp-web-tools/
```

`index.html` / `app.js` / `style.css` 由 `node packages/shared/build.mjs` 从
`packages/shared/src/web` 生成，与 DSH / Kimi / Claude / OpenClaw / Codex / Hermes 的设置页同一份源码。
独立 `setup/` 页面没有后端，只保留刷机/串口配网能力；设备配对和 token 管理在宿主配网页完成。

整个 `flasher/` 目录还会被同一个脚本镜像到 `dsh-plugin/flasher/`：DSH 插件要能读到自己包内的刷机页，否则插件被复制安装到 profile 的 `node_modules` 后就找不到仓库根目录的这张页面了。改刷机页请改 `setup/flasher/`，然后重新生成。
改这里不会被保留，请改共享源后重新生成；CI 会校验产物是否最新。

必须保持 `flasher/` 与 `index.html` 的相对路径不变（页面用相对路径引用 `app.js`、`style.css`，
所以放在任意子目录的静态主机上都能用）。

## 流程

1. 插上 USB-C 数据线。
2. 打开刷机页，选择 USB JTAG/串口，刷入固件。
3. 回到设置页，连接设备，填写 2.4 GHz SSID 和密码。
4. 设备返回 IP。
5. 安装任意 Agent 插件，通过宿主配网页的【识别 COM】/【网络扫描】完成配对（六个宿主共享 `~/.ai-passport.json`）。

刷机不会擦除 NVS，所以已有 Wi-Fi 设置会保留。

## 安全边界

- Wi-Fi 密码只从浏览器通过 USB 串口发给设备。
- 不经过 Agent、模型或任何远程服务。
- `@PASSPORT` 串口协议只在本机浏览器和 USB 设备之间使用。
- 独立 `setup/` 页面不生成或改写设备 token；宿主的 USB 配网页可以按用户显式选择生成、保留、重新生成或清除 token，网络配对对设备 token 只读。

## 固件版本

固件产物以 `flasher/manifest.json` 和 `flasher/firmware/` 为准。发布新固件时只更新这一份，其他 Agent 适配器不复制固件。

`flasher/firmware/BUILD.txt` 记录这批二进制来自哪个固件提交、以及三个文件的 sha256。换固件时请一并更新它——注意镜像里内嵌了构建时间（`esp_app_desc.time`），所以哈希只能和**同一次构建**的输出比对，换个环境重新编译必然不同，`BUILD.txt` 的价值在于记住来源提交。

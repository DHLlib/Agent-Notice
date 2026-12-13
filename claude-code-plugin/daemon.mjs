// 守护进程本体在 shared 里：claude-code 与 kimi-code 原本各自留着一份逐字节相同的副本。
// 唯一需要宿主决定的是核心模块的位置——数据目录、daemon.pid / daemon.lock / daemon.version
// 路径、安装判定、看板来源名都在 lib/core.mjs 里；而 shared/daemon.mjs 在源码目录和
// 插件目录下的相对深度不同，所以这里用 import.meta.url 算出绝对地址交给它。
import { runDaemon } from './shared/daemon.mjs'

runDaemon({ coreModulePath: new URL('./lib/core.mjs', import.meta.url).href })

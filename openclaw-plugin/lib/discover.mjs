// openclaw-plugin/lib/discover.mjs
//
// 设备发现函数已经收敛到 packages/shared/src/discovery.mjs（由 build.mjs
// 生成到 shared/discovery.mjs）。新版插件运行路径不再自动发现或写配置；
// 这里只保留再导出以兼容测试/旧 import。shared/ 下的文件是生成产物，不要手改。
export {
  DEVICE_NAME,
  DEVICE_PORT,
  HEALTH_PATH,
  PROBE_TIMEOUT_MS,
  SCAN_CONCURRENCY,
  candidateHosts,
  discoverDevice,
  localIpv4Subnets,
  probeDevice,
  usableIpv4Subnet,
  writeDeviceConfig,
} from '../shared/discovery.mjs'

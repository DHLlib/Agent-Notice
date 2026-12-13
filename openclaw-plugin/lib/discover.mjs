// openclaw-plugin/lib/discover.mjs
//
// 设备发现已经收敛到 packages/shared/src/discovery.mjs（由 shared/build.mjs
// 生成到 shared/discovery.mjs），这里只负责再导出：index.js 的 import 路径和
// 已有测试都不必改。shared/ 下的文件是生成产物，不要手改。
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

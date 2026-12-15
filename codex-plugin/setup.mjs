#!/usr/bin/env node
// 显式网络配对 CLI（不再自动发现；USB/token 改写请用配网页）。
import { runSetupCli } from './shared/cli.mjs'

const result = await runSetupCli({ host: 'codex', pluginLabel: 'Codex' })
if (!result.ok) process.exitCode = 1

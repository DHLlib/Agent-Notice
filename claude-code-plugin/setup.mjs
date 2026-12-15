#!/usr/bin/env node
// 显式网络配对 CLI（复用共享配对内核；USB/token 改写请用配网页）。
import { runSetupCli } from './shared/cli.mjs'

const result = await runSetupCli({ host: 'claude', pluginLabel: 'Claude Code' })
if (!result.ok) process.exitCode = 1

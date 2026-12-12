#!/usr/bin/env node
import { forceOpenSetup } from './lib/onboarding.mjs'

try {
  const url = await forceOpenSetup()
  if (url) {
    console.log(`AI Passport setup page: ${url}`)
  } else {
    console.error('Could not start the AI Passport setup page.')
    process.exitCode = 1
  }
} catch (error) {
  console.error(error?.message || error)
  process.exitCode = 1
}

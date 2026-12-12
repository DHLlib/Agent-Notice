#!/usr/bin/env node
import { startOrOpenSetup } from './lib/onboarding.mjs'

const result = startOrOpenSetup()
if (result.url) {
  console.log(`AI Passport setup page: ${result.url}`)
} else if (result.started) {
  console.log('AI Passport setup service started; the browser is opening the page.')
} else {
  console.log('AI Passport setup service could not be started.')
}

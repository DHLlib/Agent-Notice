#!/usr/bin/env node
import { replaceSetupService } from './lib/onboarding.mjs'

const result = await replaceSetupService()
if (result.started) {
  console.log('AI Passport setup service started; the browser is opening the page.')
} else {
  console.log('AI Passport setup service could not be started.')
}

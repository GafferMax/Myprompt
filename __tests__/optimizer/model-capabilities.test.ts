import { describe, expect, it } from 'vitest'

import { isReasoningModel, shouldOmitTemperature } from '@/lib/optimizer/model-capabilities'

describe('model-capabilities', () => {
  it('detects modern reasoning/thinking models accurately', () => {
    for (const model of [
      'gemini-helium-medium',
      'gemini-4-neon-high',
      'gemini-2.5-pro',
      'gemini-3-flash',
      'claude-sonnet-5-5',
      'claude-opus-5-5',
      'claude-sonnet-4-7',
      'gpt-5',
      'gpt-5.2',
      'openai/o3-mini',
      'o1',
      'o4-mini',
      'deepseek-r1',
      'grok-3-mini',
    ]) {
      expect(isReasoningModel(model), model).toBe(true)
    }

    for (const model of ['fake-model', 'gpt-4o', 'claude-sonnet-4-5', 'llama3', 'sonnet', '']) {
      expect(isReasoningModel(model), model).toBe(false)
    }
  })

  it('omits rigid temperature overrides for models that reject or degrade with them', () => {
    for (const model of [
      'gemini-helium-medium',
      'gemini-4-neon-high',
      'claude-sonnet-5-5',
      'claude-sonnet-4-7',
      'gpt-5',
      'o3-mini',
    ]) {
      expect(shouldOmitTemperature(model), model).toBe(true)
    }

    for (const model of ['fake-model', 'gpt-4o', 'claude-sonnet-4-5', 'llama3']) {
      expect(shouldOmitTemperature(model), model).toBe(false)
    }
  })
})

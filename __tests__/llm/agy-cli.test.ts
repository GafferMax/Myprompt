import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  getAvailableProviders,
  getProvider,
  getScopedProviderOverrides,
} from '@/lib/llm/provider-registry'
import {
  buildAgyCliArgs,
  buildAgyCliPrompt,
  buildAgyCliStreamInput,
  parseAgyCliStreamLine,
} from '@/lib/llm/providers/agy-cli'

const ENV_SNAPSHOT = { ...process.env }

describe('agy-cli provider & model overrides', () => {
  beforeEach(() => {
    delete process.env.SENTRA_AGY_CLI
    delete process.env.AGY_CLI_MODEL
  })

  afterEach(() => {
    process.env = { ...ENV_SNAPSHOT }
  })

  it('builds safe non-interactive stream-json args for the requested model', () => {
    expect(buildAgyCliArgs('gemini-helium-medium')).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      'gemini-helium-medium',
      '--disable-slash-commands',
      '--print-timeout',
      '120s',
    ])
  })

  it('combines non-empty system prompt ahead of user prompt and encodes NDJSON user event', () => {
    expect(buildAgyCliPrompt('', 'Hello')).toBe('Hello')
    expect(buildAgyCliPrompt('  You are concise.  ', 'Hello')).toBe('You are concise.\n\nHello')

    const line = buildAgyCliStreamInput('Test prompt')
    expect(line.endsWith('\n')).toBe(true)
    expect(JSON.parse(line)).toEqual({
      event: 'user',
      message: { content: 'Test prompt' },
    })
  })

  it('parses stream-json deltas, results, errors, and ignores unrelated lines', () => {
    expect(parseAgyCliStreamLine('')).toBeNull()
    expect(parseAgyCliStreamLine('not json')).toBeNull()
    expect(parseAgyCliStreamLine(JSON.stringify({ event: 'init', init: {} }))).toBeNull()

    expect(
      parseAgyCliStreamLine(
        JSON.stringify({
          event: 'step_update',
          step_update: { step_type: 'agent_response', text_delta: 'OK' },
        })
      )
    ).toEqual({ kind: 'delta', text: 'OK' })

    expect(
      parseAgyCliStreamLine(
        JSON.stringify({
          event: 'result',
          result: { status: 'SUCCESS', response: 'OK\n', usage: { total_tokens: 42 } },
        })
      )
    ).toEqual({ kind: 'result', status: 'SUCCESS', response: 'OK\n', tokensUsed: 42 })

    expect(
      parseAgyCliStreamLine(
        JSON.stringify({
          event: 'result',
          result: { status: 'ERROR', response: '', error: 'rate limited' },
        })
      )
    ).toEqual({ kind: 'result', status: 'ERROR', response: '', error: 'rate limited' })
  })

  it('keeps AGY_CLI opt-in via SENTRA_AGY_CLI=1 and defaults to gemini-helium-medium', () => {
    expect(getAvailableProviders()).not.toContain('AGY_CLI')

    process.env.SENTRA_AGY_CLI = '1'
    expect(getAvailableProviders()).toContain('AGY_CLI')

    const defaultAdapter = getProvider('AGY_CLI')
    expect(defaultAdapter.name).toBe('AGY_CLI')
    expect(defaultAdapter.activeModel).toBe('gemini-helium-medium')

    const customAdapter = getProvider('AGY_CLI', undefined, 'gemini-4-neon-high')
    expect(customAdapter.activeModel).toBe('gemini-4-neon-high')
  })

  it('resolves AGY_CLI_MODEL override in getScopedProviderOverrides', () => {
    expect(getScopedProviderOverrides('AGY_CLI', 'OPTIMIZER', 'DEEP')).toEqual({})

    process.env.AGY_CLI_MODEL = 'gemini-helium-medium'
    expect(getScopedProviderOverrides('AGY_CLI', 'OPTIMIZER', 'INTERACTIVE')).toEqual({
      model: 'gemini-helium-medium',
    })
  })
})

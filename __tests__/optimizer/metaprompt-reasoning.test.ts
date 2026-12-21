import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/llm/provider-registry', () => ({
  getProvider: vi.fn(),
  getScopedProviderOverrides: vi.fn(() => ({})),
}))

import { getProvider } from '@/lib/llm/provider-registry'
import { optimizePrompt } from '@/lib/optimizer/engine'
import type { LLMRequest, OptimizeRequest } from '@/types'

const baseRequest: OptimizeRequest = {
  rawIdea: 'Classify incoming clinic messages into urgent, routine, or billing.',
  taskType: 'GENERAL',
  tone: 'PROFESSIONAL',
  format: 'STRUCTURED',
  targetLlm: 'AGY_CLI',
  provider: 'AGY_CLI',
  optimizerLane: 'INTERACTIVE',
  outputKind: 'PROMPT_TEMPLATE',
}

const VALID_TEMPLATE_RESPONSE = `<Inputs>
{$MESSAGE}
</Inputs>
<Instructions Structure>
Place message XML first, then rules and JSON output.
</Instructions Structure>
<Instructions>
<message>
{$MESSAGE}
</message>
Return valid JSON with category. If missing, output INSUFFICIENT_DATA.
</Instructions>`

function makeProvider(activeModel: string) {
  const requests: LLMRequest[] = []
  return {
    activeModel,
    defaultModel: activeModel,
    name: 'AGY_CLI' as const,
    requests,
    generate: vi.fn(async (req: LLMRequest) => {
      requests.push(req)
      return { content: VALID_TEMPLATE_RESPONSE, model: activeModel, finishReason: 'end_turn' }
    }),
    generateStream: vi.fn(async function* (req: LLMRequest) {
      requests.push(req)
      yield VALID_TEMPLATE_RESPONSE
    }),
    validateApiKey: vi.fn(async () => true),
  }
}

describe('reasoning-aware metaprompt routing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('selects METAPROMPT_REASONING and avoids temperature=0 for Gemini Helium and Claude 5.x', async () => {
    for (const model of ['gemini-helium-medium', 'claude-sonnet-5-5']) {
      const provider = makeProvider(model)
      vi.mocked(getProvider).mockReturnValue(provider as never)

      const result = await optimizePrompt(baseRequest)

      expect(result.metadata.quality?.complete).toBe(true)
      expect(result.promptTemplate?.variables).toEqual(['$MESSAGE'])
      expect(provider.requests).toHaveLength(1)
      expect(provider.requests[0].temperature).toBe(1)
      expect(provider.requests[0].userPrompt).toContain(
        'Do NOT instruct the target model to emit manual <thinking>, <scratchpad>, or <Inner Monologue> tags'
      )
      expect(provider.requests[0].userPrompt).toContain('INSUFFICIENT_DATA')
      expect(provider.requests[0].userPrompt).not.toContain('Socratic Tutor')
    }
  })

  it('keeps classic METAPROMPT and temperature=0 for non-reasoning models like gpt-4o', async () => {
    const provider = makeProvider('gpt-4o')
    vi.mocked(getProvider).mockReturnValue(provider as never)

    await optimizePrompt(baseRequest)

    expect(provider.requests[0].temperature).toBe(0)
    expect(provider.requests[0].userPrompt).toContain('Socratic Tutor')
  })
})

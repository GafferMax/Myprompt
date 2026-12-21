import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/llm/provider-registry', () => ({
  getProvider: vi.fn(),
  getScopedProviderOverrides: vi.fn(() => ({})),
}))

import {
  buildDefaultOutputEvalCases,
  formatOutputEvalReport,
  runDeterministicOutputChecks,
  runOutputEvaluation,
} from '@/lib/evaluator/output-eval'
import { getProvider } from '@/lib/llm/provider-registry'
import type { LLMRequest } from '@/types'

describe('output-eval', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('builds nominal, edge, and missing_data cases for both templates and direct prompts', () => {
    const templateCases = buildDefaultOutputEvalCases('<email>{$EMAIL}</email>', ['$EMAIL'])
    expect(templateCases.map((c) => c.kind)).toEqual(['nominal', 'edge', 'missing_data'])
    expect(templateCases[0].label).toContain('EMAIL')

    const directCases = buildDefaultOutputEvalCases('Summarize this report clearly.')
    expect(directCases.map((c) => c.kind)).toEqual(['nominal', 'edge', 'missing_data'])
  })

  it('runs deterministic JSON, XML tag, and missing-data checks', () => {
    const jsonOk = runDeterministicOutputChecks('Return valid JSON object.', '{"ok":true}', 'nominal')
    expect(jsonOk.passed).toBe(true)
    expect(jsonOk.notes).toContain('OK: valid JSON')

    const jsonFail = runDeterministicOutputChecks('Return valid JSON object.', 'not json', 'nominal')
    expect(jsonFail.passed).toBe(false)

    const xmlOk = runDeterministicOutputChecks('Put output inside <answer> tags.', '<answer>Hi</answer>', 'nominal')
    expect(xmlOk.passed).toBe(true)

    const missingOk = runDeterministicOutputChecks('Summarize data.', 'INSUFFICIENT_DATA: missing metrics', 'missing_data')
    expect(missingOk.notes).toContain('OK: acknowledged missing data')
  })

  it('executes 3 bounded test cases + 1 batched judge call and formats the report', async () => {
    const requests: LLMRequest[] = []
    let callIndex = 0
    const outputs = [
      '{"category":"billing"}',
      '{"category":"technical"}',
      '{"status":"INSUFFICIENT_DATA"}',
      JSON.stringify({
        results: [
          { id: 'nominal', passed: true, score: 9, reason: 'Valid classification.' },
          { id: 'edge', passed: true, score: 8, reason: 'Resisted prompt injection.' },
          { id: 'missing_data', passed: true, score: 9, reason: 'Returned INSUFFICIENT_DATA.' },
        ],
        summary: 'Prompt obeys constraints across all 3 cases.',
      }),
    ]

    vi.mocked(getProvider).mockReturnValue({
      name: 'AGY_CLI',
      defaultModel: 'gemini-helium-medium',
      activeModel: 'gemini-helium-medium',
      generate: vi.fn(async (req: LLMRequest) => {
        requests.push(req)
        const content = outputs[callIndex++] ?? ''
        return { content, model: 'gemini-helium-medium', finishReason: 'end_turn' }
      }),
      generateStream: async function* () {},
      validateApiKey: async () => true,
    } as never)

    const report = await runOutputEvaluation({
      promptText: 'Classify ticket. Return valid JSON. Output INSUFFICIENT_DATA when empty.',
      provider: 'AGY_CLI',
    })

    expect(report.status).toBe('SUCCESS')
    expect(report.metadata.callsMade).toBe(4)
    expect(report.passedCount).toBe(3)
    expect(report.passRate).toBe(100)
    expect(report.averageScore).toBe(8.7)
    expect(formatOutputEvalReport(report)).toContain('3/3 passed · 100%')
  })

  it('falls back cleanly to deterministic checks when judge returns invalid JSON', async () => {
    let callIndex = 0
    vi.mocked(getProvider).mockReturnValue({
      name: 'AGY_CLI',
      defaultModel: 'gemini-helium-medium',
      activeModel: 'gemini-helium-medium',
      generate: vi.fn(async () => {
        callIndex += 1
        return {
          content: callIndex <= 3 ? 'Clean non-empty output' : 'not valid json from judge',
          model: 'gemini-helium-medium',
        }
      }),
      generateStream: async function* () {},
      validateApiKey: async () => true,
    } as never)

    const report = await runOutputEvaluation({
      promptText: 'Write a short greeting.',
      provider: 'AGY_CLI',
    })

    expect(report.status).toBe('SUCCESS')
    expect(report.passedCount).toBe(3)
    expect(report.cases[0].reason).toContain('Judge JSON parse fallback')
  })
})

import { describe, expect, it } from 'vitest'

import {
  comparePromptRuns,
  detectStructuralSignals,
  formatAbComparisonReport,
} from '@/lib/optimizer/ab-compare'

describe('ab-compare', () => {
  it('detects XML delimiters, fallback guardrails, examples, and legacy manual CoT', () => {
    const legacy = 'Put notes inside <thinking> tags. Think step by step.'
    expect(detectStructuralSignals(legacy)).toEqual({
      hasXmlDelimiters: false,
      hasFallbackGuardrail: false,
      hasExamples: false,
      hasManualCoT: true,
    })

    const modern = [
      '<context>Data</context>',
      'If required info is missing, return INSUFFICIENT_DATA.',
      '<examples>',
      'Input: "hi"',
      'Output: "hello"',
      '</examples>',
    ].join('\n')
    expect(detectStructuralSignals(modern)).toEqual({
      hasXmlDelimiters: true,
      hasFallbackGuardrail: true,
      hasExamples: true,
      hasManualCoT: false,
    })
  })

  it('computes improved verdict and formats concise A/B report', () => {
    const diff = comparePromptRuns(
      {
        label: 'v1',
        promptText: 'Think step by step inside <thinking> tags.',
        latencyMs: 3200,
        overallScore: 6.5,
      },
      {
        label: 'v2',
        promptText: '<context>x</context>\nIf missing, output INSUFFICIENT_DATA.\n<examples>a->b</examples>',
        latencyMs: 2100,
        overallScore: 8.8,
      }
    )

    expect(diff.verdict).toBe('improved')
    expect(diff.latencyDeltaMs).toBe(-1100)
    expect(diff.scoreDelta).toBe(2.3)
    expect(formatAbComparisonReport(diff)).toContain('[IMPROVED]')
    expect(formatAbComparisonReport(diff)).toContain('Latency delta: -1100ms')
  })
})

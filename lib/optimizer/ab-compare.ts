// Sentra Prompt — Prompt A/B Comparison & Structural Hygiene Diff
import { estimateTokens } from '@/lib/llm/token-counter'
import type { OutputKind } from '@/types'

export interface PromptRunSnapshot {
  label: string
  promptText: string
  outputKind?: OutputKind
  latencyMs?: number
  tokensUsed?: number
  complete?: boolean
  degraded?: boolean
  overallScore?: number
}

export interface PromptStructuralSignals {
  hasXmlDelimiters: boolean
  hasFallbackGuardrail: boolean
  hasExamples: boolean
  hasManualCoT: boolean
}

export interface PromptAbComparison {
  baselineLabel: string
  candidateLabel: string
  charDelta: number
  wordDelta: number
  estimatedTokenDelta: number
  latencyDeltaMs?: number
  scoreDelta?: number
  baselineSignals: PromptStructuralSignals
  candidateSignals: PromptStructuralSignals
  verdict: 'improved' | 'regressed' | 'mixed' | 'equivalent'
  highlights: string[]
}

const XML_DELIMITER_PATTERN = /<(?:instructions|context|task|constraints|output_format|repository_context|document|ticket|memo|examples)\b[^>]*>/i
const FALLBACK_GUARDRAIL_PATTERN = /\b(?:INSUFFICIENT_DATA|missing-data|if required .* missing|do not (?:invent|fabricate|guess)|jangan menebak|tidak tersedia)\b/i
const EXAMPLES_PATTERN = /<examples>|\binput:\s*["'`].*\noutput:/i
const MANUAL_COT_PATTERN = /<(?:thinking|scratchpad|inner monologue)>|\bthink step by step\b/i

function countWords(text: string): number {
  const trimmed = text.trim()
  return trimmed ? trimmed.split(/\s+/).length : 0
}

export function detectStructuralSignals(promptText: string): PromptStructuralSignals {
  return {
    hasXmlDelimiters: XML_DELIMITER_PATTERN.test(promptText),
    hasFallbackGuardrail: FALLBACK_GUARDRAIL_PATTERN.test(promptText),
    hasExamples: EXAMPLES_PATTERN.test(promptText),
    hasManualCoT: MANUAL_COT_PATTERN.test(promptText),
  }
}

export function comparePromptRuns(
  baseline: PromptRunSnapshot,
  candidate: PromptRunSnapshot
): PromptAbComparison {
  const baselineSignals = detectStructuralSignals(baseline.promptText)
  const candidateSignals = detectStructuralSignals(candidate.promptText)

  const charDelta = candidate.promptText.length - baseline.promptText.length
  const wordDelta = countWords(candidate.promptText) - countWords(baseline.promptText)
  const estimatedTokenDelta =
    (candidate.tokensUsed ?? estimateTokens(candidate.promptText)) -
    (baseline.tokensUsed ?? estimateTokens(baseline.promptText))

  const latencyDeltaMs =
    baseline.latencyMs !== undefined && candidate.latencyMs !== undefined
      ? candidate.latencyMs - baseline.latencyMs
      : undefined
  const scoreDelta =
    baseline.overallScore !== undefined && candidate.overallScore !== undefined
      ? Math.round((candidate.overallScore - baseline.overallScore) * 10) / 10
      : undefined

  let wins = 0
  let losses = 0
  const highlights: string[] = []

  if (!baselineSignals.hasXmlDelimiters && candidateSignals.hasXmlDelimiters) {
    wins += 1
    highlights.push('+ Added XML boundary delimiters')
  } else if (baselineSignals.hasXmlDelimiters && !candidateSignals.hasXmlDelimiters) {
    losses += 1
    highlights.push('- Removed XML boundary delimiters')
  }

  if (!baselineSignals.hasFallbackGuardrail && candidateSignals.hasFallbackGuardrail) {
    wins += 1
    highlights.push('+ Added missing-data / anti-hallucination guardrail')
  } else if (baselineSignals.hasFallbackGuardrail && !candidateSignals.hasFallbackGuardrail) {
    losses += 1
    highlights.push('- Removed missing-data guardrail')
  }

  if (!baselineSignals.hasExamples && candidateSignals.hasExamples) {
    wins += 1
    highlights.push('+ Added few-shot examples')
  } else if (baselineSignals.hasExamples && !candidateSignals.hasExamples) {
    losses += 1
    highlights.push('- Removed few-shot examples')
  }

  if (baselineSignals.hasManualCoT && !candidateSignals.hasManualCoT) {
    wins += 1
    highlights.push('+ Removed legacy manual CoT (<thinking>/step-by-step) tags')
  } else if (!baselineSignals.hasManualCoT && candidateSignals.hasManualCoT) {
    losses += 1
    highlights.push('- Introduced legacy manual CoT tags')
  }

  if (baseline.degraded && !candidate.degraded) {
    wins += 1
    highlights.push('+ Candidate is no longer degraded')
  } else if (!baseline.degraded && candidate.degraded) {
    losses += 1
    highlights.push('- Candidate became degraded')
  }

  if (scoreDelta !== undefined) {
    if (scoreDelta > 0) {
      wins += 1
      highlights.push(`+ Score improved by +${scoreDelta}`)
    } else if (scoreDelta < 0) {
      losses += 1
      highlights.push(`- Score dropped by ${scoreDelta}`)
    }
  }

  let verdict: PromptAbComparison['verdict'] = 'equivalent'
  if (wins > 0 && losses === 0) verdict = 'improved'
  else if (losses > 0 && wins === 0) verdict = 'regressed'
  else if (wins > 0 && losses > 0) verdict = 'mixed'

  if (highlights.length === 0) {
    highlights.push('No structural hygiene delta detected between the two runs.')
  }

  return {
    baselineLabel: baseline.label,
    candidateLabel: candidate.label,
    charDelta,
    wordDelta,
    estimatedTokenDelta,
    ...(latencyDeltaMs !== undefined ? { latencyDeltaMs } : {}),
    ...(scoreDelta !== undefined ? { scoreDelta } : {}),
    baselineSignals,
    candidateSignals,
    verdict,
    highlights,
  }
}

function formatSigned(value: number, suffix = ''): string {
  return `${value > 0 ? '+' : ''}${value}${suffix}`
}

export function formatAbComparisonReport(diff: PromptAbComparison): string {
  const lines = [
    `## A/B Comparison: ${diff.baselineLabel} -> ${diff.candidateLabel} [${diff.verdict.toUpperCase()}]`,
    `- Size delta: ${formatSigned(diff.charDelta)} chars · ${formatSigned(diff.wordDelta)} words · ${formatSigned(diff.estimatedTokenDelta)} est. tokens`,
  ]
  if (diff.latencyDeltaMs !== undefined) {
    lines.push(`- Latency delta: ${formatSigned(diff.latencyDeltaMs, 'ms')}`)
  }
  if (diff.scoreDelta !== undefined) {
    lines.push(`- Score delta: ${formatSigned(diff.scoreDelta)}`)
  }
  lines.push('', 'Highlights:')
  for (const item of diff.highlights) {
    lines.push(`- ${item}`)
  }
  return lines.join('\n')
}

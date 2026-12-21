// Sentra Prompt — Model Capability Helpers (Reasoning & Parameter Hygiene)

const REASONING_MODEL_PATTERNS: RegExp[] = [
  /^gemini-(?:helium|4-|3(?:\b|[.-])|2\.5(?:\b|[.-]))/i,
  /^claude-(?:sonnet|opus|haiku)-(?:5(?:\b|-)|4-[789](?:\b|-))/i,
  /^(?:openai\/)?(?:gpt-5(?:\b|-)|o1(?:\b|-)|o3(?:\b|-)|o4(?:\b|-))/i,
  /^deepseek-r1/i,
  /^grok-3-mini/i,
]

const OMIT_TEMPERATURE_PATTERNS: RegExp[] = [
  // Anthropic removed sampling params (temperature/top_p/top_k) starting with Claude 4.7 / 5.x.
  /^claude-(?:sonnet|opus|haiku)-(?:5(?:\b|-)|4-[789](?:\b|-))/i,
  // OpenAI reasoning series ignore or reject explicit temperature values.
  /^(?:openai\/)?(?:o1(?:\b|-)|o3(?:\b|-)|o4(?:\b|-)|gpt-5(?:\b|-))/i,
  // Modern Gemini thinking/helium/4 series work best at default temperature without forcing 0.
  /^gemini-(?:helium|4-|3(?:\b|[.-])|2\.5(?:\b|[.-]))/i,
]

export function isReasoningModel(model: string): boolean {
  const normalized = model.trim()
  if (!normalized) {
    return false
  }
  return REASONING_MODEL_PATTERNS.some((pattern) => pattern.test(normalized))
}

export function shouldOmitTemperature(model: string): boolean {
  const normalized = model.trim()
  if (!normalized) {
    return false
  }
  return OMIT_TEMPERATURE_PATTERNS.some((pattern) => pattern.test(normalized))
}

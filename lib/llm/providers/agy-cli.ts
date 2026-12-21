// Sentra Prompt — Antigravity CLI Provider (uses official unmodified `agy` CLI)
import { spawn } from 'node:child_process'

import type { LLMProviderAdapter, ProviderConfig } from '../types'

import { DEFAULT_MODEL_MAP } from '@/lib/constants'
import type { LLMRequest, LLMResponse } from '@/types'

const AGY_CLI_TIMEOUT_MS = 120_000
const AGY_CLI_AUTH_TIMEOUT_MS = 10_000

export type AgyCliStreamEvent =
  | { kind: 'delta'; text: string }
  | {
      kind: 'result'
      status: 'SUCCESS' | 'ERROR'
      response: string
      error?: string
      tokensUsed?: number
    }

export function buildAgyCliArgs(model: string): string[] {
  return [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--model',
    model,
    '--disable-slash-commands',
    '--print-timeout',
    '120s',
  ]
}

export function buildAgyCliPrompt(systemPrompt: string | undefined, userPrompt: string): string {
  const trimmedSystem = systemPrompt?.trim()
  if (trimmedSystem) {
    return `${trimmedSystem}\n\n${userPrompt}`
  }
  return userPrompt
}

export function buildAgyCliStreamInput(prompt: string): string {
  return `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`
}

export function parseAgyCliStreamLine(line: string): AgyCliStreamEvent | null {
  const trimmed = line.trim()
  if (!trimmed) {
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return null
  }

  const record = parsed as Record<string, unknown>

  if (record.event === 'step_update' && typeof record.step_update === 'object' && record.step_update !== null) {
    const update = record.step_update as Record<string, unknown>
    if (
      update.step_type === 'agent_response' &&
      typeof update.text_delta === 'string' &&
      update.text_delta.length > 0
    ) {
      return { kind: 'delta', text: update.text_delta }
    }
    return null
  }

  if (record.event === 'result' && typeof record.result === 'object' && record.result !== null) {
    const result = record.result as Record<string, unknown>
    const status = result.status === 'ERROR' ? 'ERROR' : 'SUCCESS'
    const response = typeof result.response === 'string' ? result.response : ''
    const error = typeof result.error === 'string' && result.error.trim() ? result.error.trim() : undefined
    const usage =
      typeof result.usage === 'object' && result.usage !== null
        ? (result.usage as Record<string, unknown>)
        : null
    const tokensUsed =
      usage && typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens)
        ? usage.total_tokens
        : undefined

    return {
      kind: 'result',
      status,
      response,
      ...(error ? { error } : {}),
      ...(tokensUsed !== undefined ? { tokensUsed } : {}),
    }
  }

  return null
}

function getAgyExecutable(): string {
  return process.env.SENTRA_AGY_CLI_BIN?.trim() || 'agy'
}

export class AgyCliProvider implements LLMProviderAdapter {
  readonly name = 'AGY_CLI'
  readonly defaultModel = DEFAULT_MODEL_MAP.AGY_CLI
  private model: string

  get activeModel() {
    return this.model
  }

  constructor(config: ProviderConfig) {
    this.model = config.model?.trim() || this.defaultModel
  }

  async generate(request: LLMRequest): Promise<LLMResponse> {
    const args = buildAgyCliArgs(this.model)
    const executable = getAgyExecutable()
    const payload = buildAgyCliStreamInput(buildAgyCliPrompt(request.systemPrompt, request.userPrompt))

    return new Promise<LLMResponse>((resolve, reject) => {
      const child = spawn(executable, args, {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      let buffer = ''
      let streamedText = ''
      let finalResponse: string | undefined
      let tokensUsed: number | undefined
      let resultError: string | undefined
      let stderr = ''
      let settled = false

      const handleLine = (line: string) => {
        const event = parseAgyCliStreamLine(line)
        if (!event) return
        if (event.kind === 'delta') {
          streamedText += event.text
          return
        }
        if (event.status === 'ERROR') {
          resultError = event.error || 'Antigravity CLI returned an error status.'
          return
        }
        finalResponse = event.response
        if (event.tokensUsed !== undefined) {
          tokensUsed = event.tokensUsed
        }
      }

      const finish = (err?: Error, response?: LLMResponse) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else if (response) resolve(response)
      }

      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // ignore kill failure
        }
        finish(new Error(`Antigravity CLI timed out after ${AGY_CLI_TIMEOUT_MS / 1000}s`))
      }, AGY_CLI_TIMEOUT_MS)

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          handleLine(line)
        }
      })

      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk
      })

      child.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {
          finish(
            new Error(
              'Antigravity CLI (agy) not found in PATH. Install agy CLI or switch provider.'
            )
          )
          return
        }
        finish(error)
      })

      child.on('close', (code) => {
        if (buffer.trim()) {
          handleLine(buffer)
          buffer = ''
        }

        if (resultError || code !== 0) {
          const detail = resultError || stderr.trim() || `exit code ${code ?? 'unknown'}`
          finish(new Error(`Antigravity CLI failed: ${detail}`))
          return
        }

        finish(undefined, {
          content: (finalResponse ?? streamedText).trim(),
          model: this.model,
          ...(typeof tokensUsed === 'number' ? { tokensUsed } : {}),
          finishReason: 'end_turn',
        })
      })

      child.stdin.write(payload, 'utf8')
      child.stdin.end()
    })
  }

  async *generateStream(request: LLMRequest): AsyncGenerator<string, void, unknown> {
    const args = buildAgyCliArgs(this.model)
    const executable = getAgyExecutable()
    const payload = buildAgyCliStreamInput(buildAgyCliPrompt(request.systemPrompt, request.userPrompt))

    const child = spawn(executable, args, {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    let buffer = ''
    let stderr = ''
    let spawnError: Error | null = null
    let exitCode: number | null = null
    let closed = false
    let yieldedAny = false

    const queue: string[] = []
    let notifyNext: (() => void) | null = null
    const wake = () => {
      if (notifyNext) {
        const fn = notifyNext
        notifyNext = null
        fn()
      }
    }

    const handleLine = (line: string) => {
      const event = parseAgyCliStreamLine(line)
      if (!event) return
      if (event.kind === 'delta') {
        yieldedAny = true
        queue.push(event.text)
        wake()
        return
      }
      if (event.status === 'ERROR') {
        spawnError = new Error(
          `Antigravity CLI failed: ${event.error || 'Antigravity CLI returned an error status.'}`
        )
        wake()
        return
      }
      if (!yieldedAny && event.response) {
        yieldedAny = true
        queue.push(event.response)
        wake()
      }
    }

    const timer = setTimeout(() => {
      spawnError = new Error(`Antigravity CLI timed out after ${AGY_CLI_TIMEOUT_MS / 1000}s`)
      try {
        child.kill()
      } catch {
        // ignore kill failure
      }
      closed = true
      wake()
    }, AGY_CLI_TIMEOUT_MS)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        handleLine(line)
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })

    child.on('error', (error: NodeJS.ErrnoException) => {
      spawnError =
        error.code === 'ENOENT'
          ? new Error(
              'Antigravity CLI (agy) not found in PATH. Install agy CLI or switch provider.'
            )
          : error
      closed = true
      wake()
    })

    child.on('close', (code) => {
      if (buffer.trim()) {
        handleLine(buffer)
        buffer = ''
      }
      exitCode = code
      closed = true
      wake()
    })

    child.stdin.write(payload, 'utf8')
    child.stdin.end()

    try {
      while (!closed || queue.length > 0) {
        if (queue.length > 0) {
          yield queue.shift() as string
          continue
        }
        await new Promise<void>((resolve) => {
          notifyNext = resolve
        })
      }

      if (spawnError) {
        throw spawnError
      }

      if (exitCode !== 0) {
        const detail = stderr.trim() || `exit code ${exitCode ?? 'unknown'}`
        throw new Error(`Antigravity CLI failed: ${detail}`)
      }
    } finally {
      clearTimeout(timer)
      if (!closed) {
        try {
          child.kill()
        } catch {
          // ignore kill failure
        }
      }
    }
  }

  async validateApiKey(): Promise<boolean> {
    const executable = getAgyExecutable()
    return new Promise<boolean>((resolve) => {
      const child = spawn(executable, ['models'], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })

      let stdout = ''
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // ignore
        }
        resolve(false)
      }, AGY_CLI_AUTH_TIMEOUT_MS)

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk
      })

      child.on('error', () => {
        clearTimeout(timer)
        resolve(false)
      })

      child.on('close', (code) => {
        clearTimeout(timer)
        resolve(code === 0 && stdout.trim().length > 0)
      })
    })
  }
}

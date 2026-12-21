import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import type { OutputKind } from '@/types'

export type DesktopArtifactTarget = 'file' | 'claude-cli' | 'agy-cli'

export interface DispatchDesktopArtifactInput {
  target: DesktopArtifactTarget
  content: string
  title?: string
  destinationDir?: string
  outputKind?: OutputKind
  defaultExportDir: string
}

export interface DispatchDesktopArtifactResult {
  target: DesktopArtifactTarget
  filePath: string
  bytesWritten: number
  launched?: boolean
}

function formatTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function buildSlug(title?: string): string {
  const raw = (title ?? 'prompt')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return raw || 'prompt'
}

function kindSegment(outputKind?: OutputKind): string {
  if (outputKind === 'CODING_BRIEF') return 'brief'
  if (outputKind === 'PROMPT_TEMPLATE') return 'template'
  return 'prompt'
}

export function buildArtifactFileName(title?: string, outputKind?: OutputKind, date = new Date()): string {
  return `${formatTimestamp(date)}-${kindSegment(outputKind)}-${buildSlug(title)}.md`
}

function resolveTargetDirectory(destinationDir: string | undefined, defaultExportDir: string): string {
  const candidate = destinationDir?.trim()
  if (candidate) {
    const resolved = path.resolve(candidate)
    if (existsSync(resolved) && statSync(resolved).isDirectory()) {
      return resolved
    }
    throw new Error(`Destination directory does not exist: ${resolved}`)
  }

  const resolvedDefault = path.resolve(defaultExportDir)
  mkdirSync(resolvedDefault, { recursive: true })
  return resolvedDefault
}

function writeUtf8Atomic(filePath: string, content: string): number {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  const bytes = Buffer.byteLength(content, 'utf8')
  try {
    writeFileSync(tempPath, content, 'utf8')
    renameSync(tempPath, filePath)
    return bytes
  } catch (error) {
    try {
      rmSync(tempPath, { force: true })
    } catch {
      // ignore cleanup failure
    }
    throw error
  }
}

export function buildTerminalLaunchSpec(
  target: 'claude-cli' | 'agy-cli',
  filePath: string
): { windowTitle: string; command: string; args: string[] } {
  // Pass only the verified file path; never interpolate untrusted prompt content into a shell command.
  const escapedFile = filePath.replace(/'/g, "''")
  const binary = target === 'agy-cli' ? 'agy' : 'claude'
  const windowTitle = target === 'agy-cli' ? 'Sentra AGY Dispatch' : 'Sentra Claude Dispatch'
  const psCommand = `Write-Host 'Sentra Prompt exported to: ${escapedFile}' -ForegroundColor Cyan; ${binary}`

  return {
    windowTitle,
    command: 'cmd.exe',
    args: ['/c', 'start', windowTitle, 'pwsh.exe', '-NoExit', '-NoProfile', '-Command', psCommand],
  }
}

function launchDetachedCliTerminal(target: 'claude-cli' | 'agy-cli', workDir: string, filePath: string): boolean {
  try {
    if (process.platform === 'win32') {
      const spec = buildTerminalLaunchSpec(target, filePath)
      const child = spawn(spec.command, spec.args, {
        cwd: workDir,
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      })
      child.unref()
      return true
    }

    return false
  } catch {
    return false
  }
}

export function dispatchDesktopArtifact(
  input: DispatchDesktopArtifactInput
): DispatchDesktopArtifactResult {
  const targetDir = resolveTargetDirectory(input.destinationDir, input.defaultExportDir)
  const fileName = buildArtifactFileName(input.title, input.outputKind)
  const filePath = path.join(targetDir, fileName)
  const bytesWritten = writeUtf8Atomic(filePath, `${input.content.trimEnd()}\n`)

  if (input.target === 'claude-cli' || input.target === 'agy-cli') {
    const launched = launchDetachedCliTerminal(input.target, targetDir, filePath)
    return {
      target: input.target,
      filePath,
      bytesWritten,
      launched,
    }
  }

  return {
    target: input.target,
    filePath,
    bytesWritten,
  }
}

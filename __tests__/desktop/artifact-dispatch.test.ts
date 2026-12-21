import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  buildArtifactFileName,
  buildTerminalLaunchSpec,
  dispatchDesktopArtifact,
} from '@/desktop/ipc/artifact-dispatch'

describe('artifact-dispatch', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'sentra-dispatch-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('sanitizes title into a safe timestamped markdown filename', () => {
    const fixedDate = new Date(2026, 11, 1, 17, 30, 5)
    const name = buildArtifactFileName('../../Unsafe Title!! 🚀', 'CODING_BRIEF', fixedDate)
    expect(name).toBe('20261201-173005-brief-unsafe-title.md')
  })

  it('writes markdown artifact atomically to defaultExportDir or destinationDir', () => {
    const result = dispatchDesktopArtifact({
      target: 'file',
      content: '## GOAL\nShip feature cleanly.',
      title: 'Clinic Booking Brief',
      outputKind: 'CODING_BRIEF',
      defaultExportDir: tempDir,
    })

    expect(result.target).toBe('file')
    expect(existsSync(result.filePath)).toBe(true)
    expect(path.dirname(result.filePath)).toBe(tempDir)
    expect(readFileSync(result.filePath, 'utf8')).toBe('## GOAL\nShip feature cleanly.\n')
  })

  it('throws when explicit destinationDir does not exist', () => {
    expect(() =>
      dispatchDesktopArtifact({
        target: 'file',
        content: 'hello',
        destinationDir: path.join(tempDir, 'nonexistent-folder'),
        defaultExportDir: tempDir,
      })
    ).toThrow(/does not exist/i)
  })

  it('builds safe detached terminal launch specs for claude-cli and agy-cli without prompt interpolation', () => {
    const filePath = 'E:\\repo\\20261221-prompt.md'

    const claudeSpec = buildTerminalLaunchSpec('claude-cli', filePath)
    expect(claudeSpec.command).toBe('cmd.exe')
    expect(claudeSpec.windowTitle).toBe('Sentra Claude Dispatch')
    expect(claudeSpec.args.join(' ')).toContain(filePath)
    expect(claudeSpec.args.join(' ')).toMatch(/;\s*claude$/)

    const agySpec = buildTerminalLaunchSpec('agy-cli', filePath)
    expect(agySpec.command).toBe('cmd.exe')
    expect(agySpec.windowTitle).toBe('Sentra AGY Dispatch')
    expect(agySpec.args.join(' ')).toContain(filePath)
    expect(agySpec.args.join(' ')).toMatch(/;\s*agy$/)
  })
})

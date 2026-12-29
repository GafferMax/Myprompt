import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  buildDeepRepoContext,
  computeRepoFingerprint,
  formatDeepRepoContext,
  redactSecrets,
} from '@/lib/optimizer/repo-context-deep'

describe('repo-context-deep', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'sentra-deep-repo-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('redacts Anthropic, OpenRouter, GitHub, AWS, and JWT secrets from text', () => {
    const antTok = ['sk', 'ant', 'api03', 'synthetic000000000000'].join('-')
    const orTok = ['sk', 'or', 'v1', '00000000000000000000000000000000'].join('-')
    const ghTok = ['ghp', '000000000000000000000000000000000000'].join('_')
    const awsTok = ['AKIA', '0000000000000000'].join('')
    const jwtTok = [
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'eyJzdWIiOiIxMjM0In0',
      'syntheticSignature1234567890',
    ].join('.')
    const dirty = [
      `ANTHROPIC_API_KEY=${antTok}`,
      `OPENROUTER=${orTok}`,
      `GH=${ghTok}`,
      `AWS=${awsTok}`,
      `JWT=${jwtTok}`,
    ].join('\n')

    const clean = redactSecrets(dirty)
    expect(clean).not.toContain(antTok)
    expect(clean).not.toContain(orTok)
    expect(clean).not.toContain(ghTok)
    expect(clean).not.toContain(awsTok)
    expect(clean).not.toContain('eyJhbGciOiJIUzI1NiIs')
    expect(clean).toContain('[REDACTED]')
  })

  it('caps huge README/docs, skips .env* and node_modules, and stays <= 3600 chars', async () => {
    const envSecret = ['sk', 'ant', 'api03', 'neverreadthis0000'].join('-')
    mkdirSync(path.join(tempDir, 'src'))
    mkdirSync(path.join(tempDir, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(path.join(tempDir, '.env.local'), `SECRET=${envSecret}`, 'utf8')
    writeFileSync(
      path.join(tempDir, 'package.json'),
      JSON.stringify({
        name: 'klinik-app',
        scripts: { test: 'vitest run' },
        dependencies: { next: '15.0.0' },
      }),
      'utf8'
    )
    writeFileSync(path.join(tempDir, 'README.md'), `# Klinik App\n${'word '.repeat(500_000)}`, 'utf8')

    const ctx = await buildDeepRepoContext(tempDir)
    expect(ctx).not.toBeNull()
    const formatted = formatDeepRepoContext(ctx!, 3600)
    expect(formatted.length).toBeLessThanOrEqual(3600)
    expect(formatted).toContain('klinik-app')
    expect(formatted).not.toContain('.env.local')
    expect(formatted).not.toContain(envSecret)
    expect(formatted).not.toContain('node_modules')
  })

  it('reads the branch name from .git/HEAD', async () => {
    mkdirSync(path.join(tempDir, '.git'))
    writeFileSync(path.join(tempDir, '.git', 'HEAD'), 'ref: refs/heads/feat/contoh\n', 'utf8')
    expect((await buildDeepRepoContext(tempDir))?.branch).toBe('feat/contoh')

    writeFileSync(path.join(tempDir, '.git', 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n', 'utf8')
    expect((await buildDeepRepoContext(tempDir))?.branch).toBeUndefined()
  })

  it('handles empty folders, non-git directories, and file paths safely', async () => {
    const emptyDir = path.join(tempDir, 'empty')
    mkdirSync(emptyDir)
    const filePath = path.join(tempDir, 'not-a-dir.txt')
    writeFileSync(filePath, 'hello', 'utf8')

    expect(await buildDeepRepoContext(filePath)).toBeNull()
    expect(await buildDeepRepoContext(path.join(tempDir, 'missing'))).toBeNull()

    const emptyCtx = await buildDeepRepoContext(emptyDir)
    expect(emptyCtx).not.toBeNull()
    expect(emptyCtx?.branch).toBeUndefined()
    expect(emptyCtx?.repoName).toBe('empty')
  })

  it('changes fingerprint when package.json mtime/size changes', () => {
    const pkgPath = path.join(tempDir, 'package.json')
    writeFileSync(pkgPath, '{"name":"a"}', 'utf8')
    const fp1 = computeRepoFingerprint(tempDir)
    writeFileSync(pkgPath, '{"name":"a-updated"}', 'utf8')
    const fp2 = computeRepoFingerprint(tempDir)
    expect(fp1).not.toBe(fp2)
  })
})

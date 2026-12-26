import { createHash } from 'node:crypto'
import { existsSync, openSync, readSync, closeSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

import { scanRepoContext } from '@/lib/optimizer/repo-context'

export interface DeepRepoContext {
  repoPath: string
  repoName: string
  projectName?: string
  packageManager?: string
  branch?: string
  technologies: string[]
  scripts: string[]
  keyFiles: string[]
  treeLines: string[]
  docExcerpts: Array<{ source: string; excerpt: string }>
  fingerprint: string
  generatedAt: string
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'dist-electron',
  'build',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  '.turbo',
])

const FINGERPRINT_TARGETS = [
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  path.join('.git', 'HEAD'),
  path.join('.git', 'index'),
]

const DOC_CANDIDATES = [
  'README.md',
  'AGENTS.md',
  'CLAUDE.md',
  path.join('.agents', 'CONTEXT.md'),
  path.join('.agents', 'HANDOFF.md'),
]

const KEY_FILE_NAMES = new Set([
  'package.json',
  'tsconfig.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'prisma/schema.prisma',
  'README.md',
  'AGENTS.md',
])

const MAX_DOC_READ_BYTES = 64 * 1024
const MAX_DOC_EXCERPT_CHARS = 600
const MAX_TREE_LINES = 40
const DEFAULT_MAX_FORMAT_CHARS = 3_600

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-or-v1-[A-Za-z0-9]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
]

export function redactSecrets(text: string): string {
  let clean = text
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, '[REDACTED]')
  }
  return clean
}

export function computeRepoFingerprint(repoPath: string): string {
  const resolved = path.resolve(repoPath)
  const hash = createHash('sha256')

  for (const rel of FINGERPRINT_TARGETS) {
    const full = path.join(resolved, rel)
    if (!existsSync(full)) {
      hash.update(`${rel}:missing;`)
      continue
    }
    try {
      const st = statSync(full)
      hash.update(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)};`)
    } catch {
      hash.update(`${rel}:err;`)
    }
  }

  return hash.digest('hex')
}

function readHeadUtf8(filePath: string, maxBytes: number): string {
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(maxBytes)
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

function cleanDocExcerpt(raw: string): string {
  const stripped = raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  const redacted = redactSecrets(stripped)
  return redacted.length > MAX_DOC_EXCERPT_CHARS
    ? `${redacted.slice(0, MAX_DOC_EXCERPT_CHARS - 3)}...`
    : redacted
}

function collectDepthTwoTree(repoPath: string): { treeLines: string[]; keyFiles: string[] } {
  const treeLines: string[] = []
  const keyFiles: string[] = []

  const topEntries = readdirSync(repoPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  )

  for (const entry of topEntries) {
    if (entry.name.startsWith('.env')) continue
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue

    if (entry.isDirectory()) {
      treeLines.push(`${entry.name}/`)
      const subDir = path.join(repoPath, entry.name)
      try {
        const subEntries = readdirSync(subDir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name)
        )
        for (const sub of subEntries) {
          if (sub.name.startsWith('.env')) continue
          if (sub.isDirectory() && SKIP_DIRS.has(sub.name)) continue
          const rel = `${entry.name}/${sub.name}`
          if (KEY_FILE_NAMES.has(rel)) {
            keyFiles.push(rel)
          }
          if (treeLines.length < MAX_TREE_LINES) {
            treeLines.push(`  ${sub.isDirectory() ? `${sub.name}/` : sub.name}`)
          }
        }
      } catch {
        // ignore unreadable subdirectory
      }
    } else {
      if (KEY_FILE_NAMES.has(entry.name)) {
        keyFiles.push(entry.name)
      }
      if (treeLines.length < MAX_TREE_LINES) {
        treeLines.push(entry.name)
      }
    }

    if (treeLines.length >= MAX_TREE_LINES) {
      break
    }
  }

  return { treeLines, keyFiles }
}

// Read from .git/HEAD instead of running git: the attached folder belongs to
// whoever made it, and git acts on the settings stored inside the folder.
function detectGitBranch(repoPath: string): string | undefined {
  try {
    const head = readHeadUtf8(path.join(repoPath, '.git', 'HEAD'), 1024)
    return /^ref: refs\/heads\/([^\r\n]+)/.exec(head)?.[1]
  } catch {
    return undefined
  }
}

export async function buildDeepRepoContext(repoPath: string): Promise<DeepRepoContext | null> {
  const resolved = path.resolve(repoPath)
  const base = await scanRepoContext(resolved)
  if (!base) {
    return null
  }

  const { treeLines, keyFiles } = collectDepthTwoTree(resolved)
  const branch = detectGitBranch(resolved)
  const docExcerpts: Array<{ source: string; excerpt: string }> = []

  for (const rel of DOC_CANDIDATES) {
    const full = path.join(resolved, rel)
    if (!existsSync(full)) continue
    try {
      const st = statSync(full)
      if (!st.isFile() || st.size === 0) continue
      const excerpt = cleanDocExcerpt(readHeadUtf8(full, MAX_DOC_READ_BYTES))
      if (excerpt) {
        docExcerpts.push({ source: rel.replace(/\\/g, '/'), excerpt })
      }
    } catch {
      // ignore unreadable docs
    }
  }

  return {
    repoPath: resolved,
    repoName: path.basename(resolved) || resolved,
    ...(base.projectName ? { projectName: base.projectName } : {}),
    ...(base.packageManager ? { packageManager: base.packageManager } : {}),
    ...(branch ? { branch } : {}),
    technologies: base.technologies,
    scripts: base.scripts,
    keyFiles,
    treeLines,
    docExcerpts,
    fingerprint: computeRepoFingerprint(resolved),
    generatedAt: new Date().toISOString(),
  }
}

export function formatDeepRepoContext(
  ctx: DeepRepoContext,
  maxChars = DEFAULT_MAX_FORMAT_CHARS
): string {
  const lines: string[] = [`Repository path: ${ctx.repoPath}`]

  if (ctx.projectName) {
    lines.push(`Project name: ${ctx.projectName}`)
  }
  if (ctx.packageManager) {
    lines.push(`Package manager: ${ctx.packageManager}`)
  }
  if (ctx.branch) {
    lines.push(`Git branch: ${ctx.branch}`)
  }
  if (ctx.technologies.length > 0) {
    lines.push(`Detected stack: ${ctx.technologies.join(', ')}`)
  }
  if (ctx.scripts.length > 0) {
    lines.push(`Runnable scripts: ${ctx.scripts.join(', ')}`)
  }
  if (ctx.keyFiles.length > 0) {
    lines.push(`Key files: ${ctx.keyFiles.join(', ')}`)
  }
  if (ctx.treeLines.length > 0) {
    lines.push('Structure:', ...ctx.treeLines.map((line) => `  ${line}`))
  }
  for (const doc of ctx.docExcerpts) {
    lines.push(`Doc (${doc.source}): ${doc.excerpt}`)
  }

  const formatted = redactSecrets(lines.join('\n'))
  if (formatted.length <= maxChars) {
    return formatted
  }

  return `${formatted.slice(0, Math.max(0, maxChars - 3))}...`
}

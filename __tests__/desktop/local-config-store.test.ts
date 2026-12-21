import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_DESKTOP_HOTKEY,
  deleteLocalProviderKey,
  getLocalProviderKey,
  hydrateProcessEnvFromLocalConfig,
  listLocalProviderKeyStates,
  loadLocalDesktopConfig,
  setLocalActiveProvider,
  setLocalHotkey,
  setLocalProviderKey,
  setLocalProviderModel,
  type LocalVaultCryptoAdapter,
} from '@/lib/desktop/local-config-store'

const mockCrypto: LocalVaultCryptoAdapter = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(`ENC:${plain.split('').reverse().join('')}`, 'utf8'),
  decryptString: (cipher) => {
    const text = cipher.toString('utf8')
    if (!text.startsWith('ENC:')) throw new Error('Invalid cipher')
    return text.slice(4).split('').reverse().join('')
  },
}

const ENV_SNAPSHOT = { ...process.env }

describe('local-config-store', () => {
  let tempDir: string
  let configPath: string

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), 'sentra-local-cfg-'))
    configPath = path.join(tempDir, 'sentra-desktop-config.json')
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_MODEL
    delete process.env.SENTRA_CLAUDE_CLI
    delete process.env.SENTRA_AGY_CLI
    delete process.env.AGY_CLI_MODEL
    delete process.env.SENTRA_DESKTOP_PROVIDER
  })

  afterEach(() => {
    process.env = { ...ENV_SNAPSHOT }
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('returns default config and does not mutate env when config file does not exist', () => {
    const config = hydrateProcessEnvFromLocalConfig(configPath, mockCrypto)
    expect(config.hotkey).toBe(DEFAULT_DESKTOP_HOTKEY)
    expect(config.claudeCliEnabled).toBe(false)
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(process.env.SENTRA_CLAUDE_CLI).toBeUndefined()
  })

  it('encrypts API keys on disk via safeStorage adapter and decrypts cleanly', () => {
    const secret = ['sk', 'ant', 'api03', 'synthetic', 'value', '999'].join('-')
    setLocalProviderKey(configPath, 'CLAUDE', secret, mockCrypto)

    const diskContent = readFileSync(configPath, 'utf8')
    expect(diskContent).not.toContain(secret)
    expect(diskContent).toContain('"encoding": "safeStorage"')

    expect(getLocalProviderKey(configPath, 'CLAUDE', mockCrypto)).toBe(secret)

    const states = listLocalProviderKeyStates(configPath)
    expect(states.find((s) => s.provider === 'CLAUDE')).toEqual({
      provider: 'CLAUDE',
      hasKey: true,
      source: 'USER',
    })

    deleteLocalProviderKey(configPath, 'CLAUDE')
    expect(getLocalProviderKey(configPath, 'CLAUDE', mockCrypto)).toBeNull()
  })

  it('persists model overrides, activeProvider, claudeCliEnabled, and hotkey and hydrates env', () => {
    const hydratedSecret = ['sk', 'ant', 'api03', 'hydrated0000'].join('-')
    setLocalProviderKey(configPath, 'CLAUDE', hydratedSecret, mockCrypto)
    setLocalProviderModel(configPath, 'CLAUDE', 'claude-opus-5-5')
    setLocalActiveProvider(configPath, 'CLAUDE_CLI')
    setLocalHotkey(configPath, 'CommandOrControl+Shift+Space')

    const loaded = loadLocalDesktopConfig(configPath)
    expect(loaded.models.CLAUDE).toBe('claude-opus-5-5')
    expect(loaded.activeProvider).toBe('CLAUDE_CLI')
    expect(loaded.claudeCliEnabled).toBe(true)
    expect(loaded.hotkey).toBe('CommandOrControl+Shift+Space')

    hydrateProcessEnvFromLocalConfig(configPath, mockCrypto)
    expect(process.env.ANTHROPIC_API_KEY).toBe(hydratedSecret)
    expect(process.env.ANTHROPIC_MODEL).toBe('claude-opus-5-5')
    expect(process.env.SENTRA_CLAUDE_CLI).toBe('1')
    expect(process.env.SENTRA_DESKTOP_PROVIDER).toBe('CLAUDE_CLI')

    // Resetting model override to 'default' removes it
    const afterReset = setLocalProviderModel(configPath, 'CLAUDE', 'default')
    expect(afterReset.models.CLAUDE).toBeUndefined()
  })

  it('persists AGY_CLI activeProvider, agyCliEnabled, and gemini-helium-medium model override', () => {
    setLocalActiveProvider(configPath, 'AGY_CLI')
    setLocalProviderModel(configPath, 'AGY_CLI', 'gemini-helium-medium')

    const loaded = loadLocalDesktopConfig(configPath)
    expect(loaded.activeProvider).toBe('AGY_CLI')
    expect(loaded.agyCliEnabled).toBe(true)
    expect(loaded.models.AGY_CLI).toBe('gemini-helium-medium')

    const states = listLocalProviderKeyStates(configPath)
    expect(states.find((s) => s.provider === 'AGY_CLI')).toEqual({
      provider: 'AGY_CLI',
      hasKey: true,
      source: 'LOCAL',
    })

    hydrateProcessEnvFromLocalConfig(configPath, mockCrypto)
    expect(process.env.SENTRA_AGY_CLI).toBe('1')
    expect(process.env.AGY_CLI_MODEL).toBe('gemini-helium-medium')
    expect(process.env.SENTRA_DESKTOP_PROVIDER).toBe('AGY_CLI')
  })
})

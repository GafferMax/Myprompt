import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { z } from 'zod'

import { LLMProviderNameSchema, type LLMProviderName, type ProviderKeySource, type ProviderKeyStatus } from '@/types'

export const DEFAULT_DESKTOP_HOTKEY = 'CommandOrControl+Alt+P'

export const EncryptedVaultEntrySchema = z.object({
  encoding: z.enum(['safeStorage', 'plain']),
  data: z.string(),
})
export type EncryptedVaultEntry = z.infer<typeof EncryptedVaultEntrySchema>

export const LocalDesktopConfigSchema = z.object({
  version: z.literal(1).default(1),
  activeProvider: LLMProviderNameSchema.optional(),
  models: z.record(z.string(), z.string()).default({}),
  claudeCliEnabled: z.boolean().default(false),
  agyCliEnabled: z.boolean().default(false),
  hotkey: z.string().min(1).default(DEFAULT_DESKTOP_HOTKEY),
  encryptedKeys: z.record(z.string(), EncryptedVaultEntrySchema).default({}),
})
export type LocalDesktopConfig = z.infer<typeof LocalDesktopConfigSchema>

export type LocalVaultApiProvider = Exclude<LLMProviderName, 'LOCAL' | 'CLAUDE_CLI' | 'AGY_CLI'>

export interface LocalVaultCryptoAdapter {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(cipher: Buffer): string
}

const PROVIDER_ENV_KEY_MAP: Record<LocalVaultApiProvider, string> = {
  CLAUDE: 'ANTHROPIC_API_KEY',
  OPENAI: 'OPENAI_API_KEY',
  MISTRAL: 'MISTRAL_API_KEY',
  QWEN: 'QWEN_API_KEY',
  GROK: 'XAI_API_KEY',
}

const PROVIDER_MODEL_ENV_MAP: Partial<Record<LLMProviderName, string>> = {
  CLAUDE: 'ANTHROPIC_MODEL',
  CLAUDE_CLI: 'CLAUDE_CLI_MODEL',
  AGY_CLI: 'AGY_CLI_MODEL',
  OPENAI: 'OPENAI_MODEL',
}

const ORDERED_PROVIDERS: LLMProviderName[] = [
  'CLAUDE',
  'CLAUDE_CLI',
  'AGY_CLI',
  'OPENAI',
  'MISTRAL',
  'QWEN',
  'GROK',
  'LOCAL',
]

export const fallbackPlainCryptoAdapter: LocalVaultCryptoAdapter = {
  isEncryptionAvailable: () => false,
  encryptString: (plain) => Buffer.from(plain, 'utf8'),
  decryptString: (cipher) => cipher.toString('utf8'),
}

export function createDefaultLocalDesktopConfig(): LocalDesktopConfig {
  return LocalDesktopConfigSchema.parse({})
}

export function loadLocalDesktopConfig(filePath: string): LocalDesktopConfig {
  if (!existsSync(filePath)) {
    return createDefaultLocalDesktopConfig()
  }

  try {
    const raw = readFileSync(filePath, 'utf8')
    return LocalDesktopConfigSchema.parse(JSON.parse(raw))
  } catch {
    return createDefaultLocalDesktopConfig()
  }
}

export function saveLocalDesktopConfig(filePath: string, config: LocalDesktopConfig): void {
  const normalized = LocalDesktopConfigSchema.parse(config)
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`

  mkdirSync(dirname(filePath), { recursive: true })
  try {
    writeFileSync(tempPath, JSON.stringify(normalized, null, 2), 'utf8')
    renameSync(tempPath, filePath)
  } catch (error) {
    try {
      rmSync(tempPath, { force: true })
    } catch {
      // ignore temp cleanup failure
    }
    throw error
  }
}

function encryptKeyValue(apiKey: string, crypto: LocalVaultCryptoAdapter): EncryptedVaultEntry {
  const trimmed = apiKey.trim()
  if (crypto.isEncryptionAvailable()) {
    const encrypted = crypto.encryptString(trimmed)
    return {
      encoding: 'safeStorage',
      data: encrypted.toString('base64'),
    }
  }

  return {
    encoding: 'plain',
    data: Buffer.from(trimmed, 'utf8').toString('base64'),
  }
}

function decryptKeyValue(entry: EncryptedVaultEntry, crypto: LocalVaultCryptoAdapter): string | null {
  try {
    const buf = Buffer.from(entry.data, 'base64')
    if (entry.encoding === 'safeStorage') {
      if (!crypto.isEncryptionAvailable()) {
        return null
      }
      const decrypted = crypto.decryptString(buf).trim()
      return decrypted || null
    }

    const plain = buf.toString('utf8').trim()
    return plain || null
  } catch {
    return null
  }
}

export function setLocalProviderKey(
  filePath: string,
  provider: LocalVaultApiProvider,
  apiKey: string,
  crypto: LocalVaultCryptoAdapter = fallbackPlainCryptoAdapter
): LocalDesktopConfig {
  const current = loadLocalDesktopConfig(filePath)
  const next: LocalDesktopConfig = {
    ...current,
    encryptedKeys: {
      ...current.encryptedKeys,
      [provider]: encryptKeyValue(apiKey, crypto),
    },
  }
  saveLocalDesktopConfig(filePath, next)
  return next
}

export function deleteLocalProviderKey(
  filePath: string,
  provider: LocalVaultApiProvider
): LocalDesktopConfig {
  const current = loadLocalDesktopConfig(filePath)
  const nextKeys = { ...current.encryptedKeys }
  delete nextKeys[provider]

  const next: LocalDesktopConfig = {
    ...current,
    encryptedKeys: nextKeys,
  }
  saveLocalDesktopConfig(filePath, next)
  return next
}

export function getLocalProviderKey(
  filePath: string,
  provider: LocalVaultApiProvider,
  crypto: LocalVaultCryptoAdapter = fallbackPlainCryptoAdapter
): string | null {
  const current = loadLocalDesktopConfig(filePath)
  const entry = current.encryptedKeys[provider]
  if (!entry) {
    return null
  }
  return decryptKeyValue(entry, crypto)
}

export function listLocalProviderKeyStates(filePath: string): ProviderKeyStatus[] {
  const current = loadLocalDesktopConfig(filePath)

  return ORDERED_PROVIDERS.map((provider) => {
    let source: ProviderKeySource = 'NONE'

    if (provider === 'LOCAL') {
      source = 'LOCAL'
    } else if (provider === 'CLAUDE_CLI') {
      if (current.claudeCliEnabled || process.env.SENTRA_CLAUDE_CLI === '1') {
        source = 'LOCAL'
      }
    } else if (provider === 'AGY_CLI') {
      if (current.agyCliEnabled || process.env.SENTRA_AGY_CLI === '1') {
        source = 'LOCAL'
      }
    } else if (current.encryptedKeys[provider]) {
      source = 'USER'
    } else {
      const envKey = PROVIDER_ENV_KEY_MAP[provider]
      if (process.env[envKey]?.trim()) {
        source = 'ENV'
      }
    }

    return {
      provider,
      hasKey: source !== 'NONE',
      source,
    }
  })
}

export function setLocalProviderModel(
  filePath: string,
  provider: LLMProviderName,
  model: string | null
): LocalDesktopConfig {
  const current = loadLocalDesktopConfig(filePath)
  const nextModels = { ...current.models }
  const normalized = model?.trim() ?? ''

  if (!normalized || normalized.toLowerCase() === 'default') {
    delete nextModels[provider]
  } else {
    nextModels[provider] = normalized
  }

  const next: LocalDesktopConfig = {
    ...current,
    models: nextModels,
  }
  saveLocalDesktopConfig(filePath, next)
  return next
}

export function setLocalActiveProvider(
  filePath: string,
  provider: LLMProviderName | null
): LocalDesktopConfig {
  const current = loadLocalDesktopConfig(filePath)
  const next: LocalDesktopConfig = {
    ...current,
    ...(provider ? { activeProvider: provider } : {}),
    ...(provider === 'CLAUDE_CLI' ? { claudeCliEnabled: true } : {}),
    ...(provider === 'AGY_CLI' ? { agyCliEnabled: true } : {}),
  }
  if (!provider) {
    delete next.activeProvider
  }
  saveLocalDesktopConfig(filePath, next)
  return next
}

export function setLocalHotkey(filePath: string, hotkey: string): LocalDesktopConfig {
  const current = loadLocalDesktopConfig(filePath)
  const next: LocalDesktopConfig = {
    ...current,
    hotkey: hotkey.trim() || DEFAULT_DESKTOP_HOTKEY,
  }
  saveLocalDesktopConfig(filePath, next)
  return next
}

export function applyLocalConfigToProcessEnv(
  config: LocalDesktopConfig,
  crypto: LocalVaultCryptoAdapter = fallbackPlainCryptoAdapter
): void {
  for (const [provider, envKey] of Object.entries(PROVIDER_ENV_KEY_MAP) as Array<
    [LocalVaultApiProvider, string]
  >) {
    const entry = config.encryptedKeys[provider]
    if (!entry) {
      continue
    }
    const decrypted = decryptKeyValue(entry, crypto)
    if (decrypted) {
      process.env[envKey] = decrypted
    }
  }

  for (const [provider, envKey] of Object.entries(PROVIDER_MODEL_ENV_MAP) as Array<
    [LLMProviderName, string | undefined]
  >) {
    if (!envKey) continue
    const override = config.models[provider]?.trim()
    if (override) {
      process.env[envKey] = override
    }
  }

  if (config.claudeCliEnabled) {
    process.env.SENTRA_CLAUDE_CLI = '1'
  }

  if (config.agyCliEnabled) {
    process.env.SENTRA_AGY_CLI = '1'
  }

  if (config.activeProvider) {
    process.env.SENTRA_DESKTOP_PROVIDER = config.activeProvider
  }
}

export function hydrateProcessEnvFromLocalConfig(
  filePath: string,
  crypto: LocalVaultCryptoAdapter = fallbackPlainCryptoAdapter
): LocalDesktopConfig {
  if (!existsSync(filePath)) {
    return createDefaultLocalDesktopConfig()
  }

  const config = loadLocalDesktopConfig(filePath)
  applyLocalConfigToProcessEnv(config, crypto)
  return config
}

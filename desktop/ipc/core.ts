import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'

import { app, ipcMain, safeStorage, type IpcMainInvokeEvent } from 'electron'

import { AppUserNotFoundError, UnauthorizedError } from '../../lib/auth/require-current-user'
import {
  checkAndTrackUsage,
  checkModelAccess,
  getUsageSummary,
  getUserTier,
} from '../../lib/billing/guard'
import { TIER_LABELS, TIER_LIMITS } from '../../lib/billing/plans'
import { DEFAULT_MODEL_MAP } from '../../lib/constants'
import {
  DesktopArtifactDispatchPayloadSchema,
  DesktopConfigSetHotkeyPayloadSchema,
  DesktopConfigSetModelPayloadSchema,
  DesktopConfigSetProviderPayloadSchema,
  DesktopRepoAttachPayloadSchema,
  DesktopRepoContextPayloadSchema,
  DesktopTemplateTestDrivePayloadSchema,
  DesktopTemplatesListPayloadSchema,
  type DesktopCommandEnvelope,
} from '../../lib/desktop/contracts'
import { resolveDesktopAppUser } from '../../lib/desktop/current-user'
import {
  deleteLocalProviderKey,
  fallbackPlainCryptoAdapter,
  listLocalProviderKeyStates,
  loadLocalDesktopConfig,
  setLocalActiveProvider,
  setLocalHotkey,
  setLocalProviderKey,
  setLocalProviderModel,
  type LocalVaultApiProvider,
  type LocalVaultCryptoAdapter,
} from '../../lib/desktop/local-config-store'
import { loadDesktopSession } from '../../lib/desktop/session-store'
import { evaluatePrompt } from '../../lib/evaluator/engine'
import { runOutputEvaluation } from '../../lib/evaluator/output-eval'
import { getAvailableProviders } from '../../lib/llm/provider-registry'
import {
  resolveGuestProvider as resolveAvailableGuestProvider,
  type DesktopRemoteProvider,
} from '../../lib/llm/provider-readiness'
import { resolveProviderApiKey } from '../../lib/llm/user-api-keys'
import { comparePromptRuns, formatAbComparisonReport } from '../../lib/optimizer/ab-compare'
import { optimizePrompt, optimizePromptStreaming } from '../../lib/optimizer/engine'
import {
  extractRepoPathFromIdea,
  resolveRepoTargetPath,
} from '../../lib/optimizer/repo-context'
import {
  buildDeepRepoContext,
  formatDeepRepoContext,
} from '../../lib/optimizer/repo-context-deep'
import { runPromptTemplateTestDrive } from '../../lib/optimizer/template-test-drive'
import { type RepoSessionManager } from '../../lib/desktop/repo-session'
import { transformPrompt } from '../../lib/transform/engine'
import { TransformRequestSchema } from '../../lib/transform/schemas'
import {
  EvaluateLiveRequestSchema,
  EvaluateRequestSchema,
  OptimizeRequestSchema,
  type LLMProviderName,
} from '../../types'

import {
  classifyOptimizerFailure,
  modelAccessFailure,
  quotaExceededFailure,
} from './optimizer-failure'

import { dispatchDesktopArtifact } from './artifact-dispatch'
import { listDesktopBenchmarks, runDesktopBenchmark, saveDesktopBenchmark } from './benchmark'
import { createDesktopPrompt, listDesktopPrompts, listDesktopTemplates } from './library'
import { handleProviderCommand } from './provider-keys'
import { handleSubscriptionCommand } from './subscription'
import { getWorkspaceStore } from './workspace-store'

type DesktopGuestProvider = DesktopRemoteProvider
type DesktopOptimizeLane = 'INTERACTIVE' | 'DEEP'
type DesktopWorkspaceSourceMode = 'transform' | 'optimize' | 'evaluate'
type DesktopPayloadRecord = Record<string, unknown>
type DesktopEvaluateRequest = Parameters<typeof evaluatePrompt>[0]
type DesktopOptimizeStreamingRequest = Parameters<typeof optimizePromptStreaming>[0]
type DesktopOptimizeCommandPayload = Partial<Parameters<typeof optimizePrompt>[0]> &
  DesktopPayloadRecord
type DesktopEvaluateCommandPayload = Partial<Parameters<typeof evaluatePrompt>[0]> &
  DesktopPayloadRecord

function normalizeDesktopPayload(payload: unknown): DesktopPayloadRecord {
  if (typeof payload !== 'object' || payload === null) {
    return {}
  }

  return payload as DesktopPayloadRecord
}

function buildQuotaExceededResponse(error: string, quota: { used: number; limit: number }) {
  return {
    error,
    code: 'QUOTA_EXCEEDED',
    usage: { used: quota.used, limit: quota.limit, remaining: 0 },
    upgrade: { tier: 'PRO', url: '/settings?tab=subscription' },
  }
}

function resolveDesktopProjectDir() {
  const sourceProjectDir = path.resolve(__dirname, '..')
  if (existsSync(path.join(sourceProjectDir, 'package.json'))) {
    return sourceProjectDir
  }

  const bundledProjectDir = path.resolve(__dirname, '..', '..')
  if (existsSync(path.join(bundledProjectDir, 'package.json'))) {
    return bundledProjectDir
  }

  return process.cwd()
}

function resolveDesktopUserDataDir() {
  return typeof app?.getPath === 'function'
    ? app.getPath('userData')
    : path.join(resolveDesktopProjectDir(), '.desktop-runtime')
}

function resolveDesktopWorkspaceFilePath() {
  return path.join(resolveDesktopUserDataDir(), 'sentra-desktop-workspace.json')
}

const desktopWorkspaceStore = getWorkspaceStore(resolveDesktopWorkspaceFilePath())

export interface CoreIpcOptions {
  configFilePath?: string
  onHotkeyChange?: (hotkey: string) => { registered: boolean; hotkey: string }
  getShellProviderState?: () => {
    preferredProvider: string
    preferredModel: string
    modelChip: string
    providerReadiness: unknown
  }
  repoSession?: RepoSessionManager
  pickRepoDirectory?: () => Promise<string | null>
}

let activeCoreOptions: CoreIpcOptions = {}

function resolveDesktopConfigFilePath() {
  return (
    activeCoreOptions.configFilePath ||
    path.join(resolveDesktopUserDataDir(), 'sentra-desktop-config.json')
  )
}

function resolveDefaultExportDir() {
  return path.join(resolveDesktopUserDataDir(), 'exports')
}

function getElectronVaultCrypto(): LocalVaultCryptoAdapter {
  try {
    if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function') {
      return {
        isEncryptionAvailable: () => {
          try {
            return safeStorage.isEncryptionAvailable()
          } catch {
            return false
          }
        },
        encryptString: (plain) => safeStorage.encryptString(plain),
        decryptString: (cipher) => safeStorage.decryptString(cipher),
      }
    }
  } catch {
    // ignore outside Electron main
  }
  return fallbackPlainCryptoAdapter
}

const LOCAL_PROVIDER_ENV_MAP: Record<LocalVaultApiProvider, string> = {
  CLAUDE: 'ANTHROPIC_API_KEY',
  OPENAI: 'OPENAI_API_KEY',
  MISTRAL: 'MISTRAL_API_KEY',
  QWEN: 'QWEN_API_KEY',
  GROK: 'XAI_API_KEY',
}

const LOCAL_MODEL_ENV_MAP: Partial<Record<LLMProviderName, string>> = {
  CLAUDE: 'ANTHROPIC_MODEL',
  CLAUDE_CLI: 'CLAUDE_CLI_MODEL',
  AGY_CLI: 'AGY_CLI_MODEL',
  OPENAI: 'OPENAI_MODEL',
}

function applyProviderEnvChange(provider: LLMProviderName, apiKey: string | null) {
  if (provider === 'LOCAL' || provider === 'CLAUDE_CLI' || provider === 'AGY_CLI') return
  const envKey = LOCAL_PROVIDER_ENV_MAP[provider]
  if (apiKey && apiKey.trim()) {
    process.env[envKey] = apiKey.trim()
  } else {
    delete process.env[envKey]
  }
}

function applyModelEnvChange(provider: LLMProviderName, model: string | null) {
  const envKey = LOCAL_MODEL_ENV_MAP[provider]
  if (!envKey) return
  if (model && model.trim() && model.trim().toLowerCase() !== 'default') {
    process.env[envKey] = model.trim()
  } else {
    delete process.env[envKey]
  }
}

function getEffectiveShellProviderState() {
  if (activeCoreOptions.getShellProviderState) {
    return activeCoreOptions.getShellProviderState()
  }
  const available = getAvailableProviders()
  const resolution = resolveAvailableGuestProvider(
    process.env.SENTRA_DESKTOP_PROVIDER,
    available
  )
  const provider = resolution.provider ?? 'CLAUDE'
  const model =
    provider === 'CLAUDE'
      ? process.env.ANTHROPIC_MODEL?.trim() || DEFAULT_MODEL_MAP.CLAUDE
      : provider === 'CLAUDE_CLI'
        ? process.env.CLAUDE_CLI_MODEL?.trim() || DEFAULT_MODEL_MAP.CLAUDE_CLI
        : provider === 'AGY_CLI'
          ? process.env.AGY_CLI_MODEL?.trim() || DEFAULT_MODEL_MAP.AGY_CLI
          : DEFAULT_MODEL_MAP[provider]
  return {
    preferredProvider: provider,
    preferredModel: model,
    modelChip: provider.toLowerCase(),
    providerReadiness: resolution,
  }
}

async function attachRepoContextIfCodingBrief(
  request: DesktopOptimizeStreamingRequest,
  onScanning?: () => void
): Promise<DesktopOptimizeStreamingRequest> {
  const effectiveKind =
    request.outputKind ?? (request.taskType === 'CODING' ? 'CODING_BRIEF' : 'SUPER_PROMPT')

  const attachedRepoPath = activeCoreOptions.repoSession?.getSummary().repoPath

  if (effectiveKind === 'CODING_BRIEF') {
    const { repoPath, cleanedIdea } = extractRepoPathFromIdea(request.rawIdea)
    if (repoPath) {
      onScanning?.()
      const resolvedTarget = resolveRepoTargetPath(repoPath, attachedRepoPath)
      const deepCtx = await buildDeepRepoContext(resolvedTarget)
      if (deepCtx) {
        return {
          ...request,
          rawIdea: cleanedIdea || request.rawIdea,
          repoContext: formatDeepRepoContext(deepCtx),
        }
      }
    }
  }

  if (!request.repoContext && activeCoreOptions.repoSession?.getSummary().attached) {
    const { contextBlock, refreshed } = await activeCoreOptions.repoSession.getPromptContext()
    if (refreshed) {
      onScanning?.()
    }
    if (contextBlock) {
      return {
        ...request,
        repoContext: contextBlock,
      }
    }
  }

  return request
}

function buildModelRestrictedResponse() {
  return {
    error: 'Model ini tidak tersedia di tier Anda',
    code: 'MODEL_RESTRICTED',
    upgrade: { tier: 'PRO', url: '/settings?tab=subscription' },
  }
}

async function resolveDesktopAccessToken(accessToken?: string) {
  if (accessToken) {
    return accessToken
  }

  const session = await loadDesktopSession()
  return typeof session?.access_token === 'string' ? session.access_token : ''
}

async function resolveDesktopUser(accessToken?: string) {
  return resolveDesktopAppUser(await resolveDesktopAccessToken(accessToken))
}

async function tryResolveDesktopUser(accessToken?: string) {
  try {
    return await resolveDesktopUser(accessToken)
  } catch (error) {
    const errorName = error instanceof Error ? error.name : ''

    if (
      error instanceof UnauthorizedError ||
      error instanceof AppUserNotFoundError ||
      errorName === 'UnauthorizedError' ||
      errorName === 'AppUserNotFoundError'
    ) {
      return null
    }

    throw error
  }
}

function resolveGuestProvider(requestedProvider?: unknown): DesktopGuestProvider {
  const resolution = resolveAvailableGuestProvider(requestedProvider, getAvailableProviders())

  if (resolution.status === 'ready') {
    return resolution.provider
  }

  throw new Error(
    'No desktop LLM provider is configured. Add a supported provider key, then restart the desktop shell.'
  )
}

function buildGuestOptimizePayload(
  payload: DesktopOptimizeCommandPayload
): DesktopOptimizeStreamingRequest {
  const provider = resolveGuestProvider(payload?.provider ?? payload?.targetLlm)

  return OptimizeRequestSchema.parse({
    ...payload,
    provider,
    targetLlm: provider,
  })
}

function resolveOptimizeLane(payload: DesktopOptimizeCommandPayload): DesktopOptimizeLane {
  return payload?.optimizerLane === 'DEEP' ? 'DEEP' : 'INTERACTIVE'
}

function buildOptimizeStatusMessage(
  lane: DesktopOptimizeLane,
  stage: 'preparing' | 'waiting' | 'streaming'
) {
  if (stage === 'streaming') {
    return 'Streaming visible response...'
  }

  if (lane === 'DEEP') {
    return stage === 'preparing'
      ? 'Deep lane: preparing retrieval-aware prompt...'
      : 'Deep lane: matching guidance and waiting for first visible response...'
  }

  return stage === 'preparing'
    ? 'Interactive lane: preparing fast prompt...'
    : 'Interactive lane: waiting for first visible response...'
}

function buildGuestEvaluatePayload(payload: DesktopEvaluateCommandPayload): DesktopEvaluateRequest {
  const provider = resolveGuestProvider(payload?.provider)

  return EvaluateRequestSchema.parse({
    ...payload,
    provider,
  })
}

function resolveWorkspaceSourceMode(value: unknown): DesktopWorkspaceSourceMode {
  if (value === 'transform' || value === 'optimize' || value === 'evaluate') {
    return value
  }

  return 'optimize'
}

function buildDesktopCommandAccessError(command: string, error: unknown) {
  const errorName = error instanceof Error ? error.name : ''
  const errorMessage =
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : error instanceof Error
        ? error.message
        : ''

  if (error instanceof UnauthorizedError || errorName === 'UnauthorizedError') {
    if (command === 'optimize:run') {
      return new Error(
        'Optimizer memerlukan login desktop. Jalankan /auth login <email> <password> lalu coba lagi.'
      )
    }

    return new Error(
      'Perintah ini memerlukan login desktop. Jalankan /auth login <email> <password> lalu coba lagi.'
    )
  }

  if (error instanceof AppUserNotFoundError || errorName === 'AppUserNotFoundError') {
    return new Error(
      'Akun sudah terautentikasi, tetapi profil aplikasi belum tersedia. Selesaikan pendaftaran/login web sekali dulu, lalu coba lagi.'
    )
  }

  if (errorMessage.includes('No API key provided for')) {
    const providerMatch = errorMessage.match(/No API key provided for (\w+)/)
    const providerLabel = providerMatch?.[1] ?? 'provider ini'
    const envHintMap: Record<string, string> = {
      GROK: 'XAI_API_KEY',
      OPENAI: 'OPENAI_API_KEY',
      CLAUDE: 'ANTHROPIC_API_KEY',
      MISTRAL: 'MISTRAL_API_KEY',
      QWEN: 'QWEN_API_KEY',
    }
    const envKey = envHintMap[providerLabel] ?? 'provider env key'

    return new Error(
      `Provider ${providerLabel} diminta, tetapi ${envKey} tidak terdeteksi di runtime desktop. Set ${envKey} lalu jalankan ulang desktop shell.`
    )
  }

  return null
}

async function streamOptimizeCommand(
  event: IpcMainInvokeEvent,
  payload: unknown,
  accessToken: string | undefined,
  requestId: string
) {
  const optimizePayload = Object.fromEntries(
    Object.entries(normalizeDesktopPayload(payload)).filter(([key]) => key !== 'requestId')
  ) as DesktopOptimizeCommandPayload
  const optimizerLane = resolveOptimizeLane(optimizePayload)
  let failureStage: 'prepare' | 'stream' = 'prepare'

  try {
    event.sender.send('optimize:status', {
      requestId,
      stage: 'preparing',
      message: buildOptimizeStatusMessage(optimizerLane, 'preparing'),
    })
    const user = await tryResolveDesktopUser(accessToken)

    let request: DesktopOptimizeStreamingRequest

    if (!user) {
      request = buildGuestOptimizePayload(optimizePayload)
    } else {
      const optimizeRequest = OptimizeRequestSchema.parse(optimizePayload)
      const tier = await getUserTier(user.id)
      const quota = await checkAndTrackUsage(user.id, 'OPTIMIZE', tier)

      if (!quota.allowed) {
        event.sender.send('optimize:error', {
          requestId,
          message: quotaExceededFailure.publicMessage,
          failure: quotaExceededFailure,
        })
        return
      }

      const modelId = String(optimizeRequest.targetLlm).toLowerCase()
      if (!checkModelAccess(tier, modelId)) {
        event.sender.send('optimize:error', {
          requestId,
          message: modelAccessFailure.publicMessage,
          failure: modelAccessFailure,
        })
        return
      }

      const apiKey = await resolveProviderApiKey(user.id, optimizeRequest.provider)
      request = {
        ...optimizeRequest,
        apiKey,
      }
    }

    request = await attachRepoContextIfCodingBrief(request, () => {
      event.sender.send('optimize:status', {
        requestId,
        stage: 'preparing',
        message: 'Scanning repository context...',
      })
    })

    event.sender.send('optimize:status', {
      requestId,
      stage: 'waiting',
      message: buildOptimizeStatusMessage(optimizerLane, 'waiting'),
    })

    failureStage = 'stream'
    let didSendStreamingStatus = false
    const response = await optimizePromptStreaming(request, (delta) => {
      if (!didSendStreamingStatus && delta.trim().length > 0) {
        didSendStreamingStatus = true
        event.sender.send('optimize:status', {
          requestId,
          stage: 'streaming',
          message: buildOptimizeStatusMessage(optimizerLane, 'streaming'),
        })
      }
      event.sender.send('optimize:chunk', { requestId, delta })
    }, {
      onRepair: () =>
        event.sender.send('optimize:status', {
          requestId,
          stage: 'waiting',
          message: 'Correcting the Coding Brief against the validator...',
        }),
    })

    event.sender.send('optimize:done', { requestId, response })
  } catch (error) {
    const failure = classifyOptimizerFailure(error, failureStage)
    event.sender.send('optimize:error', {
      requestId,
      message: failure.publicMessage,
      failure,
    })
  }
}

export async function handleDesktopCommand(
  command: string,
  payload: unknown,
  accessToken?: string
) {
  const normalizedPayload = normalizeDesktopPayload(payload)

  try {
    if (command === 'transform:run') {
      return transformPrompt(TransformRequestSchema.parse(normalizedPayload))
    }

    if (command === 'optimize:run') {
      const user = await tryResolveDesktopUser(accessToken)

      if (!user) {
        const guestReq = await attachRepoContextIfCodingBrief(
          buildGuestOptimizePayload(normalizedPayload as DesktopOptimizeCommandPayload)
        )
        return optimizePrompt(guestReq)
      }

      const optimizeRequest = OptimizeRequestSchema.parse(normalizedPayload)
      const tier = await getUserTier(user.id)
      const quota = await checkAndTrackUsage(user.id, 'OPTIMIZE', tier)

      if (!quota.allowed) {
        return buildQuotaExceededResponse('Batas optimisasi harian tercapai', quota)
      }

      const modelId = String(optimizeRequest.targetLlm).toLowerCase()
      if (!checkModelAccess(tier, modelId)) {
        return buildModelRestrictedResponse()
      }

      const apiKey = await resolveProviderApiKey(user.id, optimizeRequest.provider)
      const enrichedReq = await attachRepoContextIfCodingBrief({
        ...optimizeRequest,
        apiKey,
      })
      return optimizePrompt(enrichedReq)
    }

    if (command === 'evaluate:run') {
      const user = await tryResolveDesktopUser(accessToken)

      if (!user) {
        return evaluatePrompt(
          buildGuestEvaluatePayload(normalizedPayload as DesktopEvaluateCommandPayload)
        )
      }

      const evaluateRequest = EvaluateRequestSchema.parse(normalizedPayload)
      const tier = await getUserTier(user.id)
      const quota = await checkAndTrackUsage(user.id, 'EVALUATE', tier)

      if (!quota.allowed) {
        return buildQuotaExceededResponse('Batas evaluasi harian tercapai', quota)
      }

      const apiKey = await resolveProviderApiKey(user.id, evaluateRequest.provider)
      return evaluatePrompt({
        ...evaluateRequest,
        apiKey,
      })
    }

    if (command === 'library:list') {
      const user = await resolveDesktopUser(accessToken)
      return listDesktopPrompts(user.id, normalizedPayload)
    }

    if (command === 'library:save') {
      const user = await resolveDesktopUser(accessToken)
      return createDesktopPrompt(user.id, normalizedPayload)
    }

    if (command === 'library:search') {
      const user = await resolveDesktopUser(accessToken)
      const search =
        typeof normalizedPayload.search === 'string'
          ? normalizedPayload.search
          : typeof normalizedPayload.text === 'string'
            ? normalizedPayload.text
            : ''

      return listDesktopPrompts(user.id, {
        ...normalizedPayload,
        search,
      })
    }

    if (command === 'draft:save') {
      const draft = await desktopWorkspaceStore.saveDraft({
        id:
          typeof normalizedPayload.id === 'string' && normalizedPayload.id.trim()
            ? normalizedPayload.id
            : randomUUID(),
        rawInput: typeof normalizedPayload.rawInput === 'string' ? normalizedPayload.rawInput : '',
        optimizedText:
          typeof normalizedPayload.optimizedText === 'string'
            ? normalizedPayload.optimizedText
            : typeof normalizedPayload.outputText === 'string'
              ? normalizedPayload.outputText
              : '',
        sourceMode: resolveWorkspaceSourceMode(normalizedPayload.sourceMode),
      })

      return { draft }
    }

    if (command === 'recent:list') {
      const recentRuns = await desktopWorkspaceStore.listRecentRuns()
      return { recentRuns }
    }

    if (command === 'benchmark:list') {
      return listDesktopBenchmarks(desktopWorkspaceStore)
    }

    if (command === 'benchmark:save') {
      return saveDesktopBenchmark(desktopWorkspaceStore, normalizedPayload)
    }

    if (command === 'benchmark:run') {
      const user = await tryResolveDesktopUser(accessToken)
      const provider = resolveGuestProvider(normalizedPayload.provider)
      const apiKey = user ? await resolveProviderApiKey(user.id, provider) : undefined

      return runDesktopBenchmark(desktopWorkspaceStore, normalizedPayload, {
        provider,
        apiKey,
      })
    }

    if (command === 'templates:list') {
      return listDesktopTemplates(
        DesktopTemplatesListPayloadSchema.parse(normalizedPayload).category
      )
    }

    if (command === 'usage:summary') {
      const user = await resolveDesktopUser(accessToken)
      const tier = await getUserTier(user.id)
      const usage = await getUsageSummary(user.id, tier)

      return {
        tier,
        tierLabel: TIER_LABELS[tier],
        limits: TIER_LIMITS[tier],
        usage,
      }
    }

    if (
      command === 'provider:list' ||
      command === 'provider:save' ||
      command === 'provider:delete'
    ) {
      const user = await tryResolveDesktopUser(accessToken)
      if (user) {
        return handleProviderCommand(command, normalizedPayload, user.id)
      }

      const configPath = resolveDesktopConfigFilePath()
      if (command === 'provider:list') {
        return { providers: listLocalProviderKeyStates(configPath) }
      }

      const rawProvider =
        typeof normalizedPayload.provider === 'string'
          ? normalizedPayload.provider.trim().toUpperCase()
          : ''
      if (
        !rawProvider ||
        rawProvider === 'LOCAL' ||
        rawProvider === 'CLAUDE_CLI' ||
        rawProvider === 'AGY_CLI' ||
        !['CLAUDE', 'OPENAI', 'MISTRAL', 'QWEN', 'GROK'].includes(rawProvider)
      ) {
        throw new Error('Supported API key provider is required (CLAUDE, OPENAI, MISTRAL, QWEN, GROK).')
      }
      const targetProvider = rawProvider as LocalVaultApiProvider

      if (command === 'provider:save') {
        const apiKey = typeof normalizedPayload.apiKey === 'string' ? normalizedPayload.apiKey.trim() : ''
        if (!apiKey) {
          throw new Error('Provider API key is required.')
        }
        setLocalProviderKey(configPath, targetProvider, apiKey, getElectronVaultCrypto())
        applyProviderEnvChange(targetProvider, apiKey)
        return { providers: listLocalProviderKeyStates(configPath) }
      }

      deleteLocalProviderKey(configPath, targetProvider)
      applyProviderEnvChange(targetProvider, null)
      return { providers: listLocalProviderKeyStates(configPath) }
    }

    if (command === 'config:get') {
      const configPath = resolveDesktopConfigFilePath()
      const config = loadLocalDesktopConfig(configPath)
      return {
        config: {
          activeProvider: config.activeProvider ?? null,
          models: config.models,
          claudeCliEnabled: config.claudeCliEnabled,
          agyCliEnabled: config.agyCliEnabled,
          hotkey: config.hotkey,
        },
        shellState: getEffectiveShellProviderState(),
      }
    }

    if (command === 'config:set-model') {
      const parsed = DesktopConfigSetModelPayloadSchema.parse(normalizedPayload)
      const configPath = resolveDesktopConfigFilePath()
      const currentShell = getEffectiveShellProviderState()
      const targetProvider = (parsed.provider ??
        currentShell.preferredProvider ??
        'CLAUDE') as LLMProviderName
      const updated = setLocalProviderModel(configPath, targetProvider, parsed.model)
      applyModelEnvChange(targetProvider, parsed.model)
      return {
        provider: targetProvider,
        model: updated.models[targetProvider] ?? DEFAULT_MODEL_MAP[targetProvider],
        shellState: getEffectiveShellProviderState(),
      }
    }

    if (command === 'config:set-provider') {
      const parsed = DesktopConfigSetProviderPayloadSchema.parse(normalizedPayload)
      const configPath = resolveDesktopConfigFilePath()
      if (parsed.provider === 'CLAUDE_CLI') {
        process.env.SENTRA_CLAUDE_CLI = '1'
      }
      if (parsed.provider === 'AGY_CLI') {
        process.env.SENTRA_AGY_CLI = '1'
      }
      process.env.SENTRA_DESKTOP_PROVIDER = parsed.provider
      setLocalActiveProvider(configPath, parsed.provider)
      return {
        provider: parsed.provider,
        shellState: getEffectiveShellProviderState(),
      }
    }

    if (command === 'config:set-hotkey') {
      const parsed = DesktopConfigSetHotkeyPayloadSchema.parse(normalizedPayload)
      const configPath = resolveDesktopConfigFilePath()
      const updated = setLocalHotkey(configPath, parsed.hotkey)
      const hookResult = activeCoreOptions.onHotkeyChange?.(updated.hotkey) ?? {
        registered: false,
        hotkey: updated.hotkey,
      }
      return hookResult
    }

    if (command === 'template:test-drive') {
      const parsed = DesktopTemplateTestDrivePayloadSchema.parse(normalizedPayload)
      const user = await tryResolveDesktopUser(accessToken)
      const provider = user
        ? (parsed.provider ?? (resolveGuestProvider(undefined) as LLMProviderName))
        : resolveGuestProvider(parsed.provider)
      const apiKey = user ? await resolveProviderApiKey(user.id, provider) : undefined
      return runPromptTemplateTestDrive({
        template: parsed.template,
        values: parsed.values,
        provider,
        apiKey,
      })
    }

    if (command === 'evaluate:live') {
      const parsed = EvaluateLiveRequestSchema.parse(normalizedPayload)
      const user = await tryResolveDesktopUser(accessToken)
      const provider = user
        ? (parsed.provider ?? (resolveGuestProvider(undefined) as LLMProviderName))
        : resolveGuestProvider(parsed.provider)
      const apiKey = user ? await resolveProviderApiKey(user.id, provider) : undefined
      return runOutputEvaluation({
        promptText: parsed.promptText,
        variables: parsed.variables,
        provider,
        apiKey,
      })
    }

    if (command === 'workspace:compare') {
      const recentRuns = await desktopWorkspaceStore.listRecentRuns()
      if (recentRuns.length < 2) {
        return {
          status: 'INSUFFICIENT_RUNS',
          message: 'Need at least 2 recent runs to compare. Run two prompts first, then type compare.',
        }
      }
      const candidateRun = recentRuns[0]
      const baselineRun = recentRuns[1]
      const comparison = comparePromptRuns(
        {
          label: `Previous (${baselineRun.outputKind ?? baselineRun.sourceMode})`,
          promptText: baselineRun.outputText,
          outputKind: baselineRun.outputKind,
          complete: baselineRun.quality?.complete,
          degraded: baselineRun.quality?.degraded,
        },
        {
          label: `Latest (${candidateRun.outputKind ?? candidateRun.sourceMode})`,
          promptText: candidateRun.outputText,
          outputKind: candidateRun.outputKind,
          complete: candidateRun.quality?.complete,
          degraded: candidateRun.quality?.degraded,
        }
      )
      return {
        status: 'SUCCESS',
        comparison,
        report: formatAbComparisonReport(comparison),
      }
    }

    if (command === 'artifact:dispatch') {
      const parsed = DesktopArtifactDispatchPayloadSchema.parse(normalizedPayload)
      const attachedRepoPath = activeCoreOptions.repoSession?.getSummary().repoPath ?? undefined
      const destinationDir =
        parsed.destinationDir ||
        (parsed.target === 'claude-cli' || parsed.target === 'agy-cli' ? attachedRepoPath : undefined)
      return dispatchDesktopArtifact({
        target: parsed.target,
        content: parsed.content,
        title: parsed.title,
        destinationDir,
        outputKind: parsed.outputKind,
        defaultExportDir: resolveDefaultExportDir(),
      })
    }

    if (command === 'repo:attach') {
      if (!activeCoreOptions.repoSession) {
        throw new Error('Repository session manager is unavailable.')
      }
      const parsed = DesktopRepoAttachPayloadSchema.parse(normalizedPayload)
      return activeCoreOptions.repoSession.attach(parsed.path)
    }

    if (command === 'repo:status') {
      return (
        activeCoreOptions.repoSession?.getSummary() ?? {
          attached: false,
          repoPath: null,
          repoName: null,
          technologies: [],
        }
      )
    }

    if (command === 'repo:context') {
      if (!activeCoreOptions.repoSession) {
        return {
          summary: {
            attached: false,
            repoPath: null,
            repoName: null,
            technologies: [],
          },
          contextBlock: null,
          refreshed: false,
        }
      }
      const parsed = DesktopRepoContextPayloadSchema.parse(normalizedPayload)
      return activeCoreOptions.repoSession.getPromptContext(Boolean(parsed.refresh))
    }

    if (command === 'repo:clear') {
      activeCoreOptions.repoSession?.clear()
      return (
        activeCoreOptions.repoSession?.getSummary() ?? {
          attached: false,
          repoPath: null,
          repoName: null,
          technologies: [],
        }
      )
    }

    if (command === 'repo:pick') {
      if (!activeCoreOptions.repoSession || !activeCoreOptions.pickRepoDirectory) {
        throw new Error('Repository picker is unavailable.')
      }
      const picked = await activeCoreOptions.pickRepoDirectory()
      if (!picked) {
        return {
          canceled: true,
          ...activeCoreOptions.repoSession.getSummary(),
        }
      }
      const summary = await activeCoreOptions.repoSession.attach(picked)
      return {
        canceled: false,
        ...summary,
      }
    }

    if (command === 'subscription:upgrade') {
      const user = await resolveDesktopUser(accessToken)
      return handleSubscriptionCommand(normalizedPayload, user)
    }

    throw new Error(`Unknown desktop command: ${command}`)
  } catch (error) {
    const accessError = buildDesktopCommandAccessError(command, error)

    if (accessError) {
      throw accessError
    }

    throw error
  }
}

export function registerCoreIpc(options: CoreIpcOptions = {}) {
  activeCoreOptions = options
  ipcMain.handle('desktop:command', async (event, envelope: DesktopCommandEnvelope) => {
    if (envelope.command === 'optimize:run') {
      const requestId =
        typeof envelope.payload === 'object' &&
        envelope.payload !== null &&
        'requestId' in envelope.payload &&
        typeof (envelope.payload as { requestId?: unknown }).requestId === 'string'
          ? (envelope.payload as { requestId: string }).requestId
          : randomUUID()

      void streamOptimizeCommand(event, envelope.payload, envelope.accessToken, requestId)

      return {
        status: 'started',
        requestId,
      }
    }

    return handleDesktopCommand(envelope.command, envelope.payload, envelope.accessToken)
  })
}

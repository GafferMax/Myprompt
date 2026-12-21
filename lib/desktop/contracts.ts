import { z } from 'zod'

import { type TransformRequestSchema } from '@/lib/transform/schemas'
import {
  LLMProviderNameSchema,
  OutputKindSchema,
  type EvaluateRequestSchema,
  type OptimizeRequestSchema,
  TemplateCategorySchema,
} from '@/types'

export const DesktopCommandIdSchema = z.enum([
  'transform:run',
  'optimize:run',
  'evaluate:run',
  'evaluate:live',
  'help:show',
  'library:list',
  'library:search',
  'library:save',
  'library:get',
  'draft:list',
  'draft:save',
  'draft:get',
  'recent:list',
  'benchmark:list',
  'benchmark:save',
  'benchmark:run',
  'templates:list',
  'provider:list',
  'provider:save',
  'provider:delete',
  'config:get',
  'config:set-model',
  'config:set-provider',
  'config:set-hotkey',
  'template:test-drive',
  'artifact:dispatch',
  'repo:attach',
  'repo:status',
  'repo:context',
  'repo:clear',
  'repo:pick',
  'workspace:compare',
  'usage:summary',
  'subscription:upgrade',
  'auth:login',
  'auth:register',
  'auth:logout',
])

export const DesktopPromptQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  taskType: z.string().optional(),
  tag: z.string().optional(),
  search: z.string().optional(),
  text: z.string().optional(),
})

export const DesktopTemplatesListPayloadSchema = z.object({
  category: TemplateCategorySchema.nullish(),
})

export const DesktopEmptyPayloadSchema = z.object({})

export const DesktopRecordLookupPayloadSchema = z.object({
  id: z.string().min(1),
})

export const DesktopLibrarySavePayloadSchema = z.object({
  rawInput: z.string().min(1),
  optimizedText: z.string().min(1),
  taskType: z.string().optional(),
  tone: z.string().optional(),
  format: z.string().optional(),
  targetLlm: z.string().optional(),
  tags: z.array(z.string()).optional(),
})

export const DesktopDraftSavePayloadSchema = z
  .object({
    rawInput: z.string().optional(),
    optimizedText: z.string().optional(),
    outputText: z.string().optional(),
    sourceMode: z.string().optional(),
  })
  .passthrough()

export const DesktopBenchmarkSavePayloadSchema = z
  .object({
    id: z.string().optional(),
    title: z.string().optional(),
    prompt: z.string().optional(),
  })
  .passthrough()

export const DesktopCommandEnvelopeSchema = z.object({
  command: DesktopCommandIdSchema,
  payload: z.unknown().optional(),
  accessToken: z.string().optional(),
})

export const DesktopConfigSetModelPayloadSchema = z.object({
  provider: LLMProviderNameSchema.optional(),
  model: z.string().trim().min(1).max(120),
})

export const DesktopConfigSetProviderPayloadSchema = z.object({
  provider: LLMProviderNameSchema.refine(
    (provider) => provider !== 'LOCAL',
    'LOCAL is not supported as an active desktop remote provider'
  ),
})

export const DesktopConfigSetHotkeyPayloadSchema = z.object({
  hotkey: z.string().trim().min(1).max(80),
})

export const DesktopTemplateTestDrivePayloadSchema = z.object({
  template: z.string().min(1).max(50_000),
  values: z.record(z.string(), z.string().max(10_000)).default({}),
  provider: LLMProviderNameSchema.optional(),
})

export const DesktopArtifactDispatchPayloadSchema = z.object({
  target: z.enum(['file', 'claude-cli', 'agy-cli']).default('file'),
  content: z.string().min(1).max(100_000),
  title: z.string().max(120).optional(),
  destinationDir: z.string().max(500).optional(),
  outputKind: OutputKindSchema.optional(),
})

export const DesktopRepoAttachPayloadSchema = z.object({
  path: z.string().trim().min(1).max(500),
})

export const DesktopRepoContextPayloadSchema = z.object({
  refresh: z.boolean().optional(),
})

export type DesktopCommandId = z.infer<typeof DesktopCommandIdSchema>
export type DesktopTransformPayload = z.infer<typeof TransformRequestSchema>
export type DesktopOptimizePayload = z.infer<typeof OptimizeRequestSchema>
export type DesktopEvaluatePayload = z.infer<typeof EvaluateRequestSchema>
export type DesktopPromptQuery = z.infer<typeof DesktopPromptQuerySchema>
export type DesktopTemplatesListPayload = z.infer<typeof DesktopTemplatesListPayloadSchema>
export type DesktopEmptyPayload = z.infer<typeof DesktopEmptyPayloadSchema>
export type DesktopRecordLookupPayload = z.infer<typeof DesktopRecordLookupPayloadSchema>
export type DesktopLibrarySavePayload = z.infer<typeof DesktopLibrarySavePayloadSchema>
export type DesktopDraftSavePayload = z.infer<typeof DesktopDraftSavePayloadSchema>
export type DesktopBenchmarkSavePayload = z.infer<typeof DesktopBenchmarkSavePayloadSchema>
export type DesktopCommandEnvelope = z.infer<typeof DesktopCommandEnvelopeSchema>

export interface DesktopCommandContext {
  accessToken?: string
}

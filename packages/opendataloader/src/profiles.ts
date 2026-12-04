import type { ConvertOptions } from '@opendataloader/pdf'
import type { DocumentParseProfile, OdlConvertOverrides, OdlHybridConfig } from './types.js'
import { buildTextPageSeparator, formatPageRange } from './page-markers.js'

export function buildProfileConvertOptions(
  profile: DocumentParseProfile,
  options?: {
    pageRange?: { start: number; end: number }
    password?: string
    quiet?: boolean
    convertOverrides?: OdlConvertOverrides
    odlHybrid?: OdlHybridConfig
  },
): ConvertOptions {
  const pageSeparator = buildTextPageSeparator()
  const pages = formatPageRange(options?.pageRange)
  const overrides = options?.convertOverrides
  const shared: ConvertOptions = {
    quiet: options?.quiet ?? true,
    readingOrder: 'xycut',
    imageOutput: 'off',
    textPageSeparator: pageSeparator,
    markdownPageSeparator: pageSeparator,
    password: options?.password,
    pages,
    ...(overrides?.enableContentSafety === false
      ? { contentSafetyOff: 'all' }
      : {}),
  }

  let convertOptions: ConvertOptions
  switch (profile) {
    case 'metadata':
      convertOptions = {
        ...shared,
        format: 'json',
        pages: pages ?? '1',
      }
      break
    case 'translation':
      convertOptions = {
        ...shared,
        // JSON carries Hybrid/structure bounding boxes for dual-pane layout (Phase B).
        format: 'text,markdown,json',
        keepLineBreaks: true,
      }
      break
    case 'chat':
      convertOptions = {
        ...shared,
        format: 'text',
      }
      break
    case 'knowledge':
    default:
      convertOptions = {
        ...shared,
        format: 'text,markdown-with-html,json',
      }
      break
  }

  return applyOdlHybridOptions(convertOptions, options?.odlHybrid)
}

/**
 * ODL triage (`auto`) classifies full-page scan images as JAVA — BACKEND=0 —
 * so the hybrid OCR server never runs and we only get empty page markers
 * (~181 chars on a 15-page scan). Force OCR / docling-fast must skip triage.
 */
export function resolveOdlHybridCliMode(hybrid: OdlHybridConfig): 'auto' | 'full' {
  if (hybrid.hancomAiOcrStrategy === 'force') return 'full'
  if (hybrid.backend === 'docling-fast') return 'full'
  return hybrid.mode ?? 'full'
}

function applyOdlHybridOptions(
  options: ConvertOptions,
  hybrid?: OdlHybridConfig,
): ConvertOptions {
  if (!hybrid) return options

  // CLI Values: off | docling-fast only — coerce legacy hancom-ai settings.
  const backend = hybrid.backend === 'hancom-ai' ? 'docling-fast' : hybrid.backend
  const next: ConvertOptions = {
    ...options,
    hybrid: backend,
    hybridMode: resolveOdlHybridCliMode(hybrid),
    hybridFallback: true,
  }

  const url = hybrid.url?.trim()
  if (url) next.hybridUrl = url
  if (hybrid.timeoutMs && hybrid.timeoutMs > 0) {
    next.hybridTimeout = String(hybrid.timeoutMs)
  }

  return next
}

/** CLI flags not yet exposed on vendored ConvertOptions typings. */
export function appendOdlHybridCliArgs(odlHybrid?: OdlHybridConfig): string[] {
  // Current vendored CLI only documents hybrid=off|docling-fast and no longer
  // accepts --hybrid-hancom-ai-ocr-strategy (unknown flags → CLI exit 2).
  void odlHybrid
  return []
}

/** Append undocumented CLI flags for retry passes (e.g. det-threshold). */
export function appendOdlExtraCliArgs(
  args: string[],
  overrides?: OdlConvertOverrides,
): string[] {
  if (!overrides?.detThreshold || overrides.detThreshold < 0.8) return args
  return [...args, '--det-threshold', String(overrides.detThreshold)]
}

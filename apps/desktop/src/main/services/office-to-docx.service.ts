export type { OfficeToDocxMethod } from './office-to-docx/types'
export {
  isNativeDocxPath,
  isLegacyWordPath,
  hasMicrosoftWordInstalled,
  hasFormatPreservingConverter,
  shouldAllowPlaintextFallback,
  docxWorkingStem,
  resolveOfficeSourceKind,
  buildLegacyWordConversionStatusMessage,
  ensureNamedSourceForConversion,
} from './office-to-docx/path-helpers'
export { findMicrosoftWordMac } from './office-to-docx/microsoft-word'
export { buildMicrosoftWordMacConversionScript } from './office-to-docx/microsoft-word'
export { materializeDocxForMcp } from './office-to-docx/materialize'

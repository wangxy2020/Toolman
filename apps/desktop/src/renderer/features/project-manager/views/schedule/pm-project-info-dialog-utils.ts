/** Pure types and helpers for `ProjectInfoDialog` (no React) — facade. */

export {
  PM_COST_ESTIMATE_TYPES,
  PM_COST_INFO_COST_CARD_TYPES,
  PROJECT_TYPE_OPTIONS,
  parseProjectType,
  resolveDomainTabId,
  resolveDomainTabKind,
  resolveInfoDomain,
  type CreateDefaults,
  type InfoTab,
  type PmProjectType,
  type ProjectInfoDraft,
  type Props,
} from './pm-project-info-dialog-utils-types'

export {
  buildCostCurrencyMetadata,
  buildCostDatabaseDraftMetadata,
  buildMetadata,
  emptyDraft,
  readCostDatabaseDraft,
  toDraft,
} from './pm-project-info-dialog-utils-draft'

export {
  computeCostStats,
  computeResourceStats,
  computeScheduleBounds,
  formatDateTime,
  formatMoney,
} from './pm-project-info-dialog-utils-stats'

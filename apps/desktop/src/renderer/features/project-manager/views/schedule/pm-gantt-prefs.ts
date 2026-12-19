/** Gantt UI preferences (localStorage). */

export {
  ACTUAL_FINISH_META_KEY,
  ACTUAL_START_META_KEY,
  DEFAULT_GANTT_TASK_COLORS,
  GANTT_BUILTIN_COLUMNS,
  GANTT_COLUMN_WIDTHS,
  GANTT_MAX_DEPTH,
  PROGRESS_CHECK_COLUMN_ORDER,
  SHOULD_PERCENT_META_KEY,
  createCustomColumnId,
  customColumnMetaKey,
  dateHeaderHeight,
  isGanttBuiltinColumn,
  isGanttCustomColumnId,
  type GanttBarStyle,
  type GanttBuiltinColumn,
  type GanttDateHeaderMode,
  type GanttScheduleView,
  type GanttTaskColors,
} from './pm-gantt-prefs-types'

export {
  DEFAULT_GANTT_COST_VIEW_PREFS,
  DEFAULT_GANTT_RESOURCE_VIEW_PREFS,
  GANTT_COST_ASSIGN_MENU_TYPES,
  GANTT_RESOURCE_ASSIGN_MENU_TYPES,
  SWITCHABLE_RESOURCE_COLUMN_TYPES,
  buildDefaultResourceColumnBindings,
  resolveAssignViewSlotCount,
  type GanttAssignTypeFilter,
  type GanttResourceColumnBinding,
  type GanttResourceColumnType,
} from './pm-gantt-prefs-assign'

export { type GanttUiPrefs } from './pm-gantt-prefs-ui'

export {
  insertColumnInCanonicalOrder,
  normalizeGanttUiPrefs,
  withGanttDefaultPredecessorsColumn,
} from './pm-gantt-prefs-normalize'

export { loadGanttUiPrefs, saveGanttUiPrefs } from './pm-gantt-prefs-storage'

export {
  buildCostViewColumnOrder,
  buildGridTemplateColumns,
  buildListViewColumnOrder,
  buildResourceViewColumnOrder,
  computeGanttDayWidth,
  resolveColumnLabel,
} from './pm-gantt-prefs-layout'

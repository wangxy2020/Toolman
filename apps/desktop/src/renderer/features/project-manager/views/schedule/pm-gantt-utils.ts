/** Gantt schedule helpers — facade re-exporting public API. */

export {
  GANTT_PROJECT_ROOT_ID,
  GANTT_ROW_HEIGHT,
} from './pm-gantt-utils-types'

export {
  isGanttProjectRootId,
  withGanttProjectRootItems,
} from './pm-gantt-utils-root'

export {
  applySparseDayLabels,
  buildAdaptiveTimelineHeaders,
} from './pm-gantt-utils-headers'

export {
  buildMonthBands,
  buildScheduleTimeline,
  buildYearBands,
  pickGanttScale,
  resolveGanttDayTickStep,
} from './pm-gantt-utils-timeline'

export {
  barPercentsInRange,
  computeScheduleVarianceDays,
  finishFromStartDuration,
  formatScheduleVarianceDays,
  formatWorkItemDate,
  parseDateInput,
  parseDurationDaysInput,
  shouldCompletePercent,
  workItemDurationDays,
} from './pm-gantt-utils-dates'

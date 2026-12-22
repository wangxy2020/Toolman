import { useCallback, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

import { IpcChannel, type PmProject } from '@toolman/shared'
import { useI18n } from '../../../../i18n/useI18n'
import { formatPathProjectLabel } from '../../pm-panel-shared'
import { escapeCssContentValue, sanitizePrintDocumentTitle } from '../schedule/pm-schedule-gantt-panel-utils'

/** A4 landscape (297mm) minus the 10mm left/right `@page` margins, in CSS px. */
const PRINT_CONTENT_WIDTH_PX = (277 * 96) / 25.4
const PRINTING_BODY_CLASS = 'tm-pm-cost-printing'

export function useProjectCostTablePrint(args: {
  editingProject: PmProject | null
  printTitle: string
  t: ReturnType<typeof useI18n>['t']
}) {
  const { editingProject, printTitle, t } = args
  const [printing, setPrinting] = useState(false)
  const printRootRef = useRef<HTMLDivElement | null>(null)

  const handlePrint = useCallback(() => {
    const projectLabel = editingProject
      ? formatPathProjectLabel(editingProject)
      : t('projectManagerPage.headerProject.allProjects')
    const title = `${projectLabel} · ${printTitle}`
    const previousTitle = document.title
    const root = document.documentElement
    const prefix = t('projectManagerPage.schedule.print.pageLabel')
    const suffix = t('projectManagerPage.schedule.print.pageOf').trim()

    flushSync(() => setPrinting(true))
    root.style.setProperty('--tm-pm-print-title', escapeCssContentValue(title))
    root.style.setProperty('--tm-pm-print-page-prefix', escapeCssContentValue(`${prefix} `))
    root.style.setProperty('--tm-pm-print-page-sep', escapeCssContentValue(' / '))
    root.style.setProperty('--tm-pm-print-page-suffix', suffix ? escapeCssContentValue(` ${suffix}`) : '""')
    document.title = sanitizePrintDocumentTitle('', title)
    document.body.classList.add(PRINTING_BODY_CLASS)

    const table = printRootRef.current?.querySelector('table')
    if (table) {
      table.style.zoom = ''
      table.style.width = ''
      const width = table.scrollWidth
      if (width > PRINT_CONTENT_WIDTH_PX) {
        table.style.width = `${width}px`
        table.style.zoom = String(Math.floor((PRINT_CONTENT_WIDTH_PX / width) * 1000) / 1000)
      }
    }

    void window.api
      .invoke(IpcChannel.AppPrintWindow, { landscape: true, printBackground: true })
      .finally(() => {
        document.body.classList.remove(PRINTING_BODY_CLASS)
        document.title = previousTitle
        setPrinting(false)
      })
  }, [editingProject, printTitle, t])

  return { handlePrint, printing, printRootRef }
}

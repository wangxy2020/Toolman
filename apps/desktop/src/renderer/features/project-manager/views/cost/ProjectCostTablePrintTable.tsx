import type { FC, ReactNode } from 'react'

import { useI18n } from '../../../../i18n/useI18n'
import { formatPmDecimalDisplay } from '../../PmDecimalTableInput'
import {
  computeCostBaselineRatio,
  computeCostRowTotalPrice,
  formatCostBaselineRatio,
  formatCostTotalPrice,
  lookupBaselineUnitPrice,
  toPriceListCostType,
  type PmCostRow,
} from './pm-cost-catalog'
import { costSectionalWorkKey, costSubprojectKey } from './pm-cost-catalog-sectional'
import { computeCostIpcStatement, sumCostIpcStatements, type CostIpcStatement } from './pm-cost-ipc-cols'
import {
  COST_METERING_COLUMNS,
  computeCostMeteringProgress,
  formatCostMeteringAmount,
  formatCostMeteringPercent,
  formatCostMeteringQuantity,
  sumCostMeteringProgress,
} from './pm-cost-metering-cols'
import type { ProjectCostTablePanelState } from './useProjectCostTablePanel'

type CostDisplayEntry = ProjectCostTablePanelState['displayEntries'][number]

type Cell = { text: ReactNode; kind?: 'num' | 'wrap' | 'name' | 'center' }

const BLANK: Cell = { text: '' }

function num(text: string): Cell {
  return { text, kind: 'num' }
}

function ipcCells(statement: CostIpcStatement, count: number): Cell[] {
  return [
    num(formatCostMeteringAmount(statement.cumulativeAmount)),
    num(formatCostMeteringPercent(statement.cumulativePercent)),
    ...Array.from({ length: count }, (_, index) =>
      num(formatCostMeteringAmount(statement.amounts[index] ?? null)),
    ),
  ]
}

/**
 * Plain-text, non-virtualized copy of the cost table for printing.
 * One `<table>` with `<thead>` so Chromium repeats column titles on every page.
 */
export const ProjectCostTablePrintTable: FC<{ state: ProjectCostTablePanelState }> = ({ state }) => {
  const { t } = useI18n()
  const {
    columnVisibility: vis,
    costColumnLabel,
    displayEntries,
    rows,
    childrenByParentId,
    baselinePriceIndex,
    isAllScope,
    isSummaryView,
    databaseSectionCurrencies,
    visibleRows,
    showMeteringColumns,
    showIpcStatementColumns,
    ipcColumns,
  } = state

  const header: Cell[] = [
    { text: costColumnLabel('index'), kind: 'center' },
    ...(vis.type ? [{ text: costColumnLabel('type') }] : []),
    ...(vis.subproject ? [{ text: costColumnLabel('subproject') }] : []),
    ...(vis.sectionalWork ? [{ text: costColumnLabel('sectionalWork') }] : []),
    ...(vis.code ? [{ text: costColumnLabel('code'), kind: 'center' as const }] : []),
    ...(vis.name ? [{ text: costColumnLabel('name'), kind: 'name' as const }] : []),
    ...(vis.featureDescription ? [{ text: costColumnLabel('featureDescription') }] : []),
    ...(vis.unit ? [{ text: costColumnLabel('unit'), kind: 'center' as const }] : []),
    ...(vis.quantity ? [num(costColumnLabel('quantity'))] : []),
    ...(vis.unitPrice ? [num(costColumnLabel('unitPrice'))] : []),
    ...(vis.totalPrice ? [num(costColumnLabel('totalPrice'))] : []),
    ...(showMeteringColumns ? COST_METERING_COLUMNS.map((column) => num(costColumnLabel(column))) : []),
    ...(showIpcStatementColumns
      ? [
          num(costColumnLabel('cumulativeAmount')),
          num(costColumnLabel('cumulativePercent')),
          ...ipcColumns.map((column) => num(column.label)),
        ]
      : []),
    ...(vis.baseline ? [{ text: costColumnLabel('baseline'), kind: 'center' as const }] : []),
    ...(vis.note ? [{ text: costColumnLabel('note') }] : []),
  ]

  const dataRowCells = (row: PmCostRow, index: number): Cell[] => {
    const totalPrice = computeCostRowTotalPrice(row, rows, childrenByParentId)
    const cells: Cell[] = [{ text: String(index + 1), kind: 'center' }]
    if (vis.type) cells.push({ text: t(`projectManagerPage.costTable.types.${toPriceListCostType(row.type)}`) })
    if (vis.subproject) cells.push({ text: row.subproject ?? '' })
    if (vis.sectionalWork) cells.push({ text: row.sectionalWork ?? '' })
    if (vis.code) cells.push({ text: row.code ?? '', kind: 'center' })
    if (vis.name) cells.push({ text: row.name ?? '', kind: 'name' })
    if (vis.featureDescription) cells.push({ text: row.featureDescription ?? '', kind: 'wrap' })
    if (vis.unit) cells.push({ text: row.unit, kind: 'center' })
    if (vis.quantity) cells.push(num(formatPmDecimalDisplay(row.quantity, { blankZero: true })))
    if (vis.unitPrice) cells.push(num(formatPmDecimalDisplay(row.unitPrice, { blankZero: true })))
    if (vis.totalPrice) cells.push(num(formatCostTotalPrice(totalPrice)))
    if (showMeteringColumns) {
      const progress = computeCostMeteringProgress(row)
      cells.push(
        num(formatCostMeteringQuantity(progress.periodQuantity)),
        num(formatCostMeteringQuantity(progress.priorQuantity)),
        num(formatCostMeteringQuantity(progress.cumulativeQuantity)),
        num(formatCostMeteringAmount(progress.periodAmount)),
        num(formatCostMeteringAmount(progress.cumulativeAmount)),
        num(formatCostMeteringPercent(progress.cumulativePercent)),
      )
    }
    if (showIpcStatementColumns) {
      cells.push(...ipcCells(computeCostIpcStatement(row, ipcColumns, totalPrice), ipcColumns.length))
    }
    if (vis.baseline) {
      const ratio = isAllScope
        ? 1
        : computeCostBaselineRatio(
            row.unitPrice,
            baselinePriceIndex ? lookupBaselineUnitPrice(row, baselinePriceIndex) : null,
          )
      cells.push({ text: ratio == null ? '—' : formatCostBaselineRatio(ratio), kind: 'center' })
    }
    if (vis.note) cells.push({ text: row.note ?? '', kind: 'wrap' })
    return cells
  }

  const summaryRowCells = (entry: Extract<CostDisplayEntry, { kind: 'summary' | 'section' }>): Cell[] => {
    const isTop = entry.kind === 'summary'
    const sectionKey = isTop ? '' : entry.summary.key
    const sectionSubproject = isTop ? '' : entry.summary.subproject
    const summaryLabel = t('projectManagerPage.costTable.views.sectionSummary')
    const sectionLabel = isTop
      ? entry.row.name.trim() || summaryLabel
      : sectionKey || t('projectManagerPage.costTable.views.sectionEmpty')
    const nameValue = isTop
      ? entry.row.name
      : isSummaryView && 'name' in entry.summary
        ? entry.summary.name
        : sectionLabel
    const featureValue = isTop
      ? entry.row.featureDescription
      : 'featureDescription' in entry.summary
        ? entry.summary.featureDescription
        : ''
    const totalValue = isTop ? entry.total : entry.summary.total
    const sectionRows = isTop
      ? visibleRows
      : 'rows' in entry.summary && entry.summary.rows.length > 0
        ? entry.summary.rows
        : visibleRows.filter(
            (row) =>
              costSectionalWorkKey(row) === sectionKey &&
              costSubprojectKey(row) === sectionSubproject,
          )

    const cells: Cell[] = [BLANK]
    if (vis.type) cells.push(BLANK)
    if (vis.subproject) cells.push({ text: sectionSubproject })
    if (vis.sectionalWork) cells.push({ text: sectionLabel })
    if (vis.code) cells.push({ text: isTop ? entry.row.code : entry.summary.code, kind: 'center' })
    if (vis.name) cells.push({ text: isSummaryView ? nameValue : sectionLabel, kind: 'name' })
    if (vis.featureDescription) cells.push({ text: isSummaryView ? featureValue : '', kind: 'wrap' })
    if (vis.unit) cells.push({ text: isTop ? '' : (databaseSectionCurrencies[sectionKey] ?? ''), kind: 'center' })
    if (vis.quantity) cells.push(BLANK)
    if (vis.unitPrice) cells.push(BLANK)
    if (vis.totalPrice) cells.push(num(formatCostTotalPrice(totalValue)))
    if (showMeteringColumns) {
      const progress = sumCostMeteringProgress(sectionRows, totalValue)
      cells.push(
        BLANK,
        BLANK,
        BLANK,
        num(formatCostMeteringAmount(progress.periodAmount)),
        num(formatCostMeteringAmount(progress.cumulativeAmount)),
        num(formatCostMeteringPercent(progress.cumulativePercent)),
      )
    }
    if (showIpcStatementColumns) {
      cells.push(...ipcCells(sumCostIpcStatements(sectionRows, ipcColumns, totalValue), ipcColumns.length))
    }
    if (vis.baseline) cells.push(BLANK)
    if (vis.note) cells.push({ text: isTop ? '' : entry.summary.note, kind: 'wrap' })
    return cells
  }

  const cellClass = (cell: Cell, base: string) =>
    cell.kind ? `${base} ${base}--${cell.kind}` : base

  return (
    <table className="tm-pm-cost-print-table">
      <thead>
        <tr>
          {header.map((cell, index) => (
            <th key={index} className={cellClass(cell, 'tm-pm-cost-print-th')}>
              {cell.text}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {displayEntries.map((entry, entryIndex) => {
          if (entry.kind === 'row') {
            return (
              <tr key={entry.row.id}>
                {dataRowCells(entry.row, entry.index).map((cell, index) => (
                  <td key={index} className={cellClass(cell, 'tm-pm-cost-print-td')}>
                    {cell.text}
                  </td>
                ))}
              </tr>
            )
          }
          if (entry.kind !== 'summary' && entry.kind !== 'section') return null
          return (
            <tr key={`s:${entryIndex}`} className="tm-pm-cost-print-summary">
              {summaryRowCells(entry).map((cell, index) => (
                <td key={index} className={cellClass(cell, 'tm-pm-cost-print-td')}>
                  {cell.text}
                </td>
              ))}
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

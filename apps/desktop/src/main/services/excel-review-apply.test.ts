import { beforeEach, describe, expect, it, vi } from 'vitest'

const executeToolCall = vi.fn()

vi.mock('./tool-executor.service', () => ({
  executeToolCall: (...args: unknown[]) => executeToolCall(...args),
}))

import { applyExcelReviewIssues } from './excel-review-apply'
import type { ExcelWorkingCopy } from './excel-mcp-task.service'
import type { ExcelReviewIssue } from './excel-review-types'

describe('applyExcelReviewIssues', () => {
  beforeEach(() => {
    executeToolCall.mockReset()
  })

  it('prefers apply_excel_changes for a single read/write pass', async () => {
    executeToolCall.mockResolvedValue(
      JSON.stringify({
        modify: { updatedCount: 1, applied: [{ status: 'updated' }] },
        highlight: { highlightedCount: 1, applied: [{ status: 'updated' }] },
      }),
    )

    const workingCopy: ExcelWorkingCopy = {
      sourcePath: '/tmp/a.xlsx',
      workingPath: '/tmp/修订版_a.xlsx',
      fileName: 'a.xlsx',
    }
    const issues: ExcelReviewIssue[] = [
      {
        id: '1',
        severity: 'high',
        category: 'error',
        action: 'modify',
        sheet: 'Sheet1',
        cell: 'B2',
        value: 'ok',
      },
      {
        id: '2',
        severity: 'medium',
        category: 'format',
        action: 'highlight',
        sheet: 'Sheet1',
        cell: 'C3',
        comment: 'check',
      },
    ]

    const result = await applyExcelReviewIssues({
      issues,
      workingCopy,
      tools: [
        {
          type: 'function',
          function: {
            name: 'mcp__excel-mcp-server__apply_excel_changes',
            description: '',
            parameters: { type: 'object', properties: {} },
          },
        },
        {
          type: 'function',
          function: {
            name: 'mcp__excel-mcp-server__modify_excel_cells',
            description: '',
            parameters: { type: 'object', properties: {} },
          },
        },
        {
          type: 'function',
          function: {
            name: 'mcp__excel-mcp-server__highlight_excel_cells',
            description: '',
            parameters: { type: 'object', properties: {} },
          },
        },
      ],
      toolContext: {} as never,
      emitToolUpdate: () => undefined,
    })

    expect(executeToolCall).toHaveBeenCalledTimes(1)
    expect(String(executeToolCall.mock.calls[0]?.[0])).toContain('apply_excel_changes')
    const args = JSON.parse(String(executeToolCall.mock.calls[0]?.[1] ?? '{}')) as {
      changes?: unknown[]
      highlights?: unknown[]
    }
    expect(args.changes).toHaveLength(1)
    expect(args.highlights).toHaveLength(1)
    expect(result.modifiesApplied).toBe(1)
    expect(result.highlightsApplied).toBe(1)
    expect(result.errors).toEqual([])
  })
})

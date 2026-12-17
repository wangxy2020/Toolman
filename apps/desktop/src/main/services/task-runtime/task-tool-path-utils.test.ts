import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { encodeMcpToolName } from '../mcp-tool-utils'
import { absolutizeTaskMcpToolArgs } from './task-tool-path-utils'

describe('task-tool-path-utils', () => {
  it('absolutizes excel MCP relative paths against working directory', () => {
    const workingDirectory = mkdtempSync(join(tmpdir(), 'toolman-wd-'))
    const toolName = encodeMcpToolName('excel-mcp-server', 'modify_excel_cells')
    const argsJson = JSON.stringify({
      filePath: 'source.xlsx',
      outputPath: '目录表.xlsx',
      changes: [{ sheet: 'Sheet1', cell: 'A1', value: 'x' }],
    })

    const resolved = JSON.parse(absolutizeTaskMcpToolArgs(toolName, argsJson, workingDirectory)) as {
      filePath: string
      outputPath: string
    }

    expect(resolved.filePath).toBe(join(workingDirectory, 'source.xlsx'))
    expect(resolved.outputPath).toBe(join(workingDirectory, '目录表.xlsx'))
  })

  it('absolutizes SketchUp project and source paths against the task workspace', () => {
    const workingDirectory = mkdtempSync(join(tmpdir(), 'toolman-su-'))
    const toolName = encodeMcpToolName('sketchup-mcp-server', 'import_floorplan_to_model')
    const resolved = JSON.parse(
      absolutizeTaskMcpToolArgs(
        toolName,
        JSON.stringify({
          project_path: '.',
          source_path: 'plan.dwg',
          source_interpretation_path: 'scripts/su_phases/source_interpretation.json',
          constraints_path: 'imports/import_001/constraints.json',
        }),
        workingDirectory,
      ),
    ) as {
      project_path: string
      source_path: string
      source_interpretation_path: string
      constraints_path: string
    }

    expect(resolved.project_path).toBe(workingDirectory)
    expect(resolved.source_path).toBe(join(workingDirectory, 'plan.dwg'))
    expect(resolved.source_interpretation_path).toBe(
      join(workingDirectory, 'scripts/su_phases/source_interpretation.json'),
    )
    expect(resolved.constraints_path).toBe(join(workingDirectory, 'imports/import_001/constraints.json'))
  })
})

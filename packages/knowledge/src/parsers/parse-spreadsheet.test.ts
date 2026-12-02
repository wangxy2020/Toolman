import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'

import { isLegacyExcelPath, writeSpreadsheetAsXlsx } from './parse-spreadsheet.js'
import { resolveFileKind } from './file-type.js'

describe('parse-spreadsheet helpers', () => {
  const dirs: string[] = []

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('detects legacy .xls paths', () => {
    expect(isLegacyExcelPath('/tmp/a.xls')).toBe(true)
    expect(isLegacyExcelPath('/tmp/a.xlsx')).toBe(false)
    expect(isLegacyExcelPath('/tmp/blob', 'book.xls')).toBe(true)
  })

  it('maps .wpsx to wps for DOCX MCP routing', () => {
    expect(resolveFileKind({ path: '/tmp/a.wpsx', fileName: 'a.wpsx' })).toBe('wps')
  })

  it('writes spreadsheet as xlsx', () => {
    const dir = mkdtempSync(join(tmpdir(), 'toolman-xls-'))
    dirs.push(dir)
    const source = join(dir, 'book.xls')
    const target = join(dir, 'book.xlsx')
    const wb = XLSX.utils.book_new()
    const sheet = XLSX.utils.aoa_to_sheet([
      ['A', 'B'],
      [1, 2],
    ])
    XLSX.utils.book_append_sheet(wb, sheet, 'Sheet1')
    writeFileSync(source, XLSX.write(wb, { type: 'buffer', bookType: 'xls' }) as Buffer)

    writeSpreadsheetAsXlsx(source, target)
    const roundTrip = XLSX.read(readFileSync(target), { type: 'buffer' })
    expect(roundTrip.SheetNames).toEqual(['Sheet1'])
    expect(XLSX.utils.sheet_to_json(roundTrip.Sheets.Sheet1!)).toEqual([{ A: 1, B: 2 }])
  })
})

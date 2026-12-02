import { readFileSync, writeFileSync } from 'node:fs'
import { extname } from 'node:path'
import * as XLSX from 'xlsx'

export function extractSpreadsheetPlainText(filePath: string): string {
  const workbook = XLSX.read(readFileSync(filePath), { type: 'buffer' })
  const parts: string[] = []

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName]
    if (!sheet) continue
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false }).trim()
    if (!csv) continue
    parts.push(workbook.SheetNames.length > 1 ? `## ${sheetName}\n${csv}` : csv)
  }

  return parts.join('\n\n').trim()
}

/** Convert legacy .xls (or any SheetJS-readable book) to .xlsx bytes on disk. */
export function writeSpreadsheetAsXlsx(sourcePath: string, targetPath: string): void {
  const workbook = XLSX.read(readFileSync(sourcePath), { type: 'buffer', cellDates: true })
  const out = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer
  writeFileSync(targetPath, out)
}

export function isLegacyExcelPath(filePath: string, fileName?: string): boolean {
  const name = (fileName ?? filePath).toLowerCase()
  return extname(name) === '.xls'
}

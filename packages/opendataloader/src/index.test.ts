import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildProfileConvertOptions, appendOdlHybridCliArgs } from './profiles.js'
import { parseOpenDataLoaderOutput, findOutputFileForTest } from './parse-output.js'
import { extractLayoutBlocksFromOdlJson } from './odl-json-layout.js'
import { splitPdfPagesByMarkers } from './page-markers.js'

describe('buildProfileConvertOptions', () => {
  it('uses Toolman-compatible page separators', () => {
    const options = buildProfileConvertOptions('knowledge')
    expect(options.textPageSeparator).toContain('%page-number%')
    expect(options.textPageSeparator).toContain('【第')
  })

  it('limits page range for translation profile', () => {
    const options = buildProfileConvertOptions('translation', {
      pageRange: { start: 2, end: 4 },
    })
    expect(options.pages).toBe('2-4')
    expect(options.format).toContain('text')
    expect(options.format).toContain('json')
  })

  it('applies hybrid OCR options when configured', () => {
    const hybrid = {
      backend: 'hancom-ai' as const,
      url: 'http://localhost:5002',
      mode: 'full' as const,
      hancomAiOcrStrategy: 'force' as const,
      timeoutMs: 600_000,
    }
    const options = buildProfileConvertOptions('knowledge', { odlHybrid: hybrid })
    // Vendored CLI only accepts off|docling-fast — coerce legacy hancom-ai.
    expect(options.hybrid).toBe('docling-fast')
    expect(options.hybridMode).toBe('full')
    expect(options.hybridUrl).toBe('http://localhost:5002')
    expect(options.hybridFallback).toBe(true)
    expect(options.hybridTimeout).toBe('600000')
    // Unknown --hybrid-hancom-ai-ocr-strategy used to cause CLI exit 2.
    expect(appendOdlHybridCliArgs(hybrid)).toEqual([])
  })

  it('coerces hybrid-mode auto→full for force OCR / docling-fast (scan triage bug)', () => {
    const forced = buildProfileConvertOptions('knowledge', {
      odlHybrid: {
        backend: 'docling-fast',
        url: 'http://localhost:5002',
        mode: 'auto',
        hancomAiOcrStrategy: 'force',
      },
    })
    expect(forced.hybrid).toBe('docling-fast')
    expect(forced.hybridMode).toBe('full')

    const doclingAutoStrategy = buildProfileConvertOptions('knowledge', {
      odlHybrid: {
        backend: 'docling-fast',
        url: 'http://localhost:5002',
        mode: 'auto',
        hancomAiOcrStrategy: 'auto',
      },
    })
    expect(doclingAutoStrategy.hybridMode).toBe('full')

    const hancomSmart = buildProfileConvertOptions('knowledge', {
      odlHybrid: {
        backend: 'hancom-ai',
        url: 'http://localhost:5002',
        mode: 'auto',
        hancomAiOcrStrategy: 'auto',
      },
    })
    // hancom-ai + strategy auto may keep triage; backend still coerced for CLI.
    expect(hancomSmart.hybrid).toBe('docling-fast')
    expect(hancomSmart.hybridMode).toBe('auto')
  })
})

describe('parseOpenDataLoaderOutput', () => {
  it('splits text output by page markers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'toolman-odl-test-'))
    const sourcePath = join(dir, 'sample.pdf')
    writeFileSync(
      join(dir, 'sample.txt'),
      '【第 1 页】\nTitle\n\n【第 2 页】\nBody paragraph',
      'utf8',
    )
    writeFileSync(join(dir, 'sample.json'), JSON.stringify({ page_count: 2 }), 'utf8')

    const parsed = parseOpenDataLoaderOutput({ sourcePath, outputDir: dir })
    expect(parsed.totalPages).toBe(2)
    expect(parsed.pages).toEqual([
      { pageNumber: 1, text: 'Title' },
      { pageNumber: 2, text: 'Body paragraph' },
    ])
    expect(parsed.plainText).toContain('【第 1 页/2】')
  })

  it('finds output file by matching basename', () => {
    const dir = mkdtempSync(join(tmpdir(), 'toolman-odl-find-'))
    writeFileSync(join(dir, 'sample.txt'), 'hello', 'utf8')
    const found = findOutputFileForTest(dir, join(dir, 'sample.pdf'), '.txt')
    expect(found).toBe(join(dir, 'sample.txt'))
  })

  it('assigns unpaginated text to a single-page range', () => {
    const dir = mkdtempSync(join(tmpdir(), 'toolman-odl-single-'))
    const sourcePath = join(dir, 'sample.pdf')
    writeFileSync(join(dir, 'sample.txt'), 'Click Download to see negotiation minutes.\nSAR', 'utf8')

    const parsed = parseOpenDataLoaderOutput({
      sourcePath,
      outputDir: dir,
      pageRange: { start: 1, end: 1 },
    })
    expect(parsed.pages).toEqual([
      { pageNumber: 1, text: 'Click Download to see negotiation minutes.\nSAR' },
    ])
  })

  it('uses markdown body when txt only contains nested page markers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'toolman-odl-nested-'))
    const sourcePath = join(dir, 'sample.pdf')
    writeFileSync(join(dir, 'sample.txt'), '【第 1 页/48】\n【第 1 页】', 'utf8')
    writeFileSync(
      join(dir, 'sample.md'),
      '【第 1 页】\n\n# CONTRACT FOR Hamlet Electrification Project',
      'utf8',
    )

    const parsed = parseOpenDataLoaderOutput({
      sourcePath,
      outputDir: dir,
      pageRange: { start: 1, end: 1 },
    })
    expect(parsed.pages[0]?.text).toContain('CONTRACT FOR Hamlet Electrification Project')
  })

  it('keeps txt and markdown as separate page channels', () => {
    const dir = mkdtempSync(join(tmpdir(), 'toolman-odl-dual-'))
    const sourcePath = join(dir, 'sample.pdf')
    const gbk = '䆕券ߚ析的范围ߛ局限并不在于预测市场的短期波动Внтр价值 թե չէ կապիտալߜߝߞߟ。'
    const prose = '证券分析的范围和局限并不在于预测市场的短期波动，而在于衡量证券的内在价值。'
    writeFileSync(join(dir, 'sample.txt'), `【第 31 页】\n${gbk}`, 'utf8')
    writeFileSync(join(dir, 'sample.md'), `【第 31 页】\n${prose}`, 'utf8')
    writeFileSync(join(dir, 'sample.json'), JSON.stringify({ page_count: 31 }), 'utf8')

    const parsed = parseOpenDataLoaderOutput({ sourcePath, outputDir: dir })
    expect(parsed.pages[0]?.text).toBe(gbk)
    expect(parsed.pages[0]?.markdown).toBe(prose)
  })

  it('attaches Hybrid JSON bounding boxes as page layout blocks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'toolman-odl-bbox-'))
    const sourcePath = join(dir, 'sample.pdf')
    writeFileSync(join(dir, 'sample.txt'), '【第 1 页】\nPOLICY\nBody clause', 'utf8')
    writeFileSync(
      join(dir, 'sample.json'),
      JSON.stringify({
        'file name': 'sample.pdf',
        'number of pages': 1,
        width: 595,
        height: 842,
        kids: [
          {
            type: 'heading',
            'page number': 1,
            'bounding box': [100, 780, 300, 810],
            content: 'POLICY',
          },
          {
            type: 'paragraph',
            'page number': 1,
            'bounding box': [72, 700, 500, 740],
            content: 'Body clause',
          },
        ],
      }),
      'utf8',
    )

    const parsed = parseOpenDataLoaderOutput({ sourcePath, outputDir: dir })
    expect(parsed.pages[0]?.blocks).toHaveLength(2)
    expect(parsed.pages[0]?.blocks?.[0]).toMatchObject({
      text: 'POLICY',
      x: 100,
      y: 780,
      width: 200,
      height: 30,
      pageWidth: 595,
      pageHeight: 842,
    })
    expect(parsed.pages[0]?.blocks?.[1]).toMatchObject({
      text: 'Body clause',
      x: 72,
      y: 700,
    })
  })

  it('does not assign all page markers to page 1 on full-document parse', () => {
    const dir = mkdtempSync(join(tmpdir(), 'toolman-odl-markers-'))
    const sourcePath = join(dir, 'sample.pdf')
    writeFileSync(
      join(dir, 'sample.txt'),
      ['【第 1 页】', '【第 2 页】', '【第 3 页】', '【第 4 页】', '【第 5 页】', '【第 6 页】', '【第 7 页】'].join(
        '\n',
      ),
      'utf8',
    )
    writeFileSync(
      join(dir, 'sample.md'),
      '【第 1 页】\n\n# CONTRACT FOR Hamlet Electrification Project',
      'utf8',
    )

    const parsed = parseOpenDataLoaderOutput({ sourcePath, outputDir: dir })
    expect(parsed.pages.find((page) => page.pageNumber === 1)?.text).toContain('CONTRACT FOR')
    expect(parsed.pages.filter((page) => page.pageNumber === 1)).toHaveLength(1)
  })
})

describe('splitPdfPagesByMarkers', () => {
  it('supports total page suffix in markers', () => {
    expect(
      splitPdfPagesByMarkers('【第 1 页/3】\nA\n\n【第 2 页/3】\nB').map((page) => page.pageNumber),
    ).toEqual([1, 2])
  })
})

describe('extractLayoutBlocksFromOdlJson', () => {
  it('walks nested table cells and sorts reading order', () => {
    const byPage = extractLayoutBlocksFromOdlJson(
      {
        kids: [
          {
            type: 'table',
            'page number': 1,
            'bounding box': [50, 100, 400, 400],
            rows: [
              {
                type: 'table row',
                cells: [
                  {
                    kids: [
                      {
                        type: 'paragraph',
                        'page number': 1,
                        'bounding box': [200, 200, 300, 220],
                        content: 'Right cell',
                      },
                    ],
                  },
                  {
                    kids: [
                      {
                        type: 'paragraph',
                        'page number': 1,
                        'bounding box': [60, 300, 160, 320],
                        content: 'Top cell',
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      595,
      842,
    )
    expect(byPage.get(1)?.map((block) => block.text)).toEqual(['Top cell', 'Right cell'])
  })
})

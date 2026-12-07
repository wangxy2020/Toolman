import { describe, expect, it } from 'vitest'

import {
  isDuplicateOfficialMcpPreset,
  matchOfficialMcpPresetId,
} from './mcp-preset-utils'

describe('mcp-preset-utils official presets', () => {
  it('matches python preset for mcp-python-interpreter', () => {
    expect(
      matchOfficialMcpPresetId({
        id: 'python',
        type: 'stdio',
        command: 'uvx',
        args: ['mcp-python-interpreter'],
      }),
    ).toBe('python')
  })

  it('matches legacy python preset id for mcp-server-python', () => {
    expect(
      matchOfficialMcpPresetId({
        id: 'custom-python',
        type: 'stdio',
        command: 'uvx',
        args: ['mcp-server-python'],
      }),
    ).toBe('python')
  })

  it('flags duplicate custom python entries', () => {
    expect(
      isDuplicateOfficialMcpPreset({
        id: 'custom-python',
        type: 'stdio',
        command: 'uvx',
        args: ['mcp-python-interpreter'],
      }),
    ).toBe(true)
  })

  it('matches docx-mcp-server bundled preset', () => {
    expect(
      matchOfficialMcpPresetId({
        id: 'docx-mcp-server',
        type: 'stdio',
        command: 'node',
        args: ['/app/resources/mcp-docx/dist/docxServer.js'],
      }),
    ).toBe('docx-mcp-server')
  })

  it('matches legacy docx-mcp-server npx preset', () => {
    expect(
      matchOfficialMcpPresetId({
        id: 'docx-mcp-server',
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'docx-mcp-server'],
      }),
    ).toBe('docx-mcp-server')
  })

  it('matches excel-mcp-server bundled preset', () => {
    expect(
      matchOfficialMcpPresetId({
        id: 'excel-mcp-server',
        type: 'stdio',
        command: 'node',
        args: ['/app/resources/mcp-excel/dist/excelServer.js'],
      }),
    ).toBe('excel-mcp-server')
  })

  it('matches sketchup-mcp-server uv preset', () => {
    expect(
      matchOfficialMcpPresetId({
        id: 'sketchup-mcp-server',
        type: 'stdio',
        command: 'uv',
        args: ['run', '--directory', '/vendor/cad/sketchup/mcp_server', 'sketchup-agent-mcp'],
      }),
    ).toBe('sketchup-mcp-server')
  })
})

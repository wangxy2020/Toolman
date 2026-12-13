import { describe, expect, it } from 'vitest'
import type { TaskStepRecord } from './types.js'
import {
  dedupeSketchUpHistory,
  displayBranchToolSteps,
  displayTaskToolSteps,
  displayTrunkToolSteps,
  isSketchUpTrunkComplete,
  normalizeSketchUpStepKey,
  resolveTaskStepLane,
  summarizeTaskLaneProgress,
} from './task-progress-display.js'

function step(
  title: string,
  status: TaskStepRecord['status'],
  id: TaskStepRecord['id'] = crypto.randomUUID() as TaskStepRecord['id'],
): TaskStepRecord {
  return {
    id,
    kind: 'tool',
    title,
    status,
    retryCount: 0,
  }
}

const id = (n: string) =>
  `00000000-0000-4000-8000-${n.padStart(12, '0')}` as TaskStepRecord['id']

describe('task-progress-display', () => {
  it('normalizes legacy and new titles onto the same keys', () => {
    expect(normalizeSketchUpStepKey('P5c 按类型建三级群组')).toBe('organize')
    expect(normalizeSketchUpStepKey('P5 三级分组')).toBe('organize')
    expect(normalizeSketchUpStepKey('整理和组织落模后的项目实体')).toBe('organize')
    expect(normalizeSketchUpStepKey('围护落模到 SketchUp')).toBe('execute')
    expect(normalizeSketchUpStepKey('P5b 截图存档')).toBe('capture')
    expect(normalizeSketchUpStepKey('P7 截图存档（可选）')).toBe('capture')
  })

  it('collapses repeated replan cycles for the status popup', () => {
    const history = [
      step('P1 桥接检查', 'completed', id('a1')),
      step('P2 图纸盘点', 'completed', id('a2')),
      step('P3 导入 design_model', 'completed', id('a3')),
      step('P4 围护落模', 'completed', id('a4')),
      step('P5d 场景验收', 'failed', id('a5')),
      step('P1 桥接检查', 'completed', id('b1')),
      step('P2 图纸盘点', 'completed', id('b2')),
      step('P3 导入 design_model', 'completed', id('b3')),
      step('P4 围护落模', 'completed', id('b4')),
      step('P5 三级分组', 'pending', id('b5')),
      step('P6 场景验收', 'pending', id('b6')),
      step('P7 截图存档（可选）', 'pending', id('b7')),
    ]
    const display = displayTaskToolSteps({
      goal: '在SU中建模',
      title: '建模',
      history,
    })
    expect(display).toHaveLength(7)
    expect(display.map((s) => normalizeSketchUpStepKey(s.title))).toEqual([
      'bridge',
      'inventory',
      'import',
      'execute',
      'scene',
      'organize',
      'capture',
    ])
    expect(display.find((s) => normalizeSketchUpStepKey(s.title) === 'organize')?.status).toBe(
      'pending',
    )
  })

  it('dedupes SketchUp history by phase key', () => {
    const history = [
      step('P1 桥接检查', 'completed', id('a')),
      step('P5 三级分组', 'completed', id('b')),
      step('P1 桥接检查', 'completed', id('c')),
      step('P5 三级分组', 'pending', id('d')),
    ]
    const deduped = dedupeSketchUpHistory(history)
    expect(deduped).toHaveLength(2)
    expect(deduped[0]?.id).toBe(id('c'))
    expect(deduped[1]?.status).toBe('pending')
  })

  it('keeps execute and organize when organize title mentions 落模后', () => {
    const history = [
      { ...step('围护落模到 SketchUp', 'pending', id('e1')), lane: 'trunk' as const, trunkKey: 'execute' },
      {
        ...step('整理和组织落模后的项目实体', 'pending', id('o1')),
        lane: 'trunk' as const,
        trunkKey: 'organize',
      },
      { ...step('获取最终场景信息以进行验收检查', 'pending', id('s1')), lane: 'trunk' as const, trunkKey: 'scene' },
    ]
    const deduped = dedupeSketchUpHistory(history)
    expect(deduped.map((s) => s.title)).toEqual([
      '围护落模到 SketchUp',
      '整理和组织落模后的项目实体',
      '获取最终场景信息以进行验收检查',
    ])
  })

  it('separates trunk phases from branch suggestion steps', () => {
    const history = [
      { ...step('P1 桥接检查', 'completed', id('t1')), lane: 'trunk' as const, trunkKey: 'bridge' },
      { ...step('P5 三级分组', 'pending', id('t2')), lane: 'trunk' as const, trunkKey: 'organize' },
      { ...step('按房间摆放主卧家具', 'pending', id('b1')), lane: 'branch' as const },
      { ...step('补齐客厅灯具', 'failed', id('b2')), lane: 'branch' as const },
    ]
    const task = { goal: '在SU中建模', title: '建模', history, metadata: {} }
    expect(displayTrunkToolSteps(task)).toHaveLength(2)
    expect(displayBranchToolSteps(task).map((s) => s.title)).toEqual([
      '按房间摆放主卧家具',
      '补齐客厅灯具',
    ])
    expect(resolveTaskStepLane(history[2]!)).toBe('branch')
    const summary = summarizeTaskLaneProgress(task)
    expect(summary.trunkCompleted).toBe(1)
    expect(summary.trunkTotal).toBe(2)
    expect(summary.branchOpen).toBe(2)
  })

  it('detects completed SketchUp trunk for branch-only edits', () => {
    const history = [
      { ...step('P1 桥接检查', 'completed', id('t1')), lane: 'trunk' as const, trunkKey: 'bridge' },
      { ...step('P5 三级分组', 'completed', id('t2')), lane: 'trunk' as const, trunkKey: 'organize' },
      { ...step('P6 场景验收', 'completed', id('t3')), lane: 'trunk' as const, trunkKey: 'scene' },
    ]
    expect(
      isSketchUpTrunkComplete({ goal: '在SU中建模', title: '建模', history, metadata: {} }),
    ).toBe(true)
    expect(
      isSketchUpTrunkComplete({
        goal: '在SU中建模',
        title: '建模',
        history: [
          history[0]!,
          { ...step('P5 三级分组', 'pending', id('t2b')), lane: 'trunk' as const, trunkKey: 'organize' },
        ],
        metadata: {},
      }),
    ).toBe(false)
  })
})

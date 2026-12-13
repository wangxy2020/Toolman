import { describe, expect, it } from 'vitest'

import {
  buildSketchUpLongTaskGoal,
  looksLikeSketchUpFullRebuild,
  looksLikeSketchUpIncrementalEdit,
  looksLikeSketchUpOrganizeOnly,
  looksLikeSketchUpPrimitiveCreate,
  shouldAttachSketchUpLongTask,
} from './sketchup-long-task'

describe('shouldAttachSketchUpLongTask', () => {
  it('matches direct modeling / floorplan asks', () => {
    expect(shouldAttachSketchUpLongTask('在SU中画一个立方体')).toBe(true)
    expect(shouldAttachSketchUpLongTask('按户型图建模')).toBe(true)
    expect(shouldAttachSketchUpLongTask('创建一个边长1000mm的立方体', null, { hasSketchUpMcp: true })).toBe(
      true,
    )
    expect(shouldAttachSketchUpLongTask('用 create_box，边长 1000mm', null, { hasSketchUpMcp: true })).toBe(
      true,
    )
    expect(shouldAttachSketchUpLongTask('放一张床', null, { hasSketchUpMcp: true })).toBe(true)
  })

  it('matches user confirmation of suggested modeling path', () => {
    const confirm =
      '1、3张图纸是一个户型图，家具与设备按照P3放置。2. 建模范围包括墙、门窗、地面、家具、灯具、五金一起做，含吊顶。3、模型原点与朝向按图纸北向对齐。请按照上面回复中四、建议的建模路径进行。'
    expect(shouldAttachSketchUpLongTask(confirm)).toBe(true)
  })

  it('matches short confirm when prior assistant proposed a path', () => {
    expect(
      shouldAttachSketchUpLongTask('请按上面路径开始执行', '四、建议的建模路径\n1. P1…'),
    ).toBe(true)
    expect(shouldAttachSketchUpLongTask('好的', '随便聊聊')).toBe(false)
  })

  it('matches continue phrases for SketchUp MCP assistants', () => {
    expect(shouldAttachSketchUpLongTask('继续刚才的步骤。')).toBe(false)
    expect(
      shouldAttachSketchUpLongTask('继续刚才的步骤。', null, { hasSketchUpMcp: true }),
    ).toBe(true)
    expect(
      shouldAttachSketchUpLongTask('继续未完成步骤', '前面在 SU 建模', {
        hasSketchUpMcp: false,
      }),
    ).toBe(true)
  })

  it('attaches SketchUp MCP assistants only for modeling / edit intents', () => {
    expect(
      shouldAttachSketchUpLongTask('先看一下当前模型状态', null, { hasSketchUpMcp: true }),
    ).toBe(false)
    expect(
      shouldAttachSketchUpLongTask('在客厅加一面墙', null, { hasSketchUpMcp: true }),
    ).toBe(true)
    expect(shouldAttachSketchUpLongTask('沙发左移 20cm', null, { hasSketchUpMcp: true })).toBe(
      true,
    )
    expect(shouldAttachSketchUpLongTask('你好', null, { hasSketchUpMcp: true })).toBe(false)
    expect(
      shouldAttachSketchUpLongTask('确认', '已完成 su test1 的分组重构清单如下…', {
        hasSketchUpMcp: true,
      }),
    ).toBe(false)
    expect(
      shouldAttachSketchUpLongTask('确认', '四、建议的建模路径\n1. P1…', {
        hasSketchUpMcp: true,
      }),
    ).toBe(true)
  })
})

describe('buildSketchUpLongTaskGoal', () => {
  it('embeds confirmed path from prior assistant reply', () => {
    const prior =
      '分析如下。\n\n四、建议的建模路径\n1. 桥接\n2. 图纸盘点\n3. 落模\n\n请确认。'
    const goal = buildSketchUpLongTaskGoal('请按路径执行，含吊顶', prior)
    expect(goal).toContain('请按路径执行')
    expect(goal).toContain('建议的建模路径')
    expect(goal).toContain('图纸盘点')
  })
})

describe('looksLikeSketchUpIncrementalEdit', () => {
  it('matches small move / material tweaks', () => {
    expect(looksLikeSketchUpIncrementalEdit('沙发左移 20cm')).toBe(true)
    expect(looksLikeSketchUpIncrementalEdit('把门把手往上挪一点')).toBe(true)
    expect(looksLikeSketchUpIncrementalEdit('换一下沙发材质')).toBe(true)
    expect(looksLikeSketchUpIncrementalEdit('把选中组件改名')).toBe(true)
  })

  it('matches organize / Outliner grouping', () => {
    expect(
      looksLikeSketchUpOrganizeOnly(
        '工作区中模型文件su test1中，将模型中的组件按类型、名称创建群组并命名。',
      ),
    ).toBe(true)
    expect(
      looksLikeSketchUpIncrementalEdit(
        '工作区中模型文件su test1中，将模型中的组件按类型、名称创建群组并命名。',
      ),
    ).toBe(true)
    expect(
      looksLikeSketchUpOrganizeOnly(
        '基于现有模型状态，执行结构化信息提取和建模的下一步操作',
      ),
    ).toBe(false)
  })

  it('allows tweak verbs even when floorplan words appear', () => {
    expect(looksLikeSketchUpIncrementalEdit('按平面图把门挪一下')).toBe(true)
  })

  it('rejects create/place primitives as incremental branch edits', () => {
    expect(looksLikeSketchUpPrimitiveCreate('创建一个边长1000mm的立方体')).toBe(true)
    expect(looksLikeSketchUpIncrementalEdit('创建一个边长1000mm的立方体')).toBe(false)
    expect(looksLikeSketchUpIncrementalEdit('在客厅加一面墙')).toBe(false)
    expect(looksLikeSketchUpIncrementalEdit('放一张床')).toBe(false)
    expect(looksLikeSketchUpIncrementalEdit('建一个矩形房间')).toBe(false)
    expect(looksLikeSketchUpPrimitiveCreate('画一个5*5m的房间，要有墙、门和窗户')).toBe(true)
    expect(looksLikeSketchUpIncrementalEdit('画一个5*5m的房间，要有墙、门和窗户')).toBe(false)
  })

  it('rejects floor rebuilds that mention a thickness in millimetres', () => {
    expect(looksLikeSketchUpIncrementalEdit('按照墙体内轮廓，创建地面，厚度50mm。')).toBe(false)
  })

  it('rejects hard rebuilds', () => {
    expect(looksLikeSketchUpIncrementalEdit('按平面图重新建模')).toBe(false)
    expect(looksLikeSketchUpFullRebuild('按平面图重新建模')).toBe(true)
    expect(looksLikeSketchUpFullRebuild('按户型开始建模')).toBe(true)
  })
})

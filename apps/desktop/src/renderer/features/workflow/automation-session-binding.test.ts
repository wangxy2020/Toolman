import { describe, expect, it } from 'vitest'
import type { Session } from '@toolman/shared'
import {
  pruneOrphanAutomationSessions,
  syncChatSessionRenameToWorkflow,
  syncWorkflowRenameToChatSession,
} from './automation-session-binding'
import type { LocalWorkflowItem } from './workflow-types'

function session(partial: Partial<Session> & Pick<Session, 'id' | 'title' | 'assistantId'>): Session {
  return {
    workspaceId: 'ws',
    createdAt: 1,
    updatedAt: 1,
    metadata: {},
    ...partial,
  } as Session
}

function workflowItem(
  partial: Partial<LocalWorkflowItem> & Pick<LocalWorkflowItem, 'id' | 'name'>,
): LocalWorkflowItem {
  return {
    engine: 'langgraph',
    parentId: 'parent',
    ...partial,
  } as LocalWorkflowItem
}

describe('syncWorkflowRenameToChatSession', () => {
  it('renames the linked automation session', async () => {
    const renamed: Array<{ id: string; title: string }> = []
    const sessionId = await syncWorkflowRenameToChatSession({
      item: workflowItem({ id: 'sub', name: '旧名', sessionId: 'sess-1' }),
      previousName: '旧名',
      nextName: '新名',
      automationAssistantId: 'auto',
      sessions: [session({ id: 'sess-1', title: '旧名', assistantId: 'auto' })],
      renameSession: async (id, title) => {
        renamed.push({ id, title })
      },
      linkSession: async () => {},
    })
    expect(sessionId).toBe('sess-1')
    expect(renamed).toEqual([{ id: 'sess-1', title: '新名' }])
  })

  it('finds session by previous title when sessionId is missing and links it', async () => {
    const renamed: Array<{ id: string; title: string }> = []
    const linked: Array<{ itemId: string; sessionId: string }> = []
    const sessionId = await syncWorkflowRenameToChatSession({
      item: workflowItem({ id: 'sub', name: '旧名' }),
      previousName: '旧名',
      nextName: '客厅建模',
      automationAssistantId: 'auto',
      sessions: [session({ id: 'sess-2', title: '旧名', assistantId: 'auto' })],
      renameSession: async (id, title) => {
        renamed.push({ id, title })
      },
      linkSession: async (itemId, nextSessionId) => {
        linked.push({ itemId, sessionId: nextSessionId })
      },
    })
    expect(sessionId).toBe('sess-2')
    expect(renamed).toEqual([{ id: 'sess-2', title: '客厅建模' }])
    expect(linked).toEqual([{ itemId: 'sub', sessionId: 'sess-2' }])
  })
})

describe('syncChatSessionRenameToWorkflow', () => {
  it('renames the workflow item linked to the session', async () => {
    const renamed: Array<{ id: string; name: string }> = []
    const itemId = await syncChatSessionRenameToWorkflow({
      sessionId: 'sess-1',
      previousTitle: '旧名',
      nextTitle: '新名',
      items: [workflowItem({ id: 'sub', name: '旧名', sessionId: 'sess-1' })],
      renameWorkflow: async (id, name) => {
        renamed.push({ id, name })
      },
    })
    expect(itemId).toBe('sub')
    expect(renamed).toEqual([{ id: 'sub', name: '新名' }])
  })

  it('finds a unique workflow item by the previous topic title when sessionId is missing', async () => {
    const renamed: Array<{ id: string; name: string }> = []
    const itemId = await syncChatSessionRenameToWorkflow({
      sessionId: 'sess-2',
      previousTitle: '客厅建模',
      nextTitle: '卧室建模',
      items: [workflowItem({ id: 'sub', name: '客厅建模' })],
      renameWorkflow: async (id, name) => {
        renamed.push({ id, name })
      },
    })
    expect(itemId).toBe('sub')
    expect(renamed).toEqual([{ id: 'sub', name: '卧室建模' }])
  })
})

describe('pruneOrphanAutomationSessions', () => {
  it('removes every automation topic that is not linked to a workflow item', async () => {
    const deleted: string[] = []
    const sessions = [
      session({ id: 'linked', title: '1 测试', assistantId: 'auto' }),
      session({ id: 'twin', title: '1 测试', assistantId: 'auto' }),
      session({ id: 'orphan-new', title: '新子任务', assistantId: 'auto' }),
      session({ id: 'other', title: 'Keep me', assistantId: 'auto' }),
      session({ id: 'classroom', title: '1 测试', assistantId: 'class' }),
    ]
    const count = await pruneOrphanAutomationSessions({
      automationAssistantId: 'auto',
      linkedSessionIds: new Set(['linked']),
      sessions,
      deleteSession: async (id) => {
        deleted.push(id)
      },
    })
    expect(count).toBe(3)
    expect(deleted.sort()).toEqual(['orphan-new', 'other', 'twin'])
  })
})

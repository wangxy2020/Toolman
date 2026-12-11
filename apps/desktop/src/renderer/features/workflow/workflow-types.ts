export interface LocalWorkflowItem {
  id: string
  name: string
  description?: string
  /** Acceptance / done criteria for the automation task. */
  completionCriteria?: string
  /** Expected deliverables when the task succeeds. */
  deliverables?: string
  /** Hard constraints for execution (scope, tools, safety). */
  constraints?: string
  /** Allow macOS Computer Use tools for this automation task. */
  allowComputerUse?: boolean
  engine?: string
  updatedAt?: number
  parentId?: string
  sessionId?: string
}

export type WorkflowTaskSettingsTab =
  | 'basic'
  | 'completionCriteria'
  | 'deliverables'
  | 'constraints'
  | 'computerUse'

export type WorkflowTaskSettingsPatch = {
  name?: string
  description?: string
  completionCriteria?: string
  deliverables?: string
  constraints?: string
  allowComputerUse?: boolean
}

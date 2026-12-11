import { useEffect, useMemo, useState } from 'react'
import { useI18n } from '../../i18n/useI18n'
import { useWorkflows } from './useWorkflows'
import type { WorkflowTaskSettingsTab } from './workflow-types'

interface Props {
  open: boolean
  onClose: () => void
}

const TASK_SETTINGS_TABS: Array<{
  id: WorkflowTaskSettingsTab
  labelKey: WorkflowTaskSettingsTab
}> = [
  { id: 'basic', labelKey: 'basic' },
  { id: 'completionCriteria', labelKey: 'completionCriteria' },
  { id: 'deliverables', labelKey: 'deliverables' },
  { id: 'constraints', labelKey: 'constraints' },
  { id: 'computerUse', labelKey: 'computerUse' },
]

export function WorkflowTaskSettingsModal({ open, onClose }: Props) {
  const { t } = useI18n()
  const { activeTask, updateTask } = useWorkflows()
  const [activeTab, setActiveTab] = useState<WorkflowTaskSettingsTab>('basic')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [completionCriteria, setCompletionCriteria] = useState('')
  const [deliverables, setDeliverables] = useState('')
  const [constraints, setConstraints] = useState('')
  const [allowComputerUse, setAllowComputerUse] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open || !activeTask) return
    setActiveTab('basic')
    setName(activeTask.name)
    setDescription(activeTask.description ?? '')
    setCompletionCriteria(activeTask.completionCriteria ?? '')
    setDeliverables(activeTask.deliverables ?? '')
    setConstraints(activeTask.constraints ?? '')
    setAllowComputerUse(activeTask.allowComputerUse === true)
  }, [open, activeTask])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  const tabs = useMemo(
    () =>
      TASK_SETTINGS_TABS.map((tab) => ({
        id: tab.id,
        label: t(`workflowPage.taskSettingsTabs.${tab.labelKey}`),
      })),
    [t],
  )

  if (!open) return null

  const handleSave = async () => {
    if (!activeTask) {
      onClose()
      return
    }
    setSaving(true)
    try {
      await updateTask(activeTask.id, {
        name,
        description,
        completionCriteria,
        deliverables,
        constraints,
        allowComputerUse,
      })
      onClose()
    } finally {
      setSaving(false)
    }
  }

  const renderTabContent = () => {
    if (activeTab === 'basic') {
      return (
        <div className="tm-agent-settings-form">
          <div className="tm-agent-setting-row">
            <label className="tm-agent-setting-label" htmlFor="workflow-task-name">
              {t('workflowPage.taskName')}
            </label>
            <input
              id="workflow-task-name"
              className="tm-agent-setting-input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoFocus
            />
          </div>

          <div className="tm-agent-setting-row tm-agent-setting-row--top">
            <label className="tm-agent-setting-label" htmlFor="workflow-task-description">
              {t('workflowPage.taskDescription')}
            </label>
            <textarea
              id="workflow-task-description"
              className="tm-agent-setting-textarea"
              rows={6}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder={t('workflowPage.taskDescriptionHint')}
            />
          </div>
        </div>
      )
    }

    if (activeTab === 'completionCriteria') {
      return (
        <div className="tm-agent-settings-form">
          <div className="tm-agent-setting-row tm-agent-setting-row--top">
            <label
              className="tm-agent-setting-label"
              htmlFor="workflow-task-completion-criteria"
            >
              {t('workflowPage.taskCompletionCriteria')}
            </label>
            <textarea
              id="workflow-task-completion-criteria"
              className="tm-agent-setting-textarea"
              rows={10}
              value={completionCriteria}
              onChange={(event) => setCompletionCriteria(event.target.value)}
              placeholder={t('workflowPage.taskCompletionCriteriaHint')}
              autoFocus
            />
          </div>
        </div>
      )
    }

    if (activeTab === 'deliverables') {
      return (
        <div className="tm-agent-settings-form">
          <div className="tm-agent-setting-row tm-agent-setting-row--top">
            <label className="tm-agent-setting-label" htmlFor="workflow-task-deliverables">
              {t('workflowPage.taskDeliverables')}
            </label>
            <textarea
              id="workflow-task-deliverables"
              className="tm-agent-setting-textarea"
              rows={10}
              value={deliverables}
              onChange={(event) => setDeliverables(event.target.value)}
              placeholder={t('workflowPage.taskDeliverablesHint')}
              autoFocus
            />
          </div>
        </div>
      )
    }

    if (activeTab === 'constraints') {
      return (
        <div className="tm-agent-settings-form">
          <div className="tm-agent-setting-row tm-agent-setting-row--top">
            <label className="tm-agent-setting-label" htmlFor="workflow-task-constraints">
              {t('workflowPage.taskConstraints')}
            </label>
            <textarea
              id="workflow-task-constraints"
              className="tm-agent-setting-textarea"
              rows={10}
              value={constraints}
              onChange={(event) => setConstraints(event.target.value)}
              placeholder={t('workflowPage.taskConstraintsHint')}
              autoFocus
            />
          </div>
        </div>
      )
    }

    return (
      <div className="tm-agent-settings-form">
        <div className="tm-agent-setting-row">
          <label className="tm-agent-setting-label" htmlFor="workflow-task-computer-use">
            {t('workflowPage.taskAllowComputerUse')}
          </label>
          <label className="tm-agent-setting-toggle">
            <input
              id="workflow-task-computer-use"
              type="checkbox"
              checked={allowComputerUse}
              onChange={(event) => setAllowComputerUse(event.target.checked)}
            />
            <span>{t('workflowPage.taskAllowComputerUseLabel')}</span>
          </label>
          <p className="tm-kb-settings-hint">{t('workflowPage.taskAllowComputerUseHint')}</p>
        </div>
      </div>
    )
  }

  return (
    <div className="tm-modal-overlay tm-modal-overlay--agent-settings" onClick={onClose}>
      <div
        className="tm-agent-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="workflow-task-settings-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="tm-agent-modal-header">
          <h3 id="workflow-task-settings-title" className="tm-agent-modal-title">
            <span className="tm-agent-modal-title-dot" aria-hidden="true" />
            {t('workflowPage.taskSettingsTitle')}
          </h3>
          <button
            type="button"
            className="tm-agent-modal-close"
            aria-label={t('common.close')}
            onClick={onClose}
          >
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </header>

        <div className="tm-agent-modal-body">
          <nav className="tm-agent-modal-nav" aria-label={t('workflowPage.taskSettingsNavAria')}>
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                className={`tm-agent-modal-nav-item ${
                  activeTab === tab.id ? 'tm-agent-modal-nav-item--active' : ''
                }`}
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </nav>

          <div className="tm-agent-modal-content">
            {activeTask ? (
              renderTabContent()
            ) : (
              <p className="tm-kb-settings-hint">{t('workflowPage.taskSettingsEmpty')}</p>
            )}
            {saving ? <div className="tm-agent-saving">{t('agent.saving')}</div> : null}
          </div>
        </div>

        <footer className="tm-agent-modal-footer">
          <button
            type="button"
            className="tm-agent-modal-footer-btn tm-agent-modal-footer-btn--secondary"
            disabled={saving}
            onClick={onClose}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="tm-agent-modal-footer-btn tm-agent-modal-footer-btn--primary"
            disabled={saving || !activeTask || !name.trim()}
            onClick={() => void handleSave()}
          >
            {t('common.save')}
          </button>
        </footer>
      </div>
    </div>
  )
}

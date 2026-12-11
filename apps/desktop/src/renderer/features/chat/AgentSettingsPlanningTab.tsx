import { useMemo } from 'react'
import type { Provider } from '@toolman/shared'
import {
  formatModelDisplayLabel,
  isUnconfiguredModelId,
  modelNameFromId,
} from './model-utils'
import { AgentSettingsHelpHint } from './agent-settings-modal-components'
import { useI18n } from '../../i18n/useI18n'

type ModelOption = { modelId: string; label: string }

type Props = {
  providers: Provider[]
  modelOptions: ModelOption[]
  plannerModelId: string
  groupProxyMode?: boolean
  sharedModelLabel?: string
  onChange: (plannerModelId: string) => void
}

export function AgentSettingsPlanningTab({
  providers,
  modelOptions,
  plannerModelId,
  groupProxyMode = false,
  sharedModelLabel,
  onChange,
}: Props) {
  const { t } = useI18n()

  const selectOptions = useMemo(() => {
    if (!plannerModelId || isUnconfiguredModelId(plannerModelId)) return modelOptions
    if (modelOptions.some((opt) => opt.modelId === plannerModelId)) return modelOptions
    const label =
      formatModelDisplayLabel(plannerModelId, providers) || modelNameFromId(plannerModelId)
    return [{ modelId: plannerModelId, label }, ...modelOptions]
  }, [modelOptions, plannerModelId, providers])

  const selectValue =
    !plannerModelId || isUnconfiguredModelId(plannerModelId) ? '' : plannerModelId

  return (
    <div className="tm-agent-settings-form">
      <div className="tm-agent-setting-row">
        <div className="tm-agent-setting-label-group">
          <label className="tm-agent-setting-label" htmlFor="agent-settings-planner-model">
            {t('agent.fields.plannerModel')}
          </label>
          <AgentSettingsHelpHint title={t('agent.fields.plannerModelHint')} />
        </div>
        {groupProxyMode ? (
          <input
            id="agent-settings-planner-model"
            className="tm-agent-setting-input"
            readOnly
            value={sharedModelLabel || t('agent.fields.groupModelLocked')}
            title={t('agent.fields.groupModelLocked')}
          />
        ) : (
          <select
            id="agent-settings-planner-model"
            className="tm-agent-model-select"
            value={selectValue}
            onChange={(event) => onChange(event.target.value)}
          >
            <option value="">{t('agent.fields.plannerModelSameAsMain')}</option>
            {selectOptions.map((opt) => (
              <option key={opt.modelId} value={opt.modelId}>
                {formatModelDisplayLabel(opt.modelId, providers) || opt.label}
              </option>
            ))}
          </select>
        )}
      </div>
    </div>
  )
}

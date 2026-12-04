import { ErrorBoundary } from '../../components/ErrorBoundary'
import { ModulePageStatusBar } from '../../components/ModulePageStatusBar'
import { ModulePageStatusProvider } from '../../components/module-page-status'
import {
  TranslationDocumentWorkspace,
  DOCUMENT_PAGE_ZOOM_DEFAULT,
} from './TranslationDocumentWorkspace'
import { TranslationPageHeader } from './TranslationPageHeader'
import { TranslationSettingsModal } from './TranslationSettingsModal'
import { useTranslationPage, type TranslationPageProps } from './useTranslationPage'

export type { TranslationPageProps }

export function TranslationPage(props: TranslationPageProps) {
  const { workspaceId, section, providers, activeDocument } = props
  const {
    t,
    settings,
    settingsOpen,
    setSettingsOpen,
    languages,
    setSourceText,
    setTargetText,
    documentBusy,
    setDocumentBusy,
    documentParsing,
    setDocumentParsing,
    setDocumentParseProgress,
    setDocumentTranslateProgress,
    setDocumentError,
    documentTotalPages,
    documentCurrentPage,
    documentWorkspaceRef,
    registerDocumentActions,
    handlePageSnapshotsChange,
    handlePageMetaChange,
    sectionLabel,
    modelId,
    canTranslate,
    canParse,
    canSave,
    canAddRemark,
    remarkOpenPage,
    setRemarkOpenPage,
    handleToggleRemark,
    handlePageRemarkChange,
    handleSwapLanguages,
    handleClear,
    handleSave,
    handleOpenDocument,
    handleOpenExternally,
    handleParse,
    handleTranslate,
    handleSaveSettings,
    assistants,
    handleAskAgent,
    statusFallback,
  } = useTranslationPage(props)

  return (
    <ErrorBoundary title={t('errors.translate')}>
      <main className="tm-main">
        <TranslationPageHeader
          section={section}
          sectionLabel={sectionLabel}
          translating={documentBusy}
          parsing={documentParsing}
          canTranslate={canTranslate}
          canParse={canParse}
          canSave={canSave}
          canAddRemark={canAddRemark}
          remarkActive={remarkOpenPage === documentCurrentPage}
          canOpenExternally={Boolean(activeDocument?.filePath)}
          documentTotalPages={documentTotalPages}
          documentCurrentPage={documentCurrentPage}
          onSave={handleSave}
          onAddRemark={handleToggleRemark}
          onSwapLanguages={handleSwapLanguages}
          onParse={() => void handleParse()}
          onTranslate={() => void handleTranslate()}
          onClear={handleClear}
          onOpenSettings={() => setSettingsOpen(true)}
          onAskAgent={handleAskAgent}
          onOpenExternally={() => void handleOpenExternally()}
          onJumpToPage={(pageNumber) => documentWorkspaceRef.current?.scrollToPage(pageNumber)}
        />

        <ModulePageStatusProvider>
          <div className="tm-module-content tm-module-content--translation">
            {!workspaceId ? (
              <div className="tm-module-empty">
                <h2 className="tm-module-empty-title">{sectionLabel}</h2>
                <p className="tm-module-empty-hint">{t('translationPage.selectWorkspace')}</p>
              </div>
            ) : (
              <TranslationDocumentWorkspace
                ref={documentWorkspaceRef}
                workspaceId={workspaceId}
                modelId={modelId}
                activeDocument={activeDocument}
                languages={languages}
                autoDetectSource={settings.autoDetectSource}
                pdfParserBackend={settings.pdfParserBackend}
                onOpenDocument={() => void handleOpenDocument()}
                onTargetTextChange={setTargetText}
                onSourceTextChange={setSourceText}
                onBusyChange={setDocumentBusy}
                onParsingChange={setDocumentParsing}
                onParseProgressChange={setDocumentParseProgress}
                onTranslateProgressChange={setDocumentTranslateProgress}
                onPageSnapshotsChange={handlePageSnapshotsChange}
                onErrorChange={setDocumentError}
                onPageMetaChange={handlePageMetaChange}
                pageZoom={DOCUMENT_PAGE_ZOOM_DEFAULT}
                remarkOpenPage={remarkOpenPage}
                onRemarkOpenPageChange={setRemarkOpenPage}
                onPageRemarkChange={handlePageRemarkChange}
                onRegisterActions={registerDocumentActions}
              />
            )}
          </div>

          <ModulePageStatusBar fallback={statusFallback} />
        </ModulePageStatusProvider>

        {settingsOpen ? (
          <TranslationSettingsModal
            settings={settings}
            providers={providers}
            assistants={assistants}
            onClose={() => setSettingsOpen(false)}
            onSave={handleSaveSettings}
          />
        ) : null}
      </main>
    </ErrorBoundary>
  )
}

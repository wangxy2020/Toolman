import { useEffect, useMemo, useRef, useState } from 'react'
import {
  findAssistantLibGuideCourseSession,
  formatClassroomChapterLabel,
  isSyllabusChapterLocked,
  looksLikeAssistantLibDefaultClassroom,
  looksLikeAssistantLibGuideCourse,
  parseAssistantLibSessionMeta,
  parseCourseSyllabus,
  syllabusMenuGroupTitles,
  resolveOngoingClassroomFocus,
  type Session,
} from '@toolman/shared'
import { IconChevronRight, IconPlus, IconTopic } from '../../components/icons'
import { useI18n } from '../../i18n/useI18n'
import { setAssistantLibPanelView } from './assistant-lib-panel-view'
import { openAssistantLibCreateCourse } from './assistant-lib-ui'
import {
  resolveLearningChapterId,
  useAssistantLibCourseCatalog,
} from './useAssistantLibCourseCatalog'
// Sidebar mounts immediately on view switch; page CSS is lazy. Keep styles with the
// sidebar so chapter/group typography does not jump when the page chunk arrives.
import './assistant-lib.css'

type Props = {
  workspaceId: string | null
  sessions: Session[]
  activeSessionId: string | null
  onSelectSession: (id: string) => void
}

function resolveCourseLabel(session: Session, defaultLabel: string, guideLabel: string): string {
  if (looksLikeAssistantLibDefaultClassroom(session)) return defaultLabel
  const meta = parseAssistantLibSessionMeta(session.metadata)
  const custom = meta?.courseName?.trim() || session.title?.trim()
  if (looksLikeAssistantLibGuideCourse(session)) return custom || guideLabel
  return custom || defaultLabel
}

export function AssistantLibSidebar({
  workspaceId,
  sessions,
  activeSessionId,
  onSelectSession,
}: Props) {
  const { t } = useI18n()

  const orderedSessions = useMemo(() => {
    const visible = sessions.filter(
      (session) => !looksLikeAssistantLibDefaultClassroom(session),
    )
    const assistantId = visible.find((session) => session.assistantId)?.assistantId ?? null
    const guideKeeper = assistantId
      ? findAssistantLibGuideCourseSession(visible, assistantId)
      : (visible.find((session) => looksLikeAssistantLibGuideCourse(session)) ?? null)
    const others = visible.filter(
      (session) =>
        session.id !== guideKeeper?.id && !looksLikeAssistantLibGuideCourse(session),
    )
    return [...(guideKeeper ? [guideKeeper] : []), ...others]
  }, [sessions])

  const { chaptersForSession, isLoadingSession, errorForSession } = useAssistantLibCourseCatalog(
    workspaceId,
    orderedSessions,
  )

  /** Manual chapter picks; cleared when selecting the course row so highlight follows learning state. */
  const [chapterOverrideBySession, setChapterOverrideBySession] = useState<Record<string, string>>(
    {},
  )
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const seededFocusRef = useRef(false)

  useEffect(() => {
    setAssistantLibPanelView('agent')
  }, [])

  useEffect(() => {
    if (seededFocusRef.current || orderedSessions.length === 0) return
    const focus = resolveOngoingClassroomFocus(
      orderedSessions.map((session) => {
        const meta = parseAssistantLibSessionMeta(session.metadata)
        return {
          id: session.id,
          studyRecords: meta?.studyRecords,
          syllabus: parseCourseSyllabus(meta?.syllabus),
        }
      }),
      activeSessionId,
    )
    if (!focus) return
    seededFocusRef.current = true
    setExpanded(new Set([focus.courseId]))
    if (focus.chapterId) {
      setChapterOverrideBySession({ [focus.courseId]: focus.chapterId })
    }
    if (focus.courseId !== activeSessionId) {
      onSelectSession(focus.courseId)
    }
  }, [activeSessionId, onSelectSession, orderedSessions])

  const toggleExpanded = (sessionId: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(sessionId)) next.delete(sessionId)
      else next.add(sessionId)
      return next
    })
  }

  return (
    <aside className="tm-sidebar tm-alib-sidebar">
      <div className="tm-sidebar-content">
        <button
          type="button"
          className="tm-sidebar-add"
          onClick={() => openAssistantLibCreateCourse()}
        >
          <IconPlus />
          {t('assistantLibPage.addCourse')}
        </button>

        <div className="tm-sidebar-list">
          {orderedSessions.length === 0 ? (
            <div className="tm-session-empty">{t('assistantLibPage.emptySessions')}</div>
          ) : (
            orderedSessions.map((session) => {
              const isActive = session.id === activeSessionId
              const isOpen = expanded.has(session.id)
              const label = resolveCourseLabel(
                session,
                t('assistantLibPage.defaultCourse'),
                t('assistantLibPage.guideCourse'),
              )
              const syllabus = parseCourseSyllabus(
                parseAssistantLibSessionMeta(session.metadata)?.syllabus,
              )
              const catalogChapters = chaptersForSession(session)
              const menuGroups =
                syllabus && syllabus.chapters.length > 0
                  ? syllabusMenuGroupTitles(syllabus.chapters)
                  : []
              const chapters =
                syllabus && syllabus.chapters.length > 0
                  ? syllabus.chapters.map((chapter, index) => ({
                      id: chapter.id,
                      title: chapter.title,
                      label: chapter.title,
                      groupTitle: menuGroups[index],
                      status: chapter.status,
                    }))
                  : catalogChapters.map((chapter) => ({
                      ...chapter,
                      status: undefined as string | undefined,
                    }))
              const loading = isLoadingSession(session)
              const loadError = errorForSession(session)
              const selectedChapterId =
                chapterOverrideBySession[session.id] ??
                resolveLearningChapterId(session, chapters)

              return (
                <div key={session.id} className="tm-assistant-group">
                  <div
                    className={[
                      'tm-assistant-row',
                      isOpen ? 'tm-assistant-row--open' : '',
                      isActive ? 'tm-assistant-row--active' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    <button
                      type="button"
                      className="tm-assistant-expand"
                      title={
                        isOpen
                          ? t('sidebar.agent.collapseHistory')
                          : t('sidebar.agent.expandHistory')
                      }
                      aria-expanded={isOpen}
                      onClick={() => toggleExpanded(session.id)}
                    >
                      <IconChevronRight open={isOpen} />
                    </button>
                    <button
                      type="button"
                      className={[
                        'tm-assistant-name',
                        isActive ? 'tm-assistant-name--active' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      title={label}
                      onClick={() => {
                        setAssistantLibPanelView('agent')
                        setChapterOverrideBySession((prev) => {
                          if (!(session.id in prev)) return prev
                          const next = { ...prev }
                          delete next[session.id]
                          return next
                        })
                        onSelectSession(session.id)
                        setExpanded((prev) => new Set(prev).add(session.id))
                      }}
                    >
                      {label}
                    </button>
                    <div
                      className="tm-assistant-actions tm-assistant-actions--placeholder"
                      aria-hidden
                    />
                  </div>

                  {isOpen ? (
                    loading && chapters.length === 0 ? (
                      <div className="tm-session-empty">{t('common.loading')}</div>
                    ) : loadError && chapters.length === 0 ? (
                      <div className="tm-session-empty">{loadError}</div>
                    ) : chapters.length === 0 ? (
                      <div className="tm-session-empty">
                        {t('assistantLibPage.emptyCatalogNoKb')}
                      </div>
                    ) : (
                      chapters.map((chapter, chapterIndex) => {
                        const chapterActive =
                          isActive && selectedChapterId === chapter.id
                        const locked = Boolean(
                          syllabus && isSyllabusChapterLocked(syllabus, chapter.id),
                        )
                        const level = 'level' in chapter ? (chapter.level ?? 1) : 1
                        const groupTitle =
                          'groupTitle' in chapter ? chapter.groupTitle : undefined
                        const previous = chapterIndex > 0 ? chapters[chapterIndex - 1] : undefined
                        const previousGroup =
                          previous && 'groupTitle' in previous ? previous.groupTitle : undefined
                        const showGroup = Boolean(groupTitle) && groupTitle !== previousGroup
                        return (
                          <div key={chapter.id}>
                          {showGroup ? (
                            <div className="tm-alib-sidebar-group">{groupTitle}</div>
                          ) : null}
                          <button
                            type="button"
                            disabled={locked}
                            className={[
                              'tm-session-item',
                              'tm-session-item--with-icon',
                              level > 1 ? 'tm-session-item--nested' : '',
                              groupTitle ? 'tm-alib-sidebar-grouped' : '',
                              chapterActive ? 'tm-session-item--active' : '',
                              locked ? 'tm-session-item--locked' : '',
                              chapter.status === 'passed' ? 'tm-session-item--passed' : '',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                            style={level > 1 ? { paddingLeft: `${18 + (level - 1) * 12}px` } : undefined}
                            title={
                              locked
                                ? t('assistantLibPage.records.chapterLocked')
                                : formatClassroomChapterLabel(chapter.label)
                            }
                            onClick={() => {
                              if (locked) return
                              setAssistantLibPanelView('agent')
                              setChapterOverrideBySession((prev) => ({
                                ...prev,
                                [session.id]: chapter.id,
                              }))
                              onSelectSession(session.id)
                            }}
                          >
                            <span className="tm-session-item-icon" aria-hidden="true">
                              <IconTopic size={14} />
                            </span>
                            <span className="tm-session-item-label">
                              {formatClassroomChapterLabel(chapter.label)}
                            </span>
                          </button>
                          </div>
                        )
                      })
                    )
                  ) : null}
                </div>
              )
            })
          )}
        </div>
      </div>
    </aside>
  )
}

import { useEffect, useState } from 'react'
import { IpcChannel } from '@toolman/shared'

interface Props {
  blobHash: string
  mimeType: string
  alt?: string
  path?: string
}

async function openImagePath(path: string) {
  const result = await window.api.invoke(IpcChannel.AppShellOpenPath, { path })
  if (!result.ok) return
  const data = result.data as { opened: boolean; error?: string }
  if (!data.opened && data.error) {
    throw new Error(data.error)
  }
}

export function MessageImageBlock({ blobHash, mimeType, alt, path }: Props) {
  const [src, setSrc] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [openError, setOpenError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    let cancelled = false
    void window.api.invoke(IpcChannel.BlobGetDataUrl, { hash: blobHash }).then((result) => {
      if (cancelled) return
      if (!result.ok) {
        setError(result.error.message)
        return
      }
      const data = result.data as { dataUrl: string }
      setSrc(data.dataUrl)
    })
    return () => {
      cancelled = true
    }
  }, [blobHash])

  useEffect(() => {
    if (!expanded) return
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false)
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [expanded])

  const handleOpen = async () => {
    if (!path) return
    setOpenError(null)
    try {
      await openImagePath(path)
    } catch (err) {
      setOpenError(err instanceof Error ? err.message : '无法打开图片')
    }
  }

  if (error) {
    return <div className="tm-message-image-error">图片加载失败：{error}</div>
  }

  if (!src) {
    return <div className="tm-message-image-loading">加载图片…</div>
  }

  const image = (
    <img
      className="tm-message-image"
      src={src}
      alt={alt ?? '图片'}
      title={path ? `点击打开：${alt ?? path}` : alt ?? mimeType}
    />
  )

  return (
    <div className="tm-message-image-wrap">
      <button
        type="button"
        className="tm-message-image-open-btn"
        onClick={() => setExpanded(true)}
        title={`点击放大 ${alt ?? '图片'}`}
        aria-label={`放大查看 ${alt ?? '图片'}`}
      >
        {image}
      </button>
      {path ? (
        <button
          type="button"
          className="tm-message-image-path-open"
          onClick={() => void handleOpen()}
        >
          在默认图片应用中打开
        </button>
      ) : null}
      {openError ? <div className="tm-message-image-error">{openError}</div> : null}
      {expanded ? (
        <div
          className="tm-message-image-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={alt ?? '图片预览'}
          onClick={() => setExpanded(false)}
        >
          <button
            type="button"
            className="tm-message-image-lightbox-close"
            onClick={() => setExpanded(false)}
            aria-label="关闭图片预览"
          >
            ×
          </button>
          <img
            className="tm-message-image-lightbox-img"
            src={src}
            alt={alt ?? '图片'}
            onClick={(event) => event.stopPropagation()}
          />
        </div>
      ) : null}
    </div>
  )
}

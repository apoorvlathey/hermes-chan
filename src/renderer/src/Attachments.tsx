/** What a bot attached to its reply (`MEDIA:` tags): images inline (click for full size), audio and
 *  video players that load on demand, text files that open in a preview, and anything else as a file
 *  you can save to Downloads. Files live on the bot's machine and come through its gateway. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import { hermes } from './bridge'
import { useStore } from './store'
import { Markdown } from './Chat'
import { extOf, mediaKind, nameOf, type MediaKind } from './mediaTags'

/** Files fetched once per bot and path, shared by every message that shows them. */
const files = new Map<string, Promise<string>>()
export function gatewayFile(botId: string, path: string): Promise<string> {
  const key = `${botId}:${path}`
  let p = files.get(key)
  if (!p) {
    p = hermes.readDataUrl(botId, path)
    files.set(key, p)
    p.catch(() => files.delete(key))
  }
  return p
}

function useFile(botId: string, path: string, enabled = true) {
  // A cached transcript can mount before its gateway is connected.
  const ready = useStore(s => s.statuses[botId]?.state === 'ready')
  const [state, setState] = useState<{ src?: string; error?: string }>({})
  useEffect(() => {
    if (!enabled || !ready) return
    let live = true
    gatewayFile(botId, path)
      .then(src => live && setState({ src }))
      .catch(err => live && setState({ error: (err as Error).message || 'Couldn’t load it' }))
    return () => {
      live = false
    }
  }, [botId, path, enabled, ready])
  return state
}

export function MediaAttachments({ botId, paths }: { botId: string; paths: string[] }) {
  const images = paths.filter(p => mediaKind(p) === 'image')
  const others = paths.filter(p => mediaKind(p) !== 'image')
  return (
    <div className="media">
      {images.length > 0 && (
        <div className={`media-images ${images.length > 1 ? 'grid' : ''}`}>
          {images.map(p => (
            <MediaImage key={p} botId={botId} path={p} />
          ))}
        </div>
      )}
      {others.map(p => (
        <MediaFile key={p} botId={botId} path={p} kind={mediaKind(p)} />
      ))}
    </div>
  )
}

type GatewayFile = { botId: string; path: string }

export function GatewayImage({ botId, path }: GatewayFile) {
  const { src, error } = useFile(botId, path)
  const name = path.split('/').pop() ?? 'image'
  if (error) {
    return (
      <span className="ref-chip" title={path}>
        <span aria-hidden>🖼️</span>
        {name.replace(/^dashboard_\d{8}_\d{6}_[0-9a-f]+_/, '')}
      </span>
    )
  }
  return src ? <ChatImage src={src} alt={name} file={{ botId, path }} /> : <span className="img-loading shimmer-box" title={name} />
}

function MediaImage({ botId, path }: GatewayFile) {
  const { src, error } = useFile(botId, path)
  if (error) return <MediaFile botId={botId} path={path} kind="image" note={error} />
  if (!src) return <span className="media-img-loading shimmer-box" />
  return <ChatImage src={src} alt={nameOf(path)} file={{ botId, path }} className="media-img" />
}

export function ChatImage({ src, alt, title, file, className = 'chat-image' }: {
  src?: string
  alt?: string
  title?: string
  file?: GatewayFile
  className?: string
}) {
  const [open, setOpen] = useState(false)
  if (!src) return alt || null
  const name = alt || title || 'Image'
  return (
    <>
      <button type="button" className={className} title={title || `${name} · click to enlarge`}
        aria-haspopup="dialog" onClick={e => {
          // A Markdown image may also be wrapped in a link.
          e.preventDefault()
          e.stopPropagation()
          setOpen(true)
        }}>
        <img src={src} alt={name} />
      </button>
      {open && createPortal(<Viewer src={src} name={name} file={file} onClose={() => setOpen(false)} />, document.body)}
    </>
  )
}

const ICON: Record<MediaKind, string> = {
  image: 'M2.5 3.5h11v9h-11zM2.5 10.5l3-3 3 3 2-2 3 3M10.5 6.5h.01',
  audio: 'M6 11.5V4l7-1.5v7.5M6 11.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zM13 10a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z',
  video: 'M2.5 4h8v8h-8zM10.5 7l3-2v6l-3-2',
  text: 'M4 2h5.5L12.5 5v9h-8.5zM9 2v3.5h3.5M6 8h4.5M6 10.5h4.5',
  file: 'M4 2h5.5L12.5 5v9h-8.5zM9 2v3.5h3.5'
}

function Glyph({ d }: { d: string }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={d} />
    </svg>
  )
}

/** A non-image attachment: a row with its name and type; audio/video play inline once loaded, text opens
 *  a preview, and everything can be saved to Downloads. */
function MediaFile({ botId, path, kind, note }: { botId: string; path: string; kind: MediaKind; note?: string }) {
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState<'idle' | 'busy' | 'done' | 'failed'>('idle')
  const [saveError, setSaveError] = useState('')
  const playable = kind === 'audio' || kind === 'video'
  const { src, error } = useFile(botId, path, open && (playable || kind === 'text'))

  const save = async () => {
    setSaving('busy')
    try {
      await hermes.saveFile(botId, path)
      setSaving('done')
    } catch (err) {
      setSaving('failed')
      setSaveError((err as Error).message)
    }
  }

  const ext = extOf(path)
  const action = kind === 'text' ? (open ? 'Hide' : 'Preview') : playable ? (open ? 'Hide' : kind === 'audio' ? 'Play' : 'Play video') : null
  return (
    <div className="media-file-wrap">
      <div className="media-file" title={path}>
        <span className="media-file-icon">
          <Glyph d={ICON[kind]} />
        </span>
        <span className="media-file-text">
          <span className="media-file-name">{nameOf(path)}</span>
          <span className={`media-file-meta ${note || saving === 'failed' ? 'bad' : ''}`}>
            {note ?? (saving === 'failed' ? saveError || 'Couldn’t save it' : saving === 'done' ? 'Saved to Downloads' : ext ? ext.toUpperCase() : 'File')}
          </span>
        </span>
        {action && !note && (
          <button className="media-btn" onClick={() => setOpen(o => !o)}>
            {action}
          </button>
        )}
        <button className="media-btn" onClick={() => void save()} disabled={saving === 'busy'} title="Save to Downloads">
          {saving === 'busy' ? 'Saving…' : saving === 'done' ? 'Saved' : 'Save'}
        </button>
      </div>
      {open && (
        <div className="media-open">
          {error ? (
            <p className="media-error">{error}</p>
          ) : !src ? (
            <div className="media-img-loading shimmer-box" />
          ) : kind === 'audio' ? (
            <audio src={src} controls autoPlay />
          ) : kind === 'video' ? (
            <video src={src} controls autoPlay />
          ) : (
            <TextPreview botId={botId} dataUrl={src} markdown={ext === 'md' || ext === 'markdown'} />
          )}
        </div>
      )}
    </div>
  )
}

function decode(dataUrl: string): string {
  const comma = dataUrl.indexOf(',')
  const body = dataUrl.slice(comma + 1)
  if (!dataUrl.slice(0, comma).includes(';base64')) return decodeURIComponent(body)
  const bin = atob(body)
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)))
}

function TextPreview({ botId, dataUrl, markdown }: { botId: string; dataUrl: string; markdown: boolean }) {
  const text = decode(dataUrl)
  return <div className="media-text">{markdown ? <Markdown text={text} botId={botId} /> : <pre>{text}</pre>}</div>
}

/** Native modal focus handling returns keyboard users to the original thumbnail. */
function Viewer({ src, name, file, onClose }: {
  src: string
  name: string
  file?: GatewayFile
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [saved, setSaved] = useState(false)
  useLayoutEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog ref={dialog} className="media-viewer" aria-label={name} onClose={onClose}
      onClick={e => {
        e.stopPropagation()
        if (e.target === e.currentTarget) dialog.current?.close()
      }}>
      <div className="media-viewer-bar">
        <span className="media-viewer-name" title={file?.path ?? name}>{name}</span>
        {file && (
          <button className="media-btn" onClick={() => void hermes.saveFile(file.botId, file.path).then(() => setSaved(true))}>
            {saved ? 'Saved' : 'Save'}
          </button>
        )}
        <button className="media-btn" onClick={() => dialog.current?.close()} title="Close (Esc)">
          Close
        </button>
      </div>
      <img src={src} alt={name} />
    </dialog>
  )
}

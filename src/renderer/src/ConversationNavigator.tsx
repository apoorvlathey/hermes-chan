import { useLayoutEffect, useRef, useState, type RefObject } from 'react'

function scrollToPosition(el: HTMLElement, top: number) {
  const distant = Math.abs(top - el.scrollTop) > el.clientHeight * 3
  const instant = distant || matchMedia('(prefers-reduced-motion: reduce)').matches
  el.scrollTo({ top, behavior: instant ? 'instant' : 'smooth' })
}

/** The compact rail samples very long chats. The expanded list and pointer
 * position always address every prompt, including ones between visible ticks. */
export function ConversationNavigator({ scroller, prompts }: {
  scroller: RefObject<HTMLDivElement | null>
  prompts: { id: string; label: string }[]
}) {
  const [active, setActive] = useState(0)
  const [overflow, setOverflow] = useState(false)
  const [away, setAway] = useState(false)
  const [preview, setPreview] = useState<number | null>(null)
  const rail = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const targets = useRef<HTMLCollectionOf<HTMLElement> | null>(null)
  const count = prompts.length

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const thread = el.querySelector<HTMLElement>('.thread')!
    // A live collection follows hydrated messages without rescanning on each streamed token.
    const nodes = thread.getElementsByClassName('msg user') as HTMLCollectionOf<HTMLElement>
    targets.current = nodes
    const update = () => {
      const height = el.scrollHeight - el.clientHeight
      const bottom = height - el.scrollTop
      setOverflow(height > 1)
      setAway(bottom >= 80)
      // Find the last prompt above the reading line without measuring the
      // entire transcript on every scroll. Offsets also track expanding tools.
      const line = el.scrollTop + Math.min(72, el.clientHeight * 0.2)
      let lo = 0, hi = nodes.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (nodes[mid].offsetTop <= line) lo = mid + 1
        else hi = mid
      }
      setActive(bottom < 2 ? Math.max(0, nodes.length - 1) : Math.max(0, lo - 1))
    }
    update()
    el.addEventListener('scroll', update)
    const observer = new ResizeObserver(update)
    observer.observe(el)
    observer.observe(thread)
    return () => {
      observer.disconnect()
      el.removeEventListener('scroll', update)
    }
  }, [scroller, count])

  useLayoutEffect(() => {
    if (preview === null || !list.current) return
    const row = list.current.children[preview] as HTMLElement | undefined
    if (row) {
      const rowsAbove = Math.floor((list.current.clientHeight / row.offsetHeight - 1) / 2)
      list.current.scrollTop = row.offsetTop - rowsAbove * row.offsetHeight - 5
    }
  }, [preview])

  function jump(index: number) {
    const node = targets.current?.[index]
    if (!node) return
    setPreview(null)
    scrollToPosition(scroller.current!, node.offsetTop - 20)
    node.classList.remove('flash')
    void node.offsetWidth
    node.classList.add('flash')
  }

  function indexAt(y: number) {
    const box = rail.current!.getBoundingClientRect()
    return Math.max(0, Math.min(count - 1, Math.floor((y - box.top) / box.height * count)))
  }

  const ticks = Math.min(count, 40)
  const tick = (i: number) => Math.floor((i + 0.5) * ticks / count)
  const open = preview !== null
  return (
    <>
      {overflow && count > 1 && (
        <nav className="conversation-nav" aria-label="Conversation navigator"
          onMouseLeave={() => setPreview(null)}
          onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setPreview(null) }}
          onKeyDown={e => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              rail.current?.focus()
              setPreview(null)
            }
          }}>
          <button ref={rail} className="conversation-rail" aria-label="Browse messages" aria-expanded={open}
            style={{ height: ticks * 13 }}
            onMouseMove={e => setPreview(indexAt(e.clientY))}
            onClick={e => {
              if (e.detail) jump(indexAt(e.clientY))
              else {
                setPreview(active)
                requestAnimationFrame(() => (list.current?.children[active] as HTMLElement)?.focus())
              }
            }}>
            {Array.from({ length: ticks }, (_, i) => (
              <span key={i} className={i === tick(active) ? 'current' : open && i === tick(preview) ? 'pointed' : ''} />
            ))}
          </button>
          {open && (
            <div className="conversation-list" ref={list}>
              {prompts.map(({ id, label }, i) => (
                <button key={id} aria-current={i === active ? 'location' : undefined}
                  className={i === preview ? 'pointed' : ''} onClick={() => jump(i)}>
                  <span>{i + 1}</span><span>{label}</span>
                </button>
              ))}
            </div>
          )}
        </nav>
      )}
      {away && (
        <button className="jump-latest" aria-label="Scroll to latest" title="Scroll to latest"
          onClick={() => {
            const el = scroller.current!
            scrollToPosition(el, el.scrollHeight - el.clientHeight)
          }}>
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M12 4v16m-7-7 7 7 7-7" />
          </svg>
        </button>
      )}
    </>
  )
}

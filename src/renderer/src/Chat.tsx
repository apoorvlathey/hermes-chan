import { ConnectionCard, useConnection } from './ConnectionCard'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import rehypeHighlight from 'rehype-highlight'
import remarkGfm from 'remark-gfm'

import { Avatar } from './Avatar'
import {
  answerPrompt,
  cancelReply,
  confirmMcpReload,
  dismissMcpReload,
  findSession,
  focusedKey,
  displayedItems,
  loadOlder,
  onPrefill,
  openSessionRef,
  reconnectBot,
  openSetup,
  send,
  setNewChatBot,
  startReply,
  stop,
  useStore,
  type Bot,
  type Draft,
  type Item,
  type Prompt,
  type ToolInfo,
  openKanban,
  openBotSettings,
  profileNamer
} from './store'
import { BotDayDivider, BotTime, localDay } from './botChat'
import { ConversationNavigator } from './ConversationNavigator'
import { CodeBlock, StreamingSource } from './CodeBlock'
import { useScrollEdges } from './useScrollEdges'
import { hermes } from './bridge'
import { ChatImage, GatewayImage, MediaAttachments } from './Attachments'
import { splitMedia } from './mediaTags'
import { BoardIcon, StatusIcon } from './Kanban'
import { Highlighted } from './highlight'
import { ModelPicker } from './ModelPicker'
import { useSlashMenu } from './SlashMenu'
import { clock } from './time'
import { describeTool, splitPath, summarize, type ToolKind, type ToolView } from './toolView'
import { splitRefs, type KanbanUpdate, type ReplyQuote } from './transcript'
import { BackToBotChat, WorkstreamsToggle } from './Workstreams'

const GREETINGS = [
  'What are we getting into?',
  'Ready when you are.',
  'Got something for me?',
  'Fresh page. What’s up?',
  'Let’s make something happen.'
]

/** `conduit://session/<id>?profile=x` (session deep links some clients emit), `hermes://session/<id>`, and our own
 *  `hermes-session://<id>` (rewritten `@session:<id>` mentions). */
const SESSION_LINK = /^(?:conduit|hermes):\/\/session\/([^?#/]+)(?:\?([^#]*))?|^hermes-session:\/\/([^?#/]+)/

function parseSessionLink(href?: string): { id: string; profile?: string } | null {
  const m = href ? SESSION_LINK.exec(href) : null
  if (!m) return null
  const id = decodeURIComponent(m[1] ?? m[3]!)
  const profile = m[2] ? new URLSearchParams(m[2]).get('profile') ?? undefined : undefined
  return { id, profile }
}

/** Turn bare `@session:<id>` mentions into links, outside code. A mention that only repeats a session
 *  link already in the message is dropped (agents often write "[Open W10](conduit://…) @session:…"). */
function linkMentions(text: string): string {
  if (!text.includes('@session:')) return text
  const linked = new Set([...text.matchAll(/(?:conduit|hermes):\/\/session\/([^?#/)\s]+)/g)].map(m => decodeURIComponent(m[1]!)))
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(/[ \t]*@session:([A-Za-z0-9_-]+)/g, (whole, id: string) =>
            linked.has(id) ? '' : `${whole.slice(0, whole.indexOf('@'))}[@session:${id}](hermes-session://${id})`
          )
    )
    .join('')
}

const urlTransform = (url: string) => (SESSION_LINK.test(url) ? url : defaultUrlTransform(url))

function SessionChip({ id, profile, botId, children }: { id: string; profile?: string; botId: string; children: React.ReactNode }) {
  const known = useStore(s => (s.sessions ? findSession(id) : undefined))
  const label = typeof children === 'string' && children.startsWith('@session:') ? known?.title || 'Open session' : children
  return (
    <button className="session-link" onClick={() => openSessionRef(id, profile, botId)} title={known?.title || id}>
      <span aria-hidden>💬</span>
      {label}
    </button>
  )
}

// Highlight only fences that name their language (no guessing on plain blocks); unknown names stay plain.
const REHYPE: NonNullable<Parameters<typeof ReactMarkdown>[0]['rehypePlugins']> = [[rehypeHighlight, { detect: false }]]

export const Markdown = memo(function Markdown({ text, botId, streaming }: { text: string; botId: string; streaming?: boolean }) {
  const source = useMemo(() => linkMentions(text), [text])
  return (
    <div className="md">
      <StreamingSource.Provider value={streaming ? source : null}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={REHYPE}
          urlTransform={urlTransform}
          components={{
            pre: CodeBlock,
            img: ChatImage,
            a: ({ href, children }) => {
              const ref = parseSessionLink(href)
              if (ref) {
                return (
                  <SessionChip id={ref.id} profile={ref.profile} botId={botId}>
                    {children}
                  </SessionChip>
                )
              }
              return (
                <a
                  href={href}
                  onClick={e => {
                    e.preventDefault()
                    if (href) window.hermes.openExternal(href)
                  }}
                >
                  {children}
                </a>
              )
            }
          }}
        >
          {source}
        </ReactMarkdown>
      </StreamingSource.Provider>
    </div>
  )
})

function ToolGroup({ tools, live }: { tools: ToolInfo[]; live: boolean }) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const views = useMemo(() => tools.map(describeTool), [tools])
  const runningAt = live ? tools.map(t => !t.done).lastIndexOf(true) : -1
  const current = runningAt >= 0 ? views[runningAt]! : null
  const summary = summarize(views)

  // Opening the list scrolls it up into view, so the calls can be read without scrolling by hand.
  useLayoutEffect(() => {
    const el = box.current
    const scroller = el?.closest('.scroller')
    if (!open || !el || !scroller) return
    const view = scroller.getBoundingClientRect()
    const r = el.getBoundingClientRect()
    if (r.bottom <= view.bottom - 8) return
    const top = scroller.scrollTop + (r.top - view.top) - 12
    scroller.scrollTo({ top, behavior: 'smooth' })
  }, [open])

  return (
    <div className={`tools ${open ? 'open' : ''}`} ref={box}>
      <button className="tools-pill" onClick={() => setOpen(o => !o)} aria-expanded={open}>
        <span className="tools-pill-icon">{current ? <Spinner /> : <ToolIcon kind="other" />}</span>
        {current ? (
          <span className="tools-label">
            <b>{current.verb}</b>
            {current.detail && <span className={`tools-label-detail ${current.mono ? 'mono' : ''}`}>{current.path ? splitPath(current.detail).name : current.detail}</span>}
          </span>
        ) : (
          <span className="tools-label">
            <b>
              Used {tools.length} tool{tools.length === 1 ? '' : 's'}
            </b>
            {summary && <span className="tools-label-detail">{summary}</span>}
          </span>
        )}
        <svg className="chev" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M3.5 2 6.5 5l-3 3" />
        </svg>
      </button>
      {open && (
        <ToolList>
          {views.map((v, i) => (
            <ToolRow key={i} v={v} tool={tools[i]!} running={live && !tools[i]!.done} />
          ))}
        </ToolList>
      )}
    </div>
  )
}

function ToolRow({ v, tool, running }: { v: ToolView; tool: ToolInfo; running: boolean }) {
  const [open, setOpen] = useState(false)
  const more = v.sections.length > 0
  const p = v.path ? splitPath(v.detail) : null
  return (
    <li className={`tool-row ${running ? 'running' : ''} ${open ? 'open' : ''} ${v.failed ? 'failed' : ''}`}>
      <button className="tool-line" onClick={() => more && setOpen(o => !o)} aria-expanded={more ? open : undefined} disabled={!more}>
        <span className="tool-icon">{running ? <Spinner /> : v.emoji ? <span className="tool-emoji">{v.emoji}</span> : <ToolIcon kind={v.kind} />}</span>
        <span className="tool-verb">{v.verb}</span>
        {p ? (
          <span className="tool-detail file" title={v.detail}>
            <span className="tool-file">{p.name}</span>
            {p.dir && <span className="tool-dir">{p.dir}</span>}
          </span>
        ) : (
          v.detail && (
            <span className={`tool-detail ${v.mono ? 'mono' : ''}`} title={v.detail}>
              {v.detail}
            </span>
          )
        )}
        {v.failed && <span className="tool-failed">Failed</span>}
        {tool.duration !== undefined && <span className="tool-dur">{fmtDuration(tool.duration)}</span>}
        {more && (
          <svg className="tool-chev" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M3.5 2 6.5 5l-3 3" />
          </svg>
        )}
      </button>
      {open && (
        <div className="tool-details">
          {v.sections.map((sec, i) => (
            <div key={i} className={`tool-sec ${sec.bad ? 'bad' : ''}`}>
              <div className="tool-sec-label">{sec.label}</div>
              {sec.kind === 'diff' ? (
                <pre className="tool-sec-body diff">
                  {sec.text.split('\n').map((l, j) => (
                    <span key={j} className={diffClass(l)}>
                      {l}
                      {'\n'}
                    </span>
                  ))}
                </pre>
              ) : (
                <pre className={`tool-sec-body ${sec.kind}`}>{sec.kind === 'code' ? <Highlighted text={sec.text} lang={sec.lang} /> : sec.text}</pre>
              )}
            </div>
          ))}
        </div>
      )}
    </li>
  )
}

const diffClass = (l: string) =>
  l.startsWith('+++') || l.startsWith('---') || l.startsWith('***') ? 'd-meta' : l.startsWith('@@') ? 'd-hunk' : l.startsWith('+') ? 'd-add' : l.startsWith('-') ? 'd-del' : ''

/** The list scrolls on its own past a height; a fade at either end says there's more that way. */
function ToolList({ children }: { children: React.ReactNode }) {
  const { ref, measure, className } = useScrollEdges<HTMLOListElement>()
  return (
    <div className={`tool-list-wrap ${className}`}>
      <ol className="tool-list" ref={ref} onScroll={measure}>
        {children}
      </ol>
    </div>
  )
}

const fmtDuration = (s: number) => (s < 10 ? `${s.toFixed(1)}s` : s < 60 ? `${Math.round(s)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`)

function Spinner() {
  return (
    <svg className="ws-spin" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
      <circle cx="8" cy="8" r="5.5" opacity="0.25" />
      <path d="M8 2.5a5.5 5.5 0 0 1 5.5 5.5" />
    </svg>
  )
}

const ICON_PATHS: Record<ToolKind, string> = {
  run: 'M2.5 3.5h11v9h-11zM5 7l1.8 1.5L5 10M8.5 10.2h2.5',
  edit: 'M10.6 2.9l2.5 2.5-7.3 7.3-3.1.6.6-3.1zM9.3 4.2l2.5 2.5',
  read: 'M4 2h5.5L12.5 5v9h-8.5zM9.5 2v3h3M6 8h4.5M6 10.5h4.5',
  search: 'M7 2.8a4.2 4.2 0 1 1 0 8.4 4.2 4.2 0 0 1 0-8.4zM10.1 10.1l3.2 3.2',
  web: 'M8 2a6 6 0 1 1 0 12A6 6 0 0 1 8 2zM2 8h12M8 2c1.7 1.8 2.5 3.8 2.5 6S9.7 12.2 8 14C6.3 12.2 5.5 10.2 5.5 8S6.3 3.8 8 2z',
  browser: 'M2 3h12v10H2zM2 6h12M4 4.5h.01M5.6 4.5h.01',
  memory: 'M4.5 2.5h7v11L8 11l-3.5 2.5z',
  agent: 'M5.5 3a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM2 13c0-2 1.6-3.5 3.5-3.5S9 11 9 13M11 4.5a1.7 1.7 0 1 1 0 3.4M12 9.6c1.2.4 2 1.6 2 3.4',
  image: 'M2.5 3h11v10h-11zM2.5 10.5l3-3 3 3 2-2 3 3M10 5.5h.01',
  todo: 'M2.5 4l1.2 1.2L6 3M2.5 9l1.2 1.2L6 8M8 4.2h5.5M8 9.2h5.5M8 13h5.5',
  skill: 'M8 2l1.5 3.6 3.9.3-3 2.5.9 3.8L8 10.2l-3.3 2 .9-3.8-3-2.5 3.9-.3z',
  other: 'M9.8 2.3a3.2 3.2 0 0 0-3.9 4.1L2.4 9.9a1.3 1.3 0 0 0 1.8 1.8l3.5-3.5a3.2 3.2 0 0 0 4.1-3.9l-1.9 1.9-1.6-.4-.4-1.6z'
}

function ToolIcon({ kind }: { kind: ToolKind }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={ICON_PATHS[kind]} />
    </svg>
  )
}

type Block = { kind: 'item'; item: Item } | { kind: 'tools'; id: string; tools: ToolInfo[]; ts?: number }

function toBlocks(items: Item[]): Block[] {
  const out: Block[] = []
  for (const item of items) {
    if (item.kind === 'tool') {
      const last = out[out.length - 1]
      if (last?.kind === 'tools') last.tools.push(item.tool)
      else out.push({ kind: 'tools', id: item.id, tools: [item.tool], ts: item.ts })
    } else out.push({ kind: 'item', item })
  }
  return out
}

/** Placeholder conversation while a chat loads: messenger bubbles for a Bot Chat, the document
 *  layout (your bubble, then the bot's paragraphs) for a regular chat. Widths are fixed so it
 *  doesn't jump around between renders. */
const BUBBLE_SKELETON: { side: 'bot' | 'user'; width: number; lines: number[] }[] = [
  { side: 'bot', width: 420, lines: [100, 86, 58] },
  { side: 'user', width: 240, lines: [100] },
  { side: 'bot', width: 360, lines: [100, 64] },
  { side: 'user', width: 300, lines: [100, 46] },
  { side: 'bot', width: 460, lines: [100, 94, 88, 40] }
]
const DOC_SKELETON: { side: 'bot' | 'user'; lines: number[]; tool?: boolean }[] = [
  { side: 'user', lines: [100, 54] },
  { side: 'bot', tool: true, lines: [100, 97, 92, 60] },
  { side: 'bot', lines: [100, 88, 34] },
  { side: 'user', lines: [100] },
  { side: 'bot', lines: [100, 95, 72] }
]

function ChatSkeleton({ bubbles }: { bubbles: boolean }) {
  const rows = bubbles ? BUBBLE_SKELETON : DOC_SKELETON
  return (
    <div className={`chat-skeleton ${bubbles ? 'bubbles' : 'doc'}`} role="status" aria-label="Loading conversation">
      {rows.map((r, i) => (
        <div
          key={i}
          className={`sk-msg ${r.side}`}
          style={{
            animationDelay: `${i * 70}ms`,
            ...('width' in r && bubbles ? { width: `min(${r.width}px, 80%)` } : {})
          }}
        >
          {'tool' in r && r.tool && <div className="sk-tool shimmer-box" />}
          {r.lines.map((w, j) => (
            <div key={j} className="sk-line shimmer-box" style={{ width: `${w}%` }} />
          ))}
          {bubbles && <div className="sk-time shimmer-box" />}
        </div>
      ))}
    </div>
  )
}

/** What the coordinating bot handed this workstream: the opening task, or a later follow-up. Long
 *  briefs start folded. The user's own words it was answering are quoted on top. */
function HandoffCard({ item, bot }: { item: Extract<Item, { kind: 'handoff' }>; bot: Bot }) {
  const long = item.text.length > (item.type === 'brief' ? 420 : 900)
  const [open, setOpen] = useState(!long)
  return (
    <section className="handoff">
      <header className="handoff-head">
        <Avatar bot={bot} size={18} />
        <span className="handoff-from">{item.from}</span>
        <span className="handoff-kind">{item.type === 'brief' ? 'Task' : 'Follow-up'}</span>
        {item.ts ? <span className="handoff-time">{clock(item.ts)}</span> : null}
      </header>
      {item.quote && (
        <div className="handoff-quote">
          <div className="handoff-label">Your message</div>
          <div className="handoff-quote-text">{item.quote}</div>
        </div>
      )}
      {item.text && (
        <div className="handoff-main">
          {item.quote && <div className="handoff-label">{item.type === 'brief' ? `What ${item.from} asked` : `${item.from} added`}</div>}
          <div className={`handoff-body ${open ? '' : 'folded'}`}>
            <Markdown text={item.text} botId={bot.id} />
          </div>
          {long && (
            <button className="handoff-more" onClick={() => setOpen(o => !o)}>
              {open ? 'Show less' : 'Show more'}
            </button>
          )}
        </div>
      )}
    </section>
  )
}

/** A scheduled job's output, handed to the bot to review. The bot's own summary follows it, so the raw
 *  output starts folded. */
function CronOutputCard({ item, bot }: { item: Extract<Item, { kind: 'cron' }>; bot: Bot }) {
  const long = item.text.length > 280 || item.text.split('\n').length > 4
  const [open, setOpen] = useState(!long)
  return (
    <section className={`handoff cron-output ${item.failed ? 'failed' : ''}`}>
      <header className="handoff-head">
        <svg className="cron-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden>
          <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <path d="M8 4.6V8l2.3 1.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span className="handoff-from">{item.job}</span>
        <span className="handoff-kind">{item.failed ? 'Scheduled job failed' : 'Scheduled job output'}</span>
        {item.ts ? <span className="handoff-time">{clock(item.ts)}</span> : null}
      </header>
      {item.text && (
        <div className="handoff-main">
          <div className={`handoff-body ${open ? '' : 'folded'}`}>
            <Markdown text={item.text} botId={bot.id} />
          </div>
          {long && (
            <button className="handoff-more" onClick={() => setOpen(o => !o)}>
              {open ? 'Show less' : 'Show full output'}
            </button>
          )}
        </div>
      )}
    </section>
  )
}

/** A subagent or background process finished: what it was asked, and what came back. */
function BackgroundCard({ item, bot }: { item: Extract<Item, { kind: 'background' }>; bot: Bot }) {
  const long = item.body.length > 420 || item.body.split('\n').length > 8
  const [open, setOpen] = useState(!long)
  return (
    <section className={`handoff background-done ${item.failed ? 'failed' : ''}`}>
      <header className="handoff-head">
        {item.variant === 'subagent' ? (
          <svg className="cron-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden>
            <circle cx="4.5" cy="3.5" r="1.7" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <circle cx="4.5" cy="12.5" r="1.7" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <circle cx="11.5" cy="6" r="1.7" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <path d="M4.5 5.2v5.6M11.5 7.7c0 2.3-2 3.2-5.3 3.9" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
        ) : (
          <svg className="cron-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden>
            <path d="M3 4.5 6.5 8 3 11.5M8.5 11.5H13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
        <span className="handoff-from">{item.label}</span>
        {item.ts ? <span className="handoff-time">{clock(item.ts)}</span> : null}
      </header>
      {item.subject && (
        <div className="handoff-quote">
          <div className="handoff-label">Task</div>
          <div className="background-subject" title={item.subject}>
            {item.subject}
          </div>
        </div>
      )}
      {item.body && (
        <div className="handoff-main">
          {item.subject && <div className="handoff-label">Result</div>}
          {item.plain ? (
            <pre className={`command-text handoff-body ${open ? '' : 'folded'}`}>{item.body}</pre>
          ) : (
            <div className={`handoff-body ${open ? '' : 'folded'}`}>
              <Markdown text={item.body} botId={bot.id} />
            </div>
          )}
          {long && (
            <button className="handoff-more" onClick={() => setOpen(o => !o)}>
              {open ? 'Show less' : 'Show full result'}
            </button>
          )}
        </div>
      )}
    </section>
  )
}

// ─── Kanban updates ────────────────────────────────────────────────────────────────────────────

const UPDATE_GLYPH: Record<string, string> = { done: 'done', blocked: 'blocked', crashed: 'failed', gave_up: 'failed' }
const UPDATES_SHOWN = 4

/** Titles of a board's tasks, read once a minute at most and shared by every update card. */
const titleCache = new Map<string, { at: number; p: Promise<Map<string, string>> }>()
function boardTitles(botId: string, board: string): Promise<Map<string, string>> {
  const key = `${botId}/${board}`
  const hit = titleCache.get(key)
  if (hit && Date.now() - hit.at < 60_000) return hit.p
  const p = hermes
    .kanbanBoard(botId, board)
    .then(b => new Map(b.columns.flatMap(c => c.cards.map(t => [t.id, t.title] as const))))
  p.catch(() => titleCache.delete(key))
  titleCache.set(key, { at: Date.now(), p })
  return p
}

/** Hermes reporting Kanban task changes: a compact list instead of a wall of notifier text. */
function KanbanUpdatesCard({ item, bot }: { item: Extract<Item, { kind: 'kanban' }>; bot: Bot }) {
  const [all, setAll] = useState(false)
  const [titles, setTitles] = useState<Map<string, string>>(new Map())
  const untitled = item.updates.filter(u => !u.title)
  const board = untitled[0]?.board
  useEffect(() => {
    if (!board) return
    let live = true
    boardTitles(bot.id, board)
      .then(t => live && setTitles(t))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [bot.id, board])

  const updates = all ? item.updates : item.updates.slice(0, UPDATES_SHOWN)
  return (
    <section className="handoff kanban-updates">
      <header className="handoff-head">
        <span className="cron-icon">
          <BoardIcon size={14} />
        </span>
        <span className="handoff-from">Kanban</span>
        {item.updates.length > 1 && <span className="handoff-kind">{item.updates.length} updates</span>}
        {item.ts ? <span className="handoff-time">{clock(item.ts)}</span> : null}
      </header>
      <ul className="kbu-list">
        {updates.map((u, i) => (
          <KanbanUpdateRow key={i} u={u} title={u.title ?? titles.get(u.taskId)} botId={bot.id} />
        ))}
      </ul>
      {item.updates.length > UPDATES_SHOWN && (
        <button className="handoff-more kbu-more" onClick={() => setAll(a => !a)}>
          {all ? 'Show less' : `Show ${item.updates.length - UPDATES_SHOWN} more`}
        </button>
      )}
    </section>
  )
}

function KanbanUpdateRow({ u, title, botId }: { u: KanbanUpdate; title?: string; botId: string }) {
  const [open, setOpen] = useState(false)
  const who = useStore(s => profileNamer(botId, s))
  const bad = u.event === 'crashed' || u.event === 'gave_up' || u.event === 'blocked'
  return (
    <li className="kbu-row">
      <StatusIcon status={UPDATE_GLYPH[u.event] ?? 'other'} />
      <div className="kbu-main">
        <button className="kbu-title" onClick={() => openKanban(botId, { board: u.board, taskId: u.taskId })} title="Open on the Kanban board">
          {title || u.taskId}
        </button>
        <div className={`kbu-event ${bad ? 'bad' : ''}`}>
          {u.label}
          {u.assignee && <span className="kbu-who"> · {who(u.assignee)}</span>}
        </div>
        {u.detail && (
          <button className={`kbu-detail ${open ? 'open' : ''}`} onClick={() => setOpen(o => !o)} title={open ? 'Show less' : 'Show more'}>
            {u.detail}
          </button>
        )}
      </div>
    </li>
  )
}

/** ANSI colour codes the CLI's command output carries. */
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g

/** Command output the gateway formatted as markdown (`**Model:** …`) rather than terminal text. */
const looksMarkdown = (t: string) => /\*\*[^*\n]+\*\*|^#{1,6} |^\s*[-*] \S|`[^`\n]+`/m.test(t) && !/[┌─│╭]/.test(t)

function CommandCard({ item, bot }: { item: Extract<Item, { kind: 'command' }>; bot: Bot }) {
  const out = (item.output ?? '').replace(ANSI, '').replace(/\s+$/, '')
  const long = out.length > 600 || out.split('\n').length > 12
  const [open, setOpen] = useState(!long)
  return (
    <section className={`handoff command-out ${item.failed ? 'failed' : ''}`}>
      <header className="handoff-head">
        <svg className="cron-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden>
          <path d="M3 4.5 6.5 8 3 11.5M8.5 11.5H13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span className="command-line">{item.command}</span>
        {item.pending ? <span className="handoff-kind">Running…</span> : item.failed ? <span className="handoff-kind">{item.unavailable ? 'Not available' : 'Failed'}</span> : null}
        {item.ts ? <span className="handoff-time">{clock(item.ts)}</span> : null}
      </header>
      {out && (
        <div className="handoff-main">
          {looksMarkdown(out) ? (
            <div className={`handoff-body ${open ? '' : 'folded'}`}>
              <Markdown text={out.replace(/\n/g, '  \n')} botId={bot.id} />
            </div>
          ) : (
            <pre className={`command-text handoff-body ${open ? '' : 'folded'}`}>{out}</pre>
          )}
          {long && (
            <button className="handoff-more" onClick={() => setOpen(o => !o)}>
              {open ? 'Show less' : 'Show all output'}
            </button>
          )}
        </div>
      )}
    </section>
  )
}

const REPLY_ICON = (
  <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden>
    <path d="M6.5 3.5 2.5 7.5l4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M2.8 7.5h6.7a4 4 0 0 1 4 4v1" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
  </svg>
)

/** Markdown reduced to readable one-liner text for quote previews. */
function plainQuote(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)/gm, '')
    .replace(/(\*\*|__|`|~~)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Hover button that quote-replies to a message: the text selected inside it, or the whole message. */
function ReplyButton({ text, own }: { text: string; own: boolean }) {
  const pick = (btn: HTMLElement) => {
    const sel = window.getSelection()
    const msg = btn.closest('.msg')
    const picked = sel && !sel.isCollapsed && msg && sel.anchorNode && msg.contains(sel.anchorNode) ? sel.toString().trim() : ''
    startReply(picked || text, own)
  }
  return (
    <span className="reply-hit">
      <button
        className="reply-btn"
        title="Reply"
        aria-label="Reply"
        onMouseDown={e => e.preventDefault()}
        onClick={e => pick(e.currentTarget)}
      >
        {REPLY_ICON}
      </button>
    </span>
  )
}

/** The quoted message on top of a reply, like chat apps; click to jump to it. */
function ReplyQuoteBlock({ reply, bot }: { reply: ReplyQuote; bot: Bot }) {
  const jump = (el: HTMLElement) => {
    const probe = plainQuote(reply.text).slice(0, 60)
    const msgs = [...(el.closest('.thread')?.querySelectorAll<HTMLElement>(reply.own ? '.msg.bot' : '.msg.user') ?? [])]
    const target = msgs.find(m => m !== el.closest('.msg') && plainQuote(m.innerText).includes(probe))
    if (!target) return
    target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    target.classList.remove('flash')
    void target.offsetWidth
    target.classList.add('flash')
  }
  return (
    <button className="reply-quote" onClick={e => jump(e.currentTarget)} title="Show the original message">
      <span className="reply-quote-who">{reply.own ? bot.name : 'You'}</span>
      <span className="reply-quote-text">{plainQuote(reply.text)}</span>
    </button>
  )
}

function Message({ item, bot, bubbles = false }: { item: Item; bot: Bot; bubbles?: boolean }) {
  if (item.kind === 'user') {
    return (
      <div className="msg user" title={bubbles ? undefined : clock(item.ts)}>
        {item.images?.length || item.imagePaths?.length ? (
          <div className="sent-images">
            {item.images?.map((src, i) => <ChatImage key={i} src={src} alt={`Image ${i + 1}`} />)}
            {!item.images?.length && item.imagePaths?.map(p => <GatewayImage key={p} botId={bot.id} path={p} />)}
          </div>
        ) : null}
        {item.files?.length ? (
          <div className="sent-files">
            {item.files.map(name => (
              <span key={name} className="ref-chip">
                <span aria-hidden>{FILE_ICON(name)}</span>
                {name}
              </span>
            ))}
          </div>
        ) : null}
        {item.text.trim() ? (
          <div className="bubble">
            {item.reply && <ReplyQuoteBlock reply={item.reply} bot={bot} />}
            {bubbles && <ReplyButton text={item.text} own={false} />}
            <span className="bubble-text">
              {splitRefs(item.text).map((part, i) =>
                part.kind === 'text' ? part.text : <RefChip key={i} type={part.type} value={part.value} />
              )}
            </span>
            {bubbles && <BotTime ts={item.ts} />}
          </div>
        ) : bubbles ? (
          <BotTime ts={item.ts} />
        ) : null}
      </div>
    )
  }
  if (item.kind === 'note') {
    return <div className={`note ${item.tone ?? ''}`}>{item.text}</div>
  }
  if (item.kind === 'handoff') return <HandoffCard item={item} bot={bot} />
  if (item.kind === 'cron') return <CronOutputCard item={item} bot={bot} />
  if (item.kind === 'background') return <BackgroundCard item={item} bot={bot} />
  if (item.kind === 'kanban') return <KanbanUpdatesCard item={item} bot={bot} />
  if (item.kind === 'command') return <CommandCard item={item} bot={bot} />
  if (item.kind === 'assistant') {
    // Files the bot attached (`MEDIA:` tags) show under the text instead of as raw paths.
    const { text, media } = splitMedia(item.text, !!item.streaming)
    return (
      <div
        className={`msg bot ${item.streaming ? 'streaming' : ''} ${item.report ? 'report' : ''}`}
        title={bubbles ? undefined : clock(item.ts)}
        style={{ ['--bot' as string]: bot.color }}
      >
        {item.report && (
          <div className="report-head">
            <span className="report-icon" aria-hidden>
              ⏰
            </span>
            <span className="report-name">{item.report}</span>
            {!bubbles && item.ts ? <span className="report-time">{clock(item.ts)}</span> : null}
          </div>
        )}
        {bubbles && !item.streaming && <ReplyButton text={text} own />}
        {text && <Markdown text={text} botId={bot.id} streaming={item.streaming} />}
        {media.length > 0 && <MediaAttachments botId={bot.id} paths={media} />}
        {bubbles && !item.streaming && <BotTime ts={item.ts} />}
      </div>
    )
  }
  return null
}

const REF_ICON: Record<string, string> = { url: '🌐', file: '📄', folder: '📁', image: '🖼️', tool: '🔧', terminal: '⌨️' }

function RefChip({ type, value }: { type: string; value: string }) {
  const label =
    type === 'url' ? value.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '') : value.split('/').filter(Boolean).pop() || value
  const isUrl = type === 'url' && /^https?:\/\//.test(value)
  return (
    <span
      className={`ref-chip ${isUrl ? 'link' : ''}`}
      title={value}
      onClick={isUrl ? () => window.hermes.openExternal(value) : undefined}
    >
      <span aria-hidden>{REF_ICON[type] ?? '📎'}</span>
      {label}
    </span>
  )
}

function MessageStatus({ text, refresh = false }: { text: string; refresh?: boolean }) {
  return (
    <div className={refresh ? 'typing history-refresh' : 'typing'} role="status">
      <span className="typing-dots" aria-hidden>
        <i />
        <i />
        <i />
      </span>
      <span className="typing-text">{text}</span>
    </div>
  )
}

function PromptCard({ prompt: p, bot }: { prompt: Prompt; bot: Bot }) {
  const transport = useStore(s => s.config?.bots.find(b => b.id === bot.id)?.transport)
  const f = p.fields ?? {}
  const send = (answer: string | Record<string, unknown>) => void answerPrompt(p, answer)
  const scope = [
    bot.name,
    transport?.kind === 'ssh' && transport.host,
    transport?.profile !== bot.name && transport?.profile
  ]
    .filter(Boolean)
    .join(' · ')
  const sandbox = ['access', 'network'].includes(f.kind)
  const labels: Record<string, string> = {
    once: sandbox ? 'Allow until sandbox stops' : 'Allow once',
    session: 'Allow for this chat',
    always: 'Always allow',
    deny: 'Deny'
  }
  const login = p.method === 'vault.save_login'
  const questions = p.questions ?? []
  return (
    <div className="prompt-card" style={{ ['--bot' as string]: bot.color }}>
      <div className="prompt-head">{scope}</div>
      {p.error && (
        <div className="prompt-desc" role="alert">
          {p.error}
        </div>
      )}
      <fieldset disabled={p.busy} className="prompt-fields">
        {p.kind === 'approval' ? (
          <>
            <div className="prompt-desc">{p.description || 'Permission requested'}</div>
            {p.command && <pre className="prompt-cmd">{p.command}</pre>}
            {p.risk && <div className="prompt-desc">{p.risk}</div>}
            <div className="prompt-actions">
              {p.choices?.map(c => (
                <button key={c} className={c === 'deny' ? 'ghost' : ''} onClick={() => send(c)}>
                  {labels[c]}
                </button>
              ))}
            </div>
          </>
        ) : p.kind === 'value' ? (
          <form
            autoComplete="off"
            onSubmit={e => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              e.currentTarget.reset()
              send(login ? JSON.stringify(Object.fromEntries(data)) : String(data.get('password')))
            }}
          >
            <div className="prompt-desc">
              {[p.method, f.env_var, f.prompt, f.origin, f.site, f.hint, f.display_name, f.profile_key]
                .filter(Boolean)
                .join(' · ')}
            </div>
            {f.command && <pre className="prompt-cmd">{f.command}</pre>}
            <div className="prompt-form">
              {login && <input required name="identifier" placeholder="Login" />}
              <input
                required
                name="password"
                type="password"
                autoComplete="new-password"
                placeholder="Private value"
              />
              <button>{login ? 'Save login' : 'Send to profile'}</button>
              <button type="button" className="ghost" onClick={() => send('')}>
                Decline
              </button>
            </div>
          </form>
        ) : p.kind === 'setup' ? (
          <>
            <div className="prompt-desc">{f.question || f.beat}</div>
            {f.beat === 'name' && (
              <form
                className="prompt-form"
                onSubmit={e => {
                  e.preventDefault()
                  send({ answer: { name: new FormData(e.currentTarget).get('name') } })
                }}
              >
                <input required name="name" defaultValue={f.card.suggested} />
                <button>Confirm</button>
              </form>
            )}
            <div className="prompt-actions">
              {f.card?.options?.map((o: { id: string; label: string }) => (
                <button key={o.id} onClick={() => send({ answer: { [f.beat]: o.id } })}>
                  {o.label}
                </button>
              ))}
              {f.beat === 'connectors' && (
                <button onClick={() => openBotSettings(bot.id, 'connections')}>Manage connections</button>
              )}
              <button onClick={() => send({})}>Skip</button>
            </div>
          </>
        ) : (
          <form
            onSubmit={e => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              const answers = Object.fromEntries(
                questions.map(({ qid, multi_select }, i) => {
                  const values = data
                    .getAll(String(i))
                    .map(String)
                    .map(s => s.trim())
                    .filter(Boolean)
                  return [
                    qid,
                    Object.hasOwn(f.answers ?? {}, qid)
                      ? f.answers[qid]
                      : values.length
                        ? multi_select
                          ? JSON.stringify(values)
                          : values[0]
                        : null
                  ]
                })
              )
              send(p.requestId ? { answers } : answers.q || '')
            }}
          >
            {questions.map((q, i) => (
              <div key={q.qid}>
                <div className="prompt-desc">{q.question}</div>
                {Object.hasOwn(f.answers ?? {}, q.qid) ? (
                  <p>{f.answers[q.qid] || 'Skipped'}</p>
                ) : (
                  <>
                    <div className="prompt-actions">
                      {q.choices?.map(c => (
                        <label key={c}>
                          <input
                            type={q.multi_select ? 'checkbox' : 'radio'}
                            name={String(i)}
                            value={c}
                            onChange={e => {
                              const input = e.currentTarget.form?.querySelector<HTMLInputElement>(
                                'input:not([type])[name="' + i + '"]'
                              )
                              if (!q.multi_select && input) input.value = ''
                            }}
                          />
                          {c}
                        </label>
                      ))}
                    </div>
                    <div className="prompt-form">
                      <input
                        name={String(i)}
                        placeholder="Type an answer"
                        onChange={e => {
                          if (!q.multi_select && e.target.value)
                            e.currentTarget.form
                              ?.querySelectorAll<HTMLInputElement>('input[type=radio][name="' + i + '"]')
                              .forEach(r => (r.checked = false))
                        }}
                      />
                    </div>
                  </>
                )}
              </div>
            ))}
            <div className="prompt-actions">
              <button className="primary">Reply</button>
              <button type="button" onClick={() => send(p.requestId ? {} : '')}>
                Skip
              </button>
            </div>
          </form>
        )}
      </fieldset>
    </div>
  )
}

const MAX_ATTACH_BYTES = 25 * 1024 * 1024
const GATEWAY_IMAGE = /^image\/(png|jpe?g|gif|webp|bmp)$/
const FILES_EVENT = 'hermeschan:files'

/** Hand files to the composer from anywhere (drop target, paste). */
export const offerFiles = (files: File[]) => window.dispatchEvent(new CustomEvent(FILES_EVENT, { detail: files }))

const readDataUrl = (f: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(f)
  })

const prettySize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`)

const FILE_ICON = (name: string) => {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (ext === 'pdf') return '📕'
  if (['csv', 'xlsx', 'xls', 'numbers'].includes(ext)) return '📊'
  if (['zip', 'tar', 'gz', '7z'].includes(ext)) return '🗜️'
  if (['mp3', 'wav', 'm4a', 'ogg'].includes(ext)) return '🎵'
  if (['mp4', 'mov', 'webm'].includes(ext)) return '🎬'
  if (['ts', 'tsx', 'js', 'py', 'rs', 'go', 'sol', 'json', 'sh', 'md', 'yaml', 'yml', 'toml'].includes(ext)) return '🧾'
  return '📄'
}

function Composer({ bot, running, disabled }: { bot: Bot; running: boolean; disabled: boolean }) {
  const [text, setText] = useState('')
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [error, setError] = useState<string | null>(null)
  const [hop, setHop] = useState(0)
  const ref = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const view = useStore(s => s.view)
  const reply = useStore(s => (s.replyDraft && s.replyDraft.key === focusedKey(s) ? s.replyDraft : null))
  const liveId = useStore(s => {
    const k = focusedKey(s)
    return k ? s.threads[k]?.liveId : undefined
  })

  useEffect(() => {
    if (reply) ref.current?.focus()
  }, [reply])

  // `/undo` hands the backed-up message back for editing.
  useEffect(() => {
    onPrefill((k, t) => {
      if (k !== focusedKey()) return
      setText(t)
      ref.current?.focus()
    })
    return () => onPrefill(null)
  }, [])

  useEffect(() => {
    ref.current?.focus()
  }, [view])

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`
  }, [text])

  const addFiles = async (files: File[]) => {
    setError(null)
    const tooBig = files.filter(f => f.size > MAX_ATTACH_BYTES)
    if (tooBig.length) setError(`${tooBig.map(f => f.name).join(', ')} ${tooBig.length === 1 ? 'is' : 'are'} over 25 MB`)
    const ok = files.filter(f => f.size <= MAX_ATTACH_BYTES)
    const next = await Promise.all(
      ok.map(async (f, i): Promise<Draft> => {
        const isImage = GATEWAY_IMAGE.test(f.type)
        const ext = f.type.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png'
        // Pasted screenshots arrive as "image.png"; give them a friendlier, unique name.
        const name = isImage && /^image\.\w+$/.test(f.name) ? `pasted-${Date.now()}-${i}.${ext}` : f.name || `file-${Date.now()}`
        return { id: `${Date.now()}-${i}-${name}`, kind: isImage ? 'image' : 'file', name, mime: f.type || 'application/octet-stream', size: f.size, dataUrl: await readDataUrl(f) }
      })
    )
    setDrafts(d => [...d, ...next])
    ref.current?.focus()
  }

  useEffect(() => {
    const on = (e: Event) => void addFiles((e as CustomEvent<File[]>).detail)
    window.addEventListener(FILES_EVENT, on)
    return () => window.removeEventListener(FILES_EVENT, on)
  }, [])

  const awaitingSession = useStore(s => {
    const key = focusedKey(s)
    const thread = key && s.threads[key]
    return !thread || (!!thread.rootId && !thread.liveId)
  })
  const canSend = (!!text.trim() || drafts.length > 0) && !disabled && !awaitingSession

  const submit = (override?: string) => {
    const body = override ?? text
    if ((!body.trim() && !drafts.length) || disabled || awaitingSession) return
    void send(body, drafts)
    setText('')
    setDrafts([])
    setError(null)
    setHop(h => h + 1)
  }

  const slash = useSlashMenu({ botId: bot.id, sessionId: liveId, text, setText, run: t => submit(t) })

  return (
    <div className="composer-wrap">
      {slash.menu}
      {error && (
        <div className="composer-error" onClick={() => setError(null)}>
          {error}
        </div>
      )}
      <div className={`composer ${drafts.length ? 'has-drafts' : ''}`} style={{ ['--bot' as string]: bot.color }}>
        {reply && (
          <div className="composer-reply">
            <span className="composer-reply-icon">{REPLY_ICON}</span>
            <span className="composer-reply-body">
              <span className="composer-reply-who">Replying to {reply.own ? bot.name : 'yourself'}</span>
              <span className="composer-reply-text">{plainQuote(reply.text)}</span>
            </span>
            <button className="composer-reply-x" onClick={cancelReply} title="Cancel reply  esc" aria-label="Cancel reply">
              ×
            </button>
          </div>
        )}
        {drafts.length > 0 && (
          <div className="drafts">
            {drafts.map(d => (
              <div key={d.id} className={`draft ${d.kind}`} title={`${d.name} · ${prettySize(d.size)}`}>
                {d.kind === 'image' ? (
                  <ChatImage src={d.dataUrl} alt={d.name} />
                ) : (
                  <>
                    <span className="draft-icon">{FILE_ICON(d.name)}</span>
                    <span className="draft-meta">
                      <span className="draft-name">{d.name}</span>
                      <span className="draft-size">{prettySize(d.size)}</span>
                    </span>
                  </>
                )}
                <button className="draft-x" onClick={() => setDrafts(ds => ds.filter(x => x.id !== d.id))} aria-label={`Remove ${d.name}`}>
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="composer-row">
        <button className="attach" onClick={() => picker.current?.click()} title="Attach images or files" aria-label="Attach">
          📎
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={e => {
            const files = [...(e.target.files ?? [])]
            e.target.value = ''
            if (files.length) void addFiles(files)
          }}
        />
        <textarea
          ref={ref}
          value={text}
          rows={1}
          placeholder={disabled ? `${bot.name} is offline…` : `Message ${bot.name}`}
          onChange={e => setText(e.target.value)}
          onPaste={e => {
            const files = [...e.clipboardData.files]
            if (!files.length) return
            // A screenshot / copied file: attach it rather than pasting its name as text.
            e.preventDefault()
            void addFiles(files)
          }}
          onKeyDown={e => {
            if (slash.onKeyDown(e)) return
            if (e.key === 'Escape' && reply) {
              e.preventDefault()
              cancelReply()
              return
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              submit()
            }
          }}
        />
        {running && !canSend ? (
          <button className="send stop" onClick={() => void stop()} title="Stop">
            ■
          </button>
        ) : (
          <button key={hop} className={`send ${canSend ? 'ready' : ''} ${hop ? 'hop' : ''}`} onClick={() => submit()} title="Send  ↵">
            ↑
          </button>
        )}
        </div>
      </div>
      <div className="composer-hint">
        {running ? 'Messages you send now steer the current turn.' : '↵ send · ⇧↵ new line · / for commands · paste or drop images and files'}
      </div>
    </div>
  )
}

/** Shown above the composer while the bot's connection is down, with a one-click Reconnect. */
function OfflineBanner({ bot }: { bot: Bot }) {
  const st = useStore(s => s.statuses[bot.id])
  const working = st?.state === 'connecting'
  const where = useStore(s => {
    const t = s.config?.bots.find(b => b.id === bot.id)?.transport
    return t?.kind === 'ssh' ? t.host : 'this Mac'
  })
  return (
    <div className={`offline-banner ${working ? 'working' : ''}`} role="status">
      <span className="offline-dot" />
      <span className="offline-text">
        <b>{working ? `Connecting to ${bot.name}…` : `${bot.name} is offline`}</b>
        <span className="offline-detail">
          {st?.detail && st.detail !== 'Reconnecting…' ? st.detail : working ? where : `Can't reach ${where}. It keeps retrying on its own.`}
        </span>
      </span>
      <button className="offline-link" onClick={openSetup} title="Check or change how this bot connects">
        Edit bots
      </button>
      <button className="offline-btn" onClick={() => void reconnectBot(bot.id)} disabled={working}>
        {working ? <span className="session-spinner" /> : '↻'} {working ? 'Connecting' : 'Reconnect'}
      </button>
    </div>
  )
}

function NewChatPicker({ botId }: { botId: string }) {
  const config = useStore(s => s.config)
  const bots = useStore(s => s.bots)
  return (
    <div className="picker">
      {config?.bots.map(b => {
        const bot = bots[b.id]
        if (!bot) return null
        return (
          <button key={b.id} className={`picker-chip ${b.id === botId ? 'on' : ''}`} onClick={() => setNewChatBot(b.id)} style={{ ['--bot' as string]: bot.color }}>
            <Avatar bot={bot} size={22} />
            {bot.name}
          </button>
        )
      })}
    </div>
  )
}

export function Chat() {
  const view = useStore(s => s.view)!
  const key = useStore(s => focusedKey(s))
  const thread = useStore(s => (key ? s.threads[key] : undefined))
  const botId = view.kind === 'session' ? thread?.botId : view.botId
  const bot = useStore(s => (botId ? s.bots[botId] : undefined))
  const status = useStore(s => (botId ? s.statuses[botId]?.state : undefined))
  const prompts = useStore(s => s.prompts.filter(p => p.botId === botId && (p.sessionId === thread?.liveId || !p.sessionId)))
  const op = useConnection(botId, thread?.liveId)
  const transport = useStore(s => s.config?.bots.find(b => b.id === botId)?.transport)
  const ownerLabel = [bot?.name,transport?.kind === 'ssh' && transport.host,transport?.profile !== bot?.name && transport?.profile].filter(Boolean).join(' · ')
  const reload = thread?.mcpReload
  const waiting = (op && !op.settled) || prompts.length > 0
  const greeting = useMemo(() => GREETINGS[Math.floor(Math.random() * GREETINGS.length)], [key])

  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [away, setAway] = useState(false)
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)

  const older = thread?.older
  const blocks = useMemo(() => toBlocks(displayedItems(thread)), [thread?.items, older?.before])
  const edge = useRef<HTMLButtonElement>(null)
  const reading = useRef<{ key: string; bottom: number } | null>(null)
  const fetchOlder = () => {
    if (!key) return
    void loadOlder(key, () => {
      const el = scroller.current
      if (el && !stick.current) reading.current = { key, bottom: el.scrollHeight - el.scrollTop }
    })
  }

  // Re-arm after each page so short pages fill a tall viewport, but never
  // repeat failed requests until the reader explicitly retries.
  useEffect(() => {
    const root = scroller.current
    if (!root || !edge.current || older?.status !== 'ready' || thread?.loading) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) fetchOlder()
    }, { root, rootMargin: '220px 0px 0px' })
    observer.observe(edge.current)
    return () => observer.disconnect()
  }, [key, older, thread?.loading])
  const turns = useMemo(() => blocks.flatMap(b => {
    if (b.kind !== 'item' || b.item.kind !== 'user') return []
    const { id, text, files } = b.item
    return [{ id, label: plainQuote(text.slice(0, 500)) || files?.join(', ') || 'Image' }]
  }), [blocks])
  // The chat-app layout is for a bot's forever Bot Chat only; sessions keep the document layout.
  const bubbles = view.kind === 'bot' || !!thread?.isBotChat

  useLayoutEffect(() => {
    stick.current = true
    setAway(false)
  }, [key])

  useLayoutEffect(() => {
    const el = scroller.current
    const anchor = reading.current
    reading.current = null
    if (el && stick.current) el.scrollTop = el.scrollHeight
    else if (el && anchor && anchor.key === key) el.scrollTop = el.scrollHeight - anchor.bottom
  }, [blocks, thread?.thinking, thread?.loading, prompts.length, op?.op_id, reload, key])

  // Image thumbnails can resize cached messages after the first paint.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!thread?.loading || !el?.firstElementChild) return
    const observer = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight
    })
    observer.observe(el.firstElementChild)
    return () => observer.disconnect()
  }, [key, thread?.loading])

  if (!bot) return <div className="boot">Waking the bots…</div>

  const isNew = view.kind === 'new' || (thread && !thread.liveId && thread.items.length === 0 && !thread.loading)
  const title = view.kind === 'bot' ? bot.name : thread?.title || (view.kind === 'new' ? 'New chat' : 'Untitled chat')
  const subtitle = view.kind === 'bot' ? 'Bot Chat' : bot.name
  const lastIsStreaming = (() => {
    const last = thread?.items[thread.items.length - 1]
    return last?.kind === 'assistant' && last.streaming
  })()

  return (
    <div
      className={`chat ${dragging ? 'dragging' : ''}`}
      style={{ ['--bot' as string]: bot.color }}
      onDragEnter={e => {
        if (e.dataTransfer.types.includes('Files')) {
          dragDepth.current++
          setDragging(true)
        }
      }}
      onDragOver={e => {
        if (e.dataTransfer.types.includes('Files')) e.preventDefault()
      }}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1)
        if (!dragDepth.current) setDragging(false)
      }}
      onDrop={e => {
        e.preventDefault()
        dragDepth.current = 0
        setDragging(false)
        const files = [...e.dataTransfer.files]
        if (files.length) offerFiles(files)
      }}
    >
      {dragging && (
        <div className="drop-zone">
          <div className="drop-card">
            <span className="drop-emoji">📥</span>
            Drop to send to {bot.name}
          </div>
        </div>
      )}
      <header className="chat-head">
        <BackToBotChat />
        <button className="chat-avatar-btn" onClick={() => openBotSettings(bot.id)} title={`${bot.name} settings`} aria-label={`${bot.name} settings`}>
          <Avatar bot={bot} size={28} />
        </button>
        <div className="chat-titles">
          <div className="chat-title">{title}</div>
          <div className="chat-sub">{subtitle}</div>
        </div>
        <ModelPicker threadKey={key} bot={bot} />
        <WorkstreamsToggle />
      </header>

      <div className="chat-history">
        <div
          className="scroller"
          ref={scroller}
          onScroll={e => {
            const el = e.currentTarget
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
            setAway(!stick.current)
          }}
        >
          <div className={`thread ${bubbles ? 'bot-bubbles' : ''}`}>
            {older && older.cursor !== null && (
              <button ref={edge} className="older-history" onClick={fetchOlder}
                disabled={older.status === 'loading' || thread?.loading}>
                {older.status === 'loading' ? <><Spinner /> Loading older messages…</>
                  : older.status === 'failed' ? 'Couldn’t load older messages · Retry' : 'Load older messages'}
              </button>
            )}
            {thread?.error && <div className="note error">{thread.error}</div>}

            {isNew && (
              <div className="hello">
                <Avatar bot={bot} size={84} className="wiggle" />
                <h2>{view.kind === 'bot' ? `Say hi to ${bot.name}` : greeting}</h2>
                {bot.description && <p>{bot.description}</p>}
                {view.kind === 'new' && <NewChatPicker botId={bot.id} />}
              </div>
            )}

            {(() => {
              // Bot Chats: a divider wherever the local calendar day changes (undated rows don't break a day).
              let lastDay: string | null = null
              return blocks.map((b, i) => {
                const ts = b.kind === 'tools' ? b.ts : b.item.ts
                const day = bubbles ? localDay(ts) : null
                const divider = day && day !== lastDay ? <BotDayDivider key={`day-${day}-${i}`} ts={ts!} /> : null
                if (day) lastDay = day
                const node =
                  b.kind === 'tools' ? (
                    <ToolGroup key={b.id} tools={b.tools} live={!!thread?.running && !waiting && i === blocks.length - 1} />
                  ) : (
                    <Message key={b.item.id} item={b.item} bot={bot} bubbles={bubbles} />
                  )
                return divider ? [divider, node] : node
              })
            })()}

            {thread?.loading && !blocks.length && !thread.running && status !== 'error' && (
              <ChatSkeleton bubbles={bubbles} />
            )}
            {thread?.running && !waiting && !lastIsStreaming && <MessageStatus text={thread.status || `${bot.name} is thinking`} />}

            {key && reload && (
              <section className="prompt-card mcp-reload" aria-live="polite">
                <div className="prompt-head">Reload MCP servers · {ownerLabel}</div>
                <div className="prompt-desc" role={reload.phase === 'failed' ? 'alert' : 'status'}>
                  {reload.phase === 'running' && <Spinner />} {reload.message}
                </div>
                {reload.phase !== 'running' && (
                  <div className="prompt-actions">
                    {reload.phase === 'confirm' && (
                      <button className="primary" disabled={status !== 'ready'} onClick={() => void confirmMcpReload(key)}>
                        Reload once
                      </button>
                    )}
                    <button onClick={() => dismissMcpReload(key)}>{reload.phase === 'confirm' ? 'Cancel' : 'Dismiss'}</button>
                  </div>
                )}
              </section>
            )}
            {op && <ConnectionCard key={JSON.stringify([botId,op.sid,op.op_id])} op={op} name={ownerLabel}/>}
            {prompts.map(p => (
              <PromptCard key={p.key} prompt={p} bot={bot} />
            ))}
          </div>
        </div>
        <ConversationNavigator key={key} scroller={scroller} prompts={turns} />
      </div>

      {status && status !== 'ready' && <OfflineBanner bot={bot} />}
      {thread?.loading && blocks.length > 0 && !thread.running && status === 'ready' && (
        <MessageStatus refresh text="Fetching latest messages…" />
      )}
      {(waiting || reload?.phase === 'confirm') && away && <button className="prompt-jump" onClick={() => {
        const el = scroller.current
        if (el) el.scrollTop = el.scrollHeight
      }}>↓ {op && !op.settled ? 'Connection pending' : 'Response needed'}</button>}
      <Composer bot={bot} running={!!thread?.running} disabled={status !== 'ready'} />
    </div>
  )
}

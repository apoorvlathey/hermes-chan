/** Fenced code in markdown: a header with the language and a copy button, highlighted by
 *  rehype-highlight (highlight.js classes, coloured in styles.css for light and dark). */
import { createContext, type ReactNode, useContext, useLayoutEffect, useRef, useState } from 'react'
import type { ExtraProps } from 'react-markdown'

import { useScrollEdges } from './useScrollEdges'

const LANG_NAMES: Record<string, string> = {
  js: 'JavaScript',
  javascript: 'JavaScript',
  jsx: 'JSX',
  ts: 'TypeScript',
  typescript: 'TypeScript',
  tsx: 'TSX',
  py: 'Python',
  python: 'Python',
  sh: 'Shell',
  bash: 'Bash',
  zsh: 'Zsh',
  shell: 'Shell',
  console: 'Console',
  json: 'JSON',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  md: 'Markdown',
  markdown: 'Markdown',
  html: 'HTML',
  xml: 'XML',
  css: 'CSS',
  scss: 'SCSS',
  sql: 'SQL',
  rust: 'Rust',
  rs: 'Rust',
  go: 'Go',
  sol: 'Solidity',
  solidity: 'Solidity',
  diff: 'Diff',
  txt: 'Text',
  text: 'Text',
  plaintext: 'Text'
}

/** The fence's language, from the `language-xyz` class markdown puts on the inner <code>. */
function languageOf(children: ReactNode): string | null {
  const child = Array.isArray(children) ? children[0] : children
  const cls = (child as { props?: { className?: string } } | null)?.props?.className ?? ''
  return /language-([\w+#-]+)/.exec(cls)?.[1]?.toLowerCase() ?? null
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    // Fallback for contexts without the async clipboard API.
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.append(ta)
    ta.select()
    document.execCommand('copy')
    ta.remove()
  }
}

export const StreamingSource = createContext<string | null>(null)

// Markdown also emits a <pre> for an unfinished fence. Only the block at the
// stream's end can still be growing, even when several blocks share a reply.
function openFence(source: string, node: ExtraProps['node']) {
  const pos = node?.position
  const start = pos?.start.offset
  if (start == null || pos?.end.offset !== source.length) return false
  const fence = /^(?:`{3,}|~{3,})/.exec(source.slice(start))?.[0]
  if (!fence) return false
  const lastLine = source.slice(source.lastIndexOf('\n') + 1)
  const closing = /^[ \t>]*(`+|~+)[ \t\r]*$/.exec(lastLine)?.[1]
  return pos.start.line === pos.end.line || !closing?.startsWith(fence)
}

export function CodeBlock({ children, node }: ExtraProps & { children?: ReactNode }) {
  const [copied, setCopied] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const lang = languageOf(children)
  const { ref: pre, measure, className, overflowing } = useScrollEdges<HTMLPreElement>()
  const label = lang ? (LANG_NAMES[lang] ?? lang) : null

  const source = useContext(StreamingSource)
  const following = source && openFence(source, node) ? source : null
  const wasFollowing = useRef(false)
  useLayoutEffect(() => {
    const el = pre.current
    if (el && (following || wasFollowing.current)) {
      el.scrollTop = following ? el.scrollHeight : 0
    }
    wasFollowing.current = !!following
  }, [following, expanded, pre])

  const toggleExpanded = () => {
    // Keep the shortened block in view when collapsing from a pinned header.
    if (expanded) {
      const block = pre.current?.closest('.code-block')
      const header = block?.querySelector('.code-head')
      if (block && header && header.getBoundingClientRect().top > block.getBoundingClientRect().top + 1) {
        block.scrollIntoView({ block: 'start' })
      }
    }
    setExpanded(value => !value)
  }

  const copy = async () => {
    const text = pre.current?.innerText.replace(/\n$/, '') ?? ''
    await copyText(text)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1400)
  }

  return (
    <div className={expanded ? 'code-block expanded' : 'code-block'}>
      <div className="code-head">
        <span className="code-lang">{label}</span>
        {(overflowing || expanded) && (
          <button className="code-action" aria-expanded={expanded} onClick={toggleExpanded}>
            {expanded ? 'Collapse' : 'Expand'}
          </button>
        )}
        <button className={`code-action code-copy ${copied ? 'done' : ''}`} onClick={() => void copy()} title="Copy code" aria-label="Copy code">
          {copied ? '✓ Copied' : 'Copy'}
        </button>
      </div>
      <div className={`code-scroll ${className}`}>
        <pre ref={pre} onScroll={measure}>{children}</pre>
      </div>
    </div>
  )
}

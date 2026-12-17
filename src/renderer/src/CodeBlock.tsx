/** Fenced code in markdown: a header with the language and a copy button, highlighted by
 *  rehype-highlight (highlight.js classes, coloured in styles.css for light and dark). */
import { type ReactNode, useState } from 'react'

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

export function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const lang = languageOf(children)
  const { ref: pre, measure, className, overflowing } = useScrollEdges<HTMLPreElement>()
  const label = lang ? (LANG_NAMES[lang] ?? lang) : null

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

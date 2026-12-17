export interface SessionRef {
  id: string
  profile?: string
}

// Desktop references are profile/id, while older messages use id alone.
export function parseSessionLink(href?: string): SessionRef | null {
  const match = href?.match(/^(?:(?:conduit|hermes):\/\/session\/|hermes-session:\/\/|#session\/|@session:)([^?#]+)(?:\?([^#]*))?(?:#.*)?$/)
  if (!match) return null
  try {
    const parts = decodeURIComponent(match[1]!).split('/')
    const id = parts.pop()
    const profile = new URLSearchParams(match[2]).get('profile') || undefined
    if (!id || parts.length > 1 || (parts.length && !parts[0]) || (profile && parts[0] && profile !== parts[0])) return null
    return { id, profile: parts[0] || profile }
  } catch {
    return null
  }
}

/** Turn bare references into links outside code. Agents sometimes repeat a
 *  deep link as a mention directly after it, so suppress that duplicate. */
export function linkMentions(text: string): string {
  if (!text.includes('@session:')) return text
  const linked = new Set<string>()
  for (const [url] of text.matchAll(/(?:conduit|hermes):\/\/session\/[^)\s]+/g)) {
    const ref = parseSessionLink(url)
    if (ref) {
      linked.add(ref.id)
      if (ref.profile) linked.add(`${ref.profile}/${ref.id}`)
    }
  }
  return text.replace(
    /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)|(?<![\w/])(?<!\]\()@session:(?:([\w.-]+)\/)?([\w-]+)(?![\w/-])/g,
    (whole, code, profile, id) => {
      if (code) return code
      const value = profile ? `${profile}/${id}` : id
      if (linked.has(value)) return ''
      return `[@session:${value}](#session/${encodeURIComponent(value)})`
    }
  )
}

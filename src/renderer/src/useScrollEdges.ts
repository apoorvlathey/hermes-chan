import { useLayoutEffect, useRef, useState } from 'react'

export function useScrollEdges<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [edges, setEdges] = useState({ top: false, bottom: false })
  const measure = () => {
    const el = ref.current
    if (!el) return
    const top = el.scrollTop > 2
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 2
    setEdges(e => (e.top === top && e.bottom === bottom ? e : { top, bottom }))
  }
  useLayoutEffect(() => {
    measure()
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    for (const c of el.children) ro.observe(c)
    return () => ro.disconnect()
  })
  const className = `scroll-edges ${edges.top ? 'more-above' : ''} ${edges.bottom ? 'more-below' : ''}`
  return { ref, measure, className, overflowing: edges.top || edges.bottom }
}

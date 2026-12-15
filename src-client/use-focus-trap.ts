import { useEffect, useRef } from 'react'

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [contenteditable="true"], [tabindex]:not([tabindex="-1"])'

/** Modal-only focus containment; non-modal graph drawers intentionally do not use it. */
export function useFocusTrap<T extends HTMLElement>(active: boolean, onEscape: () => void) {
  const container = useRef<T>(null)
  const escape = useRef(onEscape)
  escape.current = onEscape
  useEffect(() => {
    if (!active || !container.current) return
    const element = container.current
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const focusable = () => [...element.querySelectorAll<HTMLElement>(FOCUSABLE)]
      .filter(item => item.getAttribute('aria-hidden') !== 'true')
    const frame = requestAnimationFrame(() => (focusable()[0] ?? element).focus())
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        escape.current()
        return
      }
      if (event.key !== 'Tab') return
      const items = focusable()
      const first = items[0] ?? element
      const last = items[items.length - 1] ?? element
      if (!element.contains(document.activeElement) || (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      }
    }
    document.addEventListener('keydown', keydown, true)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('keydown', keydown, true)
      if (previous?.isConnected) previous.focus()
    }
  }, [active])
  return container
}

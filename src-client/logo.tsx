import type { ReactElement } from 'react'

/**
 * Context brand mark — "Orbit": a core memory node with an open context orbit
 * and a satellite node. Codex-style: geometric, restrained, single accent,
 * no gradient or decoration. Renders in currentColor so it adapts to light/dark.
 */
export function LogoMark({ size = 28, className }: { size?: number; className?: string }): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" className={className} aria-hidden="true" focusable="false">
      <circle cx="16" cy="16" r="10" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray="50 13" transform="rotate(-60 16 16)" />
      <circle cx="16" cy="16" r="3" fill="currentColor" />
      <circle cx="24.6" cy="9.4" r="2.5" fill="currentColor" />
    </svg>
  )
}

export function LogoLockup({ size = 26, className }: { size?: number; className?: string }): ReactElement {
  return (
    <span className={className} style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
      <LogoMark size={size} />
      <span style={{ fontSize: size * 0.72, fontWeight: 600, letterSpacing: '-0.02em', lineHeight: 1 }}>Context</span>
    </span>
  )
}

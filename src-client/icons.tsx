import type { ReactElement, ReactNode, SVGProps } from 'react'
type IconProps = SVGProps<SVGSVGElement> & { size?: number }
function base({ size = 16, ...props }: IconProps, children: ReactNode): ReactElement {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>{children}</svg>
}
export const IconOverview = (p: IconProps) => base(p, <><rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/></>)
export const IconAssistant = (p: IconProps) => base(p, <><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M18 15l.8 2.2L21 18l-2.2.8L18 21l-.8-2.2L15 18l2.2-.8z"/></>)
export const IconSources = (p: IconProps) => base(p, <><path d="M4 7c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z"/><path d="M4 7v10c0 1.7 3.6 3 8 3s8-1.3 8-3V7"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></>)
export const IconKnowledge = (p: IconProps) => base(p, <><path d="M4 5a2 2 0 012-2h13v16H6a2 2 0 00-2 2z"/><path d="M4 19a2 2 0 012-2h13"/><path d="M9 7h6"/></>)
export const IconMemory = (p: IconProps) => base(p, <><path d="M12 4a4 4 0 014 4c0 1.5-.8 2.8-2 3.5V13a2 2 0 01-4 0v-1.5A4 4 0 0112 4z"/><path d="M9 17h6"/><path d="M10 20h4"/></>)
export const IconTasks = (p: IconProps) => base(p, <><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 10l2.5 2.5L16 7"/><path d="M8 16h8"/></>)
export const IconExperiments = (p: IconProps) => base(p, <><path d="M9 3h6"/><path d="M10 3v6l-5 9a2 2 0 001.8 3h10.4A2 2 0 0019 18l-5-9V3"/><path d="M7.5 14h9"/></>)
export const IconEvaluation = (p: IconProps) => base(p, <><path d="M4 19V5"/><path d="M4 19h16"/><path d="M8 15l3-4 3 2 4-6"/></>)
export const IconDecisions = (p: IconProps) => base(p, <><path d="M6 9a6 6 0 0112 0c0 5 2 6 2 6H4s2-1 2-6"/><path d="M10 20a2 2 0 004 0"/></>)
export const IconPrivacy = (p: IconProps) => base(p, <><path d="M12 3l8 3v6c0 4.5-3.4 7.8-8 9-4.6-1.2-8-4.5-8-9V6z"/><path d="M9 12l2 2 4-4"/></>)
export const IconModels = (p: IconProps) => base(p, <><rect x="5" y="5" width="14" height="14" rx="2"/><path d="M9 9h6v6H9z"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></>)
export const IconSettings = (p: IconProps) => base(p, <><circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 00-.1-1.2l2-1.6-2-3.4-2.4 1a7 7 0 00-2-1.2L14 3h-4l-.5 2.6a7 7 0 00-2 1.2l-2.4-1-2 3.4 2 1.6A7 7 0 005 12c0 .4 0 .8.1 1.2l-2 1.6 2 3.4 2.4-1a7 7 0 002 1.2L10 21h4l.5-2.6a7 7 0 002-1.2l2.4 1 2-3.4-2-1.6c.1-.4.1-.8.1-1.2z"/></>)
export const IconClose = (p: IconProps) => base(p, <><path d="M6 6l12 12M18 6L6 18"/></>)
export const IconSearch = (p: IconProps) => base(p, <><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></>)
export const IconRefresh = (p: IconProps) => base(p, <><path d="M20 11a8 8 0 00-14.9-3M4 5v4h4"/><path d="M4 13a8 8 0 0014.9 3M20 19v-4h-4"/></>)
export const IconSend = (p: IconProps) => base(p, <><path d="M5 12h14"/><path d="M13 6l6 6-6 6"/></>)
export const IconWarning = (p: IconProps) => base(p, <><path d="M12 4l9 16H3z"/><path d="M12 10v4"/><path d="M12 17.5v.5"/></>)
export const IconCheck = (p: IconProps) => base(p, <><path d="M5 12l5 5L20 7"/></>)
export const IconMore = (p: IconProps) => base(p, <><circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/></>)
export const IconMenu = (p: IconProps) => base(p, <><path d="M4 7h16M4 12h16M4 17h16"/></>)
export const IconUpload = (p: IconProps) => base(p, <><path d="M12 16V4"/><path d="M7 9l5-5 5 5"/><path d="M5 20h14"/></>)
export const IconBell = (p: IconProps) => base(p, <><path d="M6 9a6 6 0 0112 0c0 5 2 6 2 6H4s2-1 2-6"/><path d="M10 20a2 2 0 004 0"/></>)
export const IconDatabase = (p: IconProps) => base(p, <><ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></>)
export const IconInbox = (p: IconProps) => base(p, <><path d="M4 13l2-8h12l2 8v6H4z"/><path d="M4 13h5l1.5 2h3L15 13h5"/></>)
export const IconSpark = (p: IconProps) => base(p, <><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/></>)
export const NAV_ICONS: Record<string, (p: IconProps) => ReactElement> = {
  overview: IconOverview, assistant: IconAssistant, sources: IconSources, knowledge: IconKnowledge,
  memory: IconMemory, tasks: IconTasks, experiments: IconExperiments, evaluation: IconEvaluation,
  decisions: IconDecisions, privacy: IconPrivacy, models: IconModels, settings: IconSettings,
}

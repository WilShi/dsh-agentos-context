export type OperationState = 'Running' | 'Paused' | 'SafeStopped'
export type OperationControlAction = 'pause' | 'safeStop' | 'resume'

export interface OperationRuntime {
  /** Null is deliberate: health probes do not prove a runtime control state. */
  state: OperationState | null
  revision: number
  updatedAt: number | null
}

export type OperationStateEvent =
  | { type: 'synchronize'; snapshot: OperationRuntime }
  | { type: 'commit'; action: OperationControlAction; expectedRevision: number; updatedAt: number | null }

const NEXT_STATE: Record<OperationControlAction, OperationState> = {
  pause: 'Paused',
  safeStop: 'SafeStopped',
  resume: 'Running',
}

export function canTransitionOperationState(
  from: OperationState,
  action: OperationControlAction,
): boolean {
  if (action === 'pause') return from === 'Running'
  if (action === 'safeStop') return from !== 'SafeStopped'
  return from !== 'Running'
}

/** Pure transition used by the UI and tests; no timer or synthetic production state. */
export function transitionOperationState(
  from: OperationState,
  action: OperationControlAction,
): OperationState {
  return canTransitionOperationState(from, action) ? NEXT_STATE[action] : from
}

export function operationStateReducer(
  current: OperationRuntime,
  event: OperationStateEvent,
): OperationRuntime {
  if (event.type === 'synchronize') return event.snapshot
  if (current.state === null || event.expectedRevision !== current.revision) return current
  const next = transitionOperationState(current.state, event.action)
  if (next === current.state) return current
  return { state: next, revision: current.revision + 1, updatedAt: event.updatedAt }
}

export function operationActionLabel(action: OperationControlAction): string {
  return action === 'pause' ? '全局暂停' : action === 'safeStop' ? '安全停止' : '恢复运行'
}

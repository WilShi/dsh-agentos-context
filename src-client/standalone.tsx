import React from 'react'
import { createRoot } from 'react-dom/client'
import { OperationsConsole } from './operations-console.tsx'
import { createContextApi } from './context-api.ts'
import { createOperationsConsoleApi } from './operations-api.ts'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const bridge = (window as Window & { agentosDesktop?: { rpc: (method: string, payload: unknown) => Promise<unknown>, close: () => Promise<void>, backup: () => Promise<Record<string, unknown>>, pickDirectories: (input: { scopeId: string, directoryIds: string[] }) => Promise<{ ticketId: string, expiresAt: number }> } }).agentosDesktop
if (!bridge) throw new Error('DESKTOP_BRIDGE_MISSING')
const rpc = { call: async (_base: string, method: string, payload: Record<string, unknown>) => bridge.rpc(method, payload) }
const contextApi = createContextApi(rpc as never)
const operationsApi = createOperationsConsoleApi(rpc as never, { directoryPicker: input => bridge.pickDirectories(input), backup: () => bridge.backup() })
const root = document.getElementById('root')
if (!root) throw new Error('DESKTOP_ROOT_MISSING')
createRoot(root).render(<OperationsConsole contextApi={contextApi} operationsApi={operationsApi} sessionId={'desktop-local' as SessionId} onClose={() => void bridge.close()} />)

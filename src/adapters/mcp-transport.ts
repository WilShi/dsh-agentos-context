import { ReadBuffer } from '@modelcontextprotocol/sdk/shared/stdio.js'
import { ErrorCode, JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'

type StdioInput = {
  on(event: string, listener: (value: any) => void): unknown
  off(event: string, listener: (value: any) => void): unknown
  listenerCount(event: string): number
  pause(): void
}
type StdioOutput = {
  write(value: string): boolean
  once(event: string, listener: () => void): unknown
}
function jsonRpcError(id: string | number | null, code: number, message: string, dataCode: string): JSONRPCMessage {
  return { jsonrpc: '2.0', id, error: { code, message, data: { code: dataCode } } } as unknown as JSONRPCMessage
}

/** Newline JSON-RPC with bounded input and non-echoing parse/schema errors. */
export class JsonLineStdioServerTransport implements Transport {
  onmessage?: Transport['onmessage']
  onclose?: Transport['onclose']
  onerror?: Transport['onerror']
  private readonly input: StdioInput
  private readonly output: StdioOutput
  private readonly readBuffer: ReadBuffer
  private started = false
  private closing = false
  constructor(input: StdioInput, output: StdioOutput, options?: { maxBufferSize?: number }) {
    this.input = input
    this.output = output
    this.readBuffer = new ReadBuffer({ maxBufferSize: options?.maxBufferSize })
  }
  private readonly onData = (chunk: any) => {
    try {
      this.readBuffer.append(chunk)
      this.processReadBuffer()
    } catch {
      void this.send(jsonRpcError(null, ErrorCode.InvalidRequest, 'Invalid Request', 'MESSAGE_TOO_LARGE'))
        .catch(() => {})
        .finally(() => { void this.close() })
    }
  }
  private readonly onInputError = (error: Error) => { this.onerror?.(error) }
  private processReadBuffer(): void {
    while (true) {
      try {
        const message = this.readBuffer.readMessage()
        if (message === null) break
        this.onmessage?.(message)
      } catch (error) {
        const parse = error instanceof SyntaxError
        void this.send(jsonRpcError(null, parse ? ErrorCode.ParseError : ErrorCode.InvalidRequest, parse ? 'Parse error' : 'Invalid Request', parse ? 'PARSE_ERROR' : 'INVALID_REQUEST')).catch(() => {})
      }
    }
  }
  async start(): Promise<void> {
    if (this.started) throw new Error('JSON-line stdio transport already started')
    this.started = true
    this.input.on('data', this.onData)
    this.input.on('error', this.onInputError)
  }
  async close(): Promise<void> {
    if (this.closing) return
    this.closing = true
    this.input.off('data', this.onData)
    this.input.off('error', this.onInputError)
    if (this.input.listenerCount('data') === 0) this.input.pause()
    this.readBuffer.clear()
    this.onclose?.()
  }
  async send(message: JSONRPCMessage): Promise<void> {
    const serialized = JSON.stringify(message) + '\n'
    if (this.output.write(serialized)) return
    await new Promise<void>(resolve => this.output.once('drain', resolve))
  }
}

/** Per-connection lifecycle and tool-name checks, before the SDK or adapter runs. */
export class McpLifecycleTransport implements Transport {
  onmessage?: Transport['onmessage']
  onclose?: Transport['onclose']
  onerror?: Transport['onerror']
  private readonly delegate: Transport
  private readonly knownTools: Set<string>
  private ready = false
  private initializeAcknowledged = false
  private initializationId: string | number | undefined
  constructor(delegate: Transport, options: { knownTools: Iterable<string> }) {
    this.delegate = delegate
    this.knownTools = new Set(options.knownTools)
  }
  get sessionId(): string | undefined { return (this.delegate as any).sessionId }
  async start(): Promise<void> {
    this.delegate.onmessage = (message, extra) => { void this.receive(message, extra) }
    this.delegate.onclose = () => { this.reset(); this.onclose?.() }
    this.delegate.onerror = error => { this.onerror?.(error) }
    await this.delegate.start()
  }
  async close(): Promise<void> { this.reset(); await this.delegate.close() }
  private reset(): void { this.ready = false; this.initializeAcknowledged = false; this.initializationId = undefined }
  private async reject(id: string | number, code: number, dataCode: string, message: string): Promise<void> {
    await this.delegate.send(jsonRpcError(id, code, message, dataCode))
  }
  private async receive(message: JSONRPCMessage, extra?: any): Promise<void> {
    const value: any = message as any
    const method = value?.method
    const hasId = value && Object.prototype.hasOwnProperty.call(value, 'id')
    const id = value?.id
    if (typeof method !== 'string') { this.onmessage?.(message, extra); return }
    if (method === 'notifications/initialized' && !hasId) {
      if (this.initializeAcknowledged) { this.ready = true; this.onmessage?.(message, extra) }
      return
    }
    if (hasId && method === 'initialize') {
      if (this.ready || this.initializeAcknowledged || this.initializationId !== undefined) {
        await this.reject(id, ErrorCode.InvalidRequest, this.initializationId !== undefined ? 'INITIALIZATION_IN_PROGRESS' : 'ALREADY_INITIALIZED', 'Initialization has already started or completed')
        return
      }
      this.initializationId = id
      this.onmessage?.(message, extra)
      return
    }
    if (hasId && method === 'ping') { this.onmessage?.(message, extra); return }
    if (!hasId && method === 'notifications/cancelled') {
      const requestId = value.params?.requestId
      // MCP forbids cancelling initialize; ignore it so the connection cannot deadlock.
      if (this.initializationId !== undefined && requestId === this.initializationId) return
      this.onmessage?.(message, extra)
      return
    }
    if (!this.ready) {
      if (hasId) await this.reject(id, ErrorCode.InvalidRequest, 'NOT_INITIALIZED', 'The MCP connection is not initialized')
      return
    }
    if (hasId && method === 'tools/call') {
      const name = value.params?.name
      if (typeof name !== 'string') { await this.reject(id, ErrorCode.InvalidParams, 'INVALID_TOOL_NAME', 'A tool name is required'); return }
      if (!this.knownTools.has(name)) { await this.reject(id, ErrorCode.InvalidParams, 'TOOL_NOT_FOUND', 'Unknown tool'); return }
    }
    this.onmessage?.(message, extra)
  }
  async send(message: JSONRPCMessage, options?: any): Promise<void> {
    const value: any = message as any
    const initializationResponse = this.initializationId !== undefined && value?.id === this.initializationId
    if (initializationResponse) {
      // InMemoryTransport can synchronously deliver notifications/initialized before send() resolves.
      this.initializeAcknowledged = Object.prototype.hasOwnProperty.call(value, 'result')
      this.initializationId = undefined
    }
    try { await this.delegate.send(message, options) }
    catch (error) {
      if (initializationResponse) this.initializeAcknowledged = false
      throw error
    }
  }
}

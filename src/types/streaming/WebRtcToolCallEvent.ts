import type { ToolSubtype } from '../toolCalling';

export interface WebRtcToolCallEventBase {
  event_uid: string; // Unique ID for this event
  session_id: string; // Session ID
  tool_call_id: string; //	Unique ID for this tool call event (from the LLM)
  tool_name: string; // The tool name (e.g., "redirect")
  tool_type: string; // The tool type (e.g., "client" or "server")
  tool_subtype?: ToolSubtype; // For server tools: "webhook", "rag" or "mcp" (a tool on an MCP server). New values can be added, so handle ones you don't know.
  arguments: Record<string, any>; // LLM-generated parameters for this tool call
  timestamp: string; // ISO timestamp when event was created
  timestamp_user_action: string; // ISO timestamp of user action that triggered this
  user_action_correlation_id: string; // Correlation ID for tracking
  used_outside_engine: boolean; // Always true for tool call events
}

export interface WebRtcToolCallStartedEvent extends WebRtcToolCallEventBase {}
export interface WebRtcToolCallCompletedEvent extends WebRtcToolCallEventBase {
  result: any;
  documents_accessed?: string[]; // List of file names accessed during the tool call, if applicable (RAG tools only)
}
export interface WebRtcToolCallFailedEvent extends WebRtcToolCallEventBase {
  error_message: string;
}

/** Known server tool subtypes. Keep arbitrary strings valid for future subtypes. */
export type ToolSubtype = 'webhook' | 'rag' | 'mcp' | (string & {});

// Event payloads
export interface ToolCallStartedPayload {
  eventUid: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  toolType: string;
  /**
   * For server tools: `"webhook"`, `"rag"` (knowledge) or `"mcp"` (a tool on
   * an MCP server). New values can be added, so handle ones you don't know.
   */
  toolSubtype?: ToolSubtype;
  arguments: Record<string, any>;
  timestamp: string;
  timestampUserAction: string;
  userActionCorrelationId: string;
}

export interface ToolCallCompletedPayload {
  eventUid: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  toolType: string;
  /**
   * For server tools: `"webhook"`, `"rag"` (knowledge) or `"mcp"` (a tool on
   * an MCP server). New values can be added, so handle ones you don't know.
   */
  toolSubtype?: ToolSubtype;
  result: any;
  executionTime: number; // ms
  timestamp: string;
  documentsAccessed?: string[]; // List of file names accessed during the tool call, if applicable (RAG tools only)
  timestampUserAction: string;
  userActionCorrelationId: string;
}

export interface ToolCallResultReceivedPayload {
  sessionId: string;
  toolCallId: string;
  result?: string;
  errorMessage?: string;
  userActionCorrelationId: string;
  timestampUserAction: string;
}

export interface ToolCallFailedPayload {
  eventUid: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  toolType: string;
  /**
   * For server tools: `"webhook"`, `"rag"` (knowledge) or `"mcp"` (a tool on
   * an MCP server). New values can be added, so handle ones you don't know.
   */
  toolSubtype?: ToolSubtype;
  errorMessage: string;
  executionTime: number; // ms
  timestamp: string;
  timestampUserAction: string;
  userActionCorrelationId: string;
}

export interface StartSessionResponse {
  sessionId: string;
  region?: string | null;
  engineHost: string;
  engineProtocol: string;
  signallingEndpoint: string;
  clientConfig: ClientConfigResponse;
}

export interface ClientConfigResponse {
  heartbeatIntervalSeconds: number;
  maxWsReconnectionAttempts: number;
  iceServers: RTCIceServer[];
  iceTransportPolicy?: RTCIceTransportPolicy;
  /**
   * Experimental and internal (ENGINE-39): present and true only when the
   * engine accepts the first offer as an HTTP POST. Absent means the WebSocket.
   */
  whipSignalling?: boolean;
}

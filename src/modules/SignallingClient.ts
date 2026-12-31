import { InternalEventEmitter, PublicEventEmitter } from '.';
import { ClientConnectionMilestoneRecorder } from '../lib/ConnectionMilestones';
import {
  AnamEvent,
  InternalEvent,
  SignalMessage,
  SignalMessageAction,
  SignallingClientOptions,
  ConnectionClosedCode,
  ApiGatewayConfig,
  AgentAudioInputPayload,
} from '../types';
import { TalkMessageStreamPayload } from '../types/signalling/TalkMessageStreamPayload';
import { HeartbeatMonitor } from './HeartbeatMonitor';
import { HeartbeatStats } from '../lib/HeartbeatStats';
import { HeartbeatPayload } from '../types/signalling/HeartbeatPayload';
import { SessionReadyPayload } from '../types/signalling/SessionReadyPayload';
import { TalkStreamInterruptedSignalMessage } from '../types/signalling/TalkStreamInterruptedSignalMessage';

const DEFAULT_HEARTBEAT_INTERVAL_SECONDS = 5;
const DEFAULT_WS_RECONNECTION_ATTEMPTS = 5;
const WEBSOCKET_STABLE_RECONNECTION_RESET_MS = 5000;
// Long enough to cover StreamingClient's full restart envelope:
// 3 attempts * (5s websocket-open wait + 3s restart watchdog) = 24s.
// With 100ms linear backoff this keeps signalling non-terminal for ~30s.
const ICE_RESTART_WS_RECONNECTION_ATTEMPTS = 24;
// Sockets that open but never answer a heartbeat mean the engine side is broken,
// not the network, so replacing them stops after this many in a row.
const MAX_UNANSWERED_HEARTBEAT_REPLACEMENTS =
  ICE_RESTART_WS_RECONNECTION_ATTEMPTS;
const API_GATEWAY_BACKEND_CLOSE_REASON_PREFIX = 'Backend WebSocket';

export class SignallingClient {
  private publicEventEmitter: PublicEventEmitter;
  private internalEventEmitter: InternalEventEmitter;
  private url: URL;
  private sessionId: string;
  private heartbeatIntervalSeconds: number;
  private maxWsReconnectionAttempts: number;
  private stopSignal = false;
  private sendingBuffer: SignalMessage[] = [];
  private wsConnectionAttempts = 0;
  private socket: WebSocket | null = null;
  private permanentlyClosed = false;
  // Until the first socket opens, talk chunks wait in sendingBuffer: the client can
  // resolve streamToVideoElement() before then, and nothing has been lost yet.
  private hasOpened = false;
  private iceRestartReconnectInProgress = false;
  // Set when a socket is replaced because a heartbeat went unanswered. That usually
  // means a network switch, so the reconnect gets the same retry headroom as an
  // ICE-restart reconnect until the new socket proves stable.
  private heartbeatReconnectInProgress = false;
  // Replacements since the last heartbeat answer. Opening a socket does not reset
  // it: only an answer proves the new socket works.
  private unansweredHeartbeatReplacements = 0;
  // Unknown until sessionready. Chunks sent before it are still tracked, since on an
  // engine that answers heartbeats they need confirming too.
  private engineSendsHeartbeatAcks: boolean | undefined = undefined;
  private heartBeatIntervalRef: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stableConnectionTimer: ReturnType<typeof setTimeout> | null = null;
  private apiGatewayConfig: ApiGatewayConfig | undefined;
  private connectionMilestones: ClientConnectionMilestoneRecorder | undefined;
  private heartbeatStats: HeartbeatStats;
  private heartbeat = new HeartbeatMonitor({
    sendHeartbeat: (seq) => this.sendHeartbeat(seq),
    onAckTimeout: (failedChunks) => this.onHeartbeatAckTimeout(failedChunks),
    onDeliveryFailed: (correlationId) =>
      this.onTalkStreamDeliveryFailed(correlationId),
    onRoundTrip: (ms) => {
      this.unansweredHeartbeatReplacements = 0;
      this.heartbeatStats.recordRoundTrip(ms);
    },
  });

  constructor(
    sessionId: string,
    options: SignallingClientOptions,
    publicEventEmitter: PublicEventEmitter,
    internalEventEmitter: InternalEventEmitter,
    apiGatewayConfig?: ApiGatewayConfig,
    connectionMilestones?: ClientConnectionMilestoneRecorder,
  ) {
    this.publicEventEmitter = publicEventEmitter;
    this.internalEventEmitter = internalEventEmitter;
    this.apiGatewayConfig = apiGatewayConfig;
    this.connectionMilestones = connectionMilestones;

    if (!sessionId) {
      throw new Error('Signalling Client: sessionId is required');
    }
    this.sessionId = sessionId;
    this.heartbeatStats = new HeartbeatStats(sessionId);

    const { heartbeatIntervalSeconds, maxWsReconnectionAttempts, url } =
      options;

    this.heartbeatIntervalSeconds =
      heartbeatIntervalSeconds || DEFAULT_HEARTBEAT_INTERVAL_SECONDS;

    this.maxWsReconnectionAttempts =
      maxWsReconnectionAttempts || DEFAULT_WS_RECONNECTION_ATTEMPTS;

    if (!url.baseUrl) {
      throw new Error('Signalling Client: baseUrl is required');
    }

    // Construct WebSocket URL (with or without API Gateway)
    if (this.apiGatewayConfig?.enabled && this.apiGatewayConfig?.baseUrl) {
      // Use API Gateway WebSocket URL
      const gatewayUrl = new URL(this.apiGatewayConfig.baseUrl);
      const wsPath = this.apiGatewayConfig.wsPath ?? '/ws';

      // Construct gateway WebSocket URL
      gatewayUrl.protocol = gatewayUrl.protocol.replace('http', 'ws');
      gatewayUrl.pathname = wsPath;
      this.url = gatewayUrl;

      // Construct the complete target WebSocket URL and pass it as a query parameter
      const httpProtocol = url.protocol || 'https';
      const targetProtocol = httpProtocol === 'http' ? 'ws' : 'wss';
      const httpUrl = `${httpProtocol}://${url.baseUrl}`;
      const targetWsPath = url.signallingPath ?? '/ws';

      // Build complete target URL
      const targetUrl = new URL(httpUrl);
      targetUrl.protocol = targetProtocol === 'ws' ? 'ws:' : 'wss:';
      if (url.port) {
        targetUrl.port = url.port;
      }
      targetUrl.pathname = targetWsPath;
      targetUrl.searchParams.append('session_id', sessionId);

      // Pass complete target URL as query parameter
      this.url.searchParams.append('target_url', targetUrl.href);
    } else {
      // Direct connection to Anam (original behavior)
      const httpProtocol = url.protocol || 'https';
      const initUrl = `${httpProtocol}://${url.baseUrl}`;
      this.url = new URL(initUrl);
      this.url.protocol = url.protocol === 'http' ? 'ws:' : 'wss:';
      if (url.port) {
        this.url.port = url.port;
      }
      this.url.pathname = url.signallingPath ?? '/ws';
      this.url.searchParams.append('session_id', sessionId);
    }
  }

  /**
   * The signalling URL with an http(s) scheme, for the SDP over HTTP offer POST
   * (ENGINE-39). It names the same engine route and session as the WebSocket.
   */
  public getSignallingHttpUrl(): string {
    const httpUrl = new URL(this.url.href);
    httpUrl.protocol = httpUrl.protocol === 'ws:' ? 'http:' : 'https:';
    return httpUrl.href;
  }

  public stop() {
    this.stopSignal = true;
    // Nothing sends these after a stop.
    this.sendingBuffer = [];
    this.heartbeat.clear();
    this.heartbeatStats.stop();
    this.closeSocket();
  }

  public connect(): WebSocket {
    this.clearReconnectTimer();
    this.clearStableConnectionTimer();
    this.connectionMilestones?.record('websocket_connecting', {
      attemptNumber: this.wsConnectionAttempts + 1,
    });
    const socket = new WebSocket(this.url.href);
    this.socket = socket;
    socket.onopen = () => {
      void this.onOpen(socket);
    };
    socket.onclose = (event) => {
      void this.onClose(socket, event);
    };
    socket.onerror = (event) => {
      this.onError(socket, event);
    };
    return socket;
  }

  /**
   * Force a fresh signalling socket for an ICE restart. A network switch can
   * leave the existing socket half-open (readyState stays OPEN with no 'close'
   * event), so a restart offer sent on it is silently dropped. Detach the stale
   * socket's handlers so its eventual close does not drive the reconnect backoff,
   * drop it, and open a new connection. While the new network path is still dead,
   * use an ICE-restart-specific retry budget so signalling does not terminally
   * close before StreamingClient's websocket-open wait can time out and retry.
   */
  public reconnectForIceRestart(): void {
    if (this.isPermanentlyClosed()) {
      return;
    }
    this.wsConnectionAttempts = 0;
    this.iceRestartReconnectInProgress = true;
    this.replaceSocket();
  }

  /**
   * Drop the current socket without letting its eventual close drive the reconnect
   * backoff, and open a new one. Used when the socket may be half-open: readyState
   * stays OPEN with no 'close' event, so writes on it are silently lost.
   */
  private replaceSocket(): void {
    this.clearReconnectTimer();
    if (this.socket) {
      this.socket.onopen = null;
      this.socket.onclose = null;
      this.socket.onerror = null;
      this.socket.onmessage = null;
      try {
        this.socket.close();
      } catch (err) {
        // A half-open socket may throw on close; the reconnect proceeds regardless.
        console.warn(
          'SignallingClient - replaceSocket: error closing stale socket',
          err,
        );
      }
      this.socket = null;
    }
    this.clearHeartbeatInterval();
    // Chunks written to the old socket can no longer be confirmed.
    this.heartbeat.reset();
    // A MESSAGE_DELIVERY_FAILED listener may have stopped the session.
    if (this.stopSignal) {
      return;
    }
    this.connect();
  }

  /**
   * Ends the ICE-restart reconnect episode: subsequent closes use the default
   * retry budget again. Called by StreamingClient when the restart succeeds,
   * is cancelled, or exhausts its attempts.
   */
  public endIceRestartReconnect(): void {
    this.iceRestartReconnectInProgress = false;
  }

  public isConnected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  public isPermanentlyClosed(): boolean {
    return this.permanentlyClosed || this.stopSignal;
  }

  public async sendOffer(
    localDescription: RTCSessionDescription,
    negotiatedSessionDataChannelId?: number,
  ) {
    const offerMessagePayload = {
      connectionDescription: localDescription,
      userUid: this.sessionId, // TODO: this should be renamed to session ID on the server
      ...(negotiatedSessionDataChannelId !== undefined && {
        negotiatedSessionDataChannelId,
      }),
    };
    const offerMessage: SignalMessage = {
      actionType: SignalMessageAction.OFFER,
      sessionId: this.sessionId,
      payload: offerMessagePayload,
    };
    this.sendSignalMessage(offerMessage);
  }

  public async sendIceCandidate(candidate: RTCIceCandidate) {
    const iceCandidateMessage: SignalMessage = {
      actionType: SignalMessageAction.ICE_CANDIDATE,
      sessionId: this.sessionId,
      payload: candidate.toJSON(),
    };
    this.sendSignalMessage(iceCandidateMessage);
  }

  private sendSignalMessage(message: SignalMessage) {
    if (!this.sendIfOpen(message)) {
      this.sendingBuffer.push(message);
    }
  }

  // Returns false when there is no open socket to write to, or the write throws.
  // OPEN is the browser's readyState, not proof the engine is reachable: a half-open socket
  // reports OPEN and accepts writes that never arrive. That is why talk-stream
  // chunks are also tracked until a heartbeat answer confirms them.
  private sendIfOpen(message: SignalMessage): boolean {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this.writeTo(socket, message);
    } catch (error) {
      console.error(
        'SignallingClient - sendIfOpen: error sending message',
        error,
      );
      return false;
    }
    return true;
  }

  private writeTo(socket: WebSocket, message: SignalMessage): void {
    const data = JSON.stringify(message);
    socket.send(data);
    if (
      message.actionType === SignalMessageAction.AGENT_AUDIO_INPUT ||
      message.actionType === SignalMessageAction.AGENT_AUDIO_INPUT_END
    ) {
      // Audio is base64, so its length in characters is its length in bytes.
      this.heartbeat.onAudioSent(data.length);
    }
  }

  public async sendTalkMessage(payload: TalkMessageStreamPayload) {
    const chatMessage: SignalMessage = {
      actionType: SignalMessageAction.TALK_STREAM_INPUT,
      sessionId: this.sessionId,
      payload: payload,
    };
    // The session was stopped on purpose, so there is nothing to report.
    if (this.stopSignal) {
      return;
    }
    // No socket opens after a terminal close, so the chunk can never be sent.
    if (this.permanentlyClosed) {
      this.onTalkStreamDeliveryFailed(payload.correlationId);
      return;
    }
    // An engine that never answers heartbeats would fail every tracked chunk, so
    // chunks go out as before.
    if (this.engineSendsHeartbeatAcks === false) {
      this.sendSignalMessage(chatMessage);
      return;
    }
    // Sent and tracked when the first socket opens.
    if (!this.hasOpened) {
      this.sendingBuffer.push(chatMessage);
      return;
    }
    // Never resent. Once a socket has opened, a chunk fails its stream at once when
    // there is no open socket, or when the socket has an overdue heartbeat and is
    // probably dead. Otherwise it is tracked until a heartbeat answer confirms it.
    const suspect =
      this.engineSendsHeartbeatAcks === true && this.heartbeat.isSuspect();
    if (!suspect && this.sendIfOpen(chatMessage)) {
      this.heartbeat.trackChunk(payload.correlationId);
    } else {
      if (suspect) {
        this.heartbeatStats.recordRefusedChunk();
      }
      this.onTalkStreamDeliveryFailed(payload.correlationId);
    }
  }

  public sendAgentAudioInput(payload: AgentAudioInputPayload): void {
    const message: SignalMessage = {
      actionType: SignalMessageAction.AGENT_AUDIO_INPUT,
      sessionId: this.sessionId,
      payload: payload,
    };
    this.sendSignalMessage(message);
  }

  public sendAgentAudioInputEnd(): void {
    const message: SignalMessage = {
      actionType: SignalMessageAction.AGENT_AUDIO_INPUT_END,
      sessionId: this.sessionId,
      payload: {},
    };
    this.sendSignalMessage(message);
  }

  private closeSocket() {
    this.clearReconnectTimer();
    this.clearStableConnectionTimer();
    this.iceRestartReconnectInProgress = false;
    this.heartbeatReconnectInProgress = false;
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
    this.clearHeartbeatInterval();
  }

  private async onOpen(socket: WebSocket): Promise<void> {
    if (this.socket !== socket) {
      return;
    }
    try {
      this.connectionMilestones?.record('websocket_open', {
        attemptNumber: this.wsConnectionAttempts + 1,
      });
      // Keep iceRestartReconnectInProgress (the extended retry budget) until
      // StreamingClient ends the episode: a socket that opens briefly and drops
      // again mid-restart must not fall back to the short default budget.
      this.scheduleStableConnectionReset(socket);
      this.heartbeatStats.start();
      this.hasOpened = true;
      this.flushSendingBuffer();
      socket.onmessage = this.onMessage.bind(this);
      this.startSendingHeartBeats();
      this.internalEventEmitter.emit(InternalEvent.WEB_SOCKET_OPEN);
    } catch (e) {
      console.error('SignallingClient - onOpen: error in onOpen', e);
      // Closed before any failure is reported, so a listener cannot write a new
      // chunk to this socket.
      this.permanentlyClosed = true;
      this.closeSocket();
      this.heartbeat.reset();
      this.failBufferedTalkChunks();
      // A MESSAGE_DELIVERY_FAILED listener may have stopped the session.
      if (this.stopSignal) {
        return;
      }
      this.heartbeatStats.stop();
      this.publicEventEmitter.emit(
        AnamEvent.CONNECTION_CLOSED,
        ConnectionClosedCode.SIGNALLING_CLIENT_CONNECTION_FAILURE,
      );
    }
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearStableConnectionTimer() {
    if (this.stableConnectionTimer) {
      clearTimeout(this.stableConnectionTimer);
      this.stableConnectionTimer = null;
    }
  }

  private clearHeartbeatInterval() {
    if (this.heartBeatIntervalRef) {
      clearInterval(this.heartBeatIntervalRef);
      this.heartBeatIntervalRef = null;
    }
  }

  private scheduleStableConnectionReset(socket: WebSocket) {
    this.clearStableConnectionTimer();
    this.stableConnectionTimer = setTimeout(() => {
      this.stableConnectionTimer = null;
      if (this.socket === socket && socket.readyState === WebSocket.OPEN) {
        this.wsConnectionAttempts = 0;
        this.heartbeatReconnectInProgress = false;
      }
    }, WEBSOCKET_STABLE_RECONNECTION_RESET_MS);
  }

  private async onClose(socket: WebSocket, event?: CloseEvent) {
    if (this.socket !== socket) {
      return;
    }
    this.clearStableConnectionTimer();
    this.clearHeartbeatInterval();
    this.connectionMilestones?.record('websocket_closed', {
      attemptNumber: this.wsConnectionAttempts + 1,
      closeCode: event?.code,
      closeReason: event?.reason,
      wasClean: event?.wasClean,
    });
    this.wsConnectionAttempts += 1;
    if (this.stopSignal) {
      return;
    }
    // Chunks written to this socket can no longer be confirmed.
    this.heartbeat.reset();
    // A MESSAGE_DELIVERY_FAILED listener may have stopped the session.
    if (this.stopSignal) {
      return;
    }
    const maxReconnectionAttempts = this.getMaxReconnectionAttempts(event);
    if (
      this.shouldRetryCloseEvent(event) &&
      this.wsConnectionAttempts <= maxReconnectionAttempts
    ) {
      const retryDelayMs = 100 * this.wsConnectionAttempts;
      this.connectionMilestones?.record('websocket_retry_scheduled', {
        attemptNumber: this.wsConnectionAttempts + 1,
        delayMs: retryDelayMs,
      });
      this.socket = null;
      this.clearReconnectTimer();
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, retryDelayMs);
    } else {
      this.closePermanently({
        failureStage: 'websocket',
        closeCode: event?.code,
        closeReason: event?.reason,
      });
    }
  }

  private closePermanently(
    failureTags: Record<string, string | number | undefined>,
  ) {
    this.clearReconnectTimer();
    this.clearHeartbeatInterval();
    this.connectionMilestones?.publishFailure(failureTags);
    this.iceRestartReconnectInProgress = false;
    this.heartbeatReconnectInProgress = false;
    this.permanentlyClosed = true;
    this.failBufferedTalkChunks();
    // A MESSAGE_DELIVERY_FAILED listener may have stopped the session.
    if (this.stopSignal) {
      return;
    }
    this.heartbeatStats.stop();
    this.publicEventEmitter.emit(
      AnamEvent.CONNECTION_CLOSED,
      ConnectionClosedCode.SIGNALLING_CLIENT_CONNECTION_FAILURE,
    );
  }

  private getMaxReconnectionAttempts(event?: CloseEvent): number {
    if (
      !(
        this.iceRestartReconnectInProgress || this.heartbeatReconnectInProgress
      ) ||
      this.isApiGatewayBackendClose(event)
    ) {
      return this.maxWsReconnectionAttempts;
    }

    return Math.max(
      this.maxWsReconnectionAttempts,
      ICE_RESTART_WS_RECONNECTION_ATTEMPTS,
    );
  }

  private shouldRetryCloseEvent(event?: CloseEvent): boolean {
    // Dev Cloudflare workers use 1008 for backend 401/403. That is a policy
    // failure rather than a transient network close, so retrying just hammers
    // the edge with requests that cannot succeed.
    return !(this.isApiGatewayBackendClose(event) && event?.code === 1008);
  }

  private isApiGatewayBackendClose(event?: CloseEvent): boolean {
    return (
      this.apiGatewayConfig?.enabled === true &&
      typeof event?.reason === 'string' &&
      event.reason.startsWith(API_GATEWAY_BACKEND_CLOSE_REASON_PREFIX)
    );
  }

  private onError(socket: WebSocket, event: Event) {
    if (this.stopSignal || this.socket !== socket) {
      return;
    }
    this.connectionMilestones?.record('websocket_error', {
      eventType: event.type,
    });
    console.error('SignallingClient - onError: ', event);
  }

  // Takes messages off one at a time, because a stream can fail part way through, and
  // that removes its remaining chunks from the buffer.
  private flushSendingBuffer() {
    while (
      this.sendingBuffer.length > 0 &&
      this.socket?.readyState === WebSocket.OPEN
    ) {
      const message = this.sendingBuffer[0];
      this.writeTo(this.socket, message);
      // Only once written, so a chunk whose write throws is still failed.
      this.sendingBuffer.shift();
      if (message.actionType === SignalMessageAction.TALK_STREAM_INPUT) {
        this.heartbeat.trackChunk(
          (message.payload as TalkMessageStreamPayload).correlationId,
        );
      }
    }
  }

  // No socket will open to send them, so their streams fail.
  private failBufferedTalkChunks() {
    const correlationIds = new Set<string>();
    this.sendingBuffer = this.sendingBuffer.filter((message) => {
      if (message.actionType !== SignalMessageAction.TALK_STREAM_INPUT) {
        return true;
      }
      correlationIds.add(
        (message.payload as TalkMessageStreamPayload).correlationId,
      );
      return false;
    });
    correlationIds.forEach((correlationId) =>
      this.onTalkStreamDeliveryFailed(correlationId),
    );
  }

  private sendHeartbeat(seq: number): boolean {
    const payload: HeartbeatPayload = { seq };
    return this.sendIfOpen({
      actionType: SignalMessageAction.HEARTBEAT,
      sessionId: this.sessionId,
      payload,
    });
  }

  private onHeartbeatAckTimeout(failedChunks: boolean) {
    // Before sessionready the engine may be an older one that never answers, so
    // missing answers only justify a new socket when chunks failed for want of one.
    if (this.engineSendsHeartbeatAcks === undefined && !failedChunks) {
      return;
    }
    // Only an OPEN socket that swallowed the heartbeat needs replacing; one that is
    // not OPEN is already closing, and its close opens the next socket.
    if (this.isPermanentlyClosed() || !this.isConnected()) {
      return;
    }
    this.heartbeatStats.recordHeartbeatTimeout();
    if (
      this.unansweredHeartbeatReplacements >=
      MAX_UNANSWERED_HEARTBEAT_REPLACEMENTS
    ) {
      console.error(
        'SignallingClient - heartbeats are still not answered after replacing the signalling socket; closing',
      );
      this.closeSocket();
      this.heartbeat.reset();
      // A MESSAGE_DELIVERY_FAILED listener may have stopped the session.
      if (this.stopSignal) {
        return;
      }
      this.closePermanently({ failureStage: 'websocket_heartbeat' });
      return;
    }
    console.warn(
      'SignallingClient - heartbeat was not answered; replacing signalling socket',
    );
    this.unansweredHeartbeatReplacements += 1;
    this.heartbeatReconnectInProgress = true;
    this.replaceSocket();
  }

  private onTalkStreamDeliveryFailed(correlationId: string) {
    // A listener for an earlier stream in the same batch may have stopped the session.
    if (this.stopSignal) {
      return;
    }
    // The stream has failed, so its earlier chunks must not fail it again later.
    this.heartbeat.drop(correlationId);
    // Nor must its queued ones be sent.
    this.sendingBuffer = this.sendingBuffer.filter(
      (message) =>
        message.actionType !== SignalMessageAction.TALK_STREAM_INPUT ||
        (message.payload as TalkMessageStreamPayload).correlationId !==
          correlationId,
    );
    this.heartbeatStats.recordFailedStream();
    this.internalEventEmitter.emit(
      InternalEvent.TALK_STREAM_DELIVERY_FAILED,
      correlationId,
    );
    // This can run on the path that emits CONNECTION_CLOSED, so a throwing
    // listener must not stop the session from reporting that it closed.
    try {
      this.publicEventEmitter.emit(AnamEvent.MESSAGE_DELIVERY_FAILED, {
        messageType: 'talkStream',
        correlationId,
      });
    } catch (error) {
      console.error(
        'SignallingClient - MESSAGE_DELIVERY_FAILED listener threw',
        error,
      );
    }
  }

  private onSessionReady(payload: SignalMessage['payload']) {
    this.engineSendsHeartbeatAcks =
      typeof payload === 'object' &&
      payload !== null &&
      (payload as SessionReadyPayload).sendsHeartbeatAcks === true;
    if (!this.engineSendsHeartbeatAcks) {
      // Heartbeats will never be answered; waiting on them would only replace a
      // healthy socket and report false delivery failures.
      this.heartbeat.disable();
    }
  }

  private async onMessage(event: MessageEvent) {
    const message: SignalMessage = JSON.parse(event.data);
    if (
      message.actionType === SignalMessageAction.HEARTBEAT &&
      typeof (message.payload as HeartbeatPayload)?.seq === 'number'
    ) {
      this.heartbeat.onAck((message.payload as HeartbeatPayload).seq);
      return;
    }
    if (message.actionType === SignalMessageAction.TALK_STREAM_INTERRUPTED) {
      // The engine discards an interrupted stream, so its chunks must not be
      // reported as failed.
      const { correlationId } =
        message.payload as TalkStreamInterruptedSignalMessage;
      this.heartbeat.drop(correlationId);
    }
    if (message.actionType === SignalMessageAction.SESSION_READY) {
      this.onSessionReady(message.payload);
    }
    this.internalEventEmitter.emit(
      InternalEvent.SIGNAL_MESSAGE_RECEIVED,
      message,
    );
  }

  private startSendingHeartBeats() {
    if (!this.socket) {
      throw new Error(
        'SignallingClient - startSendingHeartBeats: socket is null',
      );
    }
    if (this.heartBeatIntervalRef) {
      console.warn(
        'SignallingClient - startSendingHeartBeats: heartbeat interval already set',
      );
    }
    // send a heartbeat message every heartbeatIntervalSeconds
    const heartbeatInterval = this.heartbeatIntervalSeconds * 1000;
    this.heartBeatIntervalRef = setInterval(() => {
      if (this.stopSignal) {
        return;
      }
      this.heartbeat.beat();
    }, heartbeatInterval);
  }
}

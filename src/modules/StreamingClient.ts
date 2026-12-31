import {
  ClientMetricMeasurement,
  createRTCStatsReport,
  sendClientMetric,
} from '../lib/ClientMetrics';
import { ClientConnectionMilestoneRecorder } from '../lib/ConnectionMilestones';
import { SessionDataChannelNegotiation } from '../lib/sessionDataChannel';
import {
  buildInputAudioConstraints,
  InputAudioCapturePath,
  reportInputAudioSettings,
} from '../lib/InputAudioCapture';
import {
  EngineApiRestClient,
  InternalEventEmitter,
  PublicEventEmitter,
  SignallingClient,
} from '../modules';
import {
  AnamEvent,
  ApiGatewayConfig,
  AgentAudioInputConfig,
  AudioPermissionState,
  ConnectionClosedCode,
  DataChannelMessage,
  InputAudioState,
  InternalEvent,
  InternalEventCallbacks,
  SignalMessage,
  SignalMessageAction,
  StreamingClientOptions,
  WebRtcClientToolEvent,
  WebRtcDirectorNoteCueAppliedEvent,
  WebRtcPersonaConfigUpdateAppliedEvent,
  WebRtcTextMessageEvent,
  WebRtcReasoningTextMessageEvent,
} from '../types';
import { AgentAudioInputStream } from '../types/AgentAudioInputStream';
import { ToolCallResultReceivedPayload } from '../types/toolCalling/ToolCallPayload';
import { TalkMessageStream } from '../types/TalkMessageStream';
import { TalkMessageStreamRegistry } from './TalkMessageStreamRegistry';
import { TalkStreamInterruptedSignalMessage } from '../types/signalling/TalkStreamInterruptedSignalMessage';
import {
  WebRtcToolCallCompletedEvent,
  WebRtcToolCallFailedEvent,
  WebRtcToolCallStartedEvent,
} from '../types/streaming/WebRtcToolCallEvent';
import { ToolCallManager } from './ToolCallManager';

const SUCCESS_METRIC_POLLING_TIMEOUT_MS = 15000; // After this time we will stop polling for the first frame and consider the session a failure.
const STATS_COLLECTION_INTERVAL_MS = 5000;
const ICE_CANDIDATE_POOL_SIZE = 2; // Optimisation to speed up connection time
const MAX_ICE_RESTART_ATTEMPTS = 3;
const ICE_DISCONNECTED_GRACE_MS = 2000;
const ICE_RESTART_WATCHDOG_MS = 3000;
const ENSURE_WS_OPEN_TIMEOUT_MS = 5000;

// How the first offer reached the engine (ENGINE-39):
// - 'ws': the WebSocket offer, the default and the fallback;
// - 'http_pending': the HTTP offer is in flight;
// - 'http': the engine answered the HTTP offer.
type SignallingPath = 'ws' | 'http_pending' | 'http';
const MEDIA_FAILURE_REASON_CODES = new Set([
  'user_never_established_webrtc_connection',
  'webrtc_dtls_failed',
  'webrtc_connection_lost',
]);

export class StreamingClient {
  private publicEventEmitter: PublicEventEmitter;
  private internalEventEmitter: InternalEventEmitter;
  private talkStreams: TalkMessageStreamRegistry;
  private signallingClient: SignallingClient;
  private engineApiRestClient: EngineApiRestClient;
  private iceServers: RTCIceServer[];
  private iceTransportPolicy: RTCIceTransportPolicy | undefined;
  private rtcConfiguration: RTCConfiguration | undefined;
  private apiGatewayConfig: ApiGatewayConfig | undefined;
  private sdpOverHttp: boolean;
  private peerConnection: RTCPeerConnection | null = null;
  private connectionEstablishedEmitted = false;
  private connectionClosedEmitted = false;
  private iceRestartInProgress = false;
  private iceRestartAttempts = 0;
  private iceRestartAwaitedAnswer = false;
  // Restart-episode telemetry (see sendIceRestartMetric). null = no episode.
  private iceRestartEpisodeStartMs: number | null = null;
  private iceRestartEpisodeTrigger: string | null = null;
  private iceRestartStopped = false; // set on shutdown; halts all restart activity
  private iceDisconnectedGraceTimer: ReturnType<typeof setTimeout> | null =
    null;
  private iceRestartWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingWsOpenListener: (() => void) | null = null;
  private pendingWsOpenTimeout: ReturnType<typeof setTimeout> | null = null;
  private pendingWsOpenReject: ((reason?: unknown) => void) | null = null;
  private connectionReceivedAnswer = false;
  private remoteIceCandidateBuffer: RTCIceCandidate[] = [];

  // While a re-offer is being minted and sent, local candidates are buffered here
  // so they reach the server AFTER the restart offer (which carries the new ICE
  // credentials); otherwise the engine adds them against the old generation and
  // drops them. null = not buffering (normal path).
  private iceRestartCandidateBuffer: RTCIceCandidate[] | null = null;
  private readonly removeInternalListeners: (() => void)[] = [];
  private inputAudioStream: MediaStream | null = null;
  // True while inputAudioStream is one the caller passed in. The caller may use
  // its tracks elsewhere, so the SDK never stops them.
  private inputAudioIsCallers = false;
  // What `enabled` was on each of the caller's tracks before the SDK muted it.
  private readonly callerTracksMuted = new Map<MediaStreamTrack, boolean>();
  private dataChannel: RTCDataChannel | null = null;
  private sessionDataChannelNegotiation: SessionDataChannelNegotiation | null =
    null;
  private videoElement: HTMLVideoElement | null = null;
  private videoStream: MediaStream | null = null;
  private audioStream: MediaStream | null = null;
  private inputAudioState: InputAudioState = {
    isMuted: false,
    permissionState: AudioPermissionState.NOT_REQUESTED,
  };
  private audioDeviceId: string | undefined;
  private disableInputAudio: boolean;
  private successMetricPoller: ReturnType<typeof setInterval> | null = null;
  private successMetricFired = false;
  private readonly sessionId: string;
  // SESSION_READY is a one-time milestone per session. A server may re-send
  // it after the signalling WebSocket reconnects, in case the first copy was
  // lost with the old socket; apps only ever see it once.
  private sessionReadyEmitted = false;
  private showPeerConnectionStatsReport: boolean = false;
  private peerConnectionStatsReportOutputFormat: 'console' | 'json' = 'console';
  private statsCollectionInterval: ReturnType<typeof setInterval> | null = null;
  private agentAudioInputStream: AgentAudioInputStream | null = null;
  private toolCallManager: ToolCallManager;
  private connectionMilestones: ClientConnectionMilestoneRecorder | undefined;
  private firstLocalIceCandidateSent = false;
  private firstRemoteIceCandidateReceived = false;
  private firstRemoteIceCandidateApplied = false;
  private connectionEstablishedMilestoneRecorded = false;
  private signallingPath: SignallingPath = 'ws';
  // Set once the engine answers the HTTP offer, until an ICE restart.
  private trickleRelayCandidatesOnly = false;

  constructor(
    sessionId: string,
    options: StreamingClientOptions,
    publicEventEmitter: PublicEventEmitter,
    internalEventEmitter: InternalEventEmitter,
    toolCallManager: ToolCallManager,
    connectionMilestones?: ClientConnectionMilestoneRecorder,
  ) {
    this.sessionId = sessionId;
    this.publicEventEmitter = publicEventEmitter;
    this.internalEventEmitter = internalEventEmitter;
    this.toolCallManager = toolCallManager;
    this.connectionMilestones = connectionMilestones;
    this.apiGatewayConfig = options.apiGateway;
    this.sdpOverHttp = options.sdpOverHttp === true;
    // initialize input audio state
    const { inputAudio } = options;
    this.inputAudioState = inputAudio.inputAudioState;
    if (options.inputAudio.userProvidedMediaStream) {
      this.inputAudioStream = options.inputAudio.userProvidedMediaStream;
      this.inputAudioIsCallers = true;
    }
    this.disableInputAudio = options.inputAudio.disableInputAudio === true;
    // Registered before onSignalMessage, so a stream is already INTERRUPTED when
    // the public TALK_STREAM_INTERRUPTED event fires.
    this.talkStreams = new TalkMessageStreamRegistry(this.internalEventEmitter);
    // register event handlers
    this.listenUntilShutdown(
      InternalEvent.WEB_SOCKET_OPEN,
      this.onSignallingClientConnected.bind(this),
    );
    this.listenUntilShutdown(
      InternalEvent.SIGNAL_MESSAGE_RECEIVED,
      this.onSignalMessage.bind(this),
    );
    this.listenUntilShutdown(
      InternalEvent.WEBRTC_TOOL_CALL_STARTED_EVENT_RECEIVED,
      this.toolCallManager.processToolCallStartedEvent.bind(
        this.toolCallManager,
      ),
    );
    this.listenUntilShutdown(
      InternalEvent.WEBRTC_TOOL_CALL_COMPLETED_EVENT_RECEIVED,
      this.toolCallManager.processToolCallCompletedEvent.bind(
        this.toolCallManager,
      ),
    );
    this.listenUntilShutdown(
      InternalEvent.WEBRTC_TOOL_CALL_FAILED_EVENT_RECEIVED,
      this.toolCallManager.processToolCallFailedEvent.bind(
        this.toolCallManager,
      ),
    );
    this.listenUntilShutdown(
      InternalEvent.TOOL_CALL_RESULT_READY,
      this.onToolCallResultReceived.bind(this),
    );
    // set ice servers
    this.iceServers = options.iceServers;
    this.iceTransportPolicy = options.iceTransportPolicy;
    this.rtcConfiguration = options.rtcConfiguration;
    // initialize signalling client
    this.signallingClient = new SignallingClient(
      sessionId,
      options.signalling,
      this.publicEventEmitter,
      this.internalEventEmitter,
      this.apiGatewayConfig,
      this.connectionMilestones,
      () => this.onSignallingClosedPermanently(),
    );
    // initialize engine API client
    this.engineApiRestClient = new EngineApiRestClient(
      options.engine.baseUrl,
      sessionId,
      this.apiGatewayConfig,
    );
    this.audioDeviceId = options.inputAudio.audioDeviceId;
    this.showPeerConnectionStatsReport =
      options.metrics?.showPeerConnectionStatsReport ?? false;
    this.peerConnectionStatsReportOutputFormat =
      options.metrics?.peerConnectionStatsReportOutputFormat ?? 'console';
  }

  // The internal emitter belongs to AnamClient and outlives this session. A
  // listener left on it would react to the next session's events: open a second
  // peer connection, and report every message and tool call again.
  private listenUntilShutdown<K extends InternalEvent>(
    event: K,
    callback: InternalEventCallbacks[K],
  ) {
    this.internalEventEmitter.addListener(event, callback);
    this.removeInternalListeners.push(() =>
      this.internalEventEmitter.removeListener(event, callback),
    );
  }

  private onInputAudioStateChange(
    oldState: InputAudioState,
    newState: InputAudioState,
  ) {
    // changed microphone mute state
    if (oldState.isMuted !== newState.isMuted) {
      this.applyInputAudioMute();
    }
  }

  // Disables the tracks rather than detaching them: a disabled track still
  // sends silence. Without any audio the engine can't tell that the user stopped
  // talking, and it ends an ElevenLabs agent session that never received any.
  private applyInputAudioMute() {
    const { isMuted } = this.inputAudioState;
    this.inputAudioStream?.getAudioTracks().forEach((track) => {
      if (this.inputAudioIsCallers) {
        if (!isMuted) {
          this.callerTracksMuted.delete(track);
        } else if (!this.callerTracksMuted.has(track)) {
          this.callerTracksMuted.set(track, track.enabled);
        }
      }
      track.enabled = !isMuted;
    });
  }

  // Undoes a mute on the caller's tracks, except one that is still attached to
  // the connection: enabling that would send the user's voice while muted.
  private restoreCallerTracks() {
    const senders = this.peerConnection?.getSenders() ?? [];
    this.callerTracksMuted.forEach((enabled, track) => {
      if (senders.some((sender) => sender.track === track)) {
        return;
      }
      track.enabled = enabled;
      this.callerTracksMuted.delete(track);
    });
  }

  private stopOwnInputAudio() {
    if (!this.inputAudioIsCallers) {
      this.inputAudioStream?.getTracks().forEach((track) => track.stop());
    }
  }

  private startStatsCollection() {
    if (this.statsCollectionInterval) {
      return;
    }

    // Send stats every STATS_COLLECTION_INTERVAL_MS seconds
    this.statsCollectionInterval = setInterval(async () => {
      if (
        !this.peerConnection ||
        !this.dataChannel ||
        this.dataChannel.readyState !== 'open'
      ) {
        return;
      }

      try {
        const stats = await this.peerConnection.getStats();
        this.sendClientSideMetrics(stats);
      } catch (error) {
        console.error('Failed to collect and send stats:', error);
      }
    }, STATS_COLLECTION_INTERVAL_MS);
  }

  private sendClientSideMetrics(stats: RTCStatsReport) {
    stats.forEach((report: RTCStats) => {
      // Process inbound-rtp stats for both video and audio
      if (report.type === 'inbound-rtp') {
        const metrics = {
          message_type: 'remote_rtp_stats',
          data: report,
        };

        // Send the metrics via data channel
        if (this.dataChannel && this.dataChannel.readyState === 'open') {
          this.dataChannel.send(JSON.stringify(metrics));
        }
      }
    });
  }

  private recordSessionSuccess(detectionMethod: string) {
    if (this.successMetricFired) {
      return;
    }

    this.successMetricFired = true;
    this.connectionMilestones?.record('first_video_frame', {
      detectionMethod,
    });
    this.connectionMilestones?.recordSessionSuccess({ detectionMethod });
    sendClientMetric(
      ClientMetricMeasurement.CLIENT_METRIC_MEASUREMENT_SESSION_SUCCESS,
      '1',
      { detectionMethod },
    );
  }

  private startSuccessMetricPolling() {
    if (this.successMetricPoller || this.successMetricFired) {
      return;
    }

    const timeoutId = setTimeout(() => {
      if (this.successMetricPoller) {
        this.connectionMilestones?.record('first_video_frame_timeout', {
          timeoutMs: SUCCESS_METRIC_POLLING_TIMEOUT_MS,
        });
        this.connectionMilestones?.publishFailure({
          failureStage: 'first_video_frame',
          timeoutMs: SUCCESS_METRIC_POLLING_TIMEOUT_MS,
        });
        console.warn(
          'No video frames received, there is a problem with the connection.',
        );
        clearInterval(this.successMetricPoller);
        this.successMetricPoller = null;
      }
    }, SUCCESS_METRIC_POLLING_TIMEOUT_MS);

    this.successMetricPoller = setInterval(async () => {
      if (!this.peerConnection || this.successMetricFired) {
        if (this.successMetricPoller) {
          clearInterval(this.successMetricPoller);
        }
        clearTimeout(timeoutId);
        return;
      }

      try {
        const stats = await this.peerConnection.getStats();

        let videoDetected = false;
        let detectionMethod = null;

        stats.forEach((report) => {
          // Find the report for inbound video
          if (report.type === 'inbound-rtp' && report.kind === 'video') {
            // Method 1: Try framesDecoded (most reliable when available)
            if (
              report.framesDecoded !== undefined &&
              report.framesDecoded > 0
            ) {
              videoDetected = true;
              detectionMethod = 'framesDecoded';
            } else if (
              report.framesReceived !== undefined &&
              report.framesReceived > 0
            ) {
              videoDetected = true;
              detectionMethod = 'framesReceived';
            } else if (
              report.bytesReceived > 0 &&
              report.packetsReceived > 0 &&
              // Additional check: ensure we've received enough data for actual video
              report.bytesReceived > 100000 // rough threshold
            ) {
              videoDetected = true;
              detectionMethod = 'bytesReceived';
            }
          }
        });
        if (videoDetected && !this.successMetricFired) {
          this.recordSessionSuccess(detectionMethod ?? 'unknown');
          if (this.successMetricPoller) {
            clearInterval(this.successMetricPoller);
          }
          clearTimeout(timeoutId);
          this.successMetricPoller = null;
        }
      } catch (error) {}
    }, 500);
  }

  public muteInputAudio(): InputAudioState {
    const oldAudioState: InputAudioState = this.inputAudioState;
    const newAudioState: InputAudioState = {
      ...this.inputAudioState,
      isMuted: true,
    };
    this.inputAudioState = newAudioState;
    this.onInputAudioStateChange(oldAudioState, newAudioState);
    return this.inputAudioState;
  }

  public unmuteInputAudio(): InputAudioState {
    const oldAudioState: InputAudioState = this.inputAudioState;
    const newAudioState: InputAudioState = {
      ...this.inputAudioState,
      isMuted: false,
    };
    this.inputAudioState = newAudioState;
    this.onInputAudioStateChange(oldAudioState, newAudioState);
    return this.inputAudioState;
  }

  public getInputAudioState(): InputAudioState {
    return this.inputAudioState;
  }

  public getPeerConnection(): RTCPeerConnection | null {
    return this.peerConnection;
  }

  public async changeAudioInputDevice(deviceId: string): Promise<void> {
    if (!this.peerConnection) {
      throw new Error(
        'StreamingClient - changeAudioInputDevice: peer connection is not initialized. Start streaming first.',
      );
    }

    if (!deviceId?.trim()) {
      throw new Error(
        'StreamingClient - changeAudioInputDevice: a non-empty deviceId is required',
      );
    }
    const normalizedDeviceId = deviceId.trim();

    // Store the current mute state to preserve it
    const wasMuted = this.inputAudioState.isMuted;

    try {
      // Release the current microphone, unless the caller provided it
      this.stopOwnInputAudio();

      // Request new audio stream with the new device ID
      const audioConstraints = buildInputAudioConstraints(normalizedDeviceId);

      const inputAudioStream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
      });

      // The session may have stopped while the device was opening. Release
      // the new stream instead of keeping a microphone open after shutdown.
      if (this.iceRestartStopped || !this.peerConnection) {
        inputAudioStream.getTracks().forEach((track) => track.stop());
        throw new Error('the session stopped while the device was opening');
      }
      this.inputAudioStream = inputAudioStream;
      this.inputAudioIsCallers = false;

      // Update the stored device ID
      this.audioDeviceId = normalizedDeviceId;

      // Replace the audio track in the peer connection
      await this.setupAudioTrack('device_change');
      this.restoreCallerTracks();

      // Restore the mute state
      if (wasMuted) {
        this.applyInputAudioMute();
      }

      // Emit event to notify that the device has changed
      this.publicEventEmitter.emit(
        AnamEvent.INPUT_AUDIO_DEVICE_CHANGED,
        normalizedDeviceId,
      );
    } catch (error) {
      // A switch that finishes after shutdown is expected, not a failure.
      if (!this.iceRestartStopped) {
        console.error('Failed to change audio input device:', error);
      }
      throw new Error(
        `StreamingClient - changeAudioInputDevice: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  public getInputAudioStream(): MediaStream | null {
    return this.inputAudioStream;
  }

  public getVideoStream(): MediaStream | null {
    return this.videoStream;
  }

  public getAudioStream(): MediaStream | null {
    return this.audioStream;
  }

  private onToolCallResultReceived(
    payload: ToolCallResultReceivedPayload,
  ): void {
    const message: Record<string, string> = {
      session_id: payload.sessionId,
      message_type: 'tool_result',
      tool_call_id: payload.toolCallId,
      user_action_correlation_id: payload.userActionCorrelationId,
      timestamp_user_action: payload.timestampUserAction,
    };

    if (payload.result !== undefined) {
      message.result = payload.result;
    }

    if (payload.errorMessage) {
      message.error = payload.errorMessage;
    }

    this.sendDataMessage(JSON.stringify(message));
  }

  public sendDataMessage(message: string): boolean {
    if (this.dataChannel && this.dataChannel.readyState === 'open') {
      this.dataChannel.send(message);
      return true;
    }
    return false;
  }

  public setMediaStreamTargetById(videoElementId: string) {
    // set up streaming targets
    if (videoElementId) {
      const videoElement = document.getElementById(videoElementId);
      if (!videoElement) {
        throw new Error(
          `StreamingClient: video element with id ${videoElementId} not found`,
        );
      }
      this.videoElement = videoElement as HTMLVideoElement;
    }
  }

  public startConnection() {
    try {
      if (this.peerConnection) {
        console.error(
          'StreamingClient - startConnection: peer connection already exists',
        );
        return;
      }
      this.resetAttemptScopedMilestoneState();
      this.connectionClosedEmitted = false;
      this.connectionMilestones?.record('connection_start_requested');
      const sdpOverHttpSkipReason = this.sdpOverHttpSkipReason();
      if (this.sdpOverHttp && sdpOverHttpSkipReason === undefined) {
        // Starts the peer connection before the WebSocket opens; the socket
        // carries no offer unless the engine refuses the HTTP one.
        this.signallingPath = 'http_pending';
        // Until the engine refuses the HTTP offer, trickle only relay
        // candidates (see onIceCandidate); a fallback offer carries the
        // candidates gathered so far in its SDP and then trickles the rest.
        this.trickleRelayCandidatesOnly = true;
        void this.connectViaHttpOffer();
      } else if (this.sdpOverHttp) {
        this.connectionMilestones?.record('http_offer_skipped', {
          reason: sdpOverHttpSkipReason,
        });
      }
      // start the connection
      this.signallingClient.connect();
    } catch (error) {
      console.error('StreamingClient - startConnection: error', error);
      this.handleWebrtcFailure(error);
    }
  }

  private resetAttemptScopedMilestoneState() {
    this.firstLocalIceCandidateSent = false;
    this.firstRemoteIceCandidateReceived = false;
    this.firstRemoteIceCandidateApplied = false;
    this.connectionEstablishedMilestoneRecorded = false;
  }

  public async stopConnection() {
    await this.shutdown();
  }

  public async sendTalkCommand(content: string): Promise<void> {
    if (!this.peerConnection) {
      throw new Error(
        'StreamingClient - sendTalkCommand: peer connection is null',
      );
    }
    await this.engineApiRestClient.sendTalkCommand(content);
    return;
  }

  public startTalkMessageStream(correlationId?: string): TalkMessageStream {
    if (!correlationId) {
      // generate a random correlation uuid
      correlationId = Math.random().toString(36).substring(2, 15);
    }
    const stream = new TalkMessageStream(correlationId, this.signallingClient);
    this.talkStreams.register(stream);
    return stream;
  }

  public createAgentAudioInputStream(
    config: AgentAudioInputConfig,
  ): AgentAudioInputStream {
    this.agentAudioInputStream = new AgentAudioInputStream(
      config,
      this.signallingClient,
    );
    return this.agentAudioInputStream;
  }

  public getAgentAudioInputStream(): AgentAudioInputStream | null {
    return this.agentAudioInputStream;
  }

  private async initPeerConnection() {
    this.connectionMilestones?.record('peer_connection_creating');
    this.peerConnection = new RTCPeerConnection({
      // SDK default first (caller's rtcConfiguration may override it)
      iceCandidatePoolSize: ICE_CANDIDATE_POOL_SIZE,
      // caller's full RTCConfiguration passthrough (e.g. iceTransportPolicy: 'relay')
      ...this.rtcConfiguration,
      iceTransportPolicy:
        this.rtcConfiguration?.iceTransportPolicy ??
        this.iceTransportPolicy ??
        undefined,
      // resolved iceServers always wins for its field (preserves backward compat)
      iceServers: this.iceServers,
    });
    this.connectionMilestones?.record('peer_connection_created', {
      iceCandidatePoolSize: ICE_CANDIDATE_POOL_SIZE,
      iceServerCount: this.iceServers.length,
      iceTransportPolicy:
        this.rtcConfiguration?.iceTransportPolicy ??
        this.iceTransportPolicy ??
        'all',
    });
    // set event handlers
    this.peerConnection.onicecandidate = this.onIceCandidate.bind(this);
    this.peerConnection.oniceconnectionstatechange =
      this.onIceConnectionStateChange.bind(this);
    this.peerConnection.onconnectionstatechange =
      this.onConnectionStateChange.bind(this);
    this.peerConnection.addEventListener(
      'track',
      this.onTrackEventHandler.bind(this),
    );

    // set up data channels
    await this.setupDataChannels();

    // add transceivers
    this.peerConnection.addTransceiver('video', { direction: 'recvonly' });
    if (this.disableInputAudio) {
      this.connectionMilestones?.record('microphone_permission_skipped', {
        reason: 'input_audio_disabled',
      });
      this.peerConnection.addTransceiver('audio', { direction: 'recvonly' });
    } else {
      this.peerConnection.addTransceiver('audio', { direction: 'sendrecv' });

      // Handle audio setup after transceivers are configured
      if (this.inputAudioStream) {
        this.connectionMilestones?.record('input_audio_stream_provided', {
          audioTrackCount: this.inputAudioStream.getAudioTracks().length,
        });
        // User provided an audio stream, set it up immediately
        await this.setupAudioTrack('user_provided');
      } else {
        // No user stream, start microphone permission request asynchronously
        // Don't await - let it run in parallel with connection setup
        this.requestMicrophonePermissionAsync().catch((error) => {
          console.error('Async microphone permission request failed:', error);
        });
      }
    }
  }

  private async onSignalMessage(signalMessage: SignalMessage) {
    if (!this.peerConnection) {
      console.error(
        'StreamingClient - onSignalMessage: peerConnection is not initialized',
      );
      return;
    }
    switch (signalMessage.actionType) {
      case SignalMessageAction.ANSWER: {
        this.connectionMilestones?.record('answer_received', {
          signallingPath: 'ws',
        });
        await this.applyAnswer(signalMessage.payload);
        break;
      }
      case SignalMessageAction.ICE_CANDIDATE: {
        const iceCandidateConfig = signalMessage.payload as RTCIceCandidateInit;
        const candidate = new RTCIceCandidate(iceCandidateConfig);
        if (!this.firstRemoteIceCandidateReceived) {
          this.firstRemoteIceCandidateReceived = true;
          this.connectionMilestones?.record(
            'first_remote_ice_candidate_received',
            getIceCandidateMilestoneTags(candidate),
          );
        }
        if (this.connectionReceivedAnswer) {
          await this.addRemoteIceCandidate(candidate);
        } else {
          this.remoteIceCandidateBuffer.push(candidate);
        }
        break;
      }
      case SignalMessageAction.END_SESSION:
        const reasonCode = signalMessage.reasonCode;
        this.connectionMilestones?.record('server_end_session', {
          reasonCode,
        });
        if (this.connectionClosedEmitted) {
          break;
        }
        this.connectionClosedEmitted = true;
        const reason = signalMessage.payload as string;
        // Server-ended session mid-restart counts as aborted; user hang-up doesn't.
        this.sendIceRestartMetric('aborted');
        if (reasonCode && MEDIA_FAILURE_REASON_CODES.has(reasonCode)) {
          this.connectionMilestones?.publishFailure({
            failureStage: 'webrtc',
            reasonCode,
          });
          this.publicEventEmitter.emit(
            AnamEvent.CONNECTION_CLOSED,
            ConnectionClosedCode.WEBRTC_FAILURE,
            reason,
          );
        } else {
          this.connectionMilestones?.publishFailure({
            failureStage: 'server_closed_connection',
          });
          this.publicEventEmitter.emit(
            AnamEvent.CONNECTION_CLOSED,
            ConnectionClosedCode.SERVER_CLOSED_CONNECTION,
            reason,
          );
        }
        // close the peer connection
        this.shutdown();
        break;
      case SignalMessageAction.WARNING:
        const message = signalMessage.payload as string;
        console.warn('Warning received from server: ' + message);
        this.publicEventEmitter.emit(AnamEvent.SERVER_WARNING, message);
        break;
      case SignalMessageAction.TALK_STREAM_INTERRUPTED:
        const chatMessage =
          signalMessage.payload as TalkStreamInterruptedSignalMessage;
        this.publicEventEmitter.emit(
          AnamEvent.TALK_STREAM_INTERRUPTED,
          chatMessage.correlationId,
        );
        break;
      case SignalMessageAction.SESSION_READY:
        // Clients share one internal emitter, and a stopped client can still
        // receive the next session's messages, so only this session's
        // SESSION_READY counts.
        if (signalMessage.sessionId !== this.sessionId) break;
        if (this.sessionReadyEmitted) break;
        this.sessionReadyEmitted = true;
        this.publicEventEmitter.emit(AnamEvent.SESSION_READY, this.sessionId);
        break;
      case SignalMessageAction.HEARTBEAT:
        break;
      default:
        console.warn(
          'StreamingClient - onSignalMessage: unknown signal message action type. Is your @anam-ai/js-sdk version up to date?',
          signalMessage,
        );
    }
  }

  /**
   * Applies an answer from the WebSocket or from the SDP over HTTP response. Returns
   * whether the remote description was set.
   */
  private async applyAnswer(payload: unknown): Promise<boolean> {
    if (!this.peerConnection) {
      return false;
    }
    const answer = payload as RTCSessionDescriptionInit;
    if (this.peerConnection.signalingState !== 'have-local-offer') {
      // Late answer to a superseded / rolled-back restart offer — ignore it so
      // it cannot be applied in a stable state or against a different offer.
      return false;
    }
    // Before setRemoteDescription, so the channel has handlers before it can open.
    this.resolveSessionDataChannel(payload);
    try {
      await this.peerConnection.setRemoteDescription(answer);
    } catch (err) {
      console.error(
        'StreamingClient - setRemoteDescription(answer) failed',
        err,
      );
      if (
        !this.connectionEstablishedEmitted &&
        !this.isAwaitingRestartAnswer()
      ) {
        // Initial-connection answer: no restart watchdog will retry, so
        // surface the failure instead of hanging the connection. Once the
        // session has been established, any answer is a restart answer
        // (even if ICE recovered on its own and cleared the restart flags
        // before it arrived) — ICE-failure handling owns recovery then.
        this.handleWebrtcFailure(err);
      }
      return false; // restart answers: let the ICE restart watchdog retry
    }
    this.connectionMilestones?.record('remote_description_set');
    this.connectionReceivedAnswer = true;
    this.onAnswerAccepted();
    // flush the remote buffer
    await this.flushRemoteIceCandidateBuffer();
    return true;
  }

  /**
   * SDP over HTTP (ENGINE-39) runs only for sessions whose clientConfig
   * says so, so every other session starts exactly as before. It needs a plain
   * browser fetch to the engine; an API gateway may not forward the offer POST.
   */
  private sdpOverHttpSkipReason(): string | undefined {
    if (this.apiGatewayConfig?.enabled) {
      return 'api_gateway';
    }
    if (typeof fetch !== 'function') {
      return 'no_fetch';
    }
    return undefined;
  }

  /**
   * Offers over HTTP while the WebSocket opens in parallel. The peer connection
   * has the session's ICE servers, TURN included, exactly as in the WebSocket
   * flow, and applying the offer starts gathering at once, so a TURN
   * allocation runs in parallel with the POST. The offer needs no candidates:
   * our ICE-lite server learns the client's address from its first
   * connectivity check. A refused offer goes over the WebSocket unchanged and
   * the gathered candidates trickle there.
   */
  private async connectViaHttpOffer() {
    // The step that failed, so a failure after the offer exists is not reported as offer creation.
    let stage:
      | 'init_peer_connection'
      | 'create_offer'
      | 'post_offer'
      | 'fallback_offer'
      | 'apply_answer' = 'init_peer_connection';
    try {
      await this.initPeerConnection();
      stage = 'create_offer';
      const pc = this.peerConnection;
      if (!pc) {
        return;
      }
      this.connectionMilestones?.record('offer_creation_started');
      const offer = await pc.createOffer();
      this.connectionMilestones?.record('offer_creation_completed');
      await pc.setLocalDescription(offer);
      this.connectionMilestones?.record('local_description_set');
      stage = 'post_offer';
      this.connectionMilestones?.record('http_offer_sent');
      this.connectionMilestones?.record('offer_sent', {
        signallingPath: 'http',
      });
      const result = await this.engineApiRestClient.sendHttpOffer(
        this.signallingClient.getSignallingHttpUrl(),
        offer,
        this.sessionDataChannelNegotiation?.offerId(),
      );
      if (this.iceRestartStopped || pc !== this.peerConnection) {
        return; // stopped while the offer was in flight
      }
      if (!result.accepted) {
        this.connectionMilestones?.record('http_offer_refused', {
          reason: result.reason,
          ...(result.status !== undefined && { status: result.status }),
        });
        stage = 'fallback_offer';
        await this.offerOverWebSocket(pc);
        return;
      }
      this.signallingPath = 'http';
      this.trickleRelayCandidatesOnly = true;
      this.connectionMilestones?.record('http_answer_received');
      this.connectionMilestones?.record('answer_received', {
        signallingPath: 'http',
      });
      stage = 'apply_answer';
      await this.applyAnswer(result.answer);
    } catch (err) {
      console.error(
        `StreamingClient - connectViaHttpOffer: error (${stage})`,
        err,
      );
      this.connectionMilestones?.record(
        stage === 'create_offer'
          ? 'offer_creation_failed'
          : 'sdp_over_http_failed',
        { stage, ...getErrorTags(err) },
      );
      this.handleWebrtcFailure(err);
    }
  }

  // The engine refused the HTTP offer: the same offer goes over the WebSocket,
  // as if SDP over HTTP had never been tried.
  private async offerOverWebSocket(pc: RTCPeerConnection) {
    this.signallingPath = 'ws';
    this.trickleRelayCandidatesOnly = false;
    if (!pc.localDescription) {
      throw new Error(
        'StreamingClient - offerOverWebSocket: local description is null',
      );
    }
    // Buffered by the signalling client until the socket opens.
    await this.signallingClient.sendOffer(
      pc.localDescription,
      this.sessionDataChannelNegotiation?.offerId(),
    );
    this.connectionMilestones?.record('offer_sent', { signallingPath: 'ws' });
  }

  private async onSignallingClientConnected() {
    if (this.signallingPath !== 'ws') {
      // SDP over HTTP owns the first offer; the socket is the control channel.
      return;
    }
    if (!this.peerConnection) {
      try {
        await this.initPeerConnectionAndSendOffer();
      } catch (err) {
        console.error(
          'StreamingClient - onSignallingClientConnected: Error initializing peer connection',
          err,
        );
        this.handleWebrtcFailure(err);
      }
    }
  }

  private async flushRemoteIceCandidateBuffer() {
    const bufferedCandidates = [...this.remoteIceCandidateBuffer];
    this.remoteIceCandidateBuffer = [];
    for (const candidate of bufferedCandidates) {
      await this.addRemoteIceCandidate(candidate);
    }
  }

  /**
   * Add a single remote ICE candidate to the peer connection.
   * Each candidate is added independently: a rejection on one candidate is
   * logged and swallowed so it cannot abort the flush loop (dropping the
   * remaining buffered candidates) or surface as an unhandled rejection from
   * the ANSWER handler. The "first applied" milestone is only recorded after a
   * genuine, successful add.
   */
  private async addRemoteIceCandidate(candidate: RTCIceCandidate) {
    if (!this.peerConnection) {
      return;
    }
    try {
      await this.peerConnection.addIceCandidate(candidate);
      this.recordFirstRemoteIceCandidateApplied(candidate);
    } catch (error) {
      console.warn(
        'StreamingClient - addRemoteIceCandidate: failed to add remote ICE candidate',
        error,
      );
    }
  }

  private recordFirstRemoteIceCandidateApplied(candidate: RTCIceCandidate) {
    if (this.firstRemoteIceCandidateApplied) {
      return;
    }
    this.firstRemoteIceCandidateApplied = true;
    this.connectionMilestones?.record(
      'first_remote_ice_candidate_applied',
      getIceCandidateMilestoneTags(candidate),
    );
  }

  /**
   * ICE Candidate Trickle
   * As each ICE candidate is gathered from the STUN server it is sent to the
   * webRTC server immediately in an effort to reduce time to connection.
   */
  private onIceCandidate(event: RTCPeerConnectionIceEvent) {
    if (event.candidate) {
      if (this.trickleRelayCandidatesOnly && event.candidate.type !== 'relay') {
        // The HTTP offer is pending or answered. The engine is ICE-lite and
        // learns this client's address from its connectivity checks, so only
        // relay candidates matter: the engine matches them to label TURN
        // sessions. The signalling client buffers them until the socket opens.
        // A fallback offer carries the candidates gathered so far in its SDP.
        // Checked first, so first_local_ice_candidate_sent marks a candidate
        // that is really sent.
        return;
      }
      if (!this.firstLocalIceCandidateSent) {
        this.firstLocalIceCandidateSent = true;
        this.connectionMilestones?.record(
          'first_local_ice_candidate_sent',
          getIceCandidateMilestoneTags(event.candidate),
        );
      }
      if (this.iceRestartCandidateBuffer) {
        // Hold until the re-offer is sent (see restartIce).
        this.iceRestartCandidateBuffer.push(event.candidate);
        return;
      }
      this.signallingClient.sendIceCandidate(event.candidate);
    } else {
      this.connectionMilestones?.record('ice_gathering_complete');
    }
  }

  private onIceConnectionStateChange() {
    const state = this.peerConnection?.iceConnectionState;
    if (state) {
      this.connectionMilestones?.record('ice_connection_state_changed', {
        iceConnectionState: state,
      });
    }
    switch (state) {
      case 'connected':
      case 'completed':
        this.clearIceDisconnectedGraceTimer();
        this.clearIceRestartWatchdog();
        this.iceRestartInProgress = false;
        this.sendIceRestartMetric('recovered'); // before the attempts reset below
        this.iceRestartAttempts = 0;
        this.signallingClient.endIceRestartReconnect();
        if (!this.connectionEstablishedMilestoneRecorded) {
          this.connectionEstablishedMilestoneRecorded = true;
          this.connectionMilestones?.record('client_connection_established', {
            iceConnectionState: state,
            signallingPath: this.signallingPath,
          });
        }
        if (!this.connectionEstablishedEmitted) {
          this.connectionEstablishedEmitted = true;
          this.publicEventEmitter.emit(AnamEvent.CONNECTION_ESTABLISHED);
        }
        this.startStatsCollection(); // idempotent (guards on statsCollectionInterval)
        break;
      case 'disconnected':
        this.scheduleIceRestartAfterGrace();
        break;
      case 'failed':
        this.clearIceDisconnectedGraceTimer();
        void this.restartIce();
        break;
    }
  }

  private clearIceDisconnectedGraceTimer() {
    if (this.iceDisconnectedGraceTimer) {
      clearTimeout(this.iceDisconnectedGraceTimer);
      this.iceDisconnectedGraceTimer = null;
    }
  }

  private clearIceRestartWatchdog() {
    if (this.iceRestartWatchdogTimer) {
      clearTimeout(this.iceRestartWatchdogTimer);
      this.iceRestartWatchdogTimer = null;
    }
  }

  // One metric per restart episode, sent at episode end. No-op when no
  // episode is active; deliberately silent on user shutdown mid-episode.
  private sendIceRestartMetric(outcome: 'recovered' | 'exhausted' | 'aborted') {
    if (this.iceRestartEpisodeStartMs === null) {
      return;
    }
    const durationMs = Math.round(
      performance.now() - this.iceRestartEpisodeStartMs,
    );
    const trigger = this.iceRestartEpisodeTrigger ?? 'unknown';
    this.iceRestartEpisodeStartMs = null;
    this.iceRestartEpisodeTrigger = null;
    // durationMs is the value, not a tag: near-unique tag values explode
    // metric-series cardinality. Episode count = count of points.
    sendClientMetric(
      ClientMetricMeasurement.CLIENT_METRIC_MEASUREMENT_ICE_RESTART,
      durationMs,
      {
        outcome,
        attempts: this.iceRestartAttempts,
        trigger,
      },
    );
  }

  // True while a restart offer is outstanding (in-progress gate, awaited-answer
  // grace cycle, or armed watchdog) — i.e. an incoming answer belongs to an ICE
  // restart rather than the initial connection.
  private isAwaitingRestartAnswer(): boolean {
    return (
      this.iceRestartInProgress ||
      this.iceRestartAwaitedAnswer ||
      this.iceRestartWatchdogTimer !== null
    );
  }

  private onAnswerAccepted() {
    const wasAwaitingRestartAnswer = this.isAwaitingRestartAnswer();

    this.clearIceRestartWatchdog();
    this.iceRestartAwaitedAnswer = false;

    if (!wasAwaitingRestartAnswer) {
      return;
    }

    this.iceRestartInProgress = false;
    const state = this.peerConnection?.iceConnectionState;
    if (state === 'disconnected' || state === 'failed') {
      this.scheduleIceRestartAfterGrace();
    }
  }

  // Clears the pending ensureSignallingConnected wait (timeout + listener).
  private clearPendingWsOpenWait() {
    if (this.pendingWsOpenTimeout) {
      clearTimeout(this.pendingWsOpenTimeout);
      this.pendingWsOpenTimeout = null;
    }
    if (this.pendingWsOpenListener) {
      this.internalEventEmitter.removeListener(
        InternalEvent.WEB_SOCKET_OPEN,
        this.pendingWsOpenListener,
      );
      this.pendingWsOpenListener = null;
    }
    this.pendingWsOpenReject = null;
  }

  // Stops all restart activity: timers, pending WS wait, and the in-progress gate.
  private cancelIceRestart() {
    this.clearIceDisconnectedGraceTimer();
    this.clearIceRestartWatchdog();
    const reject = this.pendingWsOpenReject;
    this.clearPendingWsOpenWait();
    if (reject) reject(new Error('ice restart cancelled'));
    this.iceRestartCandidateBuffer = null;
    this.iceRestartInProgress = false;
    // End the metric episode: a late END_SESSION after shutdown must not
    // count the hang-up as an aborted restart.
    this.iceRestartEpisodeStartMs = null;
    this.iceRestartEpisodeTrigger = null;
    this.signallingClient.endIceRestartReconnect();
  }

  // Send any candidates buffered while the re-offer was minted+sent, then stop
  // buffering (see restartIce/onIceCandidate).
  private flushIceRestartCandidateBuffer() {
    const buffered = this.iceRestartCandidateBuffer;
    this.iceRestartCandidateBuffer = null;
    if (!buffered) return;
    for (const candidate of buffered) {
      this.signallingClient.sendIceCandidate(candidate);
    }
  }

  private scheduleIceRestartAfterGrace() {
    if (
      this.iceRestartStopped ||
      this.iceRestartInProgress ||
      this.iceDisconnectedGraceTimer
    ) {
      return;
    }
    this.iceDisconnectedGraceTimer = setTimeout(() => {
      this.iceDisconnectedGraceTimer = null;
      if (this.iceRestartStopped) return;
      const state = this.peerConnection?.iceConnectionState;
      if (state === 'disconnected' || state === 'failed') {
        void this.restartIce();
      }
    }, ICE_DISCONNECTED_GRACE_MS);
  }

  /**
   * Resolve once the signalling WebSocket is open (it auto-reconnects on close),
   * or reject if it is terminally closed / times out. Restart offers must never
   * be sent on a dead socket. Timeout + listener are stored so shutdown can clear
   * them (see clearPendingWsOpenWait).
   */
  private ensureSignallingConnected(): Promise<void> {
    if (this.signallingClient.isConnected()) {
      return Promise.resolve();
    }
    if (this.signallingClient.isPermanentlyClosed()) {
      return Promise.reject(new Error('signalling permanently closed'));
    }
    return new Promise<void>((resolve, reject) => {
      this.pendingWsOpenReject = reject;
      this.pendingWsOpenTimeout = setTimeout(() => {
        this.clearPendingWsOpenWait();
        reject(new Error('timed out waiting for signalling WebSocket'));
      }, ENSURE_WS_OPEN_TIMEOUT_MS);
      const onOpen = () => {
        this.clearPendingWsOpenWait();
        resolve();
      };
      this.pendingWsOpenListener = onOpen;
      this.internalEventEmitter.addListener(
        InternalEvent.WEB_SOCKET_OPEN,
        onOpen,
      );
    });
  }

  /**
   * Automatic ICE restart. Mints a new offer with fresh ICE credentials and
   * sends it over the existing channel. Bounded retries via a watchdog; on
   * exhaustion or terminal signalling, falls back to the WebRTC-failure path.
   */
  private async restartIce(): Promise<void> {
    // A restart offer goes over the WebSocket: its candidates trickle as usual.
    this.trickleRelayCandidatesOnly = false;
    if (
      !this.peerConnection ||
      this.iceRestartInProgress ||
      this.iceRestartStopped
    ) {
      return;
    }
    if (this.signallingClient.isPermanentlyClosed()) {
      // Session is already ending via the signalling layer; stop spinning.
      this.sendIceRestartMetric('aborted');
      this.cancelIceRestart();
      return;
    }
    if (this.iceRestartAttempts >= MAX_ICE_RESTART_ATTEMPTS) {
      console.error('StreamingClient - restartIce: exhausted attempts');
      this.connectionMilestones?.publishFailure({
        failureStage: 'ice_connection',
        iceConnectionState: this.peerConnection?.iceConnectionState,
      });
      this.sendIceRestartMetric('exhausted');
      this.cancelIceRestart();
      this.handleWebrtcFailure(
        'The connection to our servers was lost. Please try again.',
      );
      return;
    }

    if (this.iceRestartAttempts === 0) {
      this.iceRestartEpisodeStartMs = performance.now();
      this.iceRestartEpisodeTrigger = this.peerConnection.iceConnectionState;
    }
    // Set the in-progress gate BEFORE any await so a concurrent trigger
    // (watchdog retry + ICE 'failed' event) cannot start a second restart.
    this.iceRestartInProgress = true;
    this.iceRestartAttempts += 1;
    try {
      // Avoid offer glare: only start a fresh offer from a stable signalling state.
      if (this.peerConnection.signalingState !== 'stable') {
        await this.peerConnection.setLocalDescription({ type: 'rollback' });
      }
      // On the first attempt of a restart episode, force a fresh signalling
      // socket. A network switch can leave the old one half-open (readyState
      // still OPEN, no close event), so the offer would be sent into a dead
      // socket and never reach the server. Retries (attempt > 1) reuse the
      // now-live socket so an in-flight answer isn't dropped.
      if (this.iceRestartAttempts === 1) {
        this.signallingClient.reconnectForIceRestart();
      }
      await this.ensureSignallingConnected();
      if (this.iceRestartStopped) return;
      // ICE may have recovered on its own while we waited for signalling.
      const currentIceState = this.peerConnection.iceConnectionState;
      if (currentIceState === 'connected' || currentIceState === 'completed') {
        this.iceRestartInProgress = false;
        // No-ops if the connected handler already closed the episode.
        this.sendIceRestartMetric('recovered');
        this.signallingClient.endIceRestartReconnect();
        return;
      }

      this.connectionReceivedAnswer = false;
      this.remoteIceCandidateBuffer = [];

      const offer = await this.peerConnection.createOffer({ iceRestart: true });
      // Buffer local candidates that gather from setLocalDescription until the
      // re-offer is sent. The engine queues remote candidates only while it has
      // no remote description; during a restart it still holds the OLD ICE
      // credentials, so a candidate arriving before the re-offer is applied would
      // be added against the old generation and dropped. WS messages are handled
      // in order, so sending the offer first pins the new credentials server-side.
      this.iceRestartCandidateBuffer = [];
      await this.peerConnection.setLocalDescription(offer);
      if (!this.peerConnection.localDescription) {
        throw new Error('null local description after ICE restart offer');
      }
      await this.signallingClient.sendOffer(
        this.peerConnection.localDescription,
        this.sessionDataChannelNegotiation?.offerId(),
      );
      this.flushIceRestartCandidateBuffer();

      this.iceRestartAwaitedAnswer = false;
      this.clearIceRestartWatchdog();
      this.iceRestartWatchdogTimer = setTimeout(
        () => this.onIceRestartWatchdog(),
        ICE_RESTART_WATCHDOG_MS,
      );
    } catch (err) {
      // The offer never made it out; drop candidates buffered for it (a retry
      // mints a fresh offer and gathers again).
      this.iceRestartCandidateBuffer = null;
      console.error('StreamingClient - restartIce: error', err);
      this.iceRestartInProgress = false;
      if (this.iceRestartStopped) {
        this.cancelIceRestart();
        return;
      }
      if (this.signallingClient.isPermanentlyClosed()) {
        this.sendIceRestartMetric('aborted');
        this.cancelIceRestart();
        return; // signalling layer already emitted CONNECTION_CLOSED
      }
      this.clearIceRestartWatchdog();
      this.iceRestartWatchdogTimer = setTimeout(() => {
        this.iceRestartWatchdogTimer = null;
        void this.restartIce();
      }, ICE_RESTART_WATCHDOG_MS);
    }
  }

  // Watchdog for an outstanding restart offer. Only rolls back and re-offers
  // once the current offer is resolved, so a second offer is never minted while
  // the first offer's answer is still in flight (the ANSWER handler could
  // otherwise apply it against the wrong offer).
  private onIceRestartWatchdog() {
    this.iceRestartWatchdogTimer = null;
    this.iceRestartInProgress = false;
    if (this.iceRestartStopped) return;
    const state = this.peerConnection?.iceConnectionState;
    if (state === 'connected' || state === 'completed') return;
    if (!this.connectionReceivedAnswer && !this.iceRestartAwaitedAnswer) {
      // Offer still unanswered: give the in-flight answer one more cycle before
      // rolling it back and re-offering.
      this.iceRestartAwaitedAnswer = true;
      this.iceRestartInProgress = true;
      this.iceRestartWatchdogTimer = setTimeout(
        () => this.onIceRestartWatchdog(),
        ICE_RESTART_WATCHDOG_MS,
      );
      return;
    }
    void this.restartIce();
  }

  private onConnectionStateChange() {
    const connectionState = this.peerConnection?.connectionState;
    if (connectionState) {
      this.connectionMilestones?.record('webrtc_connection_state_changed', {
        connectionState,
      });
    }
    if (connectionState === 'failed') {
      const iceState = this.peerConnection?.iceConnectionState;
      const recovering =
        !this.iceRestartStopped &&
        (iceState === 'disconnected' || iceState === 'failed');
      // A recoverable ICE failure also flips the aggregate state to 'failed'.
      // The recorder is first-call-wins, so don't finalize failure telemetry
      // while the ICE restart is still recovering; the terminal publish comes
      // from restartIce (exhausted) or the 'closed' branch below. A genuine
      // non-ICE failure (e.g. DTLS with ICE still connected) still publishes.
      if (!recovering) {
        this.connectionMilestones?.publishFailure({
          failureStage: 'webrtc_connection',
          connectionState,
        });
      }
    }
    if (this.peerConnection?.connectionState === 'closed') {
      console.error(
        'StreamingClient - onConnectionStateChange: Connection closed',
      );
      this.handleWebrtcFailure(
        'The connection to our servers was lost. Please try again.',
      );
    }
  }

  // The signalling client gave up and has emitted CONNECTION_CLOSED, so release
  // the microphone and the peer connection, as on the other close paths.
  private onSignallingClosedPermanently() {
    this.connectionClosedEmitted = true;
    if (this.iceRestartStopped) {
      return; // a CONNECTION_CLOSED listener already stopped the session
    }
    // Before shutdown, which ends the restart episode without reporting it.
    this.sendIceRestartMetric('aborted');
    void this.shutdown();
  }

  private handleWebrtcFailure(err: any) {
    if (this.connectionClosedEmitted) {
      return;
    }
    this.connectionClosedEmitted = true;
    // The signalling client emits its own CONNECTION_CLOSED when it gives up.
    if (!this.signallingClient.isPermanentlyClosed()) {
      this.connectionMilestones?.record('webrtc_failure', getErrorTags(err));
      this.connectionMilestones?.publishFailure({
        failureStage: 'webrtc',
        ...getErrorTags(err),
      });
      console.error({
        message: 'StreamingClient - handleWebrtcFailure: ',
        err,
      });
      if (
        err.name === 'NotAllowedError' &&
        err.message === 'Permission denied'
      ) {
        this.publicEventEmitter.emit(
          AnamEvent.CONNECTION_CLOSED,
          ConnectionClosedCode.MICROPHONE_PERMISSION_DENIED,
        );
      } else {
        this.publicEventEmitter.emit(
          AnamEvent.CONNECTION_CLOSED,
          ConnectionClosedCode.WEBRTC_FAILURE,
        );
      }
    }

    try {
      this.stopConnection();
    } catch (error) {
      console.error(
        'StreamingClient - handleWebrtcFailure: error stopping connection',
        error,
      );
    }
  }

  private onTrackEventHandler(event: RTCTrackEvent) {
    if (event.track.kind === 'video') {
      this.connectionMilestones?.record('video_track_received');
      // start polling stats to detect successful video data received
      this.startSuccessMetricPolling();

      this.videoStream = event.streams[0];
      this.publicEventEmitter.emit(
        AnamEvent.VIDEO_STREAM_STARTED,
        this.videoStream,
      );
      if (this.videoElement) {
        this.videoElement.srcObject = this.videoStream;
        const handle = this.videoElement.requestVideoFrameCallback(() => {
          // unregister the callback after the first frame
          this.videoElement?.cancelVideoFrameCallback(handle);
          this.publicEventEmitter.emit(AnamEvent.VIDEO_PLAY_STARTED);
          this.recordSessionSuccess('videoElement');
        });
      }
    } else if (event.track.kind === 'audio') {
      this.connectionMilestones?.record('audio_track_received');
      this.audioStream = event.streams[0];
      this.publicEventEmitter.emit(
        AnamEvent.AUDIO_STREAM_STARTED,
        this.audioStream,
      );
    }
  }
  /**
   * Set up the data channels for sending and receiving messages
   */
  private async setupDataChannels() {
    if (!this.peerConnection) {
      console.error(
        'StreamingClient - setupDataChannels: peer connection is not initialized',
      );
      return;
    }

    /**
     * Audio - Validate user-provided stream only
     *
     * If the user provided an audio stream, validate it has audio tracks
     * Microphone permission request will be handled asynchronously
     */
    if (!this.disableInputAudio && this.inputAudioStream) {
      // verify the user provided stream has audio tracks
      if (!this.inputAudioStream.getAudioTracks().length) {
        throw new Error(
          'StreamingClient - setupDataChannels: user provided stream does not have audio tracks',
        );
      }
    }

    /**
     * Text
     *
     * Create the data channel for sending and receiving text.
     * There is no input stream for text, instead the sending of data is triggered by a UI interaction.
     */
    this.sessionDataChannelNegotiation = new SessionDataChannelNegotiation(
      this.peerConnection,
    );
    this.connectionMilestones?.record('data_channel_created');
  }

  private resolveSessionDataChannel(answer: unknown) {
    const resolved = this.sessionDataChannelNegotiation?.resolve(answer);
    if (resolved) {
      this.attachSessionDataChannelHandlers(
        resolved.channel,
        resolved.negotiated,
      );
    }
  }

  private attachSessionDataChannelHandlers(
    dataChannel: RTCDataChannel,
    negotiated: boolean,
  ) {
    dataChannel.onopen = () => {
      this.dataChannel = dataChannel ?? null;
      this.connectionMilestones?.record('data_channel_open', { negotiated });
      this.publicEventEmitter.emit(AnamEvent.DATA_CHANNEL_OPEN);
    };
    dataChannel.onclose = () => {
      this.connectionMilestones?.record('data_channel_closed');
    };
    // pass text message to the message history client
    dataChannel.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data);

        // Handle known message types
        switch (message.messageType) {
          case DataChannelMessage.SPEECH_TEXT:
            this.internalEventEmitter.emit(
              InternalEvent.WEBRTC_CHAT_MESSAGE_RECEIVED,
              message.data as WebRtcTextMessageEvent,
            );
            break;
          case DataChannelMessage.CLIENT_TOOL_EVENT:
            // legacy support for client tool events sent via data channel. New events should use the dedicated tool call event messages
            // newer engines should only be sending client tool events via the dedicated tool call event messages, but we will keep supporting this for older engine versions
            const webRtcToolEvent = message.data as WebRtcClientToolEvent;

            this.internalEventEmitter.emit(
              InternalEvent.WEBRTC_CLIENT_TOOL_EVENT_RECEIVED,
              webRtcToolEvent,
            );
            const clientToolEvent =
              ToolCallManager.WebRTCClientToolEventToClientToolEvent(
                webRtcToolEvent,
              );
            this.publicEventEmitter.emit(
              AnamEvent.CLIENT_TOOL_EVENT_RECEIVED,
              clientToolEvent,
            );
            break;
          case DataChannelMessage.TOOL_CALL_STARTED_EVENT:
            const webRtcToolCallStartedEvent =
              message.data as WebRtcToolCallStartedEvent;
            this.publicEventEmitter.emit(
              AnamEvent.TOOL_CALL_STARTED,
              this.toolCallManager.WebRTCToolCallStartedEventToToolCallStartedPayload(
                webRtcToolCallStartedEvent,
              ),
            );
            this.internalEventEmitter.emit(
              InternalEvent.WEBRTC_TOOL_CALL_STARTED_EVENT_RECEIVED,
              webRtcToolCallStartedEvent,
            );
            break;
          case DataChannelMessage.TOOL_CALL_COMPLETED_EVENT:
            const webRtcToolCallCompletedEvent =
              message.data as WebRtcToolCallCompletedEvent;
            this.publicEventEmitter.emit(
              AnamEvent.TOOL_CALL_COMPLETED,
              this.toolCallManager.webRTCToolCallCompletedEventToToolCallCompletedPayload(
                webRtcToolCallCompletedEvent,
              ),
            );
            this.internalEventEmitter.emit(
              InternalEvent.WEBRTC_TOOL_CALL_COMPLETED_EVENT_RECEIVED,
              webRtcToolCallCompletedEvent,
            );
            break;
          case DataChannelMessage.TOOL_CALL_FAILED_EVENT:
            const webRtcToolCallFailedEvent =
              message.data as WebRtcToolCallFailedEvent;
            this.publicEventEmitter.emit(
              AnamEvent.TOOL_CALL_FAILED,
              this.toolCallManager.webRTCToolCallFailedEventToToolCallFailedPayload(
                webRtcToolCallFailedEvent,
              ),
            );
            this.internalEventEmitter.emit(
              InternalEvent.WEBRTC_TOOL_CALL_FAILED_EVENT_RECEIVED,
              webRtcToolCallFailedEvent,
            );
            break;
          case DataChannelMessage.REASONING_TEXT:
            this.internalEventEmitter.emit(
              InternalEvent.WEBRTC_REASONING_TEXT_MESSAGE_RECEIVED,
              message.data as WebRtcReasoningTextMessageEvent,
            );
            break;
          case DataChannelMessage.USER_SPEECH_STARTED:
            this.publicEventEmitter.emit(
              AnamEvent.USER_SPEECH_STARTED,
              message.data?.user_action_correlation_id ?? 'unknown',
            );
            break;
          case DataChannelMessage.USER_SPEECH_ENDED:
            this.publicEventEmitter.emit(
              AnamEvent.USER_SPEECH_ENDED,
              message.data?.user_action_correlation_id ?? 'unknown',
            );
            break;
          case DataChannelMessage.DIRECTOR_NOTE_CUE_APPLIED:
            const cueAppliedEvent =
              message.data as WebRtcDirectorNoteCueAppliedEvent;
            this.publicEventEmitter.emit(AnamEvent.DIRECTOR_NOTE_CUE_APPLIED, {
              cueTag: cueAppliedEvent?.cue_tag ?? 'unknown',
              correlationId:
                cueAppliedEvent?.user_action_correlation_id ?? 'unknown',
            });
            break;
          case DataChannelMessage.PERSONA_CONFIG_UPDATE_APPLIED:
            const updateAppliedEvent =
              message.data as WebRtcPersonaConfigUpdateAppliedEvent;
            this.publicEventEmitter.emit(
              AnamEvent.PERSONA_CONFIG_UPDATE_APPLIED,
              {
                changedFields: updateAppliedEvent?.changed_fields ?? {},
              },
            );
            break;
          // Unknown message types are silently ignored to maintain forward compatibility
          default:
            break;
        }
      } catch (error) {
        console.error('Failed to parse data channel message:', error);
      }
    };
  }

  /**
   * Request microphone permission asynchronously without blocking connection
   */
  private async requestMicrophonePermissionAsync() {
    if (this.inputAudioState.permissionState === AudioPermissionState.PENDING) {
      return; // Already requesting
    }

    this.inputAudioState = {
      ...this.inputAudioState,
      permissionState: AudioPermissionState.PENDING,
    };

    this.connectionMilestones?.record('microphone_permission_pending');
    this.publicEventEmitter.emit(AnamEvent.MIC_PERMISSION_PENDING);

    try {
      const audioConstraints = buildInputAudioConstraints(this.audioDeviceId);

      const inputAudioStream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
      });

      // Permission can resolve after the session stopped (e.g. the user ended
      // the call while the prompt was open). Release the stream instead of
      // keeping a microphone open after shutdown.
      if (this.iceRestartStopped || !this.peerConnection) {
        inputAudioStream.getTracks().forEach((track) => track.stop());
        // Leaving PENDING behind would make a later request return early.
        this.inputAudioState = {
          ...this.inputAudioState,
          permissionState: AudioPermissionState.NOT_REQUESTED,
        };
        return;
      }
      this.inputAudioStream = inputAudioStream;

      this.inputAudioState = {
        ...this.inputAudioState,
        permissionState: AudioPermissionState.GRANTED,
      };

      this.connectionMilestones?.record('microphone_permission_granted');
      this.publicEventEmitter.emit(AnamEvent.MIC_PERMISSION_GRANTED);

      // Now add the audio track to the existing connection
      await this.setupAudioTrack('initial');
    } catch (error) {
      console.error('Failed to get microphone permission:', error);
      this.inputAudioState = {
        ...this.inputAudioState,
        permissionState: AudioPermissionState.DENIED,
      };

      this.connectionMilestones?.record('microphone_permission_denied', {
        ...getErrorTags(error),
      });
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.publicEventEmitter.emit(
        AnamEvent.MIC_PERMISSION_DENIED,
        errorMessage,
      );
    }
  }

  /**
   * Set up audio track and add it to the peer connection using replaceTrack
   */
  private async setupAudioTrack(capturePath: InputAudioCapturePath) {
    if (!this.peerConnection || !this.inputAudioStream) {
      return;
    }

    // verify the stream has audio tracks
    if (!this.inputAudioStream.getAudioTracks().length) {
      console.error(
        'StreamingClient - setupAudioTrack: stream does not have audio tracks',
      );
      return;
    }

    // mute the audio tracks if the user has muted the microphone
    if (this.inputAudioState.isMuted) {
      this.applyInputAudioMute();
    }

    const audioTrack = this.inputAudioStream.getAudioTracks()[0];

    // Find the audio sender
    const existingSenders = this.peerConnection.getSenders();
    const audioSender = existingSenders.find(
      (sender) =>
        sender.track?.kind === 'audio' ||
        (sender.track === null && sender.dtmf !== null), // audio sender without track
    );

    if (audioSender) {
      // Replace existing track (or null track) with our audio track
      try {
        await audioSender.replaceTrack(audioTrack);
      } catch (error) {
        console.error('Failed to replace audio track:', error);
        // Fallback: add track normally
        this.peerConnection.addTrack(audioTrack, this.inputAudioStream);
      }
    } else {
      // No audio sender found, add track normally
      this.peerConnection.addTrack(audioTrack, this.inputAudioStream);
    }

    reportInputAudioSettings(audioTrack, capturePath);

    // pass the stream to the callback
    this.connectionMilestones?.record('input_audio_stream_started', {
      audioTrackCount: this.inputAudioStream.getAudioTracks().length,
    });
    this.publicEventEmitter.emit(
      AnamEvent.INPUT_AUDIO_STREAM_STARTED,
      this.inputAudioStream,
    );
  }

  private async initPeerConnectionAndSendOffer() {
    await this.initPeerConnection();

    if (!this.peerConnection) {
      console.error(
        'StreamingClient - initPeerConnectionAndSendOffer: peer connection is not initialized',
      );
      return;
    }

    // create offer and set local description
    try {
      this.connectionMilestones?.record('offer_creation_started');
      const offer: RTCSessionDescriptionInit =
        await this.peerConnection.createOffer();
      this.connectionMilestones?.record('offer_creation_completed');
      await this.peerConnection.setLocalDescription(offer);
      this.connectionMilestones?.record('local_description_set');
    } catch (error) {
      console.error(
        'StreamingClient - initPeerConnectionAndSendOffer: error creating offer',
        error,
      );
      this.connectionMilestones?.record('offer_creation_failed', {
        ...getErrorTags(error),
      });
      this.connectionMilestones?.publishFailure({
        failureStage: 'offer_creation',
        ...getErrorTags(error),
      });
    }

    if (!this.peerConnection.localDescription) {
      throw new Error(
        'StreamingClient - initPeerConnectionAndSendOffer: local description is null',
      );
    }
    await this.signallingClient.sendOffer(
      this.peerConnection.localDescription,
      this.sessionDataChannelNegotiation?.offerId(),
    );
    this.connectionMilestones?.record('offer_sent', { signallingPath: 'ws' });
  }

  private async shutdown() {
    this.iceRestartStopped = true;
    this.cancelIceRestart();
    // stop the signalling client
    try {
      this.signallingClient.stop();
    } catch (error) {
      console.error(
        'StreamingClient - shutdown: error stopping signallilng',
        error,
      );
    }
    this.talkStreams.dispose();
    this.removeInternalListeners.splice(0).forEach((remove) => remove());

    const peerConnection = this.peerConnection;
    if (peerConnection) {
      peerConnection.onconnectionstatechange = null;
      peerConnection.oniceconnectionstatechange = null;
      peerConnection.onicecandidate = null;
      this.peerConnection = null;
    }
    if (this.showPeerConnectionStatsReport) {
      try {
        const stats = await peerConnection?.getStats();
        if (stats) {
          const report = createRTCStatsReport(
            stats,
            this.peerConnectionStatsReportOutputFormat,
          );
          if (report) {
            console.log(report, undefined, 2);
          }
        }
      } catch (error) {
        console.warn(
          'StreamingClient - shutdown: peer connection stats unavailable',
          error,
        );
      }
    }
    // stop stats collection
    if (this.statsCollectionInterval) {
      clearInterval(this.statsCollectionInterval);
      this.statsCollectionInterval = null;
    }
    // reset video frame polling
    if (this.successMetricPoller) {
      clearInterval(this.successMetricPoller);
      this.successMetricPoller = null;
    }
    this.successMetricFired = false;

    // stop the input audio stream, unless the caller provided it
    try {
      this.stopOwnInputAudio();
      this.inputAudioStream = null;
    } catch (error) {
      console.error(
        'StreamingClient - shutdown: error stopping input audio stream',
        error,
      );
    }

    // close the peer connection
    try {
      if (peerConnection && peerConnection.connectionState !== 'closed') {
        peerConnection.close();
      }
    } catch (error) {
      console.error(
        'StreamingClient - shutdown: error closing peer connection',
        error,
      );
    }
    this.restoreCallerTracks();
  }
}

const getIceCandidateMilestoneTags = (
  candidate: RTCIceCandidate,
): Record<string, string | number> => {
  const safeCandidate = candidate as RTCIceCandidate & {
    type?: string;
    protocol?: string;
    relayProtocol?: string;
    tcpType?: string;
    component?: string;
  };

  return removeEmptyTags({
    candidateType: safeCandidate.type,
    protocol: safeCandidate.protocol,
    relayProtocol: safeCandidate.relayProtocol,
    tcpType: safeCandidate.tcpType,
    component: safeCandidate.component,
  });
};

const getErrorTags = (error: unknown): Record<string, string | number> => {
  if (error instanceof Error) {
    return removeEmptyTags({ errorName: error.name });
  }

  if (typeof error === 'object' && error !== null) {
    const possibleError = error as { name?: unknown; code?: unknown };
    return removeEmptyTags({
      errorName:
        typeof possibleError.name === 'string' ? possibleError.name : undefined,
      errorCode:
        typeof possibleError.code === 'string' ||
        typeof possibleError.code === 'number'
          ? possibleError.code
          : undefined,
    });
  }

  return {};
};

const removeEmptyTags = (
  tags: Record<string, string | number | undefined>,
): Record<string, string | number> => {
  const sanitizedTags: Record<string, string | number> = {};
  Object.entries(tags).forEach(([key, value]) => {
    if (value !== undefined) {
      sanitizedTags[key] = value;
    }
  });
  return sanitizedTags;
};

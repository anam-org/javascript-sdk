import { Buffer } from 'buffer';
import { ClientError, ErrorCode } from './lib/ClientError';
import {
  ClientMetricMeasurement,
  DEFAULT_ANAM_API_VERSION,
  DEFAULT_ANAM_METRICS_BASE_URL,
  sendClientMetric,
  setClientMetricsApiGateway,
  setClientMetricsBaseUrl,
  setClientMetricsDisabled,
  getMetricsContext,
  setMetricsContext,
} from './lib/ClientMetrics';
import { generateCorrelationId } from './lib/correlationId';
import { ClientConnectionMilestoneRecorder } from './lib/ConnectionMilestones';
import { validateApiGatewayConfig } from './lib/validateApiGatewayConfig';
import {
  CoreApiRestClient,
  InternalEventEmitter,
  MessageHistoryClient,
  PublicEventEmitter,
  StreamingClient,
  ReasoningHistoryClient,
} from './modules';
import {
  AnamClientOptions,
  AnamEvent,
  AgentAudioInputConfig,
  AudioPermissionState,
  ConnectionClosedCode,
  DIRECTOR_NOTE_CUE_TAGS,
  DirectorNoteCueOptions,
  DirectorNoteCueTag,
  EventCallbacks,
  InputAudioState,
  PersonaConfig,
  StartSessionOptions,
  StartSessionResponse,
  ToolCallHandler,
} from './types';
import { AgentAudioInputStream } from './types/AgentAudioInputStream';
import { TalkMessageStream } from './types/TalkMessageStream';
import { ToolCallManager } from './modules/ToolCallManager';

// How long streamToVideoElement() waits for its element to be in the page.
const VIDEO_ELEMENT_TIMEOUT_MS = 5000;
const VIDEO_ELEMENT_POLL_MS = 50;

export default class AnamClient {
  private publicEventEmitter: PublicEventEmitter;
  private internalEventEmitter: InternalEventEmitter;
  private toolCallManager: ToolCallManager;

  private readonly messageHistoryClient: MessageHistoryClient;
  private readonly reasoningHistoryClient: ReasoningHistoryClient;

  private personaConfig: PersonaConfig | undefined;
  private clientOptions: AnamClientOptions | undefined;
  private inputAudioState: InputAudioState = {
    isMuted: false,
    permissionState: AudioPermissionState.NOT_REQUESTED,
  };

  private sessionId: string | null = null;
  private servedRegion: string | null = null;
  private organizationId: string | null = null;

  private streamingClient: StreamingClient | null = null;
  private apiClient: CoreApiRestClient;

  private _isStreaming = false;
  // Every stopStreaming() teardown still running, by the client it stops.
  private readonly pendingStops = new Map<StreamingClient, Promise<void>>();
  // Cancels the streamToVideoElement() call that is waiting for its element.
  // While it is set, another start is refused: both would start a session, and
  // stopStreaming() could reach only one of them.
  private cancelVideoElementWait: (() => void) | null = null;

  constructor(
    sessionToken: string | undefined,
    personaConfig?: PersonaConfig,
    options?: AnamClientOptions,
  ) {
    const configError: string | undefined = this.validateClientConfig(
      sessionToken,
      personaConfig,
      options,
    );
    if (configError) {
      throw new ClientError(
        configError,
        ErrorCode.CLIENT_ERROR_CODE_CONFIGURATION_ERROR,
        400,
      );
    }

    this.personaConfig = personaConfig;
    this.clientOptions = options;

    if (options?.api?.baseUrl || options?.api?.apiVersion) {
      setClientMetricsBaseUrl(
        options.api.baseUrl || DEFAULT_ANAM_METRICS_BASE_URL,
        options.api.apiVersion || DEFAULT_ANAM_API_VERSION,
      );
    }

    // Pass API Gateway config to metrics module so metrics are routed through the gateway
    if (options?.api?.apiGateway?.enabled) {
      setClientMetricsApiGateway(options.api.apiGateway);
    }

    // Allow disabling client metrics telemetry
    if (options?.metrics?.disableClientMetrics) {
      setClientMetricsDisabled(true);
    }

    this.publicEventEmitter = new PublicEventEmitter();
    this.internalEventEmitter = new InternalEventEmitter();
    this.toolCallManager = new ToolCallManager(
      this.publicEventEmitter,
      this.internalEventEmitter,
    );

    this.apiClient = new CoreApiRestClient(
      sessionToken,
      options?.apiKey,
      options?.api,
    );
    this.messageHistoryClient = new MessageHistoryClient(
      this.publicEventEmitter,
      this.internalEventEmitter,
    );

    this.reasoningHistoryClient = new ReasoningHistoryClient(
      this.publicEventEmitter,
      this.internalEventEmitter,
    );
  }

  private decodeJwt(token: string): any {
    try {
      const base64Payload = token.split('.')[1];
      const payloadString = Buffer.from(base64Payload, 'base64').toString(
        'utf8',
      );
      const payload = JSON.parse(payloadString);
      return payload;
    } catch (error) {
      throw new Error('Invalid session token format');
    }
  }

  private validateClientConfig(
    sessionToken: string | undefined,
    personaConfig?: PersonaConfig,
    options?: AnamClientOptions,
  ): string | undefined {
    // Validate authentication configuration
    if (!sessionToken && !options?.apiKey) {
      return 'Either sessionToken or apiKey must be provided';
    }
    if (options?.apiKey && sessionToken) {
      return 'Only one of sessionToken or apiKey should be used';
    }

    // Validate gateway configuration
    const apiGatewayError = validateApiGatewayConfig(options?.api?.apiGateway);
    if (apiGatewayError) {
      return apiGatewayError;
    }

    // Validate persona configuration based on session token
    if (sessionToken) {
      const decodedToken = this.decodeJwt(sessionToken);
      this.organizationId = decodedToken.accountId;
      setMetricsContext({
        organizationId: this.organizationId,
      });

      const tokenType = decodedToken.type?.toLowerCase();

      if (tokenType === 'legacy') {
        return 'Legacy session tokens are no longer supported. Please define your persona when creating your session token. See https://docs.anam.ai/resources/migrating-legacy for more information.';
      } else if (tokenType === 'ephemeral' || tokenType === 'stateful') {
        if (personaConfig) {
          return 'This session token already contains a persona configuration. Please remove the personaConfig parameter.';
        }
      }
    } else {
      // No session token (using apiKey)
      if (!personaConfig) {
        return 'Missing persona config. Persona configuration must be provided when using apiKey';
      }
    }

    const personaConfigError = getPersonaConfigValidationError(personaConfig);
    if (personaConfigError) {
      return personaConfigError;
    }

    // Validate voice detection configuration
    if (options?.voiceDetection) {
      if (options.disableInputAudio) {
        return 'Voice detection is disabled because input audio is disabled. Please set disableInputAudio to false to enable voice detection.';
      }
      // End of speech sensitivity must be a number between 0 and 1
      if (options.voiceDetection.endOfSpeechSensitivity !== undefined) {
        if (typeof options.voiceDetection.endOfSpeechSensitivity !== 'number') {
          return 'End of speech sensitivity must be a number';
        }
        if (
          options.voiceDetection.endOfSpeechSensitivity < 0 ||
          options.voiceDetection.endOfSpeechSensitivity > 1
        ) {
          return 'End of speech sensitivity must be between 0 and 1';
        }
      }
    }
    return undefined;
  }

  private buildStartSessionOptionsForClient(): StartSessionOptions | undefined {
    const sessionOptions: StartSessionOptions = {};
    if (this.clientOptions?.voiceDetection) {
      sessionOptions.voiceDetection = this.clientOptions.voiceDetection;
    }
    // return undefined if no options are set
    if (Object.keys(sessionOptions).length === 0) {
      return undefined;
    }
    return sessionOptions;
  }

  private startConnectionAttempt(): ClientConnectionMilestoneRecorder {
    const attemptCorrelationId = generateCorrelationId();
    setMetricsContext({
      attemptCorrelationId,
      sessionId: null,
      organizationId: this.organizationId,
    });

    const connectionMilestones = new ClientConnectionMilestoneRecorder({
      context: {
        attemptCorrelationId,
        sessionId: null,
        organizationId: this.organizationId,
      },
      connectionMilestoneSampleRatio:
        this.clientOptions?.metrics?.connectionMilestoneSampleRatio,
      slowConnectionThresholdMs:
        this.clientOptions?.metrics?.slowConnectionThresholdMs,
    });

    sendClientMetric(
      ClientMetricMeasurement.CLIENT_METRIC_MEASUREMENT_SESSION_ATTEMPT,
      '1',
    );

    return connectionMilestones;
  }

  private async startSession(
    userProvidedAudioStream?: MediaStream,
    connectionMilestones?: ClientConnectionMilestoneRecorder,
  ): Promise<string> {
    const config = this.personaConfig;
    this.validatePersonaConfigOrThrow(config);
    // build session options from client options
    const sessionOptions: StartSessionOptions | undefined =
      this.buildStartSessionOptionsForClient();
    // start a new session
    connectionMilestones?.record('start_session_request_started');
    let response: StartSessionResponse;
    try {
      response = await this.apiClient.startSession(config, sessionOptions);
      connectionMilestones?.record('start_session_request_completed');
    } catch (error) {
      connectionMilestones?.record('start_session_request_failed', {
        ...getErrorMilestoneTags(error),
      });
      connectionMilestones?.publishFailure({
        failureStage: 'start_session_request',
        ...getErrorMilestoneTags(error),
      });
      throw error;
    }
    const {
      sessionId,
      clientConfig,
      engineHost,
      engineProtocol,
      signallingEndpoint,
      region,
    } = response;
    const {
      heartbeatIntervalSeconds,
      maxWsReconnectionAttempts,
      iceServers: defaultIceServers,
      iceTransportPolicy,
      sdpOverHttp,
    } = clientConfig;

    this.sessionId = sessionId;
    this.servedRegion = region ?? null;
    this.toolCallManager.setActiveSession(sessionId);
    setMetricsContext({
      sessionId: this.sessionId,
    });
    connectionMilestones?.updateContext({
      sessionId: this.sessionId,
      organizationId: this.organizationId,
    });

    // Use custom ICE servers if provided, otherwise use server-provided ICE servers.
    // Precedence: top-level `iceServers` > `rtcConfiguration.iceServers` > server default.
    const iceServers =
      this.clientOptions?.iceServers ??
      this.clientOptions?.rtcConfiguration?.iceServers ??
      defaultIceServers;

    try {
      this.streamingClient = new StreamingClient(
        sessionId,
        {
          engine: {
            baseUrl: `${engineProtocol}://${engineHost}`,
          },
          signalling: {
            heartbeatIntervalSeconds,
            maxWsReconnectionAttempts,
            url: {
              baseUrl: engineHost,
              protocol: engineProtocol,
              signallingPath: signallingEndpoint,
            },
          },
          iceServers,
          iceTransportPolicy,
          rtcConfiguration: this.clientOptions?.rtcConfiguration,
          inputAudio: {
            inputAudioState: this.inputAudioStateForNewSession(),
            userProvidedMediaStream: this.clientOptions?.disableInputAudio
              ? undefined
              : userProvidedAudioStream,
            audioDeviceId: this.clientOptions?.audioDeviceId,
            disableInputAudio: this.clientOptions?.disableInputAudio,
          },
          apiGateway: this.clientOptions?.api?.apiGateway,
          sdpOverHttp: sdpOverHttp === true,
          metrics: {
            showPeerConnectionStatsReport:
              this.clientOptions?.metrics?.showPeerConnectionStatsReport ??
              false,
            peerConnectionStatsReportOutputFormat:
              this.clientOptions?.metrics
                ?.peerConnectionStatsReportOutputFormat ?? 'console',
          },
        },
        this.publicEventEmitter,
        this.internalEventEmitter,
        this.toolCallManager,
        connectionMilestones,
      );
    } catch (error) {
      connectionMilestones?.publishFailure({
        failureStage: 'streaming_client_initialization',
        ...getErrorMilestoneTags(error),
      });
      this.toolCallManager.clearSessionState();
      this.servedRegion = null;
      setMetricsContext({
        sessionId: null,
      });
      throw new ClientError(
        'Failed to initialize streaming client',
        ErrorCode.CLIENT_ERROR_CODE_SERVER_ERROR,
        500,
        {
          cause: error instanceof Error ? error.message : String(error),
          sessionId,
        },
      );
    }

    return sessionId;
  }

  private async startSessionIfNeeded(
    userProvidedAudioStream?: MediaStream,
    connectionMilestones?: ClientConnectionMilestoneRecorder,
  ) {
    if (!this.sessionId || !this.streamingClient) {
      await this.startSession(userProvidedAudioStream, connectionMilestones);

      if (!this.sessionId || !this.streamingClient) {
        connectionMilestones?.publishFailure({
          failureStage: 'start_session_validation',
        });
        throw new ClientError(
          'Session ID or streaming client is not available after starting session',
          ErrorCode.CLIENT_ERROR_CODE_SERVER_ERROR,
          500,
          {
            cause: 'Failed to initialize session properly',
          },
        );
      }
    }
  }

  public async stream(
    userProvidedAudioStream?: MediaStream,
  ): Promise<MediaStream[]> {
    if (this._isStreaming || this.cancelVideoElementWait) {
      throw new Error('Already streaming');
    }
    const connectionMilestones = this.startConnectionAttempt();
    if (this.clientOptions?.disableInputAudio && userProvidedAudioStream) {
      console.warn(
        'AnamClient: Input audio is disabled. User-provided audio stream will be ignored.',
      );
    }
    try {
      await this.startSessionIfNeeded(
        userProvidedAudioStream,
        connectionMilestones,
      );
    } catch (error) {
      connectionMilestones.publishFailure({
        failureStage: 'start_session',
        ...getErrorMilestoneTags(error),
      });
      throw error;
    }

    this._isStreaming = true;
    const streamingClient = this.streamingClient;
    try {
      return await this.startAndWaitForStreams(streamingClient);
    } catch (error) {
      await this.discardFailedStart(streamingClient);
      throw error;
    }
  }

  // Resolves with the persona's video and audio streams, or rejects if the
  // connection closes before both have arrived.
  private startAndWaitForStreams(
    streamingClient: StreamingClient | null,
  ): Promise<MediaStream[]> {
    return new Promise<MediaStream[]>((resolve, reject) => {
      const streams: MediaStream[] = [];
      let videoReceived = false;
      let audioReceived = false;
      const onVideo = (videoStream: MediaStream) => {
        streams.push(videoStream);
        videoReceived = true;
        resolveOnceComplete();
      };
      const onAudio = (audioStream: MediaStream) => {
        streams.push(audioStream);
        audioReceived = true;
        resolveOnceComplete();
      };
      const onClosed = (reason: ConnectionClosedCode, details?: string) => {
        removeListeners();
        reject(
          new Error(
            `Connection closed before streaming started: ${reason}${
              details ? ` (${details})` : ''
            }`,
          ),
        );
      };
      const removeListeners = () => {
        this.publicEventEmitter.removeListener(
          AnamEvent.VIDEO_STREAM_STARTED,
          onVideo,
        );
        this.publicEventEmitter.removeListener(
          AnamEvent.AUDIO_STREAM_STARTED,
          onAudio,
        );
        this.publicEventEmitter.removeListener(
          AnamEvent.CONNECTION_CLOSED,
          onClosed,
        );
      };
      const resolveOnceComplete = () => {
        if (videoReceived && audioReceived) {
          removeListeners();
          resolve(streams);
        }
      };
      this.publicEventEmitter.addListener(
        AnamEvent.VIDEO_STREAM_STARTED,
        onVideo,
      );
      this.publicEventEmitter.addListener(
        AnamEvent.AUDIO_STREAM_STARTED,
        onAudio,
      );
      this.publicEventEmitter.addListener(
        AnamEvent.CONNECTION_CLOSED,
        onClosed,
      );
      // start streaming
      streamingClient?.startConnection();
    });
  }

  // Forget a session whose start failed, so the next call starts a new one
  // instead of reporting "Already streaming".
  private async discardFailedStart(
    streamingClient: StreamingClient | null,
  ): Promise<void> {
    if (!streamingClient || this.streamingClient !== streamingClient) {
      return; // already stopped, or replaced by a newer session
    }
    this.toolCallManager.clearSessionState();
    this.streamingClient = null;
    this.sessionId = null;
    this.servedRegion = null;
    this._isStreaming = false;
    try {
      await streamingClient.stopConnection();
    } catch (error) {
      console.error('AnamClient: error stopping a failed start', error);
    }
  }

  // Runs before the session starts, so a missing element doesn't use one up.
  // The wait is for apps that render the element around the time they
  // call streamToVideoElement(): it only had to exist once the session had
  // started.
  // stopStreaming() ends the wait at once, and then no session is started.
  private waitForVideoElement(videoElementId: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + VIDEO_ELEMENT_TIMEOUT_MS;
      const settle = (finish: () => void) => {
        clearInterval(poll);
        this.cancelVideoElementWait = null;
        finish();
      };
      const cancel = () =>
        settle(() =>
          reject(new Error('Streaming was stopped before it started')),
        );
      const poll = setInterval(() => {
        if (document.getElementById(videoElementId)) {
          settle(resolve);
        } else if (Date.now() >= deadline) {
          settle(() =>
            reject(
              new Error(`Video element with id ${videoElementId} not found`),
            ),
          );
        }
      }, VIDEO_ELEMENT_POLL_MS);
      this.cancelVideoElementWait = cancel;
    });
  }

  /**
   * @deprecated This method is deprecated. Please use streamToVideoElement instead.
   */
  public async streamToVideoAndAudioElements(
    videoElementId: string,
    audioElementId: string,
    userProvidedAudioStream?: MediaStream,
  ): Promise<void> {
    console.warn(
      'AnamClient: streamToVideoAndAudioElements is deprecated. To avoid possible audio issues, please use streamToVideoElement instead.',
    );
    await this.streamToVideoElement(videoElementId, userProvidedAudioStream);
  }

  public async streamToVideoElement(
    videoElementId: string,
    userProvidedAudioStream?: MediaStream,
  ): Promise<void> {
    // Check before starting an attempt, as stream() does. Checking only after
    // the first await lets a call made while a session is stopping (e.g. from
    // a CONNECTION_CLOSED listener) pass the check once that session is
    // cleared, with no streaming client to start.
    if (this._isStreaming || this.cancelVideoElementWait) {
      throw new Error('Already streaming');
    }
    if (videoElementId && !document.getElementById(videoElementId)) {
      await this.waitForVideoElement(videoElementId);
      if (this._isStreaming) {
        throw new Error('Already streaming');
      }
    }
    const connectionMilestones = this.startConnectionAttempt();
    if (this.clientOptions?.disableInputAudio && userProvidedAudioStream) {
      console.warn(
        'AnamClient: Input audio is disabled. User-provided audio stream will be ignored.',
      );
    }
    try {
      await this.startSessionIfNeeded(
        userProvidedAudioStream,
        connectionMilestones,
      );
    } catch (error) {
      connectionMilestones.publishFailure({
        failureStage: 'start_session',
        ...getErrorMilestoneTags(error),
      });
      if (error instanceof ClientError) {
        throw error;
      }

      throw new ClientError(
        'Failed to start session',
        ErrorCode.CLIENT_ERROR_CODE_SERVER_ERROR,
        500,
        {
          cause: error instanceof Error ? error.message : String(error),
          sessionId: this.sessionId,
        },
      );
    }

    if (this._isStreaming) {
      connectionMilestones.publishFailure({
        failureStage: 'already_streaming',
      });
      throw new Error('Already streaming');
    }
    if (!this.streamingClient) {
      connectionMilestones.publishFailure({
        failureStage: 'streaming_client_missing',
      });
      throw new Error('Failed to stream: streaming client is not available');
    }
    // Set only once there is a client to start; otherwise isStreaming() would
    // stay true with nothing for stopStreaming() to stop.
    this._isStreaming = true;
    const streamingClient = this.streamingClient;

    try {
      streamingClient.setMediaStreamTargetById(videoElementId);
      streamingClient.startConnection();
    } catch (error) {
      connectionMilestones.publishFailure({
        failureStage: 'start_connection',
        ...getErrorMilestoneTags(error),
      });
      await this.discardFailedStart(streamingClient);
      throw error;
    }
  }

  /**
   * Send a talk command to make the persona speak the provided content.
   * @param content - The text content for the persona to speak
   * @throws Error if session is not started or not currently streaming
   */
  public async talk(content: string): Promise<void> {
    if (!this.streamingClient) {
      throw new Error(
        'Failed to send talk command: session is not started. Have you called startSession?',
      );
    }
    if (!this._isStreaming) {
      throw new Error(
        'Failed to send talk command: not currently streaming. Have you called stream?',
      );
    }
    await this.streamingClient.sendTalkCommand(content);
    return;
  }

  /**
   * Send a raw data message through the WebRTC data channel.
   * @param message - The message string to send through the data channel
   * @throws Error if session is not started
   */
  public sendDataMessage(message: string): void {
    if (this.streamingClient) {
      this.streamingClient.sendDataMessage(message);
    } else {
      throw new Error('Failed to send message: session is not started.');
    }
  }

  /**
   * Send a user text message in the active streaming session.
   * @param content - The text message content to send
   * @throws Error if not currently streaming or session is not started
   */
  public sendUserMessage(content: string): void {
    if (!this._isStreaming) {
      console.warn(
        'AnamClient: Not currently streaming. User message will not be sent.',
      );
      throw new Error('Failed to send user message: not currently streaming');
    }

    const sessionId = this.getActiveSessionId();
    if (!sessionId) {
      throw new Error('Failed to send user message: no active session');
    }

    const currentTimestamp = new Date().toISOString().replace('Z', '');
    const body = JSON.stringify({
      content,
      timestamp: currentTimestamp,
      session_id: sessionId,
      message_type: 'speech',
    });

    this.sendDataMessage(body);
  }

  public interruptPersona(): void {
    if (!this._isStreaming) {
      throw new Error(
        'Failed to send interrupt command: not currently streaming',
      );
    }

    const sessionId = this.getActiveSessionId();
    if (!sessionId) {
      throw new Error('Failed to send interrupt command: no active session');
    }

    const body = JSON.stringify({
      message_type: 'interrupt',
      session_id: sessionId,
      timestamp: new Date().toISOString(), // Removing the trailing Z is unnecessary.
    });

    this.sendDataMessage(body);
  }

  /**
   * Add context information to the active streaming session.
   * This allows injecting additional context (e.g., DOM state, user actions)
   * that the persona can use to inform its responses.
   * @param content - The context content string to send
   * @throws Error if not currently streaming or no active session
   */
  public addContext(content: string): void {
    if (!this._isStreaming) {
      throw new Error('Failed to add context: not currently streaming');
    }

    const sessionId = this.getActiveSessionId();
    if (!sessionId) {
      throw new Error('Failed to add context: no active session');
    }

    const body = JSON.stringify({
      message_type: 'context',
      session_id: sessionId,
      content,
    });

    this.sendDataMessage(body);
  }

  /**
   * Send a Director Note cue to the active streaming session without purging
   * buffered audio or video (Cara 4 avatars only).
   *
   * Omit timing to apply the cue immediately. `inSeconds` delays from now;
   * `atSeconds` targets an absolute offset from the start of persona speech.
   *
   * @param tag - Runtime performance cue understood by the engine.
   * @param options - Optional mutually exclusive cue timing.
   * @throws Error if not currently streaming, if the data channel is not open,
   * or if the cue is invalid
   */
  public sendDirectorNoteCue(
    tag: DirectorNoteCueTag,
    options: DirectorNoteCueOptions = {},
  ): void {
    if (!this._isStreaming) {
      throw new Error(
        'Failed to send Director Note cue: not currently streaming',
      );
    }

    if (typeof tag !== 'string' || tag.length === 0) {
      throw new Error(
        'Failed to send Director Note cue: tag must not be empty',
      );
    }
    if (Buffer.byteLength(tag, 'utf8') > 64) {
      throw new Error(
        'Failed to send Director Note cue: tag must not exceed 64 bytes',
      );
    }
    if (!(DIRECTOR_NOTE_CUE_TAGS as readonly string[]).includes(tag)) {
      throw new Error(
        `Failed to send Director Note cue: unsupported tag "${tag}"`,
      );
    }

    const { inSeconds, atSeconds } = options;
    if (inSeconds !== undefined && atSeconds !== undefined) {
      throw new Error(
        'Failed to send Director Note cue: provide only one of inSeconds or atSeconds',
      );
    }
    for (const [name, value] of [
      ['inSeconds', inSeconds],
      ['atSeconds', atSeconds],
    ] as const) {
      if (
        value !== undefined &&
        (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
      ) {
        throw new Error(
          `Failed to send Director Note cue: ${name} must be a finite non-negative number`,
        );
      }
    }

    const body = JSON.stringify({
      message_type: 'director_note_cue',
      cue: { tag },
      ...(inSeconds !== undefined ? { in_seconds: inSeconds } : {}),
      ...(atSeconds !== undefined ? { at_seconds: atSeconds } : {}),
    });

    if (!this.streamingClient?.sendDataMessage(body)) {
      throw new Error(
        'Failed to send Director Note cue: data channel is not open',
      );
    }
  }

  public stopStreaming(): Promise<void> {
    this.cancelVideoElementWait?.();
    const streamingClient = this.streamingClient;
    if (!streamingClient || this.pendingStops.has(streamingClient)) {
      // A repeat call, including one from a CONNECTION_CLOSED listener, waits
      // for every teardown still running instead of emitting again, so a
      // caller that awaits it knows each microphone and connection is
      // released.
      return this.waitForPendingStops();
    }
    let settle!: { resolve: () => void; reject: (error: unknown) => void };
    const stop = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    this.pendingStops.set(streamingClient, stop);
    // Remove before settling, so code that runs once this stop settles never
    // waits on it again.
    const done = () => this.pendingStops.delete(streamingClient);
    this.teardownStreamingClient(streamingClient).then(
      () => {
        done();
        settle.resolve();
      },
      (error: unknown) => {
        done();
        settle.reject(error);
      },
    );
    return stop;
  }

  private waitForPendingStops(): Promise<void> {
    if (this.pendingStops.size === 0) {
      return Promise.resolve();
    }
    // Wait for all of them to settle, not just until the first one fails,
    // then reject with the first error. ES2015 only: the build targets
    // es2015, so Promise.allSettled may be missing at runtime.
    const settled = Array.from(this.pendingStops.values(), (stop) =>
      stop.then(
        () => undefined,
        (error: unknown) => ({ error }),
      ),
    );
    return Promise.all(settled).then((results) => {
      const failed = results.find((result) => result !== undefined);
      if (failed) {
        throw failed.error;
      }
    });
  }

  private async teardownStreamingClient(
    streamingClient: StreamingClient,
  ): Promise<void> {
    const closingAttemptId = getMetricsContext().attemptCorrelationId;
    try {
      this.toolCallManager.clearSessionState();
      // Close listeners still see the closing session as on the transport
      // close paths: isStreaming() is true, messages can still be sent, and
      // stream() reports "Already streaming".
      this.publicEventEmitter.emit(
        AnamEvent.CONNECTION_CLOSED,
        ConnectionClosedCode.NORMAL,
      );
    } finally {
      // Clear before awaiting so a slow shutdown can't clear the state of a
      // session started in the meantime.
      if (this.streamingClient === streamingClient) {
        this.streamingClient = null;
      }
      this.sessionId = null;
      this.servedRegion = null;
      this._isStreaming = false;
      try {
        await streamingClient.stopConnection();
      } finally {
        // Reset after shutdown so its last metrics (e.g. the final heartbeat)
        // keep this attempt's tags, and only if no new attempt has started.
        if (getMetricsContext().attemptCorrelationId === closingAttemptId) {
          setMetricsContext({
            attemptCorrelationId: null,
            sessionId: null,
            organizationId: this.organizationId,
          });
        }
      }
    }
  }

  public isStreaming(): boolean {
    return this._isStreaming;
  }

  public setPersonaConfig(personaConfig: PersonaConfig): void {
    this.validatePersonaConfigOrThrow(personaConfig);
    this.personaConfig = personaConfig;
  }

  public getPersonaConfig(): PersonaConfig | undefined {
    return this.personaConfig;
  }

  // A PENDING state copied from an earlier session is stale: a new client has
  // no request in flight, and PENDING would stop it from asking at all.
  private inputAudioStateForNewSession(): InputAudioState {
    if (this.inputAudioState.permissionState === AudioPermissionState.PENDING) {
      this.inputAudioState = {
        ...this.inputAudioState,
        permissionState: AudioPermissionState.NOT_REQUESTED,
      };
    }
    return this.inputAudioState;
  }

  public getInputAudioState(): InputAudioState {
    if (this.clientOptions?.disableInputAudio) {
      console.warn(
        'AnamClient: Audio state will not be used because input audio is disabled.',
      );
    }
    // if streaming client is available, make sure our state is up to date
    if (this.streamingClient) {
      this.inputAudioState = this.streamingClient.getInputAudioState();
    }
    return this.inputAudioState;
  }
  public muteInputAudio(): InputAudioState {
    if (this.clientOptions?.disableInputAudio) {
      console.warn(
        'AnamClient: Input audio is disabled. Muting input audio will have no effect.',
      );
    }
    if (this.streamingClient && !this.clientOptions?.disableInputAudio) {
      this.inputAudioState = this.streamingClient.muteInputAudio();
    } else {
      this.inputAudioState = {
        ...this.inputAudioState,
        isMuted: true,
      };
    }
    return this.inputAudioState;
  }

  public unmuteInputAudio(): InputAudioState {
    if (this.clientOptions?.disableInputAudio) {
      console.warn(
        'AnamClient: Input audio is disabled. Unmuting input audio will have no effect.',
      );
    }
    if (this.streamingClient && !this.clientOptions?.disableInputAudio) {
      this.inputAudioState = this.streamingClient.unmuteInputAudio();
    } else {
      this.inputAudioState = {
        ...this.inputAudioState,
        isMuted: false,
      };
    }
    return this.inputAudioState;
  }

  public async changeAudioInputDevice(deviceId: string): Promise<void> {
    if (this.clientOptions?.disableInputAudio) {
      throw new Error(
        'AnamClient: Cannot change audio input device because input audio is disabled.',
      );
    }

    if (!this._isStreaming) {
      throw new Error(
        'AnamClient: Cannot change audio input device while not streaming. Start streaming first.',
      );
    }

    if (!this.streamingClient) {
      throw new Error(
        'AnamClient: Cannot change audio input device because streaming client is not available. Start streaming first.',
      );
    }

    await this.streamingClient.changeAudioInputDevice(deviceId);
  }

  /**
   * Create a talk message stream for sending text chunks to TTS.
   *
   * The stream manages the correlationId internally so you don't need to track it across
   * chunks. Use this for streaming LLM output, or for speech before and after a tool
   * call. Set an utteranceId on the first chunk of an utterance, then omit it on
   * continuation chunks. A new utteranceId queues the next utterance after the current
   * one while keeping both in the same speech sequence. All chunks in the sequence share
   * one correlationId for interruption handling.
   */
  public createTalkMessageStream(correlationId?: string): TalkMessageStream {
    if (!this.streamingClient) {
      throw new Error(
        'Failed to start talk message stream: session is not started.',
      );
    }
    if (correlationId && correlationId.trim() === '') {
      throw new Error(
        'Failed to start talk message stream: correlationId is empty',
      );
    }

    return this.streamingClient.startTalkMessageStream(correlationId);
  }

  /**
   * Create a stream for sending PCM audio for the persona to speak.
   *
   * Unlike talk streams, audio chunks are not confirmed: a signalling connection that
   * stops working without closing can lose them, and no MESSAGE_DELIVERY_FAILED is
   * emitted.
   */
  public createAgentAudioInputStream(
    config: AgentAudioInputConfig,
  ): AgentAudioInputStream {
    if (!this.streamingClient) {
      throw new Error(
        'Failed to create agent audio input stream: session is not started.',
      );
    }
    return this.streamingClient.createAgentAudioInputStream(config);
  }

  /**
   * Event handling
   */
  public addListener<K extends AnamEvent>(
    event: K,
    callback: EventCallbacks[K],
  ): void {
    this.publicEventEmitter.addListener(event, callback);
  }

  public removeListener<K extends AnamEvent>(
    event: K,
    callback: EventCallbacks[K],
  ): void {
    this.publicEventEmitter.removeListener(event, callback);
  }

  public getActiveSessionId(): string | null {
    return this.sessionId;
  }

  public getActiveSessionRegion(): string | null {
    return this.servedRegion;
  }

  public registerToolCallHandler(
    toolName: string,
    handler: ToolCallHandler,
  ): () => void {
    return this.toolCallManager.registerHandler(toolName, handler);
  }

  private validatePersonaConfigOrThrow(
    personaConfig: PersonaConfig | undefined,
  ): void {
    const configError = getPersonaConfigValidationError(personaConfig);
    if (configError) {
      throw new ClientError(
        configError,
        ErrorCode.CLIENT_ERROR_CODE_CONFIGURATION_ERROR,
        400,
      );
    }
  }
}

const getErrorMilestoneTags = (
  error: unknown,
): Record<string, string | number> => {
  if (error instanceof ClientError) {
    return {
      errorName: error.name,
      errorCode: error.code,
      httpStatusCode: error.statusCode,
    };
  }
  if (error instanceof Error) {
    return { errorName: error.name };
  }
  return {};
};

const isValidDirectorNotesExpressivity = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= 1;

const getPersonaConfigValidationError = (
  personaConfig: PersonaConfig | undefined,
): string | undefined => {
  const directorNotesExpressivity = personaConfig?.directorNotes?.expressivity;
  if (
    directorNotesExpressivity !== undefined &&
    !isValidDirectorNotesExpressivity(directorNotesExpressivity)
  ) {
    return 'Director Notes expressivity must be a finite number between 0 and 1';
  }
  return undefined;
};

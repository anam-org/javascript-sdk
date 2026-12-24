import { ApiOptions } from '../types';
import { ConnectionMilestoneMetricsOptions } from './ConnectionMilestoneMetricsOptions';
import { VoiceDetectionOptions } from './VoiceDetectionOptions';

export interface AnamPublicClientOptions {
  api?: ApiOptions;
  voiceDetection?: VoiceDetectionOptions;
  /**
   * Opt in (`true`) or explicitly opt out (`false`) of server-side uplink echo
   * cancellation (WebRTC AEC3 on the server). This is separate from the
   * browser's own `echoCancellation` audio track constraint and is most useful
   * when browser echo cancellation is unavailable or turned off.
   *
   * Precedence: on non-public session tokens, a `serverEchoCancellation` value
   * set on the server-minted token always wins over this client option. On
   * opaque public tokens (share, embed, widget), the server ignores this client
   * option even when unset on the token. Leaving this unset defers to the token
   * or organization default. Explicit `false` opts out even when the
   * organization flag is enabled.
   *
   * Supported only on in-house WebRTC sessions where Anam runs speech-to-text,
   * with any `sttProvider` (not LiveKit, Agora, Daily, WHIP, ElevenLabs agent,
   * or audio passthrough). Cannot be
   * combined with `disableInputAudio: true` when set to `true`.
   *
   * When enabled on a session with an engine LLM and a greeting, the opening
   * greeting cannot be interrupted until it finishes playing.
   */
  serverEchoCancellation?: boolean;
  audioDeviceId?: string;
  disableInputAudio?: boolean;
  metrics?: ConnectionMilestoneMetricsOptions & {
    showPeerConnectionStatsReport?: boolean;
    peerConnectionStatsReportOutputFormat?: 'console' | 'json';
    /**
     * When true, disables sending client metrics to Anam's telemetry endpoint.
     * Useful for privacy-conscious deployments or air-gapped environments.
     * @default false
     */
    disableClientMetrics?: boolean;
  };
  iceServers?: RTCIceServer[];
  /**
   * Full RTCConfiguration passed through to the underlying RTCPeerConnection.
   * Use e.g. `{ iceTransportPolicy: 'relay' }` to force TURN-relay-only on
   * networks that drop UDP. The top-level `iceServers` option (when set) takes
   * precedence over `rtcConfiguration.iceServers`.
   */
  rtcConfiguration?: RTCConfiguration;
}

import { ApiOptions } from '../types';
import { EgressOptions } from './coreApi/EgressOptions';
import { ConnectionMilestoneMetricsOptions } from './ConnectionMilestoneMetricsOptions';
import { VoiceDetectionOptions } from './VoiceDetectionOptions';

export interface AnamPublicClientOptions {
  api?: ApiOptions;
  voiceDetection?: VoiceDetectionOptions;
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
  /**
   * Experimental. Publishes the avatar's audio and video to a WHIP endpoint
   * instead of this client. Start the session with `connect()`: `stream()`
   * and `streamToVideoElement()` are not available.
   *
   * Only for clients created with an API key. With a session token, set
   * `sessionOptions.egress` when you create the token, then call `connect()`.
   */
  egress?: EgressOptions;
}

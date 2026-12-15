import { SignallingClientOptions } from '../../types';
import { EngineApiRestClientOptions } from '../engineApi/EngineApiRestClientOptions';
import { InputAudioOptions } from './InputAudioOptions';
import { ApiGatewayConfig } from '../ApiGatewayConfig';

export interface StreamingClientOptions {
  engine: EngineApiRestClientOptions;
  signalling: SignallingClientOptions;
  iceServers: RTCIceServer[];
  iceTransportPolicy?: RTCIceTransportPolicy;
  rtcConfiguration?: RTCConfiguration;
  inputAudio: InputAudioOptions;
  apiGateway?: ApiGatewayConfig;
  /** From the session's clientConfig; offer over HTTP only when true (ENGINE-39). */
  sdpOverHttp?: boolean;
  /**
   * When false, the offer asks for no avatar audio or video: the session's
   * media goes elsewhere (egress). The microphone is still sent unless input
   * audio is disabled. Defaults to true.
   */
  receiveAvatarMedia?: boolean;
  metrics?: {
    showPeerConnectionStatsReport?: boolean;
    peerConnectionStatsReportOutputFormat?: 'console' | 'json';
  };
}

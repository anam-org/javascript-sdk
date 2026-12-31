import { VoiceDetectionOptions } from '../VoiceDetectionOptions';

export interface StartSessionOptions {
  voiceDetection?: VoiceDetectionOptions;
  serverEchoCancellation?: boolean;
}

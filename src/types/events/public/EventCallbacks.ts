import { ConnectionClosedCode } from './ConnectionClosedCodes';
import { MessageDeliveryFailure } from './MessageDeliveryFailure';
import {
  Message,
  MessageStreamEvent,
  AnamEvent,
  ClientToolEvent,
  DirectorNoteCueAppliedEvent,
  PersonaConfigUpdateAppliedEvent,
  ReasoningMessage,
  ReasoningStreamEvent,
  ToolCallFailedPayload,
  ToolCallCompletedPayload,
  ToolCallStartedPayload,
} from '../../index';

export type EventCallbacks = {
  [AnamEvent.MESSAGE_HISTORY_UPDATED]: (messages: Message[]) => void;
  [AnamEvent.MESSAGE_STREAM_EVENT_RECEIVED]: (
    messageEvent: MessageStreamEvent,
  ) => void;
  [AnamEvent.CONNECTION_ESTABLISHED]: () => void;
  [AnamEvent.DATA_CHANNEL_OPEN]: () => void;
  [AnamEvent.CONNECTION_CLOSED]: (
    reason: ConnectionClosedCode,
    details?: string,
  ) => void;
  [AnamEvent.INPUT_AUDIO_STREAM_STARTED]: (audioStream: MediaStream) => void;
  [AnamEvent.VIDEO_STREAM_STARTED]: (videoStream: MediaStream) => void;
  [AnamEvent.VIDEO_PLAY_STARTED]: () => void;
  [AnamEvent.AUDIO_STREAM_STARTED]: (audioStream: MediaStream) => void;
  [AnamEvent.TALK_STREAM_INTERRUPTED]: (correlationId: string) => void;
  [AnamEvent.MESSAGE_DELIVERY_FAILED]: (
    failure: MessageDeliveryFailure,
  ) => void;
  [AnamEvent.SESSION_READY]: (sessionId: string) => void;
  /**
   * A warning from Anam about this session, as plain text for a person to
   * read. Among others, the session sends one when it starts without the tools
   * of an MCP server: the server couldn't be reached, its sign-in needs
   * renewing, or some of its selected tools were left out. The session carries
   * on without them. The text can change, so show or log it rather than
   * matching on it.
   */
  [AnamEvent.SERVER_WARNING]: (message: string) => void;
  [AnamEvent.MIC_PERMISSION_PENDING]: () => void;
  [AnamEvent.MIC_PERMISSION_GRANTED]: () => void;
  [AnamEvent.MIC_PERMISSION_DENIED]: (error: string) => void;
  [AnamEvent.INPUT_AUDIO_DEVICE_CHANGED]: (deviceId: string) => void;
  [AnamEvent.CLIENT_TOOL_EVENT_RECEIVED]: (
    clientToolEvent: ClientToolEvent,
  ) => void;
  [AnamEvent.TOOL_CALL_STARTED]: (
    toolCallEvent: ToolCallStartedPayload,
  ) => void;
  [AnamEvent.TOOL_CALL_COMPLETED]: (
    toolCallEvent: ToolCallCompletedPayload,
  ) => void;
  [AnamEvent.TOOL_CALL_FAILED]: (toolCallEvent: ToolCallFailedPayload) => void;
  [AnamEvent.REASONING_HISTORY_UPDATED]: (
    thoughtMessages: ReasoningMessage[],
  ) => void;
  [AnamEvent.REASONING_STREAM_EVENT_RECEIVED]: (
    thoughtEvent: ReasoningStreamEvent,
  ) => void;
  [AnamEvent.USER_SPEECH_STARTED]: (correlationId: string) => void;
  [AnamEvent.USER_SPEECH_ENDED]: (correlationId: string) => void;
  [AnamEvent.DIRECTOR_NOTE_CUE_APPLIED]: (
    cueAppliedEvent: DirectorNoteCueAppliedEvent,
  ) => void;
  [AnamEvent.PERSONA_CONFIG_UPDATE_APPLIED]: (
    updateAppliedEvent: PersonaConfigUpdateAppliedEvent,
  ) => void;
};

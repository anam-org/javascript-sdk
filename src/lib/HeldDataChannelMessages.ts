const MAX_HELD_MESSAGES = 100;
// Cues and interrupts act on whatever is playing when they arrive, so an old one
// is worse than none. The engine gives up on cues waiting for a turn after 5s too.
const MAX_CUE_OR_INTERRUPT_AGE_MS = 5000;

interface HeldMessage {
  body: string;
  // null when the caller sent something other than a JSON object.
  payload: Record<string, unknown> | null;
  heldAtMs: number;
}

const isCue = ({ payload }: HeldMessage) =>
  payload?.message_type === 'director_note_cue';
const isInterrupt = ({ payload }: HeldMessage) =>
  payload?.message_type === 'interrupt';

/**
 * Messages sent before one session's data channel first opens, kept in order.
 *
 * Works on message bodies, so messages an app builds itself for
 * sendDataMessage() get the same treatment as the SDK's own.
 */
export class HeldDataChannelMessages {
  private held: HeldMessage[] = [];
  // Set when agent audio replaces a held interrupt. The earlier reply is then
  // still playing, and the engine would give it any cue sent on open.
  private cuesWouldHitEarlierReply = false;
  private aReplyHasStarted = false;

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Returns false if there is no room, in which case the message is not kept. */
  public hold(body: string): boolean {
    const message = { body, payload: parseObject(body), heldAtMs: this.now() };
    if (isInterrupt(message)) {
      // Earlier cues were for the reply being interrupted.
      this.held = this.held.filter((m) => !isCue(m) && !isInterrupt(m));
      this.cuesWouldHitEarlierReply = false;
    }
    if (this.held.length >= MAX_HELD_MESSAGES) {
      return false;
    }
    this.held.push(message);
    return true;
  }

  /**
   * Call when the app starts a new reply. A held interrupt was for an earlier
   * one, and the engine would apply it to this one instead: for agent audio it
   * then discards the rest of the sequence.
   *
   * Cues stay, because an app may send a reply's cues before its audio. The
   * exception is agent audio that replaces a held interrupt: unlike talk() and
   * talk streams it doesn't interrupt the earlier reply, so its cues would be
   * applied to that one.
   */
  public onReplyStarted({
    interruptsEarlierReply,
  }: {
    interruptsEarlierReply: boolean;
  }): void {
    if (interruptsEarlierReply) {
      this.cuesWouldHitEarlierReply = false;
    } else if (this.aReplyHasStarted && this.held.some(isInterrupt)) {
      this.cuesWouldHitEarlierReply = true;
    }
    this.aReplyHasStarted = true;
    this.held = this.held.filter((message) => !isInterrupt(message));
  }

  /** Removes every message and returns the ones still worth sending, in order. */
  public drain(): string[] {
    const now = this.now();
    const messages = this.held;
    this.held = [];
    return messages
      .filter((message) => !(isCue(message) && this.cuesWouldHitEarlierReply))
      .filter(
        (message) =>
          !(isCue(message) || isInterrupt(message)) ||
          now - message.heldAtMs <= MAX_CUE_OR_INTERRUPT_AGE_MS,
      )
      .map((message) => withElapsedDelay(message, now));
  }

  public get size(): number {
    return this.held.length;
  }
}

function parseObject(body: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(body);
    return typeof parsed === 'object' && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

// in_seconds counts from when the engine receives the cue, so take off the time
// spent held. at_seconds counts from the start of the turn and stays as it is.
function withElapsedDelay(message: HeldMessage, now: number): string {
  const { body, payload, heldAtMs } = message;
  if (!isCue(message) || typeof payload?.in_seconds !== 'number') {
    return body;
  }
  const remaining = payload.in_seconds - (now - heldAtMs) / 1000;
  return JSON.stringify({ ...payload, in_seconds: Math.max(remaining, 0) });
}

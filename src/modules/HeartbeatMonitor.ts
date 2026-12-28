// A chunk fails when the heartbeat that would confirm it is unanswered for this long.
export const HEARTBEAT_ACK_TIMEOUT_MS = 3000;
// A socket with a heartbeat waiting is presumed dead once it has made no progress for
// this long: no answer, and no backlog shrinking in the browser. Replacing a
// socket that is only slow loses what is in flight, because the engine closes the old
// socket when the new one connects, and the new one uses the same slow path.
export const HEARTBEAT_DEAD_SOCKET_MS = 5000;
// The longest a shrinking backlog can keep a socket that answers nothing. Leaving the
// browser is not proof of delivery: the operating system accepts data for a dead
// connection too, until its own buffers fill.
export const HEARTBEAT_MAX_SILENCE_MS = 30000;
// How often the send queue is checked while something is in it.
export const HEARTBEAT_QUEUE_POLL_MS = 1000;
// A heartbeat is written after this many bytes of audio, so a long burst is answered
// piece by piece. Without them, audio queued beyond the browser, such as in a proxy,
// would show no progress until all of it had arrived. Small enough that a path well
// below the rate of speech still answers within HEARTBEAT_DEAD_SOCKET_MS.
export const HEARTBEAT_AUDIO_PROBE_BYTES = 32 * 1024;
// An unanswered heartbeat older than this makes the socket suspect: new talk-stream
// chunks fail instead of being written into it. A healthy answer takes well under 1s.
export const HEARTBEAT_SUSPECT_MS = 1500;
// Chunks written within this window share one confirming heartbeat.
export const HEARTBEAT_PROBE_COALESCE_MS = 100;

export interface HeartbeatMonitorCallbacks {
  // Writes a heartbeat; returns false when it could not be written.
  sendHeartbeat: (seq: number) => boolean;
  // Bytes written to the socket that have not left the browser yet.
  queuedBytes: () => number;
  // The socket is presumed dead. failedChunks is whether any chunk has failed for
  // want of an answer since the last one arrived.
  onAckTimeout: (failedChunks: boolean) => void;
  // A correlationId's chunks could not be confirmed.
  onDeliveryFailed: (correlationId: string) => void;
  // Time from writing a heartbeat to receiving its answer.
  onRoundTrip?: (ms: number) => void;
}

interface PendingHeartbeat {
  seq: number;
  sentAt: number;
}

interface UnconfirmedChunk {
  correlationId: string;
  // The first heartbeat written after the chunk; its answer confirms the chunk.
  confirmedBy: number;
}

/**
 * Sends sequenced heartbeats and matches the engine's answers. The engine answers
 * from the loop that reads client messages, so the answer to heartbeat N confirms
 * that everything written before heartbeat N arrived. A half-open socket accepts
 * writes without error, so an answer is the only proof that anything got through.
 *
 * Talk-stream chunks are tracked until a heartbeat written after them is answered,
 * and a heartbeat is sent shortly after each chunk so that happens within one round
 * trip. Chunks are never resent: an unconfirmed chunk fails its stream.
 *
 * A chunk that is not confirmed in time fails without giving up on the socket: a slow
 * socket still delivers. Only one that makes no progress is reported through
 * onAckTimeout, so agent audio gets the time it needs to drain. Audio is not tracked
 * for failure, but heartbeats are written among and after it to show that progress.
 */
export class HeartbeatMonitor {
  // Never reset: an answer replayed onto a new socket must not confirm chunks
  // written to it.
  private nextSeq = 0;
  private pending: PendingHeartbeat[] = [];
  private unconfirmed: UnconfirmedChunk[] = [];
  private failedSinceAnswer = false;
  private lastSentAt = -Infinity;
  private lastAnswerAt = -Infinity;
  private lastDrainAt = -Infinity;
  private lastQueuedBytes = 0;
  private audioBytesSinceBeat = 0;
  private enabled = true;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private callbacks: HeartbeatMonitorCallbacks;

  constructor(callbacks: HeartbeatMonitorCallbacks) {
    this.callbacks = callbacks;
  }

  public beat(): void {
    this.audioBytesSinceBeat = 0;
    const seq = this.nextSeq++;
    if (!this.callbacks.sendHeartbeat(seq)) {
      // Chunks waiting on this heartbeat can no longer be confirmed.
      this.failUnconfirmed();
      return;
    }
    if (!this.enabled) {
      return;
    }
    const now = Date.now();
    this.lastSentAt = now;
    this.pending.push({ seq, sentAt: now });
    this.scheduleTimeout();
  }

  public trackChunk(correlationId: string): void {
    if (!this.enabled) {
      return;
    }
    this.unconfirmed.push({ correlationId, confirmedBy: this.nextSeq });
    this.requestProbe();
  }

  // Agent audio was written to the socket.
  public onAudioSent(bytes: number): void {
    if (!this.enabled) {
      return;
    }
    this.audioBytesSinceBeat += bytes;
    // Counted rather than timed: a burst written in one task leaves no room for the
    // probe timer to run.
    if (this.audioBytesSinceBeat >= HEARTBEAT_AUDIO_PROBE_BYTES) {
      this.beat();
    }
    if (this.audioBytesSinceBeat > 0) {
      this.requestProbe();
    }
  }

  // Runs a socket write, comparing the send queue before it so that what the write
  // adds cannot hide what has drained since the last look.
  public aroundWrite(write: () => void): void {
    this.observeQueue();
    try {
      write();
    } finally {
      this.lastQueuedBytes = this.callbacks.queuedBytes();
    }
  }

  public onAck(seq: number): void {
    // Only an answer to a heartbeat still waiting for one counts. Any other seq was
    // never sent on this socket or is already covered, and must confirm nothing.
    const answered = this.pending.find((heartbeat) => heartbeat.seq === seq);
    if (!answered) {
      return;
    }
    this.lastAnswerAt = Date.now();
    this.callbacks.onRoundTrip?.(this.lastAnswerAt - answered.sentAt);
    this.failedSinceAnswer = false;
    this.pending = this.pending.filter((heartbeat) => heartbeat.seq > seq);
    this.unconfirmed = this.unconfirmed.filter(
      (chunk) => chunk.confirmedBy > seq,
    );
    this.scheduleTimeout();
  }

  public isSuspect(): boolean {
    return (
      this.pending.length > 0 &&
      Date.now() - this.pending[0].sentAt >= HEARTBEAT_SUSPECT_MS
    );
  }

  // Forget a correlationId's chunks without reporting a failure.
  public drop(correlationId: string): void {
    this.unconfirmed = this.unconfirmed.filter(
      (chunk) => chunk.correlationId !== correlationId,
    );
  }

  // The socket is gone: its heartbeats will not be answered, so its chunks fail.
  public reset(): void {
    this.forgetSocket();
    this.failUnconfirmed();
  }

  // The engine does not answer heartbeats: stop tracking without reporting anything.
  public disable(): void {
    this.enabled = false;
    this.clear();
  }

  public clear(): void {
    this.forgetSocket();
    this.unconfirmed = [];
  }

  private forgetSocket(): void {
    this.pending = [];
    this.failedSinceAnswer = false;
    this.lastAnswerAt = -Infinity;
    this.lastDrainAt = -Infinity;
    this.lastQueuedBytes = 0;
    this.audioBytesSinceBeat = 0;
    this.clearTimers();
  }

  private observeQueue(): void {
    const queued = this.callbacks.queuedBytes();
    // Only a backlog that is shrinking counts. A queue that empties means the browser
    // is not what is holding the data up, and it empties after every small write to a
    // dead connection too, which would hide it for as long as audio is streamed.
    if (queued > 0 && queued < this.lastQueuedBytes) {
      this.lastDrainAt = Date.now();
    }
    this.lastQueuedBytes = queued;
  }

  // When the socket is presumed dead unless it makes progress first. Only
  // meaningful while a heartbeat is waiting.
  private deadAt(): number {
    const silentSince = Math.max(this.pending[0].sentAt, this.lastAnswerAt);
    return Math.min(
      Math.max(silentSince, this.lastDrainAt) + HEARTBEAT_DEAD_SOCKET_MS,
      silentSince + HEARTBEAT_MAX_SILENCE_MS,
    );
  }

  private requestProbe(): void {
    if (this.probeTimer) {
      return;
    }
    const delay = Math.max(
      0,
      this.lastSentAt + HEARTBEAT_PROBE_COALESCE_MS - Date.now(),
    );
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      this.beat();
    }, delay);
  }

  private scheduleTimeout(): void {
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    if (this.pending.length === 0) {
      return;
    }
    // Both lists are in sending order, so the first chunk is the first to expire. Its
    // heartbeat is not pending if it has yet to be sent; sending it reschedules.
    const chunkHeartbeat = this.pending.find(
      ({ seq }) => seq === this.unconfirmed[0]?.confirmedBy,
    );
    const deadline = Math.min(
      this.deadAt(),
      chunkHeartbeat
        ? chunkHeartbeat.sentAt + HEARTBEAT_ACK_TIMEOUT_MS
        : Infinity,
      this.lastQueuedBytes > 0
        ? Date.now() + HEARTBEAT_QUEUE_POLL_MS
        : Infinity,
    );
    this.timeoutTimer = setTimeout(
      () => {
        this.timeoutTimer = null;
        this.onDeadline();
      },
      Math.max(0, deadline - Date.now()),
    );
  }

  private onDeadline(): void {
    const now = Date.now();
    this.observeQueue();
    if (now >= this.deadAt()) {
      this.pending = [];
      const failedChunks = this.failUnconfirmed() || this.failedSinceAnswer;
      this.failedSinceAnswer = false;
      this.callbacks.onAckTimeout(failedChunks);
      return;
    }
    const overdue = this.pending.filter(
      ({ sentAt }) => now - sentAt >= HEARTBEAT_ACK_TIMEOUT_MS,
    );
    const lastOverdueSeq = overdue[overdue.length - 1]?.seq ?? -1;
    if (this.failUnconfirmed(lastOverdueSeq)) {
      this.failedSinceAnswer = true;
    }
    // A failure listener may have stopped the session, which leaves nothing pending.
    this.scheduleTimeout();
  }

  // Fails the chunks waiting on heartbeats up to lastSeq, or all of them.
  private failUnconfirmed(lastSeq = Infinity): boolean {
    const failed = this.unconfirmed.filter(
      (chunk) => chunk.confirmedBy <= lastSeq,
    );
    this.unconfirmed = this.unconfirmed.filter(
      (chunk) => chunk.confirmedBy > lastSeq,
    );
    const correlationIds = [
      ...new Set(failed.map((chunk) => chunk.correlationId)),
    ];
    correlationIds.forEach((id) => this.callbacks.onDeliveryFailed(id));
    return correlationIds.length > 0;
  }

  private clearTimers(): void {
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
  }
}

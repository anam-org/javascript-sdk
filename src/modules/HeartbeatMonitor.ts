// A chunk fails when the heartbeat that would confirm it is unanswered for this long,
// and so does the socket unless agent audio is on its way.
export const HEARTBEAT_ACK_TIMEOUT_MS = 3000;
// While agent audio is on its way, the socket is presumed dead only once it has made no
// progress for this long: no answer, and no backlog shrinking in the browser. Replacing
// a socket that is only slow loses that audio, because the engine closes the old socket
// when the new one connects, and the new one uses the same slow path.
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
// The same for audio, which arrives continuously and is not waited on by an app.
export const HEARTBEAT_AUDIO_PROBE_MS = 500;

export interface HeartbeatMonitorCallbacks {
  // Writes a heartbeat; returns false when it could not be written.
  sendHeartbeat: (seq: number) => boolean;
  // Bytes written to the socket that have not left the browser yet.
  queuedBytes: () => number;
  // The socket should be given up. failedChunks is whether any chunk has failed for
  // want of an answer since the last one arrived. Giving it up must call reset().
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
 * A socket that does not answer in time is reported through onAckTimeout. While agent
 * audio is on its way, a socket that is only slow is kept so the audio can drain. Audio
 * is not tracked for failure, but heartbeats are written among and after it to show
 * that progress. Without audio there is nothing to protect, and keeping the socket
 * would let a failed chunk arrive late and interrupt the app's fallback.
 */
export class HeartbeatMonitor {
  // Never reset: an answer replayed onto a new socket must not confirm chunks
  // written to it.
  private nextSeq = 0;
  private pending: PendingHeartbeat[] = [];
  // Overdue heartbeats on a socket that was kept anyway. They no longer count against
  // it, but a late answer still confirms what was written before them.
  private excused: PendingHeartbeat[] = [];
  private unconfirmed: UnconfirmedChunk[] = [];
  private failedSinceAnswer = false;
  private lastSentAt = -Infinity;
  private lastAnswerAt = -Infinity;
  private lastDrainAt = -Infinity;
  private lastQueuedBytes = 0;
  private audioBytesSinceBeat = 0;
  // The first heartbeat written after the latest audio; its answer confirms the audio.
  private audioConfirmedBy: number | null = null;
  private audioConfirmedAt = -Infinity;
  private enabled = true;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private probeDueAt = 0;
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
    const now = this.now();
    this.lastSentAt = now;
    this.pending.push({ seq, sentAt: now });
    // This heartbeat covers everything a waiting probe was for.
    this.clearProbeTimer();
    this.scheduleTimeout();
  }

  public trackChunk(correlationId: string): void {
    if (!this.enabled) {
      return;
    }
    this.unconfirmed.push({ correlationId, confirmedBy: this.nextSeq });
    this.requestProbe(HEARTBEAT_PROBE_COALESCE_MS);
  }

  // Agent audio was written to the socket.
  public onAudioSent(bytes: number): void {
    if (!this.enabled) {
      return;
    }
    this.audioBytesSinceBeat += bytes;
    this.audioConfirmedBy = this.nextSeq;
    // Counted rather than timed: a burst written in one task leaves no room for the
    // probe timer to run.
    if (this.audioBytesSinceBeat >= HEARTBEAT_AUDIO_PROBE_BYTES) {
      this.beat();
    }
    if (this.audioBytesSinceBeat > 0) {
      this.requestProbe(HEARTBEAT_AUDIO_PROBE_MS);
    }
  }

  // Runs a socket write, comparing the send queue before it so that what the write
  // adds cannot hide what has drained since the last look.
  public aroundWrite(write: () => void): void {
    this.observeQueue();
    write();
    this.lastQueuedBytes = this.callbacks.queuedBytes();
  }

  public onAck(seq: number): void {
    // Only an answer to a heartbeat still waiting for one counts. Any other seq was
    // never sent on this socket or is already covered, and must confirm nothing.
    const answered = [...this.excused, ...this.pending].find(
      (heartbeat) => heartbeat.seq === seq,
    );
    if (!answered) {
      return;
    }
    this.lastAnswerAt = this.now();
    this.callbacks.onRoundTrip?.(
      Math.round(this.lastAnswerAt - answered.sentAt),
    );
    this.failedSinceAnswer = false;
    this.excused = this.excused.filter((heartbeat) => heartbeat.seq > seq);
    this.pending = this.pending.filter((heartbeat) => heartbeat.seq > seq);
    this.unconfirmed = this.unconfirmed.filter(
      (chunk) => chunk.confirmedBy > seq,
    );
    if (this.audioConfirmedBy !== null && this.audioConfirmedBy <= seq) {
      this.audioConfirmedBy = null;
      this.audioConfirmedAt = this.lastAnswerAt;
    }
    this.scheduleTimeout();
  }

  public isSuspect(): boolean {
    return (
      this.pending.length > 0 &&
      this.now() - this.pending[0].sentAt >= HEARTBEAT_SUSPECT_MS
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

  // Monotonic, so a corrected device clock cannot delay or bring forward a timeout.
  private now(): number {
    return performance.now();
  }

  // The times can stay: they are older than any heartbeat on the next socket, so
  // deadAt() ignores them.
  private forgetSocket(): void {
    this.pending = [];
    this.excused = [];
    this.failedSinceAnswer = false;
    this.lastQueuedBytes = 0;
    this.audioBytesSinceBeat = 0;
    this.audioConfirmedBy = null;
    this.clearTimers();
  }

  private observeQueue(): void {
    const queued = this.callbacks.queuedBytes();
    // Only a backlog that is shrinking counts. A queue that empties means the browser
    // is not what is holding the data up, and it empties after every small write to a
    // dead connection too, which would hide it for as long as audio is streamed.
    if (queued > 0 && queued < this.lastQueuedBytes) {
      this.lastDrainAt = this.now();
    }
    this.lastQueuedBytes = queued;
  }

  // When the socket is presumed dead unless it makes progress first. Only
  // meaningful while a heartbeat is waiting.
  private deadAt(): number {
    const oldestSentAt = this.pending[0].sentAt;
    if (this.audioConfirmedBy === null) {
      // A heartbeat that was waiting behind audio could not be answered before it.
      return (
        Math.max(oldestSentAt, this.audioConfirmedAt) + HEARTBEAT_ACK_TIMEOUT_MS
      );
    }
    const silentSince = Math.max(oldestSentAt, this.lastAnswerAt);
    return Math.min(
      Math.max(silentSince, this.lastDrainAt) + HEARTBEAT_DEAD_SOCKET_MS,
      silentSince + HEARTBEAT_MAX_SILENCE_MS,
    );
  }

  // Sends a heartbeat at least minGapMs after the last one, or sooner if one is
  // already due sooner.
  private requestProbe(minGapMs: number): void {
    const now = this.now();
    const dueAt = Math.max(now, this.lastSentAt + minGapMs);
    if (this.probeTimer) {
      if (this.probeDueAt <= dueAt) {
        return;
      }
      clearTimeout(this.probeTimer);
    }
    this.probeDueAt = dueAt;
    this.probeTimer = setTimeout(
      () => {
        this.probeTimer = null;
        this.beat();
      },
      Math.ceil(dueAt - now),
    );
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
        ? this.now() + HEARTBEAT_QUEUE_POLL_MS
        : Infinity,
    );
    this.timeoutTimer = setTimeout(
      () => {
        this.timeoutTimer = null;
        this.onDeadline();
      },
      Math.max(0, Math.ceil(deadline - this.now())),
    );
  }

  private onDeadline(): void {
    const now = this.now();
    this.observeQueue();
    const isOverdue = ({ sentAt }: PendingHeartbeat) =>
      now - sentAt >= HEARTBEAT_ACK_TIMEOUT_MS;
    const overdue = this.pending.filter(isOverdue);
    const lastOverdueSeq = overdue[overdue.length - 1]?.seq ?? -1;
    if (this.unconfirmed.some((chunk) => chunk.confirmedBy <= lastOverdueSeq)) {
      this.failedSinceAnswer = true;
    }
    if (now >= this.deadAt()) {
      // Before the chunks are failed, so a failure listener cannot write to a socket
      // that is about to be replaced.
      this.callbacks.onAckTimeout(this.failedSinceAnswer);
      // Still pending if the socket was kept, because the engine may be one that never
      // answers. Newer heartbeats and their chunks get their full time.
      this.excused.push(...this.pending.filter(isOverdue));
      this.pending = this.pending.filter((heartbeat) => !isOverdue(heartbeat));
    }
    this.failUnconfirmed(lastOverdueSeq);
    // A failure listener may have stopped the session, which leaves nothing pending.
    this.scheduleTimeout();
  }

  // Fails the chunks waiting on heartbeats up to lastSeq, or all of them.
  private failUnconfirmed(lastSeq = Infinity): void {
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
  }

  private clearProbeTimer(): void {
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearProbeTimer();
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
  }
}

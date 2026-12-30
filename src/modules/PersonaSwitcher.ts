import {
  AnamEvent,
  PersonaConfigUpdateAppliedEvent,
  SwitchPersonaOptions,
  SwitchPersonaResult,
} from '../types';
import type { PublicEventEmitter } from './PublicEventEmitter';

const MAX_TRANSITION_MS = 2000;
const DEFAULT_TIMEOUT_MS = 15_000;
// How Anam starts the warning for a switch it refused or could not make.
const REJECTED_PREFIX = 'Persona config update rejected: ';
// The refusal names what was asked for first: `could not switch to 'patient': …`
// from the engine, `role "doctor" is not in this session's …` for a bad name.
const QUOTED = /['"](.*?)['"]/;

const FIELDS = ['role', 'avatarId', 'voiceId'] as const;

interface PendingSwitch {
  wanted: SwitchPersonaResult;
  message: string;
  resolve: (result: SwitchPersonaResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Sends live switches one at a time, so that each answer belongs to one of them.
 * Anam makes a switch whole or not at all, and answers once: with everything
 * that is live now, or a refusal. A switch still waiting to be sent gives way to
 * a later one that would undo it.
 */
export class PersonaSwitcher {
  /** The first has been sent; the rest wait for its answer. */
  private pending: PendingSwitch[] = [];

  constructor(
    events: PublicEventEmitter,
    private readonly send: (message: string) => boolean,
  ) {
    events.addListener(
      AnamEvent.PERSONA_CONFIG_UPDATE_APPLIED,
      (event: PersonaConfigUpdateAppliedEvent) => this.onApplied(event),
    );
    events.addListener(AnamEvent.SERVER_WARNING, (message: string) =>
      this.onWarning(message),
    );
    events.addListener(AnamEvent.CONNECTION_CLOSED, () =>
      this.rejectAll('the session ended before the switch was confirmed'),
    );
  }

  public switch(options: SwitchPersonaOptions): Promise<SwitchPersonaResult> {
    const problem = findProblem(options);
    if (problem) return Promise.reject(switchError(problem));

    const { role, avatarId, voiceId, transitionMs } = options;
    const wanted = { role, avatarId, voiceId };
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    return new Promise((resolve, reject) => {
      const pending: PendingSwitch = {
        wanted,
        message: JSON.stringify({
          message_type: 'persona_config',
          data: { ...wanted, avatarTransitionMs: transitionMs },
        }),
        resolve,
        reject,
        timer: setTimeout(
          () => this.fail(pending, `no confirmation after ${timeoutMs} ms`),
          timeoutMs,
        ),
      };
      this.pending.push(pending);
      for (const waiting of this.pending.slice(1, -1)) {
        if (replaces(wanted, waiting.wanted)) {
          this.fail(waiting, 'a later switch replaced it');
        }
      }
      if (this.pending[0] === pending) this.sendFirst();
    });
  }

  public rejectAll(reason: string): void {
    const pending = this.pending;
    // Emptied first, so that settling one doesn't send the next.
    this.pending = [];
    for (const each of pending) this.fail(each, reason);
  }

  private sendFirst(): void {
    const first = this.pending[0];
    if (!first) return;
    let sent = false;
    try {
      sent = this.send(first.message);
    } catch {
      // A data channel that is closing throws. Same outcome: not sent.
    }
    if (!sent) this.fail(first, 'the data channel is not open');
  }

  private onApplied({ changedFields }: PersonaConfigUpdateAppliedEvent): void {
    const live: SwitchPersonaResult = {};
    for (const field of FIELDS) {
      const value = changedFields[field]?.after;
      if (typeof value === 'string') live[field] = value;
    }
    const first = this.pending[0];
    if (
      first &&
      FIELDS.every(
        (field) => (first.wanted[field] ?? live[field]) === live[field],
      )
    ) {
      first.resolve(live);
      this.settle(first);
    }
  }

  private onWarning(message: string): void {
    if (typeof message !== 'string' || !message.startsWith(REJECTED_PREFIX)) {
      return;
    }
    const reason = message.slice(REJECTED_PREFIX.length);
    const named = QUOTED.exec(reason)?.[1];
    const first = this.pending[0];
    // Another name belongs to an update the app sent itself.
    if (
      first &&
      (named === undefined ||
        FIELDS.some((field) => first.wanted[field] === named))
    ) {
      this.fail(first, reason);
    }
  }

  private fail(pending: PendingSwitch, reason: string): void {
    pending.reject(switchError(reason));
    this.settle(pending);
  }

  /** Forgets a switch that has its answer, and sends the next. */
  private settle(pending: PendingSwitch): void {
    clearTimeout(pending.timer);
    const wasSent = this.pending[0] === pending;
    this.pending = this.pending.filter((other) => other !== pending);
    if (wasSent) this.sendFirst();
  }
}

/** Whether `later` leaves nothing of `earlier`. A role sets all three. */
function replaces(
  later: SwitchPersonaResult,
  earlier: SwitchPersonaResult,
): boolean {
  return (
    later.role !== undefined ||
    FIELDS.every(
      (field) => earlier[field] === undefined || later[field] !== undefined,
    )
  );
}

function switchError(reason: string): Error {
  return new Error(`Failed to switch persona: ${reason}`);
}

function findProblem(options: SwitchPersonaOptions): string | undefined {
  const { role, avatarId, voiceId, transitionMs, timeoutMs } = options;
  if (role === undefined && avatarId === undefined && voiceId === undefined) {
    return 'give a role, an avatarId or a voiceId';
  }
  if (role !== undefined && (avatarId ?? voiceId) !== undefined) {
    return 'a role sets the avatar and voice, so give it on its own';
  }
  for (const field of FIELDS) {
    const value = options[field];
    if (value !== undefined && (typeof value !== 'string' || !value)) {
      return `${field} must be a non-empty string`;
    }
  }
  if (transitionMs !== undefined) {
    if (
      !Number.isInteger(transitionMs) ||
      transitionMs < 0 ||
      transitionMs > MAX_TRANSITION_MS
    ) {
      return `transitionMs must be a whole number from 0 to ${MAX_TRANSITION_MS}`;
    }
    if (role === undefined && avatarId === undefined) {
      return 'transitionMs needs an avatarId or a role';
    }
  }
  if (timeoutMs !== undefined && !(timeoutMs > 0)) {
    return 'timeoutMs must be positive';
  }
  return undefined;
}

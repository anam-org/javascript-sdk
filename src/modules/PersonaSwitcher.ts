import {
  AnamEvent,
  ConnectionClosedCode,
  PersonaConfigUpdateAppliedEvent,
  SwitchPersonaOptions,
  SwitchPersonaResult,
} from '../types';
import type { PublicEventEmitter } from './PublicEventEmitter';

const MAX_TRANSITION_MS = 2000;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_VOICE_TIMEOUT_MS = 60_000;
// How Anam starts the warning for an update it refused or could not apply.
const REJECTED_PREFIX = 'Persona config update rejected: ';

const FIELDS = ['role', 'avatarId', 'voiceId'] as const;
type Field = (typeof FIELDS)[number];

// The engine names the field it could not switch. Without a match the whole
// update was refused.
const FAILED_FIELD = /^could not switch (avatar|voice) to '(.*?)'/;

interface PendingSwitch {
  wanted: Map<Field, string>;
  resolve: (result: SwitchPersonaResult) => void;
  reject: (error: Error) => void;
  result: SwitchPersonaResult;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Sends live switches and matches them with their confirmations. Anam confirms
 * each field on its own, in the order the switches were sent, and may skip to
 * the latest of several sent close together.
 */
export class PersonaSwitcher {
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
    events.addListener(
      AnamEvent.CONNECTION_CLOSED,
      (_reason: ConnectionClosedCode) =>
        this.rejectAll('the session ended before the switch was confirmed'),
    );
  }

  public switch(options: SwitchPersonaOptions): Promise<SwitchPersonaResult> {
    const problem = findProblem(options);
    if (problem) return Promise.reject(switchError(problem));

    const { role, avatarId, voiceId, transitionMs } = options;
    const wanted = new Map<Field, string>();
    for (const field of FIELDS) {
      const value = options[field];
      if (value !== undefined) wanted.set(field, value);
    }

    return new Promise((resolve, reject) => {
      const timeoutMs =
        options.timeoutMs ??
        (voiceId === undefined ? DEFAULT_TIMEOUT_MS : DEFAULT_VOICE_TIMEOUT_MS);
      const pending: PendingSwitch = {
        wanted,
        resolve,
        reject,
        result: {},
        timer: setTimeout(
          () => this.fail(pending, `no confirmation after ${timeoutMs} ms`),
          timeoutMs,
        ),
      };
      // Waiting before it is sent, so a confirmation can't arrive unnoticed.
      this.pending.push(pending);
      const sent = this.send(
        JSON.stringify({
          message_type: 'persona_config',
          data: {
            role,
            avatarId,
            voiceId,
            avatarTransitionMs: transitionMs,
          },
        }),
      );
      if (!sent) this.fail(pending, 'the data channel is not open');
    });
  }

  public rejectAll(reason: string): void {
    for (const pending of [...this.pending]) this.fail(pending, reason);
  }

  private onApplied({ changedFields }: PersonaConfigUpdateAppliedEvent): void {
    for (const field of FIELDS) {
      const live = changedFields[field]?.after;
      if (live === undefined) continue;
      const waiting = this.pending.filter(({ wanted }) => wanted.has(field));
      const match = waiting.findIndex(
        ({ wanted }) => wanted.get(field) === live,
      );
      if (match === -1) continue;
      for (const overtaken of waiting.slice(0, match)) {
        this.fail(overtaken, 'a later switch replaced it');
      }
      const confirmed = waiting[match];
      confirmed.result[field] = live as string;
      confirmed.wanted.delete(field);
      if (confirmed.wanted.size === 0) {
        this.settle(confirmed);
        confirmed.resolve(confirmed.result);
      }
    }
  }

  private onWarning(message: string): void {
    if (typeof message !== 'string' || !message.startsWith(REJECTED_PREFIX)) {
      return;
    }
    const reason = message.slice(REJECTED_PREFIX.length);
    const failed = FAILED_FIELD.exec(reason);
    if (failed) {
      const field: Field = failed[1] === 'avatar' ? 'avatarId' : 'voiceId';
      const pending = this.pending.find(
        ({ wanted }) => wanted.get(field) === failed[2],
      );
      if (pending) this.fail(pending, reason);
      return;
    }
    // The refusal names no switch. Anam checks updates in the order they were
    // sent and answers at once, so it belongs to the latest unanswered one.
    const latest = this.pending[this.pending.length - 1];
    if (latest) this.fail(latest, reason);
  }

  private fail(pending: PendingSwitch, reason: string): void {
    this.settle(pending);
    pending.reject(switchError(reason));
  }

  private settle(pending: PendingSwitch): void {
    clearTimeout(pending.timer);
    this.pending = this.pending.filter((other) => other !== pending);
  }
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

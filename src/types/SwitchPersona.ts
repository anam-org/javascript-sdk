/**
 * What to switch a running session to. Give a `role`, or an `avatarId` and a
 * `voiceId` (one or both). Each must be listed in the session token's
 * `personaConfig.liveSwitch`.
 */
export interface SwitchPersonaOptions {
  /** A role from `liveSwitch.roles`: its avatar, voice, prompt and tools. */
  role?: string;
  /** The avatar to show. Not together with `role`. */
  avatarId?: string;
  /** The voice to speak with, from the next reply. Not together with `role`. */
  voiceId?: string;
  /** Length of the crossfade between faces, 0 (a cut) to 2000. Default 300. */
  transitionMs?: number;
  /** How long to wait for the confirmation. Default 15 seconds. */
  timeoutMs?: number;
}

/** What is live now, as Anam confirmed it. A role comes with its avatar and voice. */
export type SwitchPersonaResult = Pick<
  SwitchPersonaOptions,
  'role' | 'avatarId' | 'voiceId'
>;

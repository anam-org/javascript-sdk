/**
 * A WHIP endpoint that receives the avatar's audio and video.
 */
export interface EgressWhipOptions {
  /** The WHIP endpoint URL. Must use https. */
  url: string;
  /** Bearer token for the WHIP endpoint, if it requires one. */
  token?: string;
}

/**
 * Sends the avatar's audio and video to a WHIP endpoint instead of the
 * client's peer connection.
 */
export interface EgressOptions {
  mode: 'whip';
  whip: EgressWhipOptions;
}

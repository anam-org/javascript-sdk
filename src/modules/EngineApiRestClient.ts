import { ApiGatewayConfig } from '../types/ApiGatewayConfig';

// How long the HTTP offer may take before the client falls back to the
// WebSocket offer. The engine answers without waiting for the session to be
// ready, so a healthy answer takes one round trip.

export type HttpOfferResult =
  | { accepted: true; answer: RTCSessionDescriptionInit }
  | { accepted: false; status?: number; reason: string };

export class EngineApiRestClient {
  private baseUrl: string;
  private sessionId: string;
  private apiGatewayConfig: ApiGatewayConfig | undefined;

  constructor(
    baseUrl: string,
    sessionId: string,
    apiGatewayConfig?: ApiGatewayConfig,
  ) {
    this.baseUrl = baseUrl;
    this.sessionId = sessionId;
    this.apiGatewayConfig = apiGatewayConfig;
  }

  /**
   * Posts the first offer to signallingUrl (ENGINE-39), the URL the
   * WebSocket upgrades on with an http(s) scheme, and returns the answer. The body is the WebSocket offer payload, sent as text/plain so the
   * cross-origin POST is a simple request with no CORS preflight. Any refusal
   * (feature flag off, older engine without the route, network error, timeout)
   * returns accepted: false and the caller offers over the WebSocket instead.
   */
  // How long the HTTP offer may take before the client offers over the
  // WebSocket instead (ENGINE-39). Static so tests can shorten it.
  static httpOfferTimeoutMs = 5000;

  public async sendHttpOffer(
    signallingUrl: string,
    offer: RTCSessionDescriptionInit,
    negotiatedSessionDataChannelId?: number,
  ): Promise<HttpOfferResult> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      EngineApiRestClient.httpOfferTimeoutMs,
    );
    try {
      const response = await fetch(signallingUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({
          connectionDescription: offer,
          userUid: this.sessionId,
          ...(negotiatedSessionDataChannelId !== undefined && {
            negotiatedSessionDataChannelId,
          }),
        }),
        signal: controller.signal,
      });
      if (response.status !== 201) {
        let reason = 'http_status';
        try {
          const body = await response.json();
          if (typeof body?.error === 'string') {
            reason = body.error;
          }
        } catch {
          // Older engines answer the unknown route with a plain-text 404.
        }
        if (controller.signal.aborted) {
          reason = 'timeout'; // the timeout fired while the body was read
        }
        return { accepted: false, status: response.status, reason };
      }
      let answer: RTCSessionDescriptionInit | undefined;
      try {
        answer = (await response.json()) as RTCSessionDescriptionInit;
      } catch {
        // A 201 whose body is not JSON is a broken answer, not a network failure.
      }
      if (answer?.type !== 'answer' || typeof answer.sdp !== 'string') {
        return {
          accepted: false,
          status: response.status,
          reason: controller.signal.aborted ? 'timeout' : 'invalid_answer',
        };
      }
      return { accepted: true, answer };
    } catch (error) {
      return {
        accepted: false,
        reason: controller.signal.aborted ? 'timeout' : 'network_error',
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  public async sendTalkCommand(content: string): Promise<void> {
    try {
      // Determine the URL and headers based on API Gateway configuration
      let url: string;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };

      const targetPath = `/talk`;
      const queryString = `?session_id=${this.sessionId}`;

      if (this.apiGatewayConfig?.enabled && this.apiGatewayConfig?.baseUrl) {
        // Use gateway base URL with same endpoint path
        url = `${this.apiGatewayConfig.baseUrl}${targetPath}${queryString}`;
        // Add complete target URL header for gateway routing
        const targetUrl = new URL(`${this.baseUrl}${targetPath}${queryString}`);
        headers['X-Anam-Target-Url'] = targetUrl.href;
      } else {
        // Direct call to Anam engine
        url = `${this.baseUrl}${targetPath}${queryString}`;
      }

      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          content,
        }),
      });
      if (!response.ok) {
        throw new Error(
          `Failed to send talk command: ${response.status} ${response.statusText}`,
        );
      }
    } catch (error) {
      console.error(error);
      throw new Error(
        'EngineApiRestClient - sendTalkCommand: Failed to send talk command',
      );
    }
  }
}

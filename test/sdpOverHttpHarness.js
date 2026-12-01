const assert = require('node:assert/strict');
const { StreamingClient } = require('../dist/main/modules/StreamingClient');
const {
  PublicEventEmitter,
} = require('../dist/main/modules/PublicEventEmitter');
const {
  InternalEventEmitter,
} = require('../dist/main/modules/InternalEventEmitter');
const { setClientMetricsDisabled } = require('../dist/main/lib/ClientMetrics');
const { SignalMessageAction } = require('../dist/main/types');

const flushPromises = () => new Promise((resolve) => setImmediate(resolve));

const TURN_SERVERS = [
  { urls: 'turn:turn.test:3478', username: 'u', credential: 'c' },
];
const OFFER = { type: 'offer', sdp: 'v=0\r\noffer\r\n' };
const ANSWER = {
  type: 'answer',
  sdp: 'v=0\r\nanswer\r\na=candidate:1 1 udp 1 203.0.113.7 3478 typ host\r\n',
  negotiatedSessionDataChannelId: 0,
};

// Records every call the SDK makes on its peer connection.
class FakePeerConnection {
  constructor(config) {
    FakePeerConnection.instances.push(this);
    this.config = { ...config };
    this.calls = [];
    this.signalingState = 'stable';
    this.iceConnectionState = 'new';
    this.connectionState = 'new';
    this.localDescription = null;
  }
  createDataChannel(label, init) {
    return { label, init, close() {}, addEventListener() {} };
  }
  addTransceiver(kind, init) {
    this.calls.push(['addTransceiver', kind, init.direction]);
  }
  addEventListener() {}
  async createOffer(options) {
    this.calls.push(['createOffer', options]);
    return OFFER;
  }
  async setLocalDescription(description) {
    this.calls.push([
      'setLocalDescription',
      description.type,
      this.config.iceServers.length,
      this.config.iceTransportPolicy,
    ]);
    this.signalingState = 'have-local-offer';
    this.localDescription = description;
  }
  async setRemoteDescription(description) {
    this.calls.push(['setRemoteDescription', description.type]);
    this.signalingState = 'stable';
  }
  async addIceCandidate() {}
  getConfiguration() {
    return { ...this.config };
  }
  setConfiguration(config) {
    this.calls.push([
      'setConfiguration',
      config.iceServers.length,
      config.iceTransportPolicy,
    ]);
    this.config = { ...config };
  }
  getStats() {
    return Promise.resolve(new Map());
  }
  close() {}
}
FakePeerConnection.instances = [];

function installFetch(respond) {
  const requests = [];
  global.fetch = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    return respond(url, init);
  };
  return requests;
}

function jsonResponse(status, body) {
  return { status, json: async () => body };
}

function createClient({
  iceTransportPolicy,
  apiGateway,
  iceServers = TURN_SERVERS,
  sdpOverHttp = true,
} = {}) {
  FakePeerConnection.instances = [];
  global.RTCPeerConnection = FakePeerConnection;
  global.WebSocket = class {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
    }
    send() {}
    close() {}
  };
  const milestones = [];
  const client = new StreamingClient(
    'session-sdp-over-http',
    {
      inputAudio: {
        inputAudioState: { isMuted: false, permissionState: 'not_requested' },
        disableInputAudio: true,
      },
      signalling: { url: { baseUrl: 'engine.test' } },
      engine: { baseUrl: 'https://engine.test' },
      iceServers,
      iceTransportPolicy,
      apiGateway,
      sdpOverHttp,
    },
    new PublicEventEmitter(),
    new InternalEventEmitter(),
    {
      processToolCallStartedEvent() {},
      processToolCallCompletedEvent() {},
      processToolCallFailedEvent() {},
    },
    {
      record(name, tags) {
        milestones.push([name, tags]);
      },
      publishFailure() {},
    },
  );
  const sentOffers = [];
  client.signallingClient.sendOffer = async (description, dataChannelId) => {
    sentOffers.push({ description, dataChannelId });
  };
  return { client, milestones, sentOffers };
}

async function testAcceptedOfferSkipsTheWebSocketOffer() {
  const requests = installFetch(() => jsonResponse(201, ANSWER));
  const { client, milestones, sentOffers } = createClient();
  client.startConnection();
  await flushPromises();

  const pc = FakePeerConnection.instances[0];
  assert.equal(FakePeerConnection.instances.length, 1);
  assert.equal(
    pc.config.iceServers.length,
    1,
    'SDP over HTTP keeps the session TURN',
  );
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url,
    'https://engine.test/ws?session_id=session-sdp-over-http',
  );
  assert.equal(requests[0].init.headers['Content-Type'], 'text/plain');
  assert.deepEqual(requests[0].body.connectionDescription, OFFER);
  assert.equal(requests[0].body.negotiatedSessionDataChannelId, 0);
  assert.deepEqual(
    pc.calls.filter(([name]) => name.startsWith('set')),
    [
      ['setLocalDescription', 'offer', 1, undefined],
      ['setRemoteDescription', 'answer'],
    ],
  );
  // Gathering starts before the POST, so a TURN allocation overlaps it.
  assert.ok(
    milestones.findIndex(([name]) => name === 'local_description_set') <
      milestones.findIndex(([name]) => name === 'http_offer_sent'),
  );
  assert.equal(sentOffers.length, 0, 'no WebSocket offer once HTTP answered');
  assert.equal(client.signallingPath, 'http');
  assert.ok(milestones.some(([name]) => name === 'http_answer_received'));

  // The socket opening later must not mint a second offer.
  await client.onSignallingClientConnected();
  assert.equal(FakePeerConnection.instances.length, 1);
  assert.equal(sentOffers.length, 0);
  await client.stopConnection();
}

async function testRefusedOfferGoesOverTheWebSocketUnchanged() {
  installFetch(() => jsonResponse(409, { error: 'sdp_over_http_disabled' }));
  const { client, milestones, sentOffers } = createClient();
  client.startConnection();
  await flushPromises();

  const pc = FakePeerConnection.instances[0];
  assert.deepEqual(
    pc.calls.filter(([name]) => name.startsWith('set')),
    [['setLocalDescription', 'offer', 1, undefined]],
    'the refused offer is not re-created or re-applied',
  );
  assert.equal(sentOffers.length, 1);
  assert.deepEqual(sentOffers[0].description, OFFER);
  assert.equal(sentOffers[0].dataChannelId, 0);
  assert.equal(client.signallingPath, 'ws');
  assert.deepEqual(
    milestones.find(([name]) => name === 'http_offer_refused'),
    ['http_offer_refused', { reason: 'sdp_over_http_disabled', status: 409 }],
  );

  // The answer arrives on the WebSocket as before.
  await client.onSignalMessage({
    actionType: SignalMessageAction.ANSWER,
    sessionId: 'session-sdp-over-http',
    payload: ANSWER,
  });
  assert.deepEqual(pc.calls.at(-1), ['setRemoteDescription', 'answer']);
  await client.stopConnection();
}

async function testNetworkErrorFallsBackToTheWebSocket() {
  installFetch(() => {
    throw new TypeError('Failed to fetch');
  });
  const { client, milestones, sentOffers } = createClient();
  client.startConnection();
  await flushPromises();
  assert.equal(sentOffers.length, 1);
  assert.deepEqual(
    milestones.find(([name]) => name === 'http_offer_refused'),
    ['http_offer_refused', { reason: 'network_error' }],
  );
  await client.stopConnection();
}

async function testRelayPolicyUsesSdpOverHttp() {
  const requests = installFetch(() => jsonResponse(201, ANSWER));
  const { client } = createClient({ iceTransportPolicy: 'relay' });
  client.startConnection();
  await flushPromises();
  assert.equal(requests.length, 1);
  assert.equal(
    FakePeerConnection.instances[0].config.iceTransportPolicy,
    'relay',
  );
  assert.equal(client.signallingPath, 'http');
  await client.stopConnection();
}

async function testApiGatewaySkipsSdpOverHttp() {
  const requests = installFetch(() => jsonResponse(201, ANSWER));
  const { client, milestones } = createClient({
    apiGateway: { enabled: true, baseUrl: 'https://gateway.test' },
  });
  client.startConnection();
  await flushPromises();
  assert.equal(requests.length, 0);
  assert.equal(FakePeerConnection.instances.length, 0);
  assert.equal(client.signallingPath, 'ws');
  assert.deepEqual(
    milestones.find(([name]) => name === 'http_offer_skipped'),
    ['http_offer_skipped', { reason: 'api_gateway' }],
  );
  await client.stopConnection();
}

async function testAcceptedAnswerTricklesOnlyRelayCandidates() {
  const host = {
    candidate: 'candidate:1 1 udp 2122260223 192.0.2.9 50000 typ host',
    type: 'host',
    sdpMid: '0',
    sdpMLineIndex: 0,
  };
  const relay = {
    candidate: 'candidate:2 1 udp 41885439 198.51.100.7 60000 typ relay',
    type: 'relay',
    sdpMid: '0',
    sdpMLineIndex: 0,
  };
  for (const [status, body, want] of [
    [201, ANSWER, ['relay']],
    [409, { error: 'sdp_over_http_disabled' }, ['host', 'relay']],
  ]) {
    installFetch(() => jsonResponse(status, body));
    const { client } = createClient();
    const trickled = [];
    client.signallingClient.sendIceCandidate = (c) => trickled.push(c.type);
    client.startConnection();
    await flushPromises();
    client.onIceCandidate({ candidate: host });
    client.onIceCandidate({ candidate: relay });
    assert.deepEqual(trickled, want, `trickled after a ${status}`);
    await client.stopConnection();
  }
}

// The WebSocket can open while the POST is still in flight: it must not carry an
// offer then, nor after an accepted answer; after a refusal it carries exactly one.
async function testSocketOpeningDuringThePostSendsNoExtraOffer() {
  for (const [status, body, wantOffers] of [
    [201, ANSWER, 0],
    [409, { error: 'sdp_over_http_disabled' }, 1],
  ]) {
    let respond;
    const response = new Promise((resolve) => {
      respond = resolve;
    });
    installFetch(() => response);
    const { client, sentOffers } = createClient();
    client.startConnection();
    await flushPromises();
    await client.onSignallingClientConnected();
    assert.equal(
      sentOffers.length,
      0,
      'no WebSocket offer while the POST is pending',
    );
    respond(jsonResponse(status, body));
    await flushPromises();
    await flushPromises();
    assert.equal(
      sentOffers.length,
      wantOffers,
      `WebSocket offers after a ${status}`,
    );
    await client.stopConnection();
  }
}

// Session start declares the capability for direct calls, not behind an API gateway.
async function testStartSessionDeclaresTheCapability() {
  const {
    CoreApiRestClient,
  } = require('../dist/main/modules/CoreApiRestClient');
  for (const [apiGateway, want] of [
    [undefined, true],
    [{ enabled: true, baseUrl: 'https://gateway.test' }, false],
  ]) {
    const bodies = [];
    global.fetch = async (url, init) => {
      bodies.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          sessionId: 's',
          engineHost: 'engine.test',
          engineProtocol: 'https',
          signallingEndpoint: '/ws',
          clientConfig: { iceServers: [] },
        }),
      };
    };
    const api = new CoreApiRestClient('session-token', undefined, {
      apiGateway,
    });
    await api.startSession();
    const capabilities = bodies[0].clientMetadata.capabilities ?? [];
    assert.equal(
      capabilities.includes('sdp_over_http'),
      want,
      `gateway=${Boolean(apiGateway)}`,
    );
  }
}

async function testTimedOutOfferFallsBack() {
  const {
    EngineApiRestClient,
  } = require('../dist/main/modules/EngineApiRestClient');
  const original = EngineApiRestClient.httpOfferTimeoutMs;
  EngineApiRestClient.httpOfferTimeoutMs = 20;
  try {
    // A fetch that never answers and rejects when aborted, like the browser's.
    installFetch(
      (url, init) =>
        new Promise((_, reject) => {
          init.signal.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }),
    );
    const { client, milestones, sentOffers } = createClient();
    client.startConnection();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await flushPromises();
    assert.deepEqual(
      milestones.find(([name]) => name === 'http_offer_refused'),
      ['http_offer_refused', { reason: 'timeout' }],
    );
    assert.equal(sentOffers.length, 1);
    await client.stopConnection();
  } finally {
    EngineApiRestClient.httpOfferTimeoutMs = original;
  }
}

async function testInvalidCreatedAnswersFallBack() {
  for (const body of [{ type: 'offer', sdp: 'v=0' }, { type: 'answer' }]) {
    installFetch(() => jsonResponse(201, body));
    const { client, milestones, sentOffers } = createClient();
    client.startConnection();
    await flushPromises();
    assert.deepEqual(
      milestones.find(([name]) => name === 'http_offer_refused'),
      ['http_offer_refused', { reason: 'invalid_answer', status: 201 }],
      JSON.stringify(body),
    );
    assert.equal(sentOffers.length, 1);
    await client.stopConnection();
  }
}

async function testPeerConnectionSetupFailureIsNotOfferCreation() {
  installFetch(() => jsonResponse(201, ANSWER));
  const { client, milestones } = createClient();
  client.initPeerConnection = async () => {
    throw new Error('no RTCPeerConnection');
  };
  client.startConnection();
  await flushPromises();
  assert.ok(!milestones.some(([name]) => name === 'offer_creation_failed'));
  const failed = milestones.find(([name]) => name === 'sdp_over_http_failed');
  assert.equal(failed?.[1].stage, 'init_peer_connection');
  await client.stopConnection();
}

async function testPendingOfferTricklesOnlyRelayCandidates() {
  const host = {
    candidate: 'candidate:1 1 udp 1 192.0.2.9 50000 typ host',
    type: 'host',
    sdpMid: '0',
    sdpMLineIndex: 0,
  };
  const relay = {
    candidate: 'candidate:2 1 udp 1 198.51.100.7 60000 typ relay',
    type: 'relay',
    sdpMid: '0',
    sdpMLineIndex: 0,
  };
  let respond;
  installFetch(
    () =>
      new Promise((resolve) => {
        respond = resolve;
      }),
  );
  const { client, milestones } = createClient();
  const trickled = [];
  client.signallingClient.sendIceCandidate = (c) => trickled.push(c.type);
  client.startConnection();
  await flushPromises();
  client.onIceCandidate({ candidate: host });
  client.onIceCandidate({ candidate: relay });
  assert.deepEqual(trickled, ['relay'], 'only relay while the POST is pending');
  assert.equal(
    milestones.find(([name]) => name === 'first_local_ice_candidate_sent')?.[1]
      ?.candidateType,
    'relay',
    'the first-sent milestone marks the relay candidate, not the skipped host',
  );
  respond(jsonResponse(409, { error: 'sdp_over_http_disabled' }));
  await flushPromises();
  await flushPromises();
  client.onIceCandidate({ candidate: host });
  assert.deepEqual(
    trickled,
    ['relay', 'host'],
    'all candidates after a fallback',
  );
  await client.stopConnection();
}

async function testGenericMilestonesCarryTheSignallingPath() {
  installFetch(() => jsonResponse(201, ANSWER));
  const { client, milestones } = createClient();
  client.startConnection();
  await flushPromises();
  assert.deepEqual(
    milestones.find(([name]) => name === 'offer_sent'),
    ['offer_sent', { signallingPath: 'http' }],
  );
  assert.deepEqual(
    milestones.find(([name]) => name === 'answer_received'),
    ['answer_received', { signallingPath: 'http' }],
  );
  await client.stopConnection();
}

async function testMalformedCreatedAnswerIsAnInvalidAnswer() {
  installFetch(() => ({
    status: 201,
    json: async () => {
      throw new SyntaxError('Unexpected token');
    },
  }));
  const { client, milestones, sentOffers } = createClient();
  client.startConnection();
  await flushPromises();
  assert.deepEqual(
    milestones.find(([name]) => name === 'http_offer_refused'),
    ['http_offer_refused', { reason: 'invalid_answer', status: 201 }],
  );
  assert.equal(sentOffers.length, 1, 'falls back to the WebSocket offer');
  await client.stopConnection();
}

async function testFailureAfterTheOfferIsNotReportedAsOfferCreation() {
  installFetch(() => jsonResponse(409, { error: 'sdp_over_http_disabled' }));
  const { client, milestones } = createClient();
  client.signallingClient.sendOffer = async () => {
    throw new Error('socket gone');
  };
  client.startConnection();
  await flushPromises();
  assert.ok(!milestones.some(([name]) => name === 'offer_creation_failed'));
  const failed = milestones.find(([name]) => name === 'sdp_over_http_failed');
  assert.equal(failed?.[1].stage, 'fallback_offer');
  await client.stopConnection();
}

async function testSessionWithoutSdpOverHttpNeverPosts() {
  const requests = installFetch(() => jsonResponse(201, ANSWER));
  const { client, sentOffers } = createClient({ sdpOverHttp: false });
  client.startConnection();
  await flushPromises();
  assert.equal(requests.length, 0, 'no POST outside the SDP over HTTP cohort');
  assert.equal(FakePeerConnection.instances.length, 0);
  assert.equal(client.signallingPath, 'ws');

  // The offer goes over the WebSocket once it opens, as before ENGINE-39.
  await client.onSignallingClientConnected();
  assert.equal(requests.length, 0);
  assert.equal(sentOffers.length, 1);
  await client.stopConnection();
}

async function testConnectedHttpAnswerRecordsItsPath() {
  installFetch(() => jsonResponse(201, ANSWER));
  const { client, milestones } = createClient();
  client.startConnection();
  await flushPromises();
  const pc = FakePeerConnection.instances[0];
  pc.iceConnectionState = 'connected';
  client.onIceConnectionStateChange();
  assert.deepEqual(
    milestones.find(([name]) => name === 'client_connection_established'),
    [
      'client_connection_established',
      { iceConnectionState: 'connected', signallingPath: 'http' },
    ],
  );
  await client.stopConnection();
}

async function main() {
  setClientMetricsDisabled(true);
  await testAcceptedOfferSkipsTheWebSocketOffer();
  await testRefusedOfferGoesOverTheWebSocketUnchanged();
  await testNetworkErrorFallsBackToTheWebSocket();
  await testRelayPolicyUsesSdpOverHttp();
  await testApiGatewaySkipsSdpOverHttp();
  await testGenericMilestonesCarryTheSignallingPath();
  await testTimedOutOfferFallsBack();
  await testInvalidCreatedAnswersFallBack();
  await testPeerConnectionSetupFailureIsNotOfferCreation();
  await testPendingOfferTricklesOnlyRelayCandidates();
  await testSocketOpeningDuringThePostSendsNoExtraOffer();
  await testStartSessionDeclaresTheCapability();
  await testAcceptedAnswerTricklesOnlyRelayCandidates();
  await testMalformedCreatedAnswerIsAnInvalidAnswer();
  await testFailureAfterTheOfferIsNotReportedAsOfferCreation();
  await testSessionWithoutSdpOverHttpNeverPosts();
  await testConnectedHttpAnswerRecordsItsPath();
  console.log('sdp over http harness passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

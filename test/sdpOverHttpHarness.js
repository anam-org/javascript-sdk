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
  whipSignalling = true,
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
    'session-whip',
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
      whipSignalling,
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
  assert.equal(pc.config.iceServers.length, 1, 'WHIP keeps the session TURN');
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url,
    'https://engine.test/ws?session_id=session-whip',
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
      milestones.findIndex(([name]) => name === 'whip_offer_sent'),
  );
  assert.equal(sentOffers.length, 0, 'no WebSocket offer once WHIP answered');
  assert.equal(client.signallingPath, 'whip');
  assert.ok(milestones.some(([name]) => name === 'whip_answer_received'));

  // The socket opening later must not mint a second offer.
  await client.onSignallingClientConnected();
  assert.equal(FakePeerConnection.instances.length, 1);
  assert.equal(sentOffers.length, 0);
  await client.stopConnection();
}

async function testRefusedOfferGoesOverTheWebSocketUnchanged() {
  installFetch(() => jsonResponse(409, { error: 'whip_signalling_disabled' }));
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
    milestones.find(([name]) => name === 'whip_offer_refused'),
    ['whip_offer_refused', { reason: 'whip_signalling_disabled', status: 409 }],
  );

  // The answer arrives on the WebSocket as before.
  await client.onSignalMessage({
    actionType: SignalMessageAction.ANSWER,
    sessionId: 'session-whip',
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
    milestones.find(([name]) => name === 'whip_offer_refused'),
    ['whip_offer_refused', { reason: 'network_error' }],
  );
  await client.stopConnection();
}

async function testRelayPolicyUsesWhip() {
  const requests = installFetch(() => jsonResponse(201, ANSWER));
  const { client } = createClient({ iceTransportPolicy: 'relay' });
  client.startConnection();
  await flushPromises();
  assert.equal(requests.length, 1);
  assert.equal(
    FakePeerConnection.instances[0].config.iceTransportPolicy,
    'relay',
  );
  assert.equal(client.signallingPath, 'whip');
  await client.stopConnection();
}

async function testApiGatewaySkipsWhip() {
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
    milestones.find(([name]) => name === 'whip_offer_skipped'),
    ['whip_offer_skipped', { reason: 'api_gateway' }],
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
    ['offer_sent', { signallingPath: 'whip' }],
  );
  assert.deepEqual(
    milestones.find(([name]) => name === 'answer_received'),
    ['answer_received', { signallingPath: 'whip' }],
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
    milestones.find(([name]) => name === 'whip_offer_refused'),
    ['whip_offer_refused', { reason: 'invalid_answer', status: 201 }],
  );
  assert.equal(sentOffers.length, 1, 'falls back to the WebSocket offer');
  await client.stopConnection();
}

async function testFailureAfterTheOfferIsNotReportedAsOfferCreation() {
  installFetch(() => jsonResponse(409, { error: 'whip_signalling_disabled' }));
  const { client, milestones } = createClient();
  client.signallingClient.sendOffer = async () => {
    throw new Error('socket gone');
  };
  client.startConnection();
  await flushPromises();
  assert.ok(!milestones.some(([name]) => name === 'offer_creation_failed'));
  const failed = milestones.find(([name]) => name === 'whip_signalling_failed');
  assert.equal(failed?.[1].stage, 'fallback_offer');
  await client.stopConnection();
}

async function testSessionWithoutWhipSignallingNeverPosts() {
  const requests = installFetch(() => jsonResponse(201, ANSWER));
  const { client, sentOffers } = createClient({ whipSignalling: false });
  client.startConnection();
  await flushPromises();
  assert.equal(requests.length, 0, 'no POST outside the WHIP cohort');
  assert.equal(FakePeerConnection.instances.length, 0);
  assert.equal(client.signallingPath, 'ws');

  // The offer goes over the WebSocket once it opens, as before ENGINE-39.
  await client.onSignallingClientConnected();
  assert.equal(requests.length, 0);
  assert.equal(sentOffers.length, 1);
  await client.stopConnection();
}

async function testConnectedWhipAnswerRecordsItsPath() {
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
      { iceConnectionState: 'connected', signallingPath: 'whip' },
    ],
  );
  await client.stopConnection();
}

async function main() {
  setClientMetricsDisabled(true);
  await testAcceptedOfferSkipsTheWebSocketOffer();
  await testRefusedOfferGoesOverTheWebSocketUnchanged();
  await testNetworkErrorFallsBackToTheWebSocket();
  await testRelayPolicyUsesWhip();
  await testApiGatewaySkipsWhip();
  await testGenericMilestonesCarryTheSignallingPath();
  await testMalformedCreatedAnswerIsAnInvalidAnswer();
  await testFailureAfterTheOfferIsNotReportedAsOfferCreation();
  await testSessionWithoutWhipSignallingNeverPosts();
  await testConnectedWhipAnswerRecordsItsPath();
  console.log('whip signalling harness passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

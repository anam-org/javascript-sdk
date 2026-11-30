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
  assert.equal(pc.config.iceServers.length, 0, 'WHIP starts without TURN');
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url,
    'https://engine.test/whip?session_id=session-whip',
  );
  assert.equal(requests[0].init.headers['Content-Type'], 'text/plain');
  assert.deepEqual(requests[0].body.connectionDescription, OFFER);
  assert.equal(requests[0].body.negotiatedSessionDataChannelId, 0);
  assert.deepEqual(
    pc.calls.filter(([name]) => name.startsWith('set')),
    [
      ['setLocalDescription', 'offer', 0, undefined],
      ['setRemoteDescription', 'answer'],
    ],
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

async function testRefusedOfferFallsBackToTheWebSocketWithTurn() {
  installFetch(() => jsonResponse(409, { error: 'whip_signalling_disabled' }));
  const { client, milestones, sentOffers } = createClient();
  client.startConnection();
  await flushPromises();

  const pc = FakePeerConnection.instances[0];
  assert.deepEqual(
    pc.calls.filter(([name]) => name.startsWith('set')),
    [
      ['setConfiguration', 1, 'all'],
      ['setLocalDescription', 'offer', 1, 'all'],
    ],
    'the refused offer gathers with the session ICE servers',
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

async function testRelayPolicyAndGatewaySkipWhip() {
  for (const options of [
    { iceTransportPolicy: 'relay' },
    { apiGateway: { enabled: true, baseUrl: 'https://gateway.test' } },
  ]) {
    const requests = installFetch(() => jsonResponse(201, ANSWER));
    const { client } = createClient(options);
    client.startConnection();
    await flushPromises();
    assert.equal(requests.length, 0, JSON.stringify(options));
    assert.equal(FakePeerConnection.instances.length, 0);
    assert.equal(client.signallingPath, 'ws');
    await client.stopConnection();
  }
}

async function testUnconnectedWhipAnswerRestartsIceWithTurnOnly() {
  installFetch(() => jsonResponse(201, ANSWER));
  const { client, milestones } = createClient();
  client.startConnection();
  await flushPromises();
  const pc = FakePeerConnection.instances[0];
  pc.iceConnectionState = 'checking';

  const restarts = [];
  client.restartIce = async (trigger) => {
    restarts.push(trigger);
  };
  assert.ok(client.whipIceConnectTimer, 'the WHIP answer arms the timer');
  clearTimeout(client.whipIceConnectTimer);
  client.whipIceConnectTimer = null;
  client.fallBackToTurn();

  assert.deepEqual(pc.calls.at(-1), ['setConfiguration', 1, 'relay']);
  assert.deepEqual(restarts, ['whip_turn_fallback']);
  assert.equal(client.signallingPath, 'whip_turn_fallback');
  assert.deepEqual(
    milestones.find(([name]) => name === 'whip_turn_fallback'),
    ['whip_turn_fallback', { iceConnectionState: 'checking', hasTurn: true }],
  );
  await client.stopConnection();
}

async function testConnectedWhipAnswerKeepsItsPath() {
  installFetch(() => jsonResponse(201, ANSWER));
  const { client, milestones } = createClient();
  client.startConnection();
  await flushPromises();
  const pc = FakePeerConnection.instances[0];
  pc.iceConnectionState = 'connected';
  client.onIceConnectionStateChange();
  assert.equal(client.whipIceConnectTimer, null, 'connecting clears the timer');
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
  await testRefusedOfferFallsBackToTheWebSocketWithTurn();
  await testNetworkErrorFallsBackToTheWebSocket();
  await testRelayPolicyAndGatewaySkipWhip();
  await testUnconnectedWhipAnswerRestartsIceWithTurnOnly();
  await testConnectedWhipAnswerKeepsItsPath();
  console.log('whip signalling harness passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

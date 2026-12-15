const assert = require('node:assert/strict');
const { createClient, unsafe_createClientWithApiKey } = require('../dist/main');
const { StreamingClient } = require('../dist/main/modules/StreamingClient');
const { CoreApiRestClient } = require('../dist/main/modules/CoreApiRestClient');
const {
  PublicEventEmitter,
} = require('../dist/main/modules/PublicEventEmitter');
const {
  InternalEventEmitter,
} = require('../dist/main/modules/InternalEventEmitter');
const { setClientMetricsDisabled } = require('../dist/main/lib/ClientMetrics');
const { egressRequestOptions } = require('../dist/main/lib/egressOptions');

setClientMetricsDisabled(true);

const personaConfig = {
  personaId: 'persona-1',
  name: 'Cara',
  avatarId: 'avatar-1',
  voiceId: 'voice-1',
  llmId: 'llm-1',
};

const whipEgress = {
  mode: 'whip',
  whip: { url: 'https://whip.example/v2/offer', token: 'stream-key' },
};

function sessionToken() {
  const payload = Buffer.from(
    JSON.stringify({ accountId: 'org-1', type: 'ephemeral' }),
  ).toString('base64');
  return `header.${payload}.signature`;
}

function installFetch() {
  const requests = [];
  global.fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) });
    if (String(url).includes('/auth/session-token')) {
      return {
        ok: true,
        status: 201,
        json: async () => ({ sessionToken: 'session-token' }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        sessionId: 'session-1',
        engineHost: 'engine.test',
        engineProtocol: 'https',
        signallingEndpoint: '/ws',
        clientConfig: {
          heartbeatIntervalSeconds: 5,
          maxWsReconnectionAttempts: 3,
          iceServers: [],
        },
      }),
    };
  };
  return requests;
}

function bodyOf(requests, path) {
  const request = requests.find((r) => r.url.includes(path));
  assert.ok(request, `no request to ${path}`);
  return request.body;
}

async function sendsEgressOnTheTokenRequestOnly() {
  const requests = installFetch();
  const api = new CoreApiRestClient(undefined, 'api-key');
  await api.startSession(
    personaConfig,
    { voiceDetection: { endOfSpeechSensitivity: 0.5 } },
    whipEgress,
  );

  assert.deepEqual(bodyOf(requests, '/auth/session-token').sessionOptions, {
    egress: whipEgress,
  });
  // The API reads egress from the token, so start-session does not repeat it.
  assert.deepEqual(bodyOf(requests, '/engine/session').sessionOptions, {
    voiceDetection: { endOfSpeechSensitivity: 0.5 },
  });
}

async function sendsNoSessionOptionsWithoutEgress() {
  const requests = installFetch();
  const api = new CoreApiRestClient(undefined, 'api-key');
  await api.startSession(personaConfig);

  assert.equal(
    'sessionOptions' in bodyOf(requests, '/auth/session-token'),
    false,
  );
}

function normalizesTheRequest() {
  assert.deepEqual(
    egressRequestOptions({
      mode: 'whip',
      whip: { url: ' https://whip.example/v2/offer ', token: '  ' },
    }),
    { mode: 'whip', whip: { url: 'https://whip.example/v2/offer' } },
  );
}

function rejectsInvalidEgress() {
  const withEgress = (egress) => () =>
    unsafe_createClientWithApiKey('api-key', personaConfig, { egress });

  assert.throws(
    () => createClient(sessionToken(), { egress: whipEgress }),
    /Set sessionOptions.egress when you create the session token/,
  );
  assert.throws(
    withEgress({ mode: 'rtmp', whip: whipEgress.whip }),
    /Unsupported egress mode: rtmp/,
  );
  assert.throws(withEgress({ mode: 'whip' }), /requires egress.whip.url/);
  assert.throws(
    withEgress({ mode: 'whip', whip: { url: 'http://whip.example/offer' } }),
    /must be an https:\/\/ URL/,
  );
  assert.throws(
    withEgress({ mode: 'whip', whip: { url: whipEgress.whip.url, token: 1 } }),
    /token must be a string/,
  );
}

async function refusesPlaybackWithEgress() {
  const client = unsafe_createClientWithApiKey('api-key', personaConfig, {
    egress: whipEgress,
  });
  await assert.rejects(client.stream(), /Use connect\(\) instead/);
  await assert.rejects(
    client.streamToVideoElement('video'),
    /Use connect\(\) instead/,
  );
  assert.equal(client.isStreaming(), false);
}

class FakePeerConnection {
  constructor() {
    FakePeerConnection.instances.push(this);
    this.transceivers = [];
    this.signalingState = 'stable';
    this.iceConnectionState = 'new';
    this.connectionState = 'new';
  }
  createDataChannel(label) {
    return { label, close() {}, addEventListener() {} };
  }
  addTransceiver(kind, init) {
    this.transceivers.push([kind, init.direction]);
  }
  addEventListener() {}
  async createOffer() {
    return { type: 'offer', sdp: 'v=0\r\n' };
  }
  async setLocalDescription(description) {
    this.localDescription = description;
  }
  async setRemoteDescription() {}
  async addIceCandidate() {}
  getConfiguration() {
    return {};
  }
  getStats() {
    return Promise.resolve(new Map());
  }
  close() {}
}

function streamingClient(receiveAvatarMedia) {
  FakePeerConnection.instances = [];
  global.RTCPeerConnection = FakePeerConnection;
  global.WebSocket = class {
    static OPEN = 1;
    send() {}
    close() {}
  };
  const milestones = [];
  const client = new StreamingClient(
    'session-1',
    {
      inputAudio: {
        inputAudioState: { isMuted: false, permissionState: 'not_requested' },
        disableInputAudio: true,
      },
      signalling: { url: { baseUrl: 'engine.test' } },
      engine: { baseUrl: 'https://engine.test' },
      iceServers: [],
      receiveAvatarMedia,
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
      recordSessionSuccess(tags) {
        milestones.push(['session_success', tags]);
      },
      publishFailure() {},
    },
  );
  client.signallingClient.sendOffer = async () => {};
  return { client, milestones };
}

async function offersNoAvatarMediaWhenNotReceiving() {
  const { client, milestones } = streamingClient(false);
  client.startConnection();
  await client.onSignallingClientConnected();

  const pc = FakePeerConnection.instances[0];
  assert.deepEqual(pc.transceivers, []);

  // No video frame arrives, so the connection counts as the session success.
  pc.iceConnectionState = 'connected';
  client.onIceConnectionStateChange();
  assert.deepEqual(
    milestones.filter(([name]) => name === 'session_success'),
    [['session_success', { detectionMethod: 'noAvatarMedia' }]],
  );
  assert.equal(
    milestones.some(([name]) => name === 'first_video_frame'),
    false,
  );
  await client.stopConnection();
}

async function stillReceivesAvatarMediaByDefault() {
  const { client, milestones } = streamingClient(undefined);
  client.startConnection();
  await client.onSignallingClientConnected();

  const pc = FakePeerConnection.instances[0];
  assert.deepEqual(pc.transceivers, [
    ['video', 'recvonly'],
    ['audio', 'recvonly'],
  ]);
  pc.iceConnectionState = 'connected';
  client.onIceConnectionStateChange();
  assert.equal(
    milestones.some(([name]) => name === 'session_success'),
    false,
  );
  await client.stopConnection();
}

async function main() {
  await sendsEgressOnTheTokenRequestOnly();
  await sendsNoSessionOptionsWithoutEgress();
  normalizesTheRequest();
  rejectsInvalidEgress();
  await refusesPlaybackWithEgress();
  await offersNoAvatarMediaWhenNotReceiving();
  await stillReceivesAvatarMediaByDefault();
  console.log('egress harness passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

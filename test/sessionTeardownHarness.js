const assert = require('node:assert/strict');
const AnamClient = require('../dist/main/AnamClient').default;
const { StreamingClient } = require('../dist/main/modules/StreamingClient');
const {
  PublicEventEmitter,
} = require('../dist/main/modules/PublicEventEmitter');
const {
  InternalEventEmitter,
} = require('../dist/main/modules/InternalEventEmitter');
const {
  getMetricsContext,
  setClientMetricsDisabled,
  setMetricsContext,
} = require('../dist/main/lib/ClientMetrics');
const {
  AnamEvent,
  AudioPermissionState,
  ConnectionClosedCode,
  InternalEvent,
} = require('../dist/main/types');

globalThis.WebSocket ??= { OPEN: 1 };
globalThis.document ??= { getElementById: () => ({}) };

const flushPromises = () => new Promise((resolve) => setImmediate(resolve));

// ---- AnamClient.stopStreaming ----

function createAnamClient(stopConnection) {
  const payload = Buffer.from(JSON.stringify({ type: 'ephemeral' })).toString(
    'base64url',
  );
  const client = new AnamClient(`header.${payload}.signature`, undefined, {
    metrics: { disableClientMetrics: true },
  });
  const transport = { calls: 0 };
  transport.stopConnection = () => {
    transport.calls += 1;
    return stopConnection ? stopConnection() : Promise.resolve();
  };
  client.streamingClient = transport;
  client.sessionId = 'old-session';
  client._isStreaming = true;
  return { client, transport };
}

async function testCloseListenerThatStopsAgainDoesNotRecurse() {
  const { client, transport } = createAnamClient();
  const nestedStops = [];
  let closeCount = 0;
  client.addListener(AnamEvent.CONNECTION_CLOSED, () => {
    closeCount += 1;
    // Bounded so a regression fails instead of overflowing the stack.
    if (closeCount < 3) nestedStops.push(client.stopStreaming());
  });

  await client.stopStreaming();
  await Promise.all(nestedStops);
  await client.stopStreaming();

  assert.equal(closeCount, 1, 'CONNECTION_CLOSED must be emitted once');
  assert.equal(transport.calls, 1, 'connection must be stopped once');
  assert.equal(client.getActiveSessionId(), null);
  assert.equal(client.isStreaming(), false);
}

async function testThrowingCloseListenerStillStopsTransport() {
  const { client, transport } = createAnamClient();
  const error = new Error('close listener failed');
  client.addListener(AnamEvent.CONNECTION_CLOSED, () => {
    throw error;
  });

  await assert.rejects(client.stopStreaming(), (thrown) => thrown === error);
  assert.equal(transport.calls, 1);
  assert.equal(client.getActiveSessionId(), null);
  assert.equal(client.isStreaming(), false);
  await client.stopStreaming();
  assert.equal(transport.calls, 1);
}

async function testSlowTeardownDoesNotClearReplacementSession() {
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const { client, transport } = createAnamClient(() => pending);
  const stopping = client.stopStreaming();
  const repeatedStop = client.stopStreaming();

  const replacement = { calls: 0 };
  replacement.stopConnection = async () => {
    replacement.calls += 1;
  };
  client.streamingClient = replacement;
  client.sessionId = 'new-session';
  client._isStreaming = true;

  finish();
  await Promise.all([stopping, repeatedStop]);

  assert.equal(transport.calls, 1);
  assert.equal(client.getActiveSessionId(), 'new-session');
  assert.equal(client.isStreaming(), true);
  await client.stopStreaming();
  assert.equal(replacement.calls, 1);
}

async function testCloseMetricKeepsSessionTags() {
  const { client } = createAnamClient();
  const bodies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true };
  };
  setClientMetricsDisabled(false);
  setMetricsContext({
    sessionId: 'old-session',
    attemptCorrelationId: 'old-attempt',
  });
  try {
    await client.stopStreaming();
  } finally {
    setClientMetricsDisabled(true);
    globalThis.fetch = originalFetch;
  }

  const closed = bodies.find(
    (body) => body.name === 'client_connection_closed',
  );
  assert.ok(closed, 'close metric must be sent');
  assert.equal(closed.tags.sessionId, 'old-session');
  assert.equal(closed.tags.attemptCorrelationId, 'old-attempt');
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function testRepeatStopWaitsForTeardownInProgress() {
  const shutdown = deferred();
  const { client, transport } = createAnamClient(() => shutdown.promise);
  const first = client.stopStreaming();
  let repeatSettled = false;
  const repeat = client.stopStreaming().then(() => {
    repeatSettled = true;
  });
  await flushPromises();
  assert.equal(repeatSettled, false, 'repeat stop must wait for shutdown');

  shutdown.resolve();
  await Promise.all([first, repeat]);
  assert.equal(transport.calls, 1);
  await client.stopStreaming();
  assert.equal(transport.calls, 1);
}

async function testCloseListenerSeesClosingSession() {
  const { client } = createAnamClient();
  client.servedRegion = 'eu';
  const seen = [];
  client.addListener(AnamEvent.CONNECTION_CLOSED, (code) => {
    seen.push({
      code,
      sessionId: client.getActiveSessionId(),
      streaming: client.isStreaming(),
    });
  });
  await client.stopStreaming();

  assert.deepEqual(seen, [
    {
      code: ConnectionClosedCode.NORMAL,
      sessionId: 'old-session',
      streaming: true,
    },
  ]);
  assert.equal(client.getActiveSessionId(), null);
  assert.equal(client.getActiveSessionRegion(), null);
  assert.equal(client.isStreaming(), false);
}

async function testCloseListenerCanStillSendMessages() {
  const { client, transport } = createAnamClient();
  const sent = [];
  transport.sendDataMessage = (message) => sent.push(JSON.parse(message));
  let laterListenerRan = false;
  client.addListener(AnamEvent.CONNECTION_CLOSED, () => {
    if (client.isStreaming()) client.sendUserMessage('bye');
  });
  client.addListener(AnamEvent.CONNECTION_CLOSED, () => {
    laterListenerRan = true;
  });
  await client.stopStreaming();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].content, 'bye');
  assert.equal(laterListenerRan, true);
}

async function testRepeatStopWaitsForEveryTeardown() {
  const oldShutdown = deferred();
  const { client } = createAnamClient(() => oldShutdown.promise);
  const oldStop = client.stopStreaming();

  // A replacement session starts and is stopped while the old one is still
  // shutting down.
  const replacement = { stopConnection: async () => {} };
  client.streamingClient = replacement;
  client.sessionId = 'new-session';
  client._isStreaming = true;
  await client.stopStreaming();

  let repeatSettled = false;
  const repeat = client.stopStreaming().then(() => {
    repeatSettled = true;
  });
  await flushPromises();
  assert.equal(repeatSettled, false, 'must wait for the old teardown too');

  oldShutdown.resolve();
  await Promise.all([oldStop, repeat]);
}

async function testVideoRestartFromCloseListenerDoesNotLockClient() {
  const { client } = createAnamClient();
  let restart;
  client.addListener(AnamEvent.CONNECTION_CLOSED, () => {
    restart = client.streamToVideoElement('video');
  });
  await client.stopStreaming();

  await assert.rejects(restart, /Already streaming/);
  assert.equal(client.isStreaming(), false);
  assert.equal(client.getActiveSessionId(), null);

  // The client can still start a new session.
  const reachedStart = new Error('reached session start');
  client.startSession = async () => {
    throw reachedStart;
  };
  await assert.rejects(client.stream(), (error) => error === reachedStart);
  // streamToVideoElement wraps session-start errors.
  await assert.rejects(
    client.streamToVideoElement('video'),
    /Failed to start session/,
  );
  assert.equal(client.isStreaming(), false);
}

async function testMissingStreamingClientLeavesClientStopped() {
  const { client } = createAnamClient();
  client.streamingClient = null;
  client.sessionId = null;
  client._isStreaming = false;
  client.startSessionIfNeeded = async () => {};

  await assert.rejects(
    client.streamToVideoElement('video'),
    /streaming client is not available/,
  );
  assert.equal(client.isStreaming(), false);
}

async function testRepeatStopWaitsForEveryTeardownEvenIfOneFails() {
  const shutdownA = deferred();
  const { client } = createAnamClient(() => shutdownA.promise);
  const error = new Error('close listener failed');
  let thrown = false;
  client.addListener(AnamEvent.CONNECTION_CLOSED, () => {
    if (!thrown) {
      thrown = true;
      throw error;
    }
  });
  const stopA = client.stopStreaming();
  stopA.catch(() => {});

  const shutdownB = deferred();
  client.streamingClient = { stopConnection: () => shutdownB.promise };
  client.sessionId = 'session-b';
  client._isStreaming = true;
  const stopB = client.stopStreaming();

  let repeatSettled = false;
  const repeat = client.stopStreaming().finally(() => {
    repeatSettled = true;
  });
  repeat.catch(() => {});

  shutdownA.resolve();
  await assert.rejects(stopA, (thrownError) => thrownError === error);
  await flushPromises();
  assert.equal(repeatSettled, false, 'must wait for B even after A fails');

  shutdownB.resolve();
  await stopB;
  await assert.rejects(repeat, (thrownError) => thrownError === error);
}

async function testStopWorksWithoutPromiseAllSettled() {
  // The build targets es2015; older runtimes (e.g. Safari < 13) lack it.
  const original = Promise.allSettled;
  delete Promise.allSettled;
  try {
    // A cleanup handler that stops a client that never started.
    const { client } = createAnamClient();
    client.streamingClient = null;
    await client.stopStreaming();

    await testRepeatStopWaitsForEveryTeardownEvenIfOneFails();
  } finally {
    Promise.allSettled = original;
  }
}

async function testShutdownMetricsKeepAttemptId() {
  const attemptsSeen = [];
  const { client } = createAnamClient(async () => {
    // e.g. the final heartbeat, flushed during shutdown
    attemptsSeen.push(getMetricsContext().attemptCorrelationId);
  });
  setMetricsContext({
    sessionId: 'old-session',
    attemptCorrelationId: 'old-attempt',
  });
  await client.stopStreaming();

  assert.deepEqual(attemptsSeen, ['old-attempt']);
  assert.equal(getMetricsContext().attemptCorrelationId, null);
  assert.equal(getMetricsContext().sessionId, null);
}

async function testSlowTeardownKeepsReplacementMetricsContext() {
  const shutdown = deferred();
  const { client } = createAnamClient(() => shutdown.promise);
  setMetricsContext({
    sessionId: 'old-session',
    attemptCorrelationId: 'old-attempt',
  });
  const stopping = client.stopStreaming();
  // A replacement attempt starts while the old one is still shutting down.
  setMetricsContext({
    sessionId: 'new-session',
    attemptCorrelationId: 'new-attempt',
  });
  shutdown.resolve();
  await stopping;

  assert.equal(getMetricsContext().attemptCorrelationId, 'new-attempt');
  assert.equal(getMetricsContext().sessionId, 'new-session');
  setMetricsContext({ sessionId: null, attemptCorrelationId: null });
}

async function testNewSessionNeverInheritsPendingPermission() {
  const { client } = createAnamClient();
  client.inputAudioState = {
    isMuted: true,
    permissionState: AudioPermissionState.PENDING,
  };
  assert.deepEqual(client.inputAudioStateForNewSession(), {
    isMuted: true,
    permissionState: AudioPermissionState.NOT_REQUESTED,
  });
}

// ---- StreamingClient microphone cleanup ----

function createStreamingClient({
  connectionState = 'connected',
  userProvidedMediaStream,
  internalEventEmitter = new InternalEventEmitter(),
  toolCalls = [],
} = {}) {
  const publicEventEmitter = new PublicEventEmitter();
  const events = [];
  for (const event of [
    AnamEvent.MIC_PERMISSION_GRANTED,
    AnamEvent.INPUT_AUDIO_DEVICE_CHANGED,
  ]) {
    publicEventEmitter.addListener(event, (...args) =>
      events.push([event, ...args]),
    );
  }
  const client = new StreamingClient(
    'session-1',
    {
      inputAudio: {
        inputAudioState: {
          isMuted: false,
          permissionState: AudioPermissionState.NOT_REQUESTED,
        },
        userProvidedMediaStream,
      },
      signalling: { url: { baseUrl: 'engine.test' } },
      engine: { baseUrl: 'https://engine.test' },
      iceServers: [],
    },
    publicEventEmitter,
    internalEventEmitter,
    {
      processToolCallStartedEvent: (event) => toolCalls.push(event),
      processToolCallCompletedEvent() {},
      processToolCallFailedEvent() {},
    },
  );
  const added = [];
  const pc = {
    connectionState,
    close() {
      pc.connectionState = 'closed';
    },
    getSenders: () => [],
    addTrack: (track, stream) => added.push([track, stream]),
  };
  client.peerConnection = pc;
  return { client, events, added };
}

// getUserMedia stays pending until grant() is called, like an open prompt.
function stubMicrophone() {
  const streams = [];
  let grant;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: () =>
          new Promise((resolve) => {
            const track = {
              kind: 'audio',
              stopped: 0,
              enabled: true,
              stop() {
                track.stopped += 1;
              },
              getSettings: () => ({}),
            };
            const stream = {
              track,
              getTracks: () => [track],
              getAudioTracks: () => [track],
            };
            streams.push(stream);
            grant = () => resolve(stream);
          }),
      },
    },
  });
  return { streams, grant: () => grant() };
}

async function testLatePermissionGrantIsReleased() {
  for (const connectionState of ['connected', 'closed']) {
    const { client, events } = createStreamingClient({ connectionState });
    const mic = stubMicrophone();
    const pending = client.requestMicrophonePermissionAsync();
    await client.stopConnection();
    mic.grant();
    await pending;

    assert.equal(mic.streams[0].track.stopped, 1, connectionState);
    assert.equal(client.getInputAudioStream(), null, connectionState);
    assert.deepEqual(events, [], connectionState);
    assert.equal(
      client.getInputAudioState().permissionState,
      AudioPermissionState.NOT_REQUESTED,
      'a late grant must not leave the state PENDING',
    );
  }
}

async function testPermissionGrantDuringCallIsAttached() {
  const { client, events, added } = createStreamingClient();
  const mic = stubMicrophone();
  const pending = client.requestMicrophonePermissionAsync();
  mic.grant();
  await pending;

  const [stream] = mic.streams;
  assert.equal(client.getInputAudioStream(), stream);
  assert.deepEqual(added, [[stream.track, stream]]);
  assert.deepEqual(events, [[AnamEvent.MIC_PERMISSION_GRANTED]]);
  assert.equal(stream.track.stopped, 0);

  await client.stopConnection();
  assert.equal(stream.track.stopped, 1);
}

async function testLateDeviceSwitchIsReleased() {
  const { client, events } = createStreamingClient();
  const mic = stubMicrophone();
  const pending = client.changeAudioInputDevice('microphone-2');
  await client.stopConnection();
  mic.grant();

  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  try {
    await assert.rejects(pending, /session stopped/);
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(errors, [], 'an expected late switch must not log errors');
  assert.equal(mic.streams[0].track.stopped, 1);
  assert.equal(client.getInputAudioStream(), null);
  assert.deepEqual(events, []);
}

// ---- Audio streams the caller provides ----

function callerStream({ enabled = true } = {}) {
  const track = {
    kind: 'audio',
    stopped: 0,
    enabled,
    stop() {
      track.stopped += 1;
    },
    getSettings: () => ({}),
  };
  return { track, getTracks: () => [track], getAudioTracks: () => [track] };
}

// A client on a caller's stream, with the audio sender a transceiver creates.
// `sender.hears()` is what reaches Anam: nothing at all without a track.
async function createClientWithCallerStream({
  isMuted = false,
  enabled = true,
} = {}) {
  const stream = callerStream({ enabled });
  const { client, added } = createStreamingClient({
    userProvidedMediaStream: stream,
  });
  const { peerConnection } = client;
  const sender = {
    track: null,
    dtmf: {},
    heard: [],
    hears() {
      if (!sender.track || peerConnection.connectionState === 'closed') {
        return 'nothing';
      }
      return sender.track.enabled ? 'voice' : 'silence';
    },
    async replaceTrack(track) {
      sender.track = track;
      sender.heard.push(sender.hears());
    },
  };
  peerConnection.getSenders = () => [sender];
  client.inputAudioState = { ...client.inputAudioState, isMuted };
  await client.setupAudioTrack('user_provided');
  return { client, stream, sender, added };
}

async function testStopLeavesACallersTrackRunning() {
  const { client, stream, sender } = await createClientWithCallerStream();
  assert.equal(client.getInputAudioStream(), stream);
  assert.equal(sender.hears(), 'voice');
  await client.stopConnection();
  assert.equal(stream.track.stopped, 0);
  assert.equal(stream.track.enabled, true);
  assert.equal(client.getInputAudioStream(), null);
}

async function testMuteSendsSilenceFromACallersTrack() {
  const { client, stream, sender } = await createClientWithCallerStream();
  assert.equal(client.muteInputAudio().isMuted, true);
  assert.equal(sender.hears(), 'silence', 'audio must keep flowing');
  assert.equal(client.unmuteInputAudio().isMuted, false);
  assert.equal(sender.hears(), 'voice');
  assert.equal(stream.track.stopped, 0);
}

// An ElevenLabs agent session ends after 20 s if no audio ever arrives.
async function testSessionThatStartsMutedSendsSilence() {
  const { client, stream, sender } = await createClientWithCallerStream({
    isMuted: true,
  });
  assert.deepEqual(sender.heard, ['silence'], 'never voice, never nothing');
  client.unmuteInputAudio();
  assert.equal(sender.hears(), 'voice');
  assert.equal(stream.track.stopped, 0);
}

async function testStopWhileMutedRestoresACallersTrack() {
  for (const enabled of [true, false]) {
    const { client, stream } = await createClientWithCallerStream({ enabled });
    client.muteInputAudio();
    client.muteInputAudio();
    assert.equal(stream.track.enabled, false);
    await client.stopConnection();
    assert.equal(stream.track.enabled, enabled, 'as the caller left it');
    assert.equal(stream.track.stopped, 0);
  }
}

async function testDeviceChangeLeavesACallersTrackRunning() {
  for (const isMuted of [false, true]) {
    const { client, stream, sender, added } =
      await createClientWithCallerStream();
    if (isMuted) client.muteInputAudio();
    const mic = stubMicrophone();
    const switching = client.changeAudioInputDevice('microphone-2');
    mic.grant();
    await switching;

    const [own] = mic.streams;
    assert.equal(stream.track.stopped, 0);
    assert.equal(stream.track.enabled, true, 'as the caller left it');
    assert.equal(sender.track, own.track);
    assert.equal(sender.hears(), isMuted ? 'silence' : 'voice');
    assert.deepEqual(added, []);
    // From here on the SDK owns the microphone, as before.
    client.muteInputAudio();
    assert.equal(own.track.enabled, false);
    assert.equal(stream.track.enabled, true);
    client.unmuteInputAudio();
    assert.equal(own.track.enabled, true);
    await client.stopConnection();
    assert.equal(own.track.stopped, 1);
    assert.equal(stream.track.stopped, 0);
  }
}

async function testMutedTrackStillAttachedAfterADeviceChangeStaysSilent() {
  const { client, stream, sender } = await createClientWithCallerStream();
  client.muteInputAudio();
  sender.replaceTrack = async () => {
    throw new Error('replaceTrack failed');
  };
  const mic = stubMicrophone();
  const originalError = console.error;
  console.error = () => {};
  try {
    const switching = client.changeAudioInputDevice('microphone-2');
    mic.grant();
    await switching;
  } finally {
    console.error = originalError;
  }
  assert.equal(sender.hears(), 'silence', 'a muted voice must not be sent');
  await client.stopConnection();
  assert.equal(stream.track.enabled, true);
}

async function testFailedDeviceChangeKeepsACallersTrack() {
  const { client, stream, sender } = await createClientWithCallerStream();
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: () => Promise.reject(new Error('no such device')),
      },
    },
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    await assert.rejects(
      client.changeAudioInputDevice('missing'),
      /no such device/,
    );
  } finally {
    console.error = originalError;
  }
  assert.equal(sender.hears(), 'voice', 'the call must go on as before');
  await client.stopConnection();
  assert.equal(stream.track.stopped, 0);
}

// One AnamClient runs its sessions one after another on the same emitter.
async function testStoppedSessionIgnoresTheNextSession() {
  const internalEventEmitter = new InternalEventEmitter();
  const toolCalls = [];
  const options = { internalEventEmitter, toolCalls };
  const opened = [];
  const start = () => {
    const { client } = createStreamingClient(options);
    client.peerConnection = null;
    client.initPeerConnectionAndSendOffer = async () => opened.push(client);
    return client;
  };

  const first = start();
  await first.stopConnection();
  const second = start();
  await second.stopConnection();
  const third = start();
  internalEventEmitter.emit(InternalEvent.WEB_SOCKET_OPEN);
  internalEventEmitter.emit(
    InternalEvent.WEBRTC_TOOL_CALL_STARTED_EVENT_RECEIVED,
    { tool_call_id: 'call-1' },
  );
  await flushPromises();

  assert.equal(opened.length, 1, 'only the running session may connect');
  assert.equal(opened[0], third);
  assert.equal(toolCalls.length, 1, 'a tool call must be handled once');

  await third.stopConnection();
  const left = Object.entries(internalEventEmitter.listeners)
    .filter(([, listeners]) => listeners.size > 0)
    .map(([event]) => event);
  assert.deepEqual(left, [], 'a stopped session must leave no listeners');
}

async function main() {
  setClientMetricsDisabled(true);
  await testCloseListenerThatStopsAgainDoesNotRecurse();
  await testThrowingCloseListenerStillStopsTransport();
  await testSlowTeardownDoesNotClearReplacementSession();
  await testCloseMetricKeepsSessionTags();
  await testRepeatStopWaitsForTeardownInProgress();
  await testCloseListenerSeesClosingSession();
  await testCloseListenerCanStillSendMessages();
  await testRepeatStopWaitsForEveryTeardown();
  await testVideoRestartFromCloseListenerDoesNotLockClient();
  await testMissingStreamingClientLeavesClientStopped();
  await testRepeatStopWaitsForEveryTeardownEvenIfOneFails();
  await testStopWorksWithoutPromiseAllSettled();
  await testShutdownMetricsKeepAttemptId();
  await testSlowTeardownKeepsReplacementMetricsContext();
  await testNewSessionNeverInheritsPendingPermission();
  await testLatePermissionGrantIsReleased();
  await testPermissionGrantDuringCallIsAttached();
  await testLateDeviceSwitchIsReleased();
  await testStopLeavesACallersTrackRunning();
  await testMuteSendsSilenceFromACallersTrack();
  await testSessionThatStartsMutedSendsSilence();
  await testStopWhileMutedRestoresACallersTrack();
  await testDeviceChangeLeavesACallersTrackRunning();
  await testMutedTrackStillAttachedAfterADeviceChangeStaysSilent();
  await testFailedDeviceChangeKeepsACallersTrack();
  await testStoppedSessionIgnoresTheNextSession();
  await flushPromises();
  console.log('session teardown harness passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

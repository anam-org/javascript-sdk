const assert = require('node:assert/strict');
const AnamClient = require('../dist/main/AnamClient').default;
const { setClientMetricsDisabled } = require('../dist/main/lib/ClientMetrics');
const { AnamEvent, ConnectionClosedCode } = require('../dist/main/types');

const flushPromises = () => new Promise((resolve) => setImmediate(resolve));

let elements;
globalThis.document = { getElementById: (id) => elements[id] ?? null };

// A client whose sessions are fakes. `sessions` lists each one it started.
function createAnamClient() {
  elements = {};
  const payload = Buffer.from(JSON.stringify({ type: 'ephemeral' })).toString(
    'base64url',
  );
  const client = new AnamClient(`header.${payload}.signature`, undefined, {
    metrics: { disableClientMetrics: true },
  });
  const sessions = [];
  client.startSession = async () => {
    const session = {
      started: 0,
      stopped: 0,
      setMediaStreamTargetById() {},
      startConnection() {
        session.started += 1;
      },
      stopConnection: async () => {
        session.stopped += 1;
      },
    };
    sessions.push(session);
    client.streamingClient = session;
    client.sessionId = `session-${sessions.length}`;
    return client.sessionId;
  };
  return { client, sessions };
}

const listenerCount = (client, event) =>
  client.publicEventEmitter.listeners[event]?.size ?? 0;

function assertNoStreamListeners(client) {
  for (const event of [
    AnamEvent.VIDEO_STREAM_STARTED,
    AnamEvent.AUDIO_STREAM_STARTED,
    AnamEvent.CONNECTION_CLOSED,
  ]) {
    assert.equal(listenerCount(client, event), 0, event);
  }
}

function deliverStreams(client) {
  client.publicEventEmitter.emit(AnamEvent.VIDEO_STREAM_STARTED, 'video');
  client.publicEventEmitter.emit(AnamEvent.AUDIO_STREAM_STARTED, 'audio');
}

// ---- streamToVideoElement() without its element ----

async function testMissingElementUsesNoSessionAndCanBeRetried() {
  const { client, sessions } = createAnamClient();

  await assert.rejects(
    client.streamToVideoElement('video'),
    /element with id video not found/,
  );
  assert.equal(sessions.length, 0, 'no session may be used up');
  assert.equal(client.isStreaming(), false);

  elements.video = {};
  await client.streamToVideoElement('video');
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].started, 1);
  assert.equal(client.isStreaming(), true);
}

async function testElementRenderedJustAfterTheCallStillWorks() {
  const { client, sessions } = createAnamClient();
  const streaming = client.streamToVideoElement('video');
  setTimeout(() => {
    elements.video = {};
  }, 20);
  await streaming;
  assert.equal(sessions[0].started, 1);
}

async function testStopDuringTheElementWaitCancelsTheStart() {
  const { client, sessions } = createAnamClient();
  const start = client.streamToVideoElement('video');
  const stoppedAt = Date.now();
  await Promise.all([
    client.stopStreaming(),
    assert.rejects(start, /stopped before it started/),
  ]);
  assert.ok(Date.now() - stoppedAt < 1000, 'the wait must end at once');

  // The element appearing later must not start the cancelled call.
  elements.video = {};
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(sessions.length, 0);
  assert.equal(client.isStreaming(), false);

  // A call made after the stop is not affected by it.
  delete elements.video;
  const next = client.streamToVideoElement('video');
  elements.video = {};
  await next;
  assert.equal(sessions.length, 1);
  assert.equal(client.isStreaming(), true);
}

async function testSecondStartDuringTheElementWaitIsRefused() {
  const { client, sessions } = createAnamClient();
  const first = client.streamToVideoElement('video');
  await assert.rejects(
    client.streamToVideoElement('video'),
    /^Error: Already streaming$/,
  );
  await assert.rejects(client.stream(), /^Error: Already streaming$/);

  // The refused calls leave the first one alone, and stop reaches its session.
  elements.video = {};
  await first;
  assert.equal(sessions.length, 1, 'only one session may start');
  assert.equal(sessions[0].started, 1);
  await client.stopStreaming();
  assert.equal(sessions[0].stopped, 1);
}

async function testStartWorksRightAfterACancelledWait() {
  const { client, sessions } = createAnamClient();
  const cancelled = client.streamToVideoElement('video');
  const stop = client.stopStreaming();
  // Called at once, before the cancelled call has rejected.
  const next = client.streamToVideoElement('video');
  await assert.rejects(cancelled, /stopped before it started/);
  await stop;
  elements.video = {};
  await next;
  assert.equal(sessions.length, 1);
  assert.equal(client.isStreaming(), true);
}

async function testElementRemovedDuringTheStartCanBeRetried() {
  const { client, sessions } = createAnamClient();
  elements.video = {};
  const startSession = client.startSession;
  client.startSession = async () => {
    await startSession();
    sessions[0].setMediaStreamTargetById = () => {
      throw new Error('element is gone');
    };
  };
  await assert.rejects(client.streamToVideoElement('video'), /element is gone/);
  assert.equal(sessions[0].stopped, 1);
  assert.equal(client.isStreaming(), false);
  assert.equal(client.getActiveSessionId(), null);

  client.startSession = startSession;
  await client.streamToVideoElement('video');
  assert.equal(sessions.length, 2, 'a retry starts a new session');
}

// ---- stream() when the connection closes first ----

async function testStreamRejectsWhenTheConnectionCloses() {
  const { client, sessions } = createAnamClient();
  const streaming = client.stream();
  await flushPromises();
  client.publicEventEmitter.emit(AnamEvent.VIDEO_STREAM_STARTED, 'video');
  client.publicEventEmitter.emit(
    AnamEvent.CONNECTION_CLOSED,
    ConnectionClosedCode.WEBRTC_FAILURE,
    'webrtc_dtls_failed',
  );

  await assert.rejects(
    streaming,
    new RegExp(`${ConnectionClosedCode.WEBRTC_FAILURE} \\(webrtc_dtls_failed`),
  );
  assertNoStreamListeners(client);
  assert.equal(sessions[0].stopped, 1);
  assert.equal(client.isStreaming(), false);

  // The failed attempt leaves nothing behind: a retry gets only its own streams.
  const retry = client.stream();
  await flushPromises();
  deliverStreams(client);
  assert.deepEqual(await retry, ['video', 'audio']);
  assert.equal(sessions.length, 2);
}

async function testStreamRejectsWhenStoppedDuringTheStart() {
  const { client, sessions } = createAnamClient();
  let closed = 0;
  client.addListener(AnamEvent.CONNECTION_CLOSED, () => {
    closed += 1;
  });
  const streaming = client.stream();
  await flushPromises();
  await Promise.all([
    assert.rejects(streaming, /Connection closed before streaming started/),
    client.stopStreaming(),
  ]);
  assert.equal(closed, 1);
  assert.equal(sessions[0].stopped, 1, 'stopped once, by stopStreaming()');
}

async function testFailedStartKeepsASessionStartedByACloseListener() {
  const { client, sessions } = createAnamClient();
  let restarted;
  let restarting = false;
  client.addListener(AnamEvent.CONNECTION_CLOSED, () => {
    if (restarting) return; // stopStreaming() emits the event again
    restarting = true;
    void client.stopStreaming();
    restarted = client.stream();
  });
  const first = client.stream();
  await flushPromises();
  client.publicEventEmitter.emit(
    AnamEvent.CONNECTION_CLOSED,
    ConnectionClosedCode.WEBRTC_FAILURE,
  );
  await assert.rejects(first);
  await flushPromises();
  deliverStreams(client);
  assert.deepEqual(await restarted, ['video', 'audio']);
  assert.equal(client.getActiveSessionId(), 'session-2');
  assert.equal(sessions[1].stopped, 0);
}

async function testStreamRemovesItsListenersOnSuccess() {
  const { client } = createAnamClient();
  const streaming = client.stream();
  await flushPromises();
  deliverStreams(client);
  await streaming;
  assertNoStreamListeners(client);

  // A later close is the app's to handle; stream() has already resolved.
  client.publicEventEmitter.emit(
    AnamEvent.CONNECTION_CLOSED,
    ConnectionClosedCode.WEBRTC_FAILURE,
  );
  await flushPromises();
  assert.equal(client.isStreaming(), true);
}

async function main() {
  setClientMetricsDisabled(true);
  await testMissingElementUsesNoSessionAndCanBeRetried();
  await testElementRenderedJustAfterTheCallStillWorks();
  await testStopDuringTheElementWaitCancelsTheStart();
  await testSecondStartDuringTheElementWaitIsRefused();
  await testStartWorksRightAfterACancelledWait();
  await testElementRemovedDuringTheStartCanBeRetried();
  await testStreamRejectsWhenTheConnectionCloses();
  await testStreamRejectsWhenStoppedDuringTheStart();
  await testFailedStartKeepsASessionStartedByACloseListener();
  await testStreamRemovesItsListenersOnSuccess();
  console.log('failed start harness passed');
}

const timeout = setTimeout(() => {
  console.error('failed start harness timed out: a call never settled');
  process.exit(1);
}, 20_000);

main()
  .then(() => clearTimeout(timeout))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });

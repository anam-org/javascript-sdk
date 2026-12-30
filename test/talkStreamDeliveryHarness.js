const assert = require('node:assert/strict');
const {
  InternalEventEmitter,
} = require('../dist/main/modules/InternalEventEmitter');
const { InternalEvent } = require('../dist/main/types');
const { TalkMessageStream } = require('../dist/main/types/TalkMessageStream');
const {
  TalkMessageStreamRegistry,
} = require('../dist/main/modules/TalkMessageStreamRegistry');
const {
  TalkMessageStreamState,
} = require('../dist/main/types/TalkMessageStreamState');
const { mock } = require('node:test');
const { SignallingClient } = require('../dist/main/modules/SignallingClient');
const {
  PublicEventEmitter,
} = require('../dist/main/modules/PublicEventEmitter');
const { AnamEvent, ConnectionClosedCode } = require('../dist/main/types');
const {
  HEARTBEAT_ACK_TIMEOUT_MS,
  HEARTBEAT_AUDIO_PROBE_MS,
  HEARTBEAT_DEAD_SOCKET_MS,
  HEARTBEAT_SUSPECT_MS,
  HEARTBEAT_PROBE_COALESCE_MS,
} = require('../dist/main/modules/HeartbeatMonitor');

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    // A half-open socket: writes succeed but never arrive.
    this.swallow = false;
    // Some WebSocket implementations throw from send() while OPEN.
    this.throwOnSend = false;
    this.onopen = null;
    this.onclose = null;
    this.onerror = null;
    this.onmessage = null;
    FakeWebSocket.instances.push(this);
  }

  send(data) {
    if (this.throwOnSend) {
      throw new Error('send failed');
    }
    if (!this.swallow) {
      this.sent.push(JSON.parse(data));
    }
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  drop(code = 1006) {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason: '', wasClean: false });
  }

  receive(message) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}
globalThis.WebSocket = FakeWebSocket;
// Heartbeat stats are reported through fetch; tests that check them replace this.
global.fetch = async () => {};

const flushPromises = () => new Promise((resolve) => setImmediate(resolve));
const currentSocket = () => FakeWebSocket.instances.at(-1);
const talkSent = (socket) =>
  socket.sent
    .filter((m) => m.actionType === 'talkstream')
    .map((m) => m.payload);

function fakeStream(correlationId = 'corr-1') {
  const internalEmitter = new InternalEventEmitter();
  const registry = new TalkMessageStreamRegistry(internalEmitter);
  const sent = [];
  const stream = new TalkMessageStream(correlationId, {
    sendTalkMessage: async (payload) => sent.push(payload),
  });
  registry.register(stream);
  return { stream, sent, internalEmitter, registry };
}

function interrupt(emitter, correlationId = 'corr-1') {
  emitter.emit(InternalEvent.SIGNAL_MESSAGE_RECEIVED, {
    actionType: 'talkinputstreaminterrupted',
    sessionId: 'session-1',
    payload: { correlationId },
  });
}

async function testDeliveryFailedMakesActiveStreamTerminal() {
  const { stream, internalEmitter } = fakeStream();
  await stream.streamMessageChunk('a', false);
  internalEmitter.emit(InternalEvent.TALK_STREAM_DELIVERY_FAILED, 'other');
  assert.equal(stream.getState(), TalkMessageStreamState.STREAMING);
  internalEmitter.emit(InternalEvent.TALK_STREAM_DELIVERY_FAILED, 'corr-1');
  assert.equal(stream.getState(), TalkMessageStreamState.DELIVERY_FAILED);
  assert.equal(stream.isActive(), false);
  await assert.rejects(
    () => stream.streamMessageChunk('b', false),
    /not in an active state/,
  );
}

async function testEndedStreamStillReportsFailureAndInterruption() {
  // The final chunk can still be lost, and an ended turn can still be interrupted
  // while it plays.
  const failed = fakeStream();
  await failed.stream.streamMessageChunk('a', true);
  failed.internalEmitter.emit(
    InternalEvent.TALK_STREAM_DELIVERY_FAILED,
    'corr-1',
  );
  assert.equal(
    failed.stream.getState(),
    TalkMessageStreamState.DELIVERY_FAILED,
  );

  const interrupted = fakeStream();
  await interrupted.stream.streamMessageChunk('a', true);
  interrupted.internalEmitter.emit(InternalEvent.SIGNAL_MESSAGE_RECEIVED, {
    actionType: 'talkinputstreaminterrupted',
    sessionId: 'session-1',
    payload: { correlationId: 'corr-1' },
  });
  assert.equal(
    interrupted.stream.getState(),
    TalkMessageStreamState.INTERRUPTED,
  );
}

function listenerCount(emitter, event) {
  return emitter.listeners[event]?.size ?? 0;
}

async function testStreamsShareOneListenerPerEvent() {
  const internalEmitter = new InternalEventEmitter();
  const registry = new TalkMessageStreamRegistry(internalEmitter);
  const streams = ['a', 'b', 'c'].map((id) => {
    const stream = new TalkMessageStream(id, {
      sendTalkMessage: async () => {},
    });
    registry.register(stream);
    return stream;
  });
  for (const stream of streams) {
    await stream.streamMessageChunk('x', true);
  }
  assert.equal(
    listenerCount(internalEmitter, InternalEvent.SIGNAL_MESSAGE_RECEIVED),
    1,
  );
  assert.equal(
    listenerCount(internalEmitter, InternalEvent.TALK_STREAM_DELIVERY_FAILED),
    1,
  );
  interrupt(internalEmitter, 'b');
  assert.deepEqual(
    streams.map((stream) => stream.getState()),
    [
      TalkMessageStreamState.ENDED,
      TalkMessageStreamState.INTERRUPTED,
      TalkMessageStreamState.ENDED,
    ],
  );
}

async function testReusedCorrelationIdReachesEveryStream() {
  const internalEmitter = new InternalEventEmitter();
  const registry = new TalkMessageStreamRegistry(internalEmitter);
  const newStream = () => {
    const stream = new TalkMessageStream('same', {
      sendTalkMessage: async () => {},
    });
    registry.register(stream);
    return stream;
  };
  const interrupted = [newStream(), newStream()];
  for (const stream of interrupted) {
    await stream.streamMessageChunk('x', false);
  }
  interrupt(internalEmitter, 'same');
  assert.deepEqual(
    interrupted.map((stream) => stream.getState()),
    [TalkMessageStreamState.INTERRUPTED, TalkMessageStreamState.INTERRUPTED],
  );

  const failed = [newStream(), newStream()];
  internalEmitter.emit(InternalEvent.TALK_STREAM_DELIVERY_FAILED, 'same');
  assert.deepEqual(
    failed.map((stream) => stream.getState()),
    [
      TalkMessageStreamState.DELIVERY_FAILED,
      TalkMessageStreamState.DELIVERY_FAILED,
    ],
  );
}

async function testDisposeUnsubscribesRegistry() {
  const { stream, internalEmitter, registry } = fakeStream();
  await stream.streamMessageChunk('a', false);
  registry.dispose();
  assert.equal(
    listenerCount(internalEmitter, InternalEvent.SIGNAL_MESSAGE_RECEIVED),
    0,
  );
  assert.equal(
    listenerCount(internalEmitter, InternalEvent.TALK_STREAM_DELIVERY_FAILED),
    0,
  );
  assert.equal(registry.streams.size, 0);
  interrupt(internalEmitter);
  assert.equal(stream.getState(), TalkMessageStreamState.STREAMING);
}

async function testTerminalStreamsLeaveRegistry() {
  const { internalEmitter, registry } = fakeStream();
  assert.equal(registry.streams.size, 1);
  interrupt(internalEmitter);
  assert.equal(registry.streams.size, 0);

  const failed = fakeStream();
  failed.internalEmitter.emit(
    InternalEvent.TALK_STREAM_DELIVERY_FAILED,
    'corr-1',
  );
  assert.equal(failed.registry.streams.size, 0);
  // A terminal state is not overwritten by a later signal for the same id.
  interrupt(failed.internalEmitter);
  assert.equal(
    failed.stream.getState(),
    TalkMessageStreamState.DELIVERY_FAILED,
  );
}

async function testDroppedStreamIsPruned() {
  const internalEmitter = new InternalEventEmitter();
  const registry = new TalkMessageStreamRegistry(internalEmitter);
  (() => {
    registry.register(
      new TalkMessageStream('dropped', { sendTalkMessage: async () => {} }),
    );
  })();
  // A WeakRef target survives until the current job ends, so collect on a later turn.
  await flushPromises();
  global.gc();
  await flushPromises();
  const kept = new TalkMessageStream('kept', {
    sendTalkMessage: async () => {},
  });
  registry.register(kept);
  assert.deepEqual([...registry.streams.keys()], ['kept']);
}

// A long default interval keeps scheduled heartbeats out of tests that don't want them.
async function connectedSignalling({
  maxWsReconnectionAttempts,
  heartbeatIntervalSeconds = 600,
} = {}) {
  FakeWebSocket.instances = [];
  const publicEmitter = new PublicEventEmitter();
  const internalEmitter = new InternalEventEmitter();
  const log = [];
  publicEmitter.addListener(AnamEvent.MESSAGE_DELIVERY_FAILED, (failure) => {
    assert.equal(failure.messageType, 'talkStream');
    log.push(['failed', failure.correlationId]);
  });
  publicEmitter.addListener(AnamEvent.CONNECTION_CLOSED, (code) =>
    log.push(['closed', code]),
  );
  const signalled = [];
  internalEmitter.addListener(InternalEvent.SIGNAL_MESSAGE_RECEIVED, (m) =>
    signalled.push(m.actionType),
  );
  const signalling = new SignallingClient(
    'session-1',
    {
      url: { baseUrl: 'engine.test' },
      maxWsReconnectionAttempts,
      heartbeatIntervalSeconds,
    },
    publicEmitter,
    internalEmitter,
  );
  signalling.connect();
  currentSocket().open();
  await flushPromises();
  const registry = new TalkMessageStreamRegistry(internalEmitter);
  const stream = new TalkMessageStream('corr-1', signalling);
  registry.register(stream);
  return { signalling, stream, log, signalled, publicEmitter, registry };
}

const heartbeatSeqs = (socket = currentSocket()) =>
  socket.sent
    .filter((m) => m.actionType === 'heartbeat')
    .map((m) => m.payload.seq);

// Answers like the engine: echoes the seq of the latest heartbeat by default.
function answer(seq = heartbeatSeqs().at(-1)) {
  currentSocket().receive({
    actionType: 'heartbeat',
    sessionId: 'session-1',
    payload: { seq },
  });
}

function sessionReady(payload) {
  currentSocket().receive({
    actionType: 'sessionready',
    sessionId: 'session-1',
    payload,
  });
}

async function reopen() {
  currentSocket().open();
  await flushPromises();
}

// Mock timers run a due timer with the clock already at the end of the tick, so a
// zero-delay heartbeat needs its own tick(0) to go out at the right time.

// Sends a chunk and lets the heartbeat that confirms it go out.
async function sendChunk(stream, text, endOfSpeech = false) {
  await stream.streamMessageChunk(text, endOfSpeech);
  mock.timers.tick(HEARTBEAT_PROBE_COALESCE_MS);
}

async function testUnconfirmedChunkFailsStreamAndReplacesSocket() {
  const { stream, log } = await connectedSignalling();
  currentSocket().swallow = true;
  await stream.streamMessageChunk('hello', false);
  mock.timers.tick(0);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS - 1);
  assert.deepEqual(log, []);
  mock.timers.tick(1);
  assert.deepEqual(log, [['failed', 'corr-1']]);
  assert.equal(stream.getState(), TalkMessageStreamState.DELIVERY_FAILED);
  await assert.rejects(() => stream.streamMessageChunk('more', false));
  assert.equal(FakeWebSocket.instances.length, 2);
  await reopen();
  // Never resent.
  assert.deepEqual(talkSent(currentSocket()), []);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.deepEqual(log, [['failed', 'corr-1']]);
  assert.equal(FakeWebSocket.instances.length, 2);
}

async function testAnsweredHeartbeatConfirmsChunks() {
  const { stream, log, signalled } = await connectedSignalling();
  await stream.streamMessageChunk('a', false);
  await stream.streamMessageChunk('b', false);
  await stream.streamMessageChunk('c', true);
  mock.timers.tick(0);
  // One heartbeat covers the burst.
  assert.deepEqual(heartbeatSeqs(), [0]);
  answer();
  // Answers are consumed, not emitted.
  assert.deepEqual(signalled, []);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.deepEqual(log, []);
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(stream.getState(), TalkMessageStreamState.ENDED);
}

async function testChunkNeedsAHeartbeatSentAfterIt() {
  const { stream, log } = await connectedSignalling();
  await sendChunk(stream, 'a');
  await sendChunk(stream, 'b');
  assert.deepEqual(heartbeatSeqs(), [0, 1]);
  // Heartbeat 0 went out before chunk b, so its answer does not confirm b.
  answer(0);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(log, [['failed', 'corr-1']]);
}

async function testOldAnswerOnNewSocketConfirmsNothing() {
  const { signalling, stream, log, registry } = await connectedSignalling();
  await sendChunk(stream, 'a', true);
  answer();
  currentSocket().drop();
  await flushPromises();
  mock.timers.tick(100);
  await reopen();
  const next = new TalkMessageStream('corr-2', signalling);
  registry.register(next);
  await sendChunk(next, 'b', true);
  // A late answer to heartbeat 0 arriving on the new socket proves nothing about b.
  answer(0);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(log, [['failed', 'corr-2']]);
}

async function testChunkWhileReconnectingFailsImmediately() {
  const { signalling, stream, log } = await connectedSignalling();
  currentSocket().drop();
  await flushPromises();
  await stream.streamMessageChunk('queued', false);
  assert.deepEqual(log, [['failed', 'corr-1']]);
  assert.equal(stream.getState(), TalkMessageStreamState.DELIVERY_FAILED);
  mock.timers.tick(100);
  await reopen();
  assert.deepEqual(talkSent(currentSocket()), []);
  assert.deepEqual(signalling.sendingBuffer, []);
}

// A client and stream whose first socket has not opened yet.
function unopenedSignalling({ maxWsReconnectionAttempts } = {}) {
  FakeWebSocket.instances = [];
  const publicEmitter = new PublicEventEmitter();
  const internalEmitter = new InternalEventEmitter();
  const log = [];
  publicEmitter.addListener(AnamEvent.MESSAGE_DELIVERY_FAILED, (failure) =>
    log.push(['failed', failure.correlationId]),
  );
  publicEmitter.addListener(AnamEvent.CONNECTION_CLOSED, (code) =>
    log.push(['closed', code]),
  );
  const signalling = new SignallingClient(
    'session-1',
    {
      url: { baseUrl: 'engine.test' },
      maxWsReconnectionAttempts,
      heartbeatIntervalSeconds: 600,
    },
    publicEmitter,
    internalEmitter,
  );
  const registry = new TalkMessageStreamRegistry(internalEmitter);
  const stream = new TalkMessageStream('corr-1', signalling);
  registry.register(stream);
  signalling.connect();
  return { signalling, stream, log };
}

async function testChunkBeforeFirstOpenIsSentOnOpen() {
  const { signalling, stream, log } = unopenedSignalling();
  // streamToVideoElement() resolves while the first socket is still CONNECTING.
  await stream.streamMessageChunk('early', false);
  await stream.streamMessageChunk('later', true);
  assert.deepEqual(log, []);
  await reopen();
  assert.deepEqual(
    talkSent(currentSocket()).map((p) => p.content),
    ['early', 'later'],
  );
  assert.deepEqual(signalling.sendingBuffer, []);
  // Tracked like any other chunk: the next heartbeat's answer confirms them.
  mock.timers.tick(0);
  answer();
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.deepEqual(log, []);
  assert.equal(stream.getState(), TalkMessageStreamState.ENDED);
}

async function testChunkBeforeFirstOpenStillNeedsConfirming() {
  const { stream, log } = unopenedSignalling();
  await stream.streamMessageChunk('early', false);
  await reopen();
  currentSocket().swallow = true;
  mock.timers.tick(0);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(log, [['failed', 'corr-1']]);
}

async function testStopClearsBufferedChunks() {
  const { signalling, stream, log } = unopenedSignalling();
  await stream.streamMessageChunk('early', false);
  signalling.stop();
  assert.deepEqual(signalling.sendingBuffer, []);
  assert.deepEqual(log, []);
}

async function testTerminalCloseBeforeFirstOpenFailsBufferedChunks() {
  const { signalling, stream, log } = unopenedSignalling({
    maxWsReconnectionAttempts: 1,
  });
  await stream.streamMessageChunk('early', false);
  await stream.streamMessageChunk('more', false);
  currentSocket().drop();
  await flushPromises();
  mock.timers.tick(100);
  currentSocket().drop();
  await flushPromises();
  // One failure per stream, before the connection is reported closed.
  assert.deepEqual(
    log.map(([kind]) => kind),
    ['failed', 'closed'],
  );
  assert.equal(stream.getState(), TalkMessageStreamState.DELIVERY_FAILED);
  assert.deepEqual(signalling.sendingBuffer, []);
}

async function testEndMessageKeepsImmediateFailure() {
  const { stream, log } = await connectedSignalling();
  await sendChunk(stream, 'a');
  answer();
  currentSocket().drop();
  await flushPromises();
  // The terminator fails during the send; ENDED must not overwrite that.
  await stream.endMessage();
  assert.deepEqual(log, [['failed', 'corr-1']]);
  assert.equal(stream.getState(), TalkMessageStreamState.DELIVERY_FAILED);
}

async function testSocketCloseFailsUnconfirmedChunksAtOnce() {
  const { stream, log } = await connectedSignalling();
  await sendChunk(stream, 'sent');
  currentSocket().drop();
  await flushPromises();
  assert.deepEqual(log, [['failed', 'corr-1']]);
  mock.timers.tick(100);
  await reopen();
  // The old socket's heartbeat must not time out and replace the new, healthy socket.
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.deepEqual(log, [['failed', 'corr-1']]);
  assert.deepEqual(talkSent(currentSocket()), []);
}

async function testOverdueHeartbeatFailsChunkWithoutWritingIt() {
  const { stream, log } = await connectedSignalling();
  sessionReady({ sendsHeartbeatAcks: true });
  await sendChunk(stream, 'a');
  mock.timers.tick(HEARTBEAT_SUSPECT_MS);
  // The socket has not answered for 1.5s: the next chunk fails instead of going out.
  await stream.streamMessageChunk('b', false);
  assert.deepEqual(log, [['failed', 'corr-1']]);
  assert.deepEqual(
    talkSent(currentSocket()).map((p) => p.content),
    ['a'],
  );
}

async function testThrowingSendFailsChunk() {
  const { stream, log } = await connectedSignalling();
  currentSocket().throwOnSend = true;
  await stream.streamMessageChunk('a', false);
  assert.deepEqual(log, [['failed', 'corr-1']]);
  assert.equal(stream.getState(), TalkMessageStreamState.DELIVERY_FAILED);
}

async function testThrowingHeartbeatFailsWaitingChunks() {
  const { stream, log } = await connectedSignalling();
  await stream.streamMessageChunk('a', false);
  // The chunk is written, but the heartbeat that would confirm it is not.
  currentSocket().throwOnSend = true;
  mock.timers.tick(0);
  assert.deepEqual(log, [['failed', 'corr-1']]);
}

async function testRefusedChunkThenTimeoutFailsStreamOnce() {
  const { stream, log } = await connectedSignalling();
  sessionReady({ sendsHeartbeatAcks: true });
  await sendChunk(stream, 'a');
  mock.timers.tick(HEARTBEAT_SUSPECT_MS);
  // Refused: fails the stream.
  await stream.streamMessageChunk('b', false);
  // The timeout must not fail it again for chunk a.
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(log, [['failed', 'corr-1']]);
}

async function testOverdueHeartbeatDoesNotGuardBeforeSessionReady() {
  const { signalling, stream, log, registry } = await connectedSignalling();
  await sendChunk(stream, 'a', true);
  mock.timers.tick(HEARTBEAT_SUSPECT_MS);
  // An older engine may not answer at all, so without sessionready the chunk still goes out.
  const next = new TalkMessageStream('corr-2', signalling);
  registry.register(next);
  await next.streamMessageChunk('b', true);
  assert.deepEqual(
    talkSent(currentSocket()).map((p) => p.content),
    ['a', 'b'],
  );
  assert.deepEqual(log, []);
}

async function testIdleUnansweredHeartbeatReplacesSocket() {
  const { log } = await connectedSignalling({ heartbeatIntervalSeconds: 1 });
  sessionReady({ sendsHeartbeatAcks: true });
  currentSocket().swallow = true;
  mock.timers.tick(1000);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS - 1);
  assert.equal(FakeWebSocket.instances.length, 1);
  mock.timers.tick(1);
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.deepEqual(log, []);
}

// Lets a socket that swallows everything time out and opens its replacement.
async function timeOutSocket() {
  currentSocket().swallow = true;
  mock.timers.tick(1000);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  await reopen();
}

async function testUnansweredReplacementsAreCapped() {
  const { signalling, log } = await connectedSignalling({
    heartbeatIntervalSeconds: 1,
  });
  sessionReady({ sendsHeartbeatAcks: true });
  for (let replacement = 0; replacement < 24; replacement += 1) {
    await timeOutSocket();
  }
  assert.equal(FakeWebSocket.instances.length, 25);
  assert.equal(signalling.isPermanentlyClosed(), false);
  // The 25th socket opens but never answers either: the session ends.
  currentSocket().swallow = true;
  mock.timers.tick(1000);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.equal(signalling.isPermanentlyClosed(), true);
  assert.equal(FakeWebSocket.instances.length, 25);
  assert.equal(currentSocket().readyState, FakeWebSocket.CLOSED);
  assert.deepEqual(log, [
    ['closed', ConnectionClosedCode.SIGNALLING_CLIENT_CONNECTION_FAILURE],
  ]);
  mock.timers.tick(60_000);
  assert.equal(FakeWebSocket.instances.length, 25);
}

async function testAnswerResetsReplacementCount() {
  const { signalling } = await connectedSignalling({
    heartbeatIntervalSeconds: 1,
  });
  sessionReady({ sendsHeartbeatAcks: true });
  for (let replacement = 0; replacement < 24; replacement += 1) {
    await timeOutSocket();
  }
  mock.timers.tick(1000);
  answer();
  await timeOutSocket();
  assert.equal(signalling.isPermanentlyClosed(), false);
  assert.equal(FakeWebSocket.instances.length, 26);
}

async function testIdleAnsweredHeartbeatsKeepSocket() {
  await connectedSignalling({ heartbeatIntervalSeconds: 1 });
  sessionReady({ sendsHeartbeatAcks: true });
  for (let beat = 0; beat < 5; beat += 1) {
    mock.timers.tick(1000);
    answer();
  }
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS - 1);
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.deepEqual(heartbeatSeqs(), [0, 1, 2, 3, 4, 5, 6]);
}

async function testIdleUnansweredHeartbeatBeforeSessionReadyIsIgnored() {
  await connectedSignalling({ heartbeatIntervalSeconds: 1 });
  mock.timers.tick(1000 + HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.equal(FakeWebSocket.instances.length, 1);
}

async function testNewStreamWorksAfterFailure() {
  const { signalling, stream, log, registry } = await connectedSignalling();
  currentSocket().swallow = true;
  await stream.streamMessageChunk('lost', false);
  mock.timers.tick(0);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  await reopen();
  const next = new TalkMessageStream('corr-2', signalling);
  registry.register(next);
  await sendChunk(next, 'fresh', true);
  answer();
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.deepEqual(
    talkSent(currentSocket()).map((p) => [p.correlationId, p.content]),
    [['corr-2', 'fresh']],
  );
  assert.deepEqual(log, [['failed', 'corr-1']]);
  assert.equal(next.getState(), TalkMessageStreamState.ENDED);
}

async function testInterruptionDropsTrackedChunksSilently() {
  const { stream, log } = await connectedSignalling();
  await stream.streamMessageChunk('a', true);
  currentSocket().receive({
    actionType: 'talkinputstreaminterrupted',
    sessionId: 'session-1',
    payload: { correlationId: 'corr-1' },
  });
  await flushPromises();
  assert.equal(stream.getState(), TalkMessageStreamState.INTERRUPTED);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.deepEqual(log, []);
}

async function testEngineWithoutHeartbeatAcksStopsTracking() {
  const { stream, log, signalled } = await connectedSignalling({
    heartbeatIntervalSeconds: 1,
  });
  currentSocket().swallow = true;
  await stream.streamMessageChunk('before', false);
  // An older engine's sessionready has no flag.
  sessionReady({});
  assert.deepEqual(signalled, ['sessionready']);
  await stream.streamMessageChunk('after', true);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 4);
  assert.deepEqual(log, []);
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(stream.getState(), TalkMessageStreamState.ENDED);
}

async function testEngineWithHeartbeatAcksKeepsTracking() {
  const { stream, log } = await connectedSignalling();
  sessionReady({ sendsHeartbeatAcks: true });
  currentSocket().swallow = true;
  await stream.streamMessageChunk('tracked', false);
  mock.timers.tick(0);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(log, [['failed', 'corr-1']]);
  assert.equal(FakeWebSocket.instances.length, 2);
}

async function testOldEngineHeartbeatIsStillEmitted() {
  const { signalled } = await connectedSignalling();
  // Engine-initiated heartbeats carry no seq and are passed on as before.
  currentSocket().receive({
    actionType: 'heartbeat',
    sessionId: 'session-1',
    payload: {},
  });
  assert.deepEqual(signalled, ['heartbeat']);
}

async function testStopIsSilent() {
  const { signalling, stream, log } = await connectedSignalling();
  currentSocket().swallow = true;
  await stream.streamMessageChunk('pending', false);
  signalling.stop();
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.deepEqual(log, []);
  assert.equal(FakeWebSocket.instances.length, 1);
}

async function testTerminalCloseFailsPendingBeforeConnectionClosed() {
  const { stream, log } = await connectedSignalling({
    maxWsReconnectionAttempts: 1,
  });
  await stream.streamMessageChunk('pending', false);
  currentSocket().drop();
  await flushPromises();
  mock.timers.tick(100);
  currentSocket().drop();
  await flushPromises();
  assert.deepEqual(
    log.map(([kind]) => kind),
    ['failed', 'closed'],
  );
}

async function testIceRestartReconnectFailsUnconfirmedChunks() {
  const { signalling, stream, log } = await connectedSignalling();
  currentSocket().swallow = true;
  await stream.streamMessageChunk('hello', false);
  mock.timers.tick(0);
  signalling.reconnectForIceRestart();
  assert.deepEqual(log, [['failed', 'corr-1']]);
  assert.equal(FakeWebSocket.instances.length, 2);
  await reopen();
  assert.deepEqual(talkSent(currentSocket()), []);
}

async function testStopFromFailureListenerPreventsReconnect() {
  // On close.
  const closed = await connectedSignalling();
  closed.publicEmitter.addListener(AnamEvent.MESSAGE_DELIVERY_FAILED, () =>
    closed.signalling.stop(),
  );
  await closed.stream.streamMessageChunk('pending', false);
  currentSocket().drop();
  await flushPromises();
  mock.timers.tick(1000);
  assert.equal(FakeWebSocket.instances.length, 1);

  // On replacing a socket.
  const replaced = await connectedSignalling();
  replaced.publicEmitter.addListener(AnamEvent.MESSAGE_DELIVERY_FAILED, () =>
    replaced.signalling.stop(),
  );
  await replaced.stream.streamMessageChunk('pending', false);
  replaced.signalling.reconnectForIceRestart();
  assert.deepEqual(replaced.log, [['failed', 'corr-1']]);
  assert.equal(FakeWebSocket.instances.length, 1);
}

async function testChunkAfterStopIsSilent() {
  const { signalling, stream, log } = await connectedSignalling();
  signalling.stop();
  await stream.streamMessageChunk('late', false);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.deepEqual(log, []);
  assert.equal(stream.getState(), TalkMessageStreamState.STREAMING);
  assert.deepEqual(signalling.sendingBuffer, []);
}

async function testChunkAfterTerminalCloseFails() {
  const { signalling, stream, log } = await connectedSignalling({
    maxWsReconnectionAttempts: 1,
  });
  currentSocket().drop();
  await flushPromises();
  mock.timers.tick(100);
  currentSocket().drop();
  await flushPromises();
  await stream.streamMessageChunk('late', false);
  assert.deepEqual(
    log.map(([kind]) => kind),
    ['closed', 'failed'],
  );
  assert.equal(stream.getState(), TalkMessageStreamState.DELIVERY_FAILED);
  assert.deepEqual(signalling.sendingBuffer, []);
}

async function testChunkAfterTerminalCloseFailsOnOlderEngine() {
  const { signalling, stream, log } = await connectedSignalling({
    maxWsReconnectionAttempts: 1,
  });
  sessionReady({});
  currentSocket().drop();
  await flushPromises();
  mock.timers.tick(100);
  currentSocket().drop();
  await flushPromises();
  await stream.streamMessageChunk('late', false);
  assert.deepEqual(
    log.map(([kind]) => kind),
    ['closed', 'failed'],
  );
  assert.equal(stream.getState(), TalkMessageStreamState.DELIVERY_FAILED);
  assert.deepEqual(signalling.sendingBuffer, []);
}

async function testThrowingFailureListenerDoesNotBlockConnectionClosed() {
  const { signalling, stream, log, publicEmitter } = await connectedSignalling({
    maxWsReconnectionAttempts: 1,
  });
  publicEmitter.addListener(AnamEvent.MESSAGE_DELIVERY_FAILED, () => {
    throw new Error('listener bug');
  });
  await stream.streamMessageChunk('pending', false);
  currentSocket().drop();
  await flushPromises();
  mock.timers.tick(100);
  currentSocket().drop();
  await flushPromises();
  assert.deepEqual(
    log.map(([kind]) => kind),
    ['failed', 'closed'],
  );
  assert.equal(signalling.isPermanentlyClosed(), true);
}

// Drops the current socket and lets the backoff open the next one, closeCount times.
async function dropRepeatedly(closeCount) {
  for (let attempt = 1; attempt <= closeCount; attempt += 1) {
    currentSocket().drop();
    await flushPromises();
    mock.timers.tick(100 * attempt);
  }
}

async function testHeartbeatReplaceGetsExtendedRetryBudgetUntilStable() {
  const { signalling, stream, log } = await connectedSignalling();
  currentSocket().swallow = true;
  await stream.streamMessageChunk('hello', false);
  mock.timers.tick(0);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  // The default budget (5) would give up on the 6th close; a network switch needs
  // the same headroom an ICE-restart reconnect gets.
  await dropRepeatedly(6);
  assert.equal(signalling.isPermanentlyClosed(), false);
  await reopen();
  // Once the replacement has been stable, the default budget applies again.
  mock.timers.tick(5000);
  await dropRepeatedly(6);
  assert.equal(signalling.isPermanentlyClosed(), true);
  assert.deepEqual(
    log.map(([kind]) => kind),
    ['failed', 'closed'],
  );
}

async function testStopReportsHeartbeatStats() {
  const requests = [];
  const previousFetch = global.fetch;
  const previousRandom = Math.random;
  global.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body));
  };
  // Put this session in the sample, so a healthy window is reported.
  Math.random = () => 0;
  try {
    const { signalling, stream } = await connectedSignalling();
    await stream.streamMessageChunk('a', true);
    mock.timers.tick(0);
    mock.timers.tick(25);
    answer();
    signalling.stop();
    await flushPromises();
    const heartbeat = requests.filter((m) => m.name === 'client_heartbeat');
    assert.equal(heartbeat.length, 1);
    assert.equal(heartbeat[0].fields.answers, 1);
    assert.equal(heartbeat[0].fields.p50Ms, 25);
  } finally {
    global.fetch = previousFetch;
    Math.random = previousRandom;
  }
}

async function testFailedOpenClosesBeforeReporting() {
  FakeWebSocket.instances = [];
  const publicEmitter = new PublicEventEmitter();
  const internalEmitter = new InternalEventEmitter();
  internalEmitter.addListener(InternalEvent.WEB_SOCKET_OPEN, () => {
    throw new Error('listener bug');
  });
  const signalling = new SignallingClient(
    'session-1',
    { url: { baseUrl: 'engine.test' }, heartbeatIntervalSeconds: 600 },
    publicEmitter,
    internalEmitter,
  );
  const registry = new TalkMessageStreamRegistry(internalEmitter);
  const stream = new TalkMessageStream('corr-1', signalling);
  const retry = new TalkMessageStream('corr-2', signalling);
  registry.register(stream);
  registry.register(retry);
  const failed = [];
  publicEmitter.addListener(AnamEvent.MESSAGE_DELIVERY_FAILED, (failure) => {
    failed.push(failure.correlationId);
    // A fallback that streams again must not write to the failed socket.
    if (failure.correlationId === 'corr-1') {
      void retry.streamMessageChunk('retry', true);
    }
  });
  signalling.connect();
  await stream.streamMessageChunk('early', false);
  const socket = currentSocket();
  socket.open();
  await flushPromises();
  assert.equal(signalling.isPermanentlyClosed(), true);
  assert.deepEqual(failed, ['corr-1', 'corr-2']);
  assert.deepEqual(
    talkSent(socket).map((p) => p.content),
    ['early'],
  );
  assert.equal(socket.readyState, FakeWebSocket.CLOSED);
  assert.equal(signalling.heartbeatStats.timer, null);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.equal(FakeWebSocket.instances.length, 1);
}

async function testSlowSocketIsKeptAndAgentAudioFlows() {
  const { signalling, stream, log } = await connectedSignalling();
  sessionReady({ sendsHeartbeatAcks: true });
  const socket = currentSocket();
  await stream.streamMessageChunk('slow', true);
  mock.timers.tick(0);
  // The answer takes 4s, as on a congested path. The talk stream is reported, but
  // the socket and the agent audio being written to it are left alone.
  for (let second = 0; second < 4; second += 1) {
    signalling.sendAgentAudioInput({ sequenceNumber: second });
    mock.timers.tick(1000);
  }
  assert.deepEqual(log, [['failed', 'corr-1']]);
  // Every answer comes 4s late, the ones to the audio's own heartbeats included.
  for (const seq of heartbeatSeqs()) {
    answer(seq);
    mock.timers.tick(1000);
  }
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(socket.readyState, FakeWebSocket.OPEN);
  assert.deepEqual(
    socket.sent
      .filter((m) => m.actionType === 'agentaudioinput')
      .map((m) => m.payload.sequenceNumber),
    [0, 1, 2, 3],
  );
}

async function testLongAudioTurnDrainsOnOneSocket() {
  const { signalling } = await connectedSignalling();
  sessionReady({ sendsHeartbeatAcks: true });
  const socket = currentSocket();
  // A whole reply written at once, on a path that takes 40s to carry it.
  const audioData = 'A'.repeat(32 * 1024);
  for (let i = 0; i < 24; i += 1) {
    signalling.sendAgentAudioInput({ audioData, sequenceNumber: i });
  }
  signalling.sendAgentAudioInputEnd();
  mock.timers.tick(HEARTBEAT_AUDIO_PROBE_MS);
  const actions = socket.sent.map((m) => m.actionType);
  // The answer to the last heartbeat covers the end of the turn.
  assert.ok(
    actions.lastIndexOf('heartbeat') > actions.indexOf('agentaudioinputend'),
  );
  const seqs = heartbeatSeqs();
  assert.ok(seqs.length > 8, `${seqs.length} heartbeats`);
  for (const seq of seqs) {
    mock.timers.tick(40_000 / seqs.length);
    answer(seq);
  }
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(socket.readyState, FakeWebSocket.OPEN);
  signalling.stop();
}

async function testHeartbeatsQueuedBehindAudioDoNotReplaceTheSocket() {
  const { signalling } = await connectedSignalling({
    heartbeatIntervalSeconds: 5,
  });
  sessionReady({ sendsHeartbeatAcks: true });
  const socket = currentSocket();
  // A path that carries 30KB/s in order. A whole reply is written at once, so the
  // regular heartbeats wait behind it for many seconds.
  const inFlight = [];
  let budget = 0;
  const send = socket.send.bind(socket);
  socket.send = (data) => {
    send(data);
    inFlight.push({ message: JSON.parse(data), bytes: data.length });
  };
  for (let i = 0; i < 120; i += 1) {
    signalling.sendAgentAudioInput({
      audioData: 'A'.repeat(6400),
      sequenceNumber: i,
    });
  }
  signalling.sendAgentAudioInputEnd();
  for (let ms = 0; ms < 60_000; ms += 50) {
    mock.timers.tick(50);
    budget = inFlight.length > 0 ? budget + 1536 : 0;
    while (inFlight.length > 0 && inFlight[0].bytes <= budget) {
      const { message, bytes } = inFlight.shift();
      budget -= bytes;
      if (message.actionType === 'heartbeat') {
        answer(message.payload.seq);
        // Each answer is its own message, so timers can run before the next one.
        mock.timers.tick(1);
      }
    }
    assert.equal(FakeWebSocket.instances.length, 1, `replaced after ${ms}ms`);
  }
  signalling.stop();
}

async function testDeadSocketIsReplacedWhileAudioIsStreaming() {
  const { signalling } = await connectedSignalling();
  sessionReady({ sendsHeartbeatAcks: true });
  currentSocket().swallow = true;
  const audioData = 'A'.repeat(4096);
  let sequenceNumber = 0;
  const streamFor = (ms) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 100) {
      signalling.sendAgentAudioInput({
        audioData,
        sequenceNumber: sequenceNumber++,
      });
      mock.timers.tick(100);
    }
  };
  streamFor(HEARTBEAT_DEAD_SOCKET_MS - 200);
  assert.equal(FakeWebSocket.instances.length, 1);
  streamFor(400);
  assert.equal(FakeWebSocket.instances.length, 2);
  // Audio sent while the new socket connects goes out on it.
  const next = sequenceNumber;
  signalling.sendAgentAudioInput({ audioData, sequenceNumber: next });
  await reopen();
  assert.ok(
    currentSocket().sent.some((m) => m.payload?.sequenceNumber === next),
  );
  signalling.stop();
}

async function testDrainingBacklogKeepsTheSocket() {
  const { signalling } = await connectedSignalling();
  sessionReady({ sendsHeartbeatAcks: true });
  const socket = currentSocket();
  socket.bufferedAmount = 0;
  const send = socket.send.bind(socket);
  socket.send = (data) => {
    send(data);
    socket.bufferedAmount += data.length;
  };
  signalling.sendAgentAudioInput({
    audioData: 'A'.repeat(1_000_000),
    sequenceNumber: 0,
  });
  // Nothing is answered, but the browser's queue keeps shrinking.
  for (let ms = 0; ms < HEARTBEAT_DEAD_SOCKET_MS * 2; ms += 1000) {
    socket.bufferedAmount -= 50_000;
    mock.timers.tick(1000);
  }
  assert.equal(FakeWebSocket.instances.length, 1);
  // It stops shrinking.
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS);
  assert.equal(FakeWebSocket.instances.length, 2);
  signalling.stop();
}

async function testAudioSentOnReconnectIsProbed() {
  const { signalling } = await connectedSignalling();
  sessionReady({ sendsHeartbeatAcks: true });
  currentSocket().drop();
  await flushPromises();
  signalling.sendAgentAudioInput({ audioData: 'AAAA', sequenceNumber: 0 });
  mock.timers.tick(100);
  await reopen();
  mock.timers.tick(HEARTBEAT_AUDIO_PROBE_MS);
  assert.deepEqual(
    currentSocket().sent.map((m) => m.actionType),
    ['agentaudioinput', 'heartbeat'],
  );
  signalling.stop();
}

async function testFailedChunkKeepsSocketOnlyForAudio() {
  // A stream whose second chunk is refused: the first is still in flight, and must not
  // arrive after the app has fallen back.
  const talkOnly = await connectedSignalling();
  sessionReady({ sendsHeartbeatAcks: true });
  await sendChunk(talkOnly.stream, 'a');
  mock.timers.tick(HEARTBEAT_SUSPECT_MS);
  await talkOnly.stream.streamMessageChunk('b', false);
  assert.deepEqual(talkOnly.log, [['failed', 'corr-1']]);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS - HEARTBEAT_SUSPECT_MS);
  assert.equal(FakeWebSocket.instances.length, 2);
  talkOnly.signalling.stop();

  const withAudio = await connectedSignalling();
  sessionReady({ sendsHeartbeatAcks: true });
  withAudio.signalling.sendAgentAudioInput({
    audioData: 'AAAA',
    sequenceNumber: 0,
  });
  await sendChunk(withAudio.stream, 'a');
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(withAudio.log, [['failed', 'corr-1']]);
  assert.equal(FakeWebSocket.instances.length, 1);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS - HEARTBEAT_ACK_TIMEOUT_MS);
  assert.equal(FakeWebSocket.instances.length, 2);
  withAudio.signalling.stop();

  // Audio that a failure listener sends does not keep the socket, and goes out on the
  // next one instead of being lost with this one.
  const audioOnFailure = await connectedSignalling();
  sessionReady({ sendsHeartbeatAcks: true });
  audioOnFailure.publicEmitter.addListener(
    AnamEvent.MESSAGE_DELIVERY_FAILED,
    () =>
      audioOnFailure.signalling.sendAgentAudioInput({
        audioData: 'AAAA',
        sequenceNumber: 0,
      }),
  );
  await sendChunk(audioOnFailure.stream, 'a');
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(audioOnFailure.log, [['failed', 'corr-1']]);
  assert.equal(FakeWebSocket.instances.length, 2);
  await reopen();
  const audioSent = (socket) =>
    socket.sent.filter((m) => m.actionType === 'agentaudioinput').length;
  assert.deepEqual(FakeWebSocket.instances.map(audioSent), [0, 1]);
  audioOnFailure.signalling.stop();
}

async function testEarlierAudioDoesNotFailAChunkBeforeSessionReady() {
  const { signalling, stream, log } = await connectedSignalling();
  signalling.sendAgentAudioInput({ audioData: 'AAAA', sequenceNumber: 0 });
  mock.timers.tick(0);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS - 200);
  await stream.streamMessageChunk('a', true);
  mock.timers.tick(0);
  // The audio's heartbeat has now waited too long, but the chunk's has not.
  mock.timers.tick(700);
  assert.deepEqual(log, []);
  sessionReady({});
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
  assert.deepEqual(log, []);
  assert.equal(FakeWebSocket.instances.length, 1);
}

async function testAudioBeforeSessionReadyNeverReplacesTheSocket() {
  const { signalling } = await connectedSignalling();
  for (let ms = 0; ms < HEARTBEAT_DEAD_SOCKET_MS * 4; ms += 100) {
    signalling.sendAgentAudioInput({ audioData: 'AAAA', sequenceNumber: 0 });
    mock.timers.tick(100);
  }
  assert.equal(FakeWebSocket.instances.length, 1);
  signalling.stop();
}

async function testClosingForGoodLeavesNoTimerAndFailsChunks() {
  const { signalling, stream, log } = await connectedSignalling({
    heartbeatIntervalSeconds: 1,
  });
  sessionReady({ sendsHeartbeatAcks: true });
  for (let replacement = 0; replacement < 24; replacement += 1) {
    await timeOutSocket();
  }
  currentSocket().swallow = true;
  const sendAudio = () =>
    signalling.sendAgentAudioInput({ audioData: 'AAAA', sequenceNumber: 0 });
  sendAudio();
  mock.timers.tick(0);
  mock.timers.tick(1000);
  await stream.streamMessageChunk('a', true);
  mock.timers.tick(HEARTBEAT_PROBE_COALESCE_MS);
  for (let ms = 0; ms < HEARTBEAT_DEAD_SOCKET_MS; ms += 40) {
    sendAudio();
    mock.timers.tick(40);
  }
  assert.equal(signalling.isPermanentlyClosed(), true);
  assert.deepEqual(
    log.map(([kind]) => kind),
    ['failed', 'closed'],
  );
  assert.equal(signalling.heartbeat.probeTimer, null);
  assert.equal(signalling.heartbeat.timeoutTimer, null);
}

async function testStopFromFailureListenerSilencesConnectionClosed() {
  // On reaching the replacement limit.
  const capped = await connectedSignalling({ heartbeatIntervalSeconds: 1 });
  sessionReady({ sendsHeartbeatAcks: true });
  for (let replacement = 0; replacement < 24; replacement += 1) {
    await timeOutSocket();
  }
  capped.publicEmitter.addListener(AnamEvent.MESSAGE_DELIVERY_FAILED, () =>
    capped.signalling.stop(),
  );
  currentSocket().swallow = true;
  mock.timers.tick(1000);
  mock.timers.tick(1000);
  await capped.stream.streamMessageChunk('a', true);
  mock.timers.tick(HEARTBEAT_PROBE_COALESCE_MS);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(capped.log, [['failed', 'corr-1']]);

  // On failing chunks that were never sent.
  const unopened = unopenedSignalling({ maxWsReconnectionAttempts: 1 });
  unopened.signalling.publicEventEmitter.addListener(
    AnamEvent.MESSAGE_DELIVERY_FAILED,
    () => unopened.signalling.stop(),
  );
  await unopened.stream.streamMessageChunk('early', false);
  currentSocket().drop();
  await flushPromises();
  mock.timers.tick(100);
  currentSocket().drop();
  await flushPromises();
  assert.deepEqual(unopened.log, [['failed', 'corr-1']]);

  // On a socket that breaks as it opens.
  const broken = unopenedSignalling();
  broken.signalling.publicEventEmitter.addListener(
    AnamEvent.MESSAGE_DELIVERY_FAILED,
    () => broken.signalling.stop(),
  );
  await broken.stream.streamMessageChunk('early', false);
  currentSocket().throwOnSend = true;
  await reopen();
  assert.deepEqual(broken.log, [['failed', 'corr-1']]);
}

async function testStopFromFailureListenerSilencesOtherStreams() {
  const { signalling, stream, log, publicEmitter, registry } =
    await connectedSignalling();
  publicEmitter.addListener(AnamEvent.MESSAGE_DELIVERY_FAILED, () =>
    signalling.stop(),
  );
  const other = new TalkMessageStream('corr-2', signalling);
  registry.register(other);
  await stream.streamMessageChunk('a', true);
  await other.streamMessageChunk('b', true);
  mock.timers.tick(0);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(log, [['failed', 'corr-1']]);
  assert.equal(FakeWebSocket.instances.length, 1);
}

const signallingTests = [
  testSlowSocketIsKeptAndAgentAudioFlows,
  testLongAudioTurnDrainsOnOneSocket,
  testHeartbeatsQueuedBehindAudioDoNotReplaceTheSocket,
  testDeadSocketIsReplacedWhileAudioIsStreaming,
  testDrainingBacklogKeepsTheSocket,
  testAudioSentOnReconnectIsProbed,
  testFailedChunkKeepsSocketOnlyForAudio,
  testEarlierAudioDoesNotFailAChunkBeforeSessionReady,
  testAudioBeforeSessionReadyNeverReplacesTheSocket,
  testClosingForGoodLeavesNoTimerAndFailsChunks,
  testStopFromFailureListenerSilencesConnectionClosed,
  testStopFromFailureListenerSilencesOtherStreams,
  testFailedOpenClosesBeforeReporting,
  testStopReportsHeartbeatStats,
  testUnconfirmedChunkFailsStreamAndReplacesSocket,
  testAnsweredHeartbeatConfirmsChunks,
  testChunkNeedsAHeartbeatSentAfterIt,
  testOldAnswerOnNewSocketConfirmsNothing,
  testChunkWhileReconnectingFailsImmediately,
  testChunkBeforeFirstOpenIsSentOnOpen,
  testChunkBeforeFirstOpenStillNeedsConfirming,
  testTerminalCloseBeforeFirstOpenFailsBufferedChunks,
  testStopClearsBufferedChunks,
  testEndMessageKeepsImmediateFailure,
  testSocketCloseFailsUnconfirmedChunksAtOnce,
  testOverdueHeartbeatFailsChunkWithoutWritingIt,
  testRefusedChunkThenTimeoutFailsStreamOnce,
  testThrowingSendFailsChunk,
  testThrowingHeartbeatFailsWaitingChunks,
  testOverdueHeartbeatDoesNotGuardBeforeSessionReady,
  testIdleUnansweredHeartbeatReplacesSocket,
  testIdleAnsweredHeartbeatsKeepSocket,
  testUnansweredReplacementsAreCapped,
  testAnswerResetsReplacementCount,
  testIdleUnansweredHeartbeatBeforeSessionReadyIsIgnored,
  testNewStreamWorksAfterFailure,
  testInterruptionDropsTrackedChunksSilently,
  testEngineWithoutHeartbeatAcksStopsTracking,
  testEngineWithHeartbeatAcksKeepsTracking,
  testOldEngineHeartbeatIsStillEmitted,
  testStopIsSilent,
  testTerminalCloseFailsPendingBeforeConnectionClosed,
  testIceRestartReconnectFailsUnconfirmedChunks,
  testStopFromFailureListenerPreventsReconnect,
  testChunkAfterStopIsSilent,
  testChunkAfterTerminalCloseFails,
  testChunkAfterTerminalCloseFailsOnOlderEngine,
  testThrowingFailureListenerDoesNotBlockConnectionClosed,
  testHeartbeatReplaceGetsExtendedRetryBudgetUntilStable,
];

async function runSignallingTests() {
  // The heartbeat monitor uses a monotonic clock, which mock timers do not cover.
  const realPerformanceNow = performance.now;
  for (const test of signallingTests) {
    mock.timers.enable({
      apis: ['setTimeout', 'setInterval', 'Date'],
      now: 1_000_000,
    });
    performance.now = () => Date.now();
    try {
      await test();
    } finally {
      mock.timers.reset();
      performance.now = realPerformanceNow;
    }
  }
}

async function main() {
  await testDeliveryFailedMakesActiveStreamTerminal();
  await testEndedStreamStillReportsFailureAndInterruption();
  await testStreamsShareOneListenerPerEvent();
  await testTerminalStreamsLeaveRegistry();
  await testDisposeUnsubscribesRegistry();
  await testReusedCorrelationIdReachesEveryStream();
  await testDroppedStreamIsPruned();
  await runSignallingTests();
  console.log('talkStreamDeliveryHarness: all tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

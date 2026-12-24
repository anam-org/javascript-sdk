const assert = require('node:assert/strict');
const AnamClient = require('../dist/main/AnamClient').default;
const { StreamingClient } = require('../dist/main/modules/StreamingClient');
const {
  HeldDataChannelMessages,
} = require('../dist/main/lib/HeldDataChannelMessages');
const { AnamEvent } = require('../dist/main/types');

globalThis.WebSocket ??= { OPEN: 1 };

const cue = (tag, timing = {}) =>
  JSON.stringify({
    message_type: 'director_note_cue',
    cue: { tag },
    ...timing,
  });
const interrupt = JSON.stringify({ message_type: 'interrupt' });
const context = JSON.stringify({ message_type: 'context', content: 'c' });

// ---- HeldDataChannelMessages ----

function createQueue() {
  const clock = { ms: 1000 };
  return { clock, queue: new HeldDataChannelMessages(() => clock.ms) };
}

function testKeepsOrderAndBodies() {
  const { queue } = createQueue();
  const bodies = [context, 'not json', 'null', cue('warm', { at_seconds: 1 })];
  for (const body of bodies) assert.equal(queue.hold(body), true);
  assert.deepEqual(queue.drain(), bodies);
  assert.deepEqual(queue.drain(), []);
}

function testInterruptDropsEarlierCuesOnly() {
  const { queue } = createQueue();
  queue.hold(cue('warm', { at_seconds: 0 }));
  queue.hold(context);
  queue.hold(interrupt);
  queue.hold(cue('sad', { at_seconds: 0 }));
  assert.deepEqual(queue.drain(), [
    context,
    interrupt,
    cue('sad', { at_seconds: 0 }),
  ]);
}

const talkReply = { interruptsEarlierReply: true };
const agentAudioReply = { interruptsEarlierReply: false };

function testNewReplyDropsInterruptButKeepsItsCues() {
  // Agent audio here is the first reply, so there is no earlier one to style.
  for (const reply of [talkReply, agentAudioReply]) {
    const { queue } = createQueue();
    queue.hold(cue('warm', { at_seconds: 0 }));
    queue.hold(interrupt);
    // The next reply's cue is sent just before its audio.
    queue.hold(cue('sad', { at_seconds: 0 }));
    queue.onReplyStarted(reply);
    assert.deepEqual(queue.drain(), [cue('sad', { at_seconds: 0 })]);
  }
}

function testCuesDoNotLandOnAnEarlierReplyThatKeepsPlaying() {
  const { queue } = createQueue();
  queue.onReplyStarted(agentAudioReply);
  queue.hold(interrupt);
  queue.hold(cue('warm', { at_seconds: 0 }));
  queue.onReplyStarted(agentAudioReply);
  queue.hold(cue('sad', { at_seconds: 1 }));
  queue.hold(context);
  assert.deepEqual(queue.drain(), [context]);
}

function testCuesAreKeptAgainOnceTheEarlierReplyIsInterrupted() {
  const startAudioAfterInterrupt = () => {
    const { queue } = createQueue();
    queue.onReplyStarted(agentAudioReply);
    queue.hold(interrupt);
    queue.onReplyStarted(agentAudioReply);
    return queue;
  };
  const sad = cue('sad', { at_seconds: 0 });

  const talked = startAudioAfterInterrupt();
  talked.onReplyStarted(talkReply);
  talked.hold(sad);
  assert.deepEqual(talked.drain(), [sad]);

  const interrupted = startAudioAfterInterrupt();
  interrupted.hold(interrupt);
  interrupted.hold(sad);
  assert.deepEqual(interrupted.drain(), [interrupt, sad]);
}

function testInterruptAfterNewReplyIsKept() {
  const { queue } = createQueue();
  queue.onReplyStarted(agentAudioReply);
  queue.hold(interrupt);
  assert.deepEqual(queue.drain(), [interrupt]);
}

function testOldCuesAndInterruptsExpire() {
  const { clock, queue } = createQueue();
  queue.hold(interrupt);
  queue.hold(cue('warm', { at_seconds: 0 }));
  queue.hold(context);
  clock.ms += 1;
  queue.hold(cue('sad', { at_seconds: 0 }));
  clock.ms += 5000;
  assert.deepEqual(queue.drain(), [context, cue('sad', { at_seconds: 0 })]);
}

function testRelativeCueDelayShrinksWhileHeld() {
  const { clock, queue } = createQueue();
  queue.hold(cue('warm', { in_seconds: 2 }));
  queue.hold(cue('sad', { in_seconds: 0.1 }));
  queue.hold(cue('happy', { at_seconds: 2 }));
  queue.hold(cue('angry'));
  clock.ms += 500;
  assert.deepEqual(queue.drain(), [
    cue('warm', { in_seconds: 1.5 }),
    cue('sad', { in_seconds: 0 }),
    cue('happy', { at_seconds: 2 }),
    cue('angry'),
  ]);
}

function testRefusesMessagesOverTheLimit() {
  const { queue } = createQueue();
  for (let i = 0; i < 100; i += 1) assert.equal(queue.hold(context), true);
  assert.equal(queue.hold(context), false);
  assert.equal(queue.size, 100);
}

// ---- Sessions ----

function createAnamClient() {
  const payload = Buffer.from(JSON.stringify({ type: 'ephemeral' })).toString(
    'base64url',
  );
  return new AnamClient(`header.${payload}.signature`, undefined, {
    metrics: { disableClientMetrics: true },
  });
}

// Starts a session the way AnamClient does: a new StreamingClient on the
// client's own (shared) emitters. The data channel stays closed until open().
function startSession(client, sessionId) {
  const streamingClient = new StreamingClient(
    sessionId,
    {
      inputAudio: { inputAudioState: { isMuted: false } },
      signalling: { url: { baseUrl: 'engine.test' } },
      engine: { baseUrl: 'https://engine.test' },
      iceServers: [],
    },
    client.publicEventEmitter,
    client.internalEventEmitter,
    client.toolCallManager,
  );
  const sent = [];
  const channel = {
    readyState: 'connecting',
    send: (body) => sent.push(JSON.parse(body)),
  };
  streamingClient.peerConnection = {
    connectionState: 'connected',
    close() {},
    getStats: async () => new Map(),
  };
  streamingClient.engineApiRestClient.sendTalkCommand = async () => {};
  streamingClient.attachSessionDataChannelHandlers(channel, true);
  client.streamingClient = streamingClient;
  client.sessionId = sessionId;
  client.toolCallManager.setActiveSession(sessionId);
  client._isStreaming = true;
  return {
    streamingClient,
    channel,
    sent,
    open() {
      channel.readyState = 'open';
      channel.onopen();
    },
    close() {
      channel.readyState = 'closed';
      channel.onclose();
    },
  };
}

const types = (sent) => sent.map((message) => message.message_type);
const audioConfig = { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 };

async function withWarnings(fn) {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.warn = original;
  }
  return warnings;
}

function testEveryMessageTypeIsDeliveredInOrderBeforeTheEvent() {
  const client = createAnamClient();
  const session = startSession(client, 'a');
  client.addListener(AnamEvent.DATA_CHANNEL_OPEN, () =>
    client.addContext('from listener'),
  );
  client.interruptPersona();
  client.sendUserMessage('hi');
  client.addContext('early');
  client.sendDirectorNoteCue('warm', { atSeconds: 0.4 });
  client.sendDataMessage(JSON.stringify({ message_type: 'persona_config' }));
  client.toolCallManager.sendToolResult({ sessionId: 'a', toolCallId: 't' });
  assert.deepEqual(session.sent, []);

  session.open();
  assert.deepEqual(types(session.sent), [
    'interrupt',
    'speech',
    'context',
    'director_note_cue',
    'persona_config',
    'tool_result',
    'context',
  ]);
  assert.equal(session.sent[3].at_seconds, 0.4);
  assert.equal(session.sent[6].content, 'from listener');
}

async function testEachKindOfNewReplyDropsHeldInterrupt() {
  const starts = {
    talk: (client) => client.talk('hello'),
    talkStream: (client) =>
      client.createTalkMessageStream().streamMessageChunk('hello', false),
    agentAudio: (client) =>
      client.createAgentAudioInputStream(audioConfig).sendAudioChunk('AAAA'),
  };
  for (const [name, start] of Object.entries(starts)) {
    for (const earlierReply of [false, true]) {
      const client = createAnamClient();
      const session = startSession(client, 'a');
      if (earlierReply) starts.agentAudio(client);
      client.sendDirectorNoteCue('warm', { atSeconds: 0 });
      client.interruptPersona();
      await start(client);
      client.sendDirectorNoteCue('sad', { atSeconds: 0 });
      session.open();
      // Agent audio leaves the earlier reply playing, which would get the cue.
      const dropsCue = earlierReply && name === 'agentAudio';
      assert.deepEqual(
        session.sent.map((message) => message.cue?.tag),
        dropsCue ? [] : ['sad'],
        `${name}, earlier reply: ${earlierReply}`,
      );
    }
  }
}

function testInterruptDuringAReplyIsStillSent() {
  const client = createAnamClient();
  const session = startSession(client, 'a');
  const audio = client.createAgentAudioInputStream(audioConfig);
  audio.sendAudioChunk('AAAA');
  client.interruptPersona();
  // More audio from the same reply is not a new reply.
  audio.sendAudioChunk('AAAA');
  session.open();
  assert.deepEqual(types(session.sent), ['interrupt']);
}

async function testNothingHeldReachesTheNextSession() {
  const client = createAnamClient();
  const first = startSession(client, 'a');
  client.sendUserMessage('for a');
  client.sendDirectorNoteCue('warm', { atSeconds: 0 });
  const warnings = await withWarnings(() => client.stopStreaming());
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /2 message\(s\) were not sent/);

  const second = startSession(client, 'b');
  client.addContext('for b');
  second.open();
  assert.deepEqual(first.sent, []);
  assert.deepEqual(
    second.sent.map((message) => message.content),
    ['for b'],
  );
}

async function testLateOpenOfAStoppedSessionDoesNothing() {
  const client = createAnamClient();
  let opened = 0;
  client.addListener(AnamEvent.DATA_CHANNEL_OPEN, () => {
    opened += 1;
  });
  const first = startSession(client, 'a');
  // Holds shutdown between stopping and closing the connection.
  let releaseStats;
  first.streamingClient.showPeerConnectionStatsReport = true;
  first.streamingClient.peerConnection.getStats = () =>
    new Promise((resolve) => {
      releaseStats = () => resolve(null);
    });
  client.sendUserMessage('for a');
  let stopping;
  await withWarnings(() => {
    stopping = client.stopStreaming();
  });

  startSession(client, 'b');
  first.open();
  assert.deepEqual(first.sent, []);
  assert.equal(opened, 0, 'the new session must not see the old channel open');
  releaseStats();
  await stopping;
}

function testLateToolResultStaysOutOfTheNextSession() {
  const client = createAnamClient();
  startSession(client, 'a');
  const second = startSession(client, 'b');
  client.toolCallManager.sendToolResult({ sessionId: 'a', toolCallId: 'old' });
  client.toolCallManager.sendToolResult({ sessionId: 'b', toolCallId: 'new' });
  second.open();
  client.toolCallManager.sendToolResult({ sessionId: 'a', toolCallId: 'old' });
  assert.deepEqual(
    second.sent.map((message) => message.tool_call_id),
    ['new'],
  );
}

function testCueStillThrowsOnceTheChannelHasClosed() {
  const client = createAnamClient();
  const session = startSession(client, 'a');
  session.open();
  session.close();
  assert.throws(
    () => client.sendDirectorNoteCue('warm'),
    /data channel is not open/,
  );
  assert.deepEqual(session.sent, []);
}

async function testChannelThatClosesWithoutOpeningWarns() {
  const client = createAnamClient();
  const session = startSession(client, 'a');
  client.addContext('early');
  const warnings = await withWarnings(() => session.close());
  assert.match(warnings[0], /1 message\(s\) were not sent/);
  assert.throws(
    () => client.sendDirectorNoteCue('warm'),
    /data channel is not open/,
  );
}

function testOneFailedSendDoesNotLoseTheRest() {
  const client = createAnamClient();
  const session = startSession(client, 'a');
  const send = session.channel.send;
  session.channel.send = (body) => {
    if (body.includes('too large')) throw new TypeError('too large');
    send(body);
  };
  let opened = 0;
  client.addListener(AnamEvent.DATA_CHANNEL_OPEN, () => {
    opened += 1;
  });
  client.addContext('too large');
  client.addContext('fine');
  const originalError = console.error;
  console.error = () => {};
  try {
    session.open();
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(
    session.sent.map((message) => message.content),
    ['fine'],
  );
  assert.equal(opened, 1);
}

async function runHarness() {
  testKeepsOrderAndBodies();
  testInterruptDropsEarlierCuesOnly();
  testNewReplyDropsInterruptButKeepsItsCues();
  testCuesDoNotLandOnAnEarlierReplyThatKeepsPlaying();
  testCuesAreKeptAgainOnceTheEarlierReplyIsInterrupted();
  testInterruptAfterNewReplyIsKept();
  testOldCuesAndInterruptsExpire();
  testRelativeCueDelayShrinksWhileHeld();
  testRefusesMessagesOverTheLimit();
  testEveryMessageTypeIsDeliveredInOrderBeforeTheEvent();
  await testEachKindOfNewReplyDropsHeldInterrupt();
  testInterruptDuringAReplyIsStillSent();
  await testNothingHeldReachesTheNextSession();
  await testLateOpenOfAStoppedSessionDoesNothing();
  testLateToolResultStaysOutOfTheNextSession();
  testCueStillThrowsOnceTheChannelHasClosed();
  await testChannelThatClosesWithoutOpeningWarns();
  testOneFailedSendDoesNotLoseTheRest();
  console.log('held messages harness passed');
}

runHarness().catch((error) => {
  console.error(error);
  process.exit(1);
});

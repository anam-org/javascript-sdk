const assert = require('node:assert/strict');
const { mock } = require('node:test');
const {
  HeartbeatMonitor,
  HEARTBEAT_ACK_TIMEOUT_MS,
  HEARTBEAT_AUDIO_PROBE_BYTES,
  HEARTBEAT_AUDIO_PROBE_MS,
  HEARTBEAT_DEAD_SOCKET_MS,
  HEARTBEAT_SUSPECT_MS,
  HEARTBEAT_PROBE_COALESCE_MS,
} = require('../dist/main/modules/HeartbeatMonitor');

function setup({ socketOpen = true } = {}) {
  const sent = [];
  const timeouts = [];
  const failed = [];
  const roundTrips = [];
  const monitor = new HeartbeatMonitor({
    sendHeartbeat: (seq) => {
      if (socketOpen) {
        sent.push(seq);
      }
      return socketOpen;
    },
    onAckTimeout: (failedChunks) => timeouts.push(failedChunks),
    onDeliveryFailed: (correlationId) => failed.push(correlationId),
    onRoundTrip: (ms) => roundTrips.push(ms),
  });
  return { monitor, sent, timeouts, failed, roundTrips };
}

// Writes audio and lets the heartbeat after it go out, so audio is on its way until
// that heartbeat is answered.
function sendAudio(monitor) {
  monitor.onAudioSent(1);
  mock.timers.tick(0);
}

function testBeatsCarryIncreasingSeqAndAnswersClearThem() {
  const { monitor, sent, timeouts } = setup();
  monitor.beat();
  monitor.beat();
  assert.deepEqual(sent, [0, 1]);
  // Cumulative: answering 1 also covers 0.
  monitor.onAck(1);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.deepEqual(timeouts, []);
}

function testChunksShareOneProbe() {
  const { monitor, sent } = setup();
  monitor.trackChunk('a');
  monitor.trackChunk('a');
  monitor.trackChunk('b');
  assert.deepEqual(sent, []);
  mock.timers.tick(0);
  assert.deepEqual(sent, [0]);
  monitor.clear();
}

function testProbeWaitsOutCoalescingWindow() {
  const { monitor, sent } = setup();
  monitor.beat();
  mock.timers.tick(40);
  monitor.trackChunk('a');
  mock.timers.tick(HEARTBEAT_PROBE_COALESCE_MS - 41);
  assert.deepEqual(sent, [0]);
  mock.timers.tick(1);
  assert.deepEqual(sent, [0, 1]);
  monitor.clear();
}

function testOnlyALaterHeartbeatConfirmsAChunk() {
  const { monitor, sent, timeouts, failed } = setup();
  monitor.beat();
  monitor.trackChunk('a');
  // Heartbeat 0 was written before the chunk, so its answer proves nothing about it.
  monitor.onAck(0);
  mock.timers.tick(HEARTBEAT_PROBE_COALESCE_MS);
  assert.deepEqual(sent, [0, 1]);
  monitor.onAck(1);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.deepEqual(failed, []);
  assert.deepEqual(timeouts, []);
}

function testUnknownAnswerConfirmsNothing() {
  const { monitor, sent, timeouts, failed, roundTrips } = setup();
  monitor.trackChunk('a');
  mock.timers.tick(0);
  assert.deepEqual(sent, [0]);
  // Seq 9 was never sent, so its answer must not confirm chunk a.
  monitor.onAck(9);
  monitor.onAck(Number.NaN);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(failed, ['a']);
  assert.deepEqual(timeouts, [true]);
  assert.deepEqual(roundTrips, []);
}

function testTimeoutFailsEveryUnconfirmedIdOnce() {
  const { monitor, timeouts, failed } = setup();
  monitor.trackChunk('a');
  monitor.trackChunk('b');
  monitor.trackChunk('a');
  mock.timers.tick(0);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS - 1);
  assert.deepEqual(failed, []);
  mock.timers.tick(1);
  assert.deepEqual(failed, ['a', 'b']);
  assert.deepEqual(timeouts, [true]);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.deepEqual(failed, ['a', 'b']);
  assert.deepEqual(timeouts, [true]);
}

function testIdleTimeoutReportsNoChunks() {
  const { monitor, timeouts, failed } = setup();
  monitor.beat();
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(timeouts, [false]);
  assert.deepEqual(failed, []);
}

function testDeadlineFollowsOldestUnansweredHeartbeat() {
  const { monitor, timeouts } = setup();
  monitor.beat();
  mock.timers.tick(2000);
  monitor.beat();
  monitor.onAck(0);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS - 1);
  assert.deepEqual(timeouts, []);
  mock.timers.tick(1);
  assert.deepEqual(timeouts, [false]);
}

function testAnAnswerDoesNotExtendALaterHeartbeatsDeadline() {
  const { monitor, timeouts } = setup();
  monitor.beat();
  mock.timers.tick(1000);
  monitor.beat();
  mock.timers.tick(1500);
  monitor.onAck(0);
  // Heartbeat 1 was sent 1500ms ago, and no audio is on its way.
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS - 1501);
  assert.deepEqual(timeouts, []);
  mock.timers.tick(1);
  assert.deepEqual(timeouts, [false]);
}

function testSuspectOnceAHeartbeatIsOverdue() {
  const { monitor } = setup();
  assert.equal(monitor.isSuspect(), false);
  monitor.beat();
  mock.timers.tick(HEARTBEAT_SUSPECT_MS - 1);
  assert.equal(monitor.isSuspect(), false);
  mock.timers.tick(1);
  assert.equal(monitor.isSuspect(), true);
  monitor.onAck(0);
  assert.equal(monitor.isSuspect(), false);
}

function testUnsentHeartbeatIsNotAwaited() {
  const { monitor, timeouts } = setup({ socketOpen: false });
  monitor.beat();
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.deepEqual(timeouts, []);
  assert.equal(monitor.isSuspect(), false);
}

function testUnsentProbeFailsWaitingChunks() {
  const { monitor, timeouts, failed } = setup({ socketOpen: false });
  monitor.trackChunk('a');
  mock.timers.tick(0);
  assert.deepEqual(failed, ['a']);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.deepEqual(failed, ['a']);
  assert.deepEqual(timeouts, []);
}

function testResetFailsChunksAndForgetsHeartbeats() {
  const { monitor, timeouts, failed } = setup();
  monitor.beat();
  monitor.trackChunk('a');
  monitor.reset();
  assert.deepEqual(failed, ['a']);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.deepEqual(failed, ['a']);
  assert.deepEqual(timeouts, []);
}

function testDropAndClearAreSilent() {
  const { monitor, timeouts, failed } = setup();
  monitor.trackChunk('a');
  monitor.trackChunk('b');
  monitor.drop('a');
  monitor.reset();
  assert.deepEqual(failed, ['b']);

  const second = setup();
  second.monitor.trackChunk('a');
  mock.timers.tick(0);
  second.monitor.clear();
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.deepEqual(second.failed, []);
  assert.deepEqual(second.timeouts, []);
  assert.deepEqual(timeouts, []);
}

function testDisabledMonitorStillBeatsButTracksNothing() {
  const { monitor, sent, timeouts, failed } = setup();
  monitor.trackChunk('a');
  monitor.disable();
  monitor.trackChunk('b');
  monitor.beat();
  assert.deepEqual(sent, [0]);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS * 2);
  assert.deepEqual(failed, []);
  assert.deepEqual(timeouts, []);
  assert.equal(monitor.isSuspect(), false);
}

function testRoundTripIsMeasuredPerAnsweredHeartbeat() {
  const { monitor, roundTrips } = setup();
  monitor.beat();
  mock.timers.tick(30);
  monitor.beat();
  mock.timers.tick(50);
  monitor.onAck(0);
  monitor.onAck(1);
  // A repeated or unknown answer has nothing left to measure.
  monitor.onAck(1);
  monitor.onAck(9);
  assert.deepEqual(roundTrips, [80, 50]);
}

function testLateAnswerKeepsTheSocket() {
  const { monitor, timeouts, failed, roundTrips } = setup();
  monitor.trackChunk('a');
  sendAudio(monitor);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS - 1);
  assert.deepEqual(failed, ['a']);
  monitor.onAck(0);
  assert.equal(monitor.isSuspect(), false);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
  assert.deepEqual(timeouts, []);
  // Late answers are measured, so the timeouts can be tuned from real delays.
  assert.deepEqual(roundTrips, [HEARTBEAT_DEAD_SOCKET_MS - 1]);

  // The late answer also clears the earlier failure from the next report.
  monitor.beat();
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(timeouts, [false]);
}

function testChunksExpireWithTheirOwnHeartbeat() {
  const { monitor, sent, failed } = setup();
  monitor.trackChunk('a');
  sendAudio(monitor);
  mock.timers.tick(1000);
  monitor.trackChunk('b');
  mock.timers.tick(0);
  assert.deepEqual(sent, [0, 1]);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS - 1000);
  assert.deepEqual(failed, ['a']);
  // Chunk b still has a second left, and an answer in that time confirms it.
  monitor.onAck(1);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
  assert.deepEqual(failed, ['a']);
}

function testClearFromFailureListenerLeavesNoTimer() {
  const timeouts = [];
  const monitor = new HeartbeatMonitor({
    sendHeartbeat: () => true,
    onAckTimeout: (failedChunks) => timeouts.push(failedChunks),
    onDeliveryFailed: () => monitor.clear(),
  });
  // Audio keeps the socket, so the listener runs while heartbeats are still awaited.
  monitor.trackChunk('a');
  sendAudio(monitor);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
  assert.deepEqual(timeouts, []);
}

function testAudioBurstIsProbedThroughoutAndAtTheEnd() {
  const { monitor, sent } = setup();
  const half = HEARTBEAT_AUDIO_PROBE_BYTES / 2;
  for (let i = 0; i < 5; i += 1) {
    monitor.onAudioSent(half);
  }
  // Written among the audio, with no timer needed.
  assert.deepEqual(sent, [0, 1]);
  mock.timers.tick(HEARTBEAT_AUDIO_PROBE_MS);
  assert.deepEqual(sent, [0, 1, 2]);
  mock.timers.tick(HEARTBEAT_AUDIO_PROBE_MS * 5);
  assert.deepEqual(sent, [0, 1, 2]);
  monitor.clear();
}

function testAnswersDuringABurstKeepTheSocket() {
  const { monitor, sent, timeouts } = setup();
  for (let i = 0; i < 6; i += 1) {
    monitor.onAudioSent(HEARTBEAT_AUDIO_PROBE_BYTES);
  }
  assert.equal(sent.length, 6);
  // All written at once, but the last answer takes 24s to come back.
  for (const seq of sent) {
    mock.timers.tick(4000);
    monitor.onAck(seq);
  }
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
  assert.deepEqual(timeouts, []);
}

function testBurstThatStopsBeingAnsweredTimesOut() {
  const { monitor, timeouts } = setup();
  monitor.onAudioSent(HEARTBEAT_AUDIO_PROBE_BYTES);
  monitor.onAudioSent(HEARTBEAT_AUDIO_PROBE_BYTES);
  mock.timers.tick(4000);
  monitor.onAck(0);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS - 1);
  assert.deepEqual(timeouts, []);
  mock.timers.tick(1);
  assert.deepEqual(timeouts, [false]);
}

function testDeadSocketTimesOutInABackgroundTab() {
  // Some browsers delay every timer in a background tab by at least 1s.
  const setTimer = globalThis.setTimeout;
  globalThis.setTimeout = (callback, ms) =>
    setTimer(callback, Math.max(1000, ms));
  try {
    const { monitor, timeouts } = setup();
    for (let ms = 0; ms < HEARTBEAT_DEAD_SOCKET_MS + 1000; ms += 500) {
      monitor.onAudioSent(HEARTBEAT_AUDIO_PROBE_BYTES);
      mock.timers.tick(500);
    }
    assert.deepEqual(timeouts, [false]);
    monitor.clear();
  } finally {
    globalThis.setTimeout = setTimer;
  }
}

function testAudioIsNotProbedOnceDisabled() {
  const { monitor, sent } = setup();
  monitor.disable();
  monitor.onAudioSent(HEARTBEAT_AUDIO_PROBE_BYTES * 2);
  mock.timers.tick(HEARTBEAT_AUDIO_PROBE_MS);
  assert.deepEqual(sent, []);
}

function testAudioGivesAFailedChunksSocketLonger() {
  const { monitor, timeouts, failed } = setup();
  sendAudio(monitor);
  monitor.trackChunk('a');
  mock.timers.tick(HEARTBEAT_PROBE_COALESCE_MS);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  // Replacing the socket now would lose the audio.
  assert.deepEqual(failed, ['a']);
  assert.deepEqual(timeouts, []);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS - HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(timeouts, [true]);
}

function testDeliveredAudioNoLongerProtectsTheSocket() {
  const { monitor, sent, timeouts } = setup();
  sendAudio(monitor);
  monitor.trackChunk('a');
  mock.timers.tick(HEARTBEAT_PROBE_COALESCE_MS);
  assert.deepEqual(sent, [0, 1]);
  // Covers the audio but not the chunk.
  monitor.onAck(0);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS - 1);
  assert.deepEqual(timeouts, []);
  mock.timers.tick(1);
  assert.deepEqual(timeouts, [true]);
}

function testAKeptSocketGivesNewerChunksTheirFullTime() {
  const { monitor, timeouts, failed } = setup();
  sendAudio(monitor);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS - 200);
  monitor.trackChunk('a');
  mock.timers.tick(0);
  mock.timers.tick(200);
  // The listener here never resets the monitor, like a client that keeps the socket
  // because no chunk has failed.
  assert.deepEqual(timeouts, [false]);
  assert.deepEqual(failed, []);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS - 201);
  assert.deepEqual(failed, []);
  mock.timers.tick(1);
  assert.deepEqual(failed, ['a']);
  monitor.clear();
}

function testLateAnswerOnAKeptSocketStillConfirmsAudio() {
  const { monitor, timeouts, roundTrips } = setup();
  sendAudio(monitor);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS);
  assert.deepEqual(timeouts, [false]);
  // The socket is kept: the timeout no longer counts, but the answer does.
  assert.equal(monitor.isSuspect(), false);
  mock.timers.tick(1000);
  monitor.onAck(0);
  // A repeated answer counts for nothing.
  monitor.onAck(0);
  assert.deepEqual(roundTrips, [HEARTBEAT_DEAD_SOCKET_MS + 1000]);
  // The audio has arrived, so it does not protect the socket any more.
  monitor.beat();
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(timeouts, [false, false]);

  // An answer on a new socket confirms nothing excused on the old one.
  const replaced = setup();
  sendAudio(replaced.monitor);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS);
  replaced.monitor.reset();
  replaced.monitor.onAck(0);
  assert.deepEqual(replaced.roundTrips, []);
}

function testLiveAudioIsProbedTwiceASecond() {
  // Base64 bytes in 20ms of 16kHz and 24kHz speech. The first reaches the time limit
  // first, the second the byte limit; neither may add to the other.
  for (const bytes of [854, 1480]) {
    const { monitor, sent } = setup();
    for (let ms = 0; ms < 10_000; ms += 20) {
      monitor.onAudioSent(bytes);
      mock.timers.tick(20);
      monitor.onAck(sent.at(-1));
    }
    assert.ok(sent.length >= 19 && sent.length <= 24, `${sent.length} beats`);
    monitor.clear();
  }
}

function testAChunkDoesNotWaitForTheAudioProbe() {
  const { monitor, sent } = setup();
  sendAudio(monitor);
  monitor.onAudioSent(1);
  monitor.trackChunk('a');
  mock.timers.tick(HEARTBEAT_PROBE_COALESCE_MS);
  assert.deepEqual(sent, [0, 1]);
  mock.timers.tick(HEARTBEAT_AUDIO_PROBE_MS);
  assert.deepEqual(sent, [0, 1]);
  monitor.clear();

  // Nor does audio written after the chunk push its heartbeat back.
  const chunkFirst = setup();
  chunkFirst.monitor.beat();
  chunkFirst.monitor.onAck(0);
  chunkFirst.monitor.trackChunk('a');
  chunkFirst.monitor.onAudioSent(1);
  mock.timers.tick(HEARTBEAT_PROBE_COALESCE_MS);
  assert.deepEqual(chunkFirst.sent, [0, 1]);
  chunkFirst.monitor.clear();
}

function testClockCorrectionDoesNotHideADeadSocket() {
  const { monitor, timeouts } = setup();
  sendAudio(monitor);
  monitor.onAck(0);
  const mockedNow = Date.now;
  Date.now = () => mockedNow() - 60_000;
  try {
    sendAudio(monitor);
    mock.timers.tick(HEARTBEAT_AUDIO_PROBE_MS);
    mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS);
    assert.deepEqual(timeouts, [false]);
  } finally {
    Date.now = mockedNow;
  }
}

function testANewSocketStartsClean() {
  // The old socket's audio bytes are not counted.
  const bytes = setup();
  bytes.monitor.onAudioSent(HEARTBEAT_AUDIO_PROBE_BYTES - 1);
  bytes.monitor.reset();
  bytes.monitor.onAudioSent(1);
  assert.deepEqual(bytes.sent, []);
  bytes.monitor.clear();

  // Audio lost with the old socket does not protect the new one.
  const audio = setup();
  sendAudio(audio.monitor);
  audio.monitor.reset();
  audio.monitor.beat();
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(audio.timeouts, [false]);

  // A chunk that failed on the old socket is not held against the new one.
  const chunk = setup();
  sendAudio(chunk.monitor);
  chunk.monitor.trackChunk('a');
  mock.timers.tick(HEARTBEAT_PROBE_COALESCE_MS);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(chunk.failed, ['a']);
  chunk.monitor.reset();
  chunk.monitor.beat();
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  assert.deepEqual(chunk.timeouts, [false]);
}

const tests = [
  testLateAnswerKeepsTheSocket,
  testChunksExpireWithTheirOwnHeartbeat,
  testClearFromFailureListenerLeavesNoTimer,
  testAudioBurstIsProbedThroughoutAndAtTheEnd,
  testAnswersDuringABurstKeepTheSocket,
  testBurstThatStopsBeingAnsweredTimesOut,
  testDeadSocketTimesOutInABackgroundTab,
  testAudioIsNotProbedOnceDisabled,
  testAudioGivesAFailedChunksSocketLonger,
  testDeliveredAudioNoLongerProtectsTheSocket,
  testAKeptSocketGivesNewerChunksTheirFullTime,
  testLateAnswerOnAKeptSocketStillConfirmsAudio,
  testLiveAudioIsProbedTwiceASecond,
  testAChunkDoesNotWaitForTheAudioProbe,
  testClockCorrectionDoesNotHideADeadSocket,
  testANewSocketStartsClean,
  testRoundTripIsMeasuredPerAnsweredHeartbeat,
  testBeatsCarryIncreasingSeqAndAnswersClearThem,
  testChunksShareOneProbe,
  testProbeWaitsOutCoalescingWindow,
  testOnlyALaterHeartbeatConfirmsAChunk,
  testUnknownAnswerConfirmsNothing,
  testTimeoutFailsEveryUnconfirmedIdOnce,
  testIdleTimeoutReportsNoChunks,
  testDeadlineFollowsOldestUnansweredHeartbeat,
  testAnAnswerDoesNotExtendALaterHeartbeatsDeadline,
  testSuspectOnceAHeartbeatIsOverdue,
  testUnsentHeartbeatIsNotAwaited,
  testUnsentProbeFailsWaitingChunks,
  testResetFailsChunksAndForgetsHeartbeats,
  testDropAndClearAreSilent,
  testDisabledMonitorStillBeatsButTracksNothing,
];

// The monitor uses a monotonic clock, which mock timers do not cover. Bound to the
// mocked Date.now, so a test can move the wall clock on its own.
const realPerformanceNow = performance.now;
for (const test of tests) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const mockedNow = Date.now;
  performance.now = () => mockedNow();
  try {
    test();
  } finally {
    mock.timers.reset();
    performance.now = realPerformanceNow;
  }
}
console.log('heartbeatMonitorHarness: all tests passed');

const assert = require('node:assert/strict');
const { mock } = require('node:test');
const {
  HeartbeatMonitor,
  HEARTBEAT_ACK_TIMEOUT_MS,
  HEARTBEAT_AUDIO_PROBE_BYTES,
  HEARTBEAT_DEAD_SOCKET_MS,
  HEARTBEAT_MAX_SILENCE_MS,
  HEARTBEAT_QUEUE_POLL_MS,
  HEARTBEAT_SUSPECT_MS,
  HEARTBEAT_PROBE_COALESCE_MS,
} = require('../dist/main/modules/HeartbeatMonitor');

function setup({ socketOpen = true } = {}) {
  const sent = [];
  const timeouts = [];
  const failed = [];
  const roundTrips = [];
  // What the browser would report as the socket's bufferedAmount.
  const queue = { bytes: 0 };
  const monitor = new HeartbeatMonitor({
    queuedBytes: () => queue.bytes,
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
  return { monitor, sent, timeouts, failed, roundTrips, queue };
}

function testBeatsCarryIncreasingSeqAndAnswersClearThem() {
  const { monitor, sent, timeouts } = setup();
  monitor.beat();
  monitor.beat();
  assert.deepEqual(sent, [0, 1]);
  // Cumulative: answering 1 also covers 0.
  monitor.onAck(1);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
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
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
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
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS - HEARTBEAT_ACK_TIMEOUT_MS);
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
  // The socket gets longer to answer than the chunks do.
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS - HEARTBEAT_ACK_TIMEOUT_MS - 1);
  assert.deepEqual(timeouts, []);
  mock.timers.tick(1);
  assert.deepEqual(timeouts, [true]);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
  assert.deepEqual(failed, ['a', 'b']);
  assert.deepEqual(timeouts, [true]);
}

function testLateAnswerKeepsTheSocket() {
  const { monitor, timeouts, failed, roundTrips } = setup();
  monitor.trackChunk('a');
  mock.timers.tick(0);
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
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS);
  assert.deepEqual(timeouts, [false]);
}

function testSteadySlowAnswersNeverTimeOut() {
  const { monitor, sent, timeouts } = setup();
  // Each answer takes 5s, longer than the chunk timeout, with one always in flight.
  for (let second = 0; second < 60; second += 1) {
    monitor.beat();
    mock.timers.tick(1000);
    if (second >= 4) {
      monitor.onAck(sent[second - 4]);
    }
  }
  assert.deepEqual(timeouts, []);
  monitor.clear();
}

function testChunksExpireWithTheirOwnHeartbeat() {
  const { monitor, sent, failed } = setup();
  monitor.trackChunk('a');
  mock.timers.tick(0);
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
    queuedBytes: () => 0,
    sendHeartbeat: () => true,
    onAckTimeout: (failedChunks) => timeouts.push(failedChunks),
    onDeliveryFailed: () => monitor.clear(),
  });
  monitor.trackChunk('a');
  mock.timers.tick(0);
  mock.timers.tick(HEARTBEAT_ACK_TIMEOUT_MS);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
  assert.deepEqual(timeouts, []);
}

function testIdleTimeoutReportsNoChunks() {
  const { monitor, timeouts, failed } = setup();
  monitor.beat();
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS);
  assert.deepEqual(timeouts, [false]);
  assert.deepEqual(failed, []);
}

function testDeadlineFollowsOldestUnansweredHeartbeat() {
  const { monitor, timeouts } = setup();
  monitor.beat();
  mock.timers.tick(2000);
  monitor.beat();
  monitor.onAck(0);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS - 1);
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
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
  assert.deepEqual(timeouts, []);
  assert.equal(monitor.isSuspect(), false);
}

function testUnsentProbeFailsWaitingChunks() {
  const { monitor, timeouts, failed } = setup({ socketOpen: false });
  monitor.trackChunk('a');
  mock.timers.tick(0);
  assert.deepEqual(failed, ['a']);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
  assert.deepEqual(failed, ['a']);
  assert.deepEqual(timeouts, []);
}

function testResetFailsChunksAndForgetsHeartbeats() {
  const { monitor, timeouts, failed } = setup();
  monitor.beat();
  monitor.trackChunk('a');
  monitor.reset();
  assert.deepEqual(failed, ['a']);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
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
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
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
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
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

function testAudioBurstIsProbedThroughoutAndAtTheEnd() {
  const { monitor, sent } = setup();
  const half = HEARTBEAT_AUDIO_PROBE_BYTES / 2;
  for (let i = 0; i < 5; i += 1) {
    monitor.onAudioSent(half);
  }
  // Written among the audio, with no timer needed.
  assert.deepEqual(sent, [0, 1]);
  mock.timers.tick(HEARTBEAT_PROBE_COALESCE_MS);
  assert.deepEqual(sent, [0, 1, 2]);
  mock.timers.tick(HEARTBEAT_PROBE_COALESCE_MS * 5);
  assert.deepEqual(sent, [0, 1, 2]);
  monitor.clear();
}

function testAnswersDuringABurstKeepTheSocket() {
  const { monitor, sent, timeouts } = setup();
  for (let i = 0; i < 6; i += 1) {
    monitor.onAudioSent(HEARTBEAT_AUDIO_PROBE_BYTES);
  }
  assert.equal(sent.length, 6);
  // All written at once, but the last answer takes 30s to come back.
  for (const seq of sent) {
    mock.timers.tick(5000);
    monitor.onAck(seq);
  }
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS * 2);
  assert.deepEqual(timeouts, []);
}

function testBurstThatStopsBeingAnsweredTimesOut() {
  const { monitor, timeouts } = setup();
  monitor.onAudioSent(HEARTBEAT_AUDIO_PROBE_BYTES);
  monitor.onAudioSent(HEARTBEAT_AUDIO_PROBE_BYTES);
  mock.timers.tick(5000);
  monitor.onAck(0);
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS - 1);
  assert.deepEqual(timeouts, []);
  mock.timers.tick(1);
  assert.deepEqual(timeouts, [false]);
}

function testDrainingQueueKeepsTheSocketForALimitedTime() {
  const { monitor, timeouts, queue } = setup();
  monitor.aroundWrite(() => {
    queue.bytes = 1_000_000;
  });
  monitor.beat();
  let elapsed = 0;
  while (elapsed < HEARTBEAT_MAX_SILENCE_MS - HEARTBEAT_QUEUE_POLL_MS) {
    queue.bytes -= 1000;
    mock.timers.tick(HEARTBEAT_QUEUE_POLL_MS);
    elapsed += HEARTBEAT_QUEUE_POLL_MS;
  }
  assert.deepEqual(timeouts, []);
  // Bytes can leave the browser for a dead connection too, so this has a limit.
  queue.bytes -= 1000;
  mock.timers.tick(HEARTBEAT_QUEUE_POLL_MS);
  assert.deepEqual(timeouts, [false]);
}

function testStuckQueueTimesOut() {
  const { monitor, timeouts, queue } = setup();
  monitor.aroundWrite(() => {
    queue.bytes = 1_000_000;
  });
  monitor.beat();
  for (let ms = 0; ms < HEARTBEAT_DEAD_SOCKET_MS - 1000; ms += 1000) {
    mock.timers.tick(1000);
    // Writing more is not progress.
    monitor.aroundWrite(() => {
      queue.bytes += 1000;
    });
  }
  assert.deepEqual(timeouts, []);
  mock.timers.tick(1000);
  assert.deepEqual(timeouts, [false]);
}

function testDrainIsSeenBehindANewWrite() {
  const { monitor, timeouts, queue } = setup();
  monitor.aroundWrite(() => {
    queue.bytes = 5000;
  });
  monitor.beat();
  mock.timers.tick(900);
  // Drains and refills between two checks, ending higher than it started.
  queue.bytes = 1000;
  monitor.aroundWrite(() => {
    queue.bytes = 9000;
  });
  for (let ms = 0; ms < HEARTBEAT_DEAD_SOCKET_MS - 1000; ms += 1000) {
    mock.timers.tick(1000);
  }
  mock.timers.tick(100);
  assert.deepEqual(timeouts, []);
  mock.timers.tick(900);
  assert.deepEqual(timeouts, [false]);
}

function testEmptyingQueueDoesNotHideADeadSocket() {
  const { monitor, timeouts, queue } = setup();
  // Each small write leaves the browser at once, but nothing is ever answered.
  for (let ms = 0; ms < HEARTBEAT_DEAD_SOCKET_MS; ms += 100) {
    monitor.aroundWrite(() => {
      queue.bytes = 5000;
    });
    monitor.onAudioSent(5000);
    mock.timers.tick(50);
    queue.bytes = 0;
    mock.timers.tick(50);
  }
  mock.timers.tick(100);
  assert.deepEqual(timeouts, [false]);
}

function testANewSocketStartsWithoutTheOldOnesProgress() {
  const { monitor, timeouts, queue } = setup();
  monitor.aroundWrite(() => {
    queue.bytes = 5000;
  });
  monitor.onAudioSent(1);
  monitor.reset();
  // The new socket's queue is empty, which must not look like the old one draining.
  queue.bytes = 0;
  monitor.beat();
  mock.timers.tick(HEARTBEAT_DEAD_SOCKET_MS);
  assert.deepEqual(timeouts, [false]);
}

function testAudioIsNotProbedOnceDisabled() {
  const { monitor, sent } = setup();
  monitor.disable();
  monitor.onAudioSent(HEARTBEAT_AUDIO_PROBE_BYTES * 2);
  mock.timers.tick(HEARTBEAT_PROBE_COALESCE_MS);
  assert.deepEqual(sent, []);
}

const tests = [
  testAudioBurstIsProbedThroughoutAndAtTheEnd,
  testAnswersDuringABurstKeepTheSocket,
  testBurstThatStopsBeingAnsweredTimesOut,
  testDrainingQueueKeepsTheSocketForALimitedTime,
  testStuckQueueTimesOut,
  testDrainIsSeenBehindANewWrite,
  testEmptyingQueueDoesNotHideADeadSocket,
  testANewSocketStartsWithoutTheOldOnesProgress,
  testAudioIsNotProbedOnceDisabled,
  testRoundTripIsMeasuredPerAnsweredHeartbeat,
  testBeatsCarryIncreasingSeqAndAnswersClearThem,
  testChunksShareOneProbe,
  testProbeWaitsOutCoalescingWindow,
  testOnlyALaterHeartbeatConfirmsAChunk,
  testUnknownAnswerConfirmsNothing,
  testTimeoutFailsEveryUnconfirmedIdOnce,
  testLateAnswerKeepsTheSocket,
  testSteadySlowAnswersNeverTimeOut,
  testChunksExpireWithTheirOwnHeartbeat,
  testClearFromFailureListenerLeavesNoTimer,
  testIdleTimeoutReportsNoChunks,
  testDeadlineFollowsOldestUnansweredHeartbeat,
  testSuspectOnceAHeartbeatIsOverdue,
  testUnsentHeartbeatIsNotAwaited,
  testUnsentProbeFailsWaitingChunks,
  testResetFailsChunksAndForgetsHeartbeats,
  testDropAndClearAreSilent,
  testDisabledMonitorStillBeatsButTracksNothing,
];

for (const test of tests) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  try {
    test();
  } finally {
    mock.timers.reset();
  }
}
console.log('heartbeatMonitorHarness: all tests passed');

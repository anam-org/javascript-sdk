const assert = require('node:assert/strict');
const {
  createClient,
  unsafe_createClientWithApiKey,
  ClientError,
  ErrorCode,
} = require('../dist/main');

function makeToken() {
  const header = Buffer.from(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' }),
  ).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ accountId: 'org-1', sessionStoreId: 'store-1' }),
  ).toString('base64url');
  return `${header}.${payload}.sig`;
}

function makeStartSessionResponse() {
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
}

function assertConfigError(error, messagePattern) {
  assert.ok(error instanceof ClientError, `expected ClientError, got ${error}`);
  assert.equal(error.code, ErrorCode.CLIENT_ERROR_CODE_CONFIGURATION_ERROR);
  assert.equal(error.statusCode, 400);
  assert.match(error.message, messagePattern);
  return true;
}

async function withMockFetch(handler, fn) {
  const originalFetch = global.fetch;
  global.fetch = handler;
  try {
    return await fn();
  } finally {
    global.fetch = originalFetch;
  }
}

function isMetricsUrl(url) {
  return /\/v1\/metrics\/client$/.test(String(url));
}

function makeMetricsResponse() {
  return {
    ok: true,
    status: 200,
    json: async () => ({}),
  };
}

async function captureSessionOptions(options) {
  const calls = [];
  let sessionId;
  await withMockFetch(
    async (url, init) => {
      if (isMetricsUrl(url)) {
        return makeMetricsResponse();
      }
      const parsed = init && init.body ? JSON.parse(init.body) : {};
      calls.push({
        url: String(url),
        hasSessionOptions: Object.prototype.hasOwnProperty.call(
          parsed,
          'sessionOptions',
        ),
        parsed,
      });
      return makeStartSessionResponse();
    },
    async () => {
      const client = createClient(makeToken(), options);
      try {
        sessionId = await client.startSession();
      } finally {
        await client.stopStreaming();
      }
    },
  );
  assert.equal(sessionId, 'session-1');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v1\/engine\/session$/);
  return {
    hasSessionOptions: calls[0].hasSessionOptions,
    capturedBody: calls[0].parsed.sessionOptions,
  };
}

async function assertRejectedBeforeFetch(fn, messagePattern) {
  let fetchCalls = 0;
  await withMockFetch(
    async (url) => {
      if (isMetricsUrl(url)) {
        return makeMetricsResponse();
      }
      fetchCalls += 1;
      return makeStartSessionResponse();
    },
    async () => {
      await assert.rejects(fn, (error) =>
        assertConfigError(error, messagePattern),
      );
    },
  );
  assert.equal(fetchCalls, 0);
}

function assertSyncRejectedBeforeFetch(fn, messagePattern) {
  const originalFetch = global.fetch;
  let fetchCalls = 0;
  global.fetch = async (url) => {
    if (isMetricsUrl(url)) {
      return makeMetricsResponse();
    }
    fetchCalls += 1;
    return makeStartSessionResponse();
  };
  try {
    assert.throws(fn, (error) => assertConfigError(error, messagePattern));
  } finally {
    global.fetch = originalFetch;
  }
  assert.equal(fetchCalls, 0);
}

async function runHarness() {
  // 1. Omitted: sessionOptions absent when nothing else is set.
  let res = await captureSessionOptions(undefined);
  assert.equal(res.hasSessionOptions, false);
  assert.equal(res.capturedBody, undefined);

  // 2. Explicit undefined: sessionOptions absent when nothing else is set.
  res = await captureSessionOptions({ serverEchoCancellation: undefined });
  assert.equal(res.hasSessionOptions, false);
  assert.equal(res.capturedBody, undefined);

  // 3. Explicit true is forwarded.
  res = await captureSessionOptions({ serverEchoCancellation: true });
  assert.deepEqual(res.capturedBody, { serverEchoCancellation: true });

  // 4. Explicit false is forwarded (must not be dropped as falsy).
  res = await captureSessionOptions({ serverEchoCancellation: false });
  assert.deepEqual(res.capturedBody, { serverEchoCancellation: false });

  // 5. Coexists with voiceDetection for both true and false.
  res = await captureSessionOptions({
    serverEchoCancellation: true,
    voiceDetection: { endOfSpeechSensitivity: 0.7 },
  });
  assert.deepEqual(res.capturedBody, {
    voiceDetection: { endOfSpeechSensitivity: 0.7 },
    serverEchoCancellation: true,
  });
  res = await captureSessionOptions({
    serverEchoCancellation: false,
    voiceDetection: { endOfSpeechSensitivity: 0.7 },
  });
  assert.deepEqual(res.capturedBody, {
    voiceDetection: { endOfSpeechSensitivity: 0.7 },
    serverEchoCancellation: false,
  });

  // 5b. voiceDetection is sent as given, including keys the SDK does not know.
  res = await captureSessionOptions({
    voiceDetection: { endOfSpeechSensitivity: 0.5, unknownKey: 0.3 },
  });
  assert.deepEqual(res.capturedBody, {
    voiceDetection: { endOfSpeechSensitivity: 0.5, unknownKey: 0.3 },
  });

  // 6. Explicit false allowed with disableInputAudio: true.
  res = await captureSessionOptions({
    serverEchoCancellation: false,
    disableInputAudio: true,
  });
  assert.deepEqual(res.capturedBody, { serverEchoCancellation: false });

  // 7. Retry preserves serverEchoCancellation: false across attempts.
  const retryCalls = [];
  await withMockFetch(
    async (url, init) => {
      if (isMetricsUrl(url)) {
        return makeMetricsResponse();
      }
      const parsed = init && init.body ? JSON.parse(init.body) : {};
      retryCalls.push({ url: String(url), parsed });
      if (retryCalls.length === 1) {
        return {
          ok: false,
          status: 500,
          json: async () => ({ message: 'temporary' }),
        };
      }
      return makeStartSessionResponse();
    },
    async () => {
      const client = createClient(makeToken(), {
        serverEchoCancellation: false,
        api: {
          retry: { maxAttempts: 2, initialBackoffMs: 1, maxBackoffMs: 1 },
        },
      });
      try {
        const sessionId = await client.startSession();
        assert.equal(sessionId, 'session-1');
      } finally {
        await client.stopStreaming();
      }
    },
  );
  assert.equal(retryCalls.length, 2);
  for (const call of retryCalls) {
    assert.match(call.url, /\/v1\/engine\/session$/);
    assert.deepEqual(call.parsed.sessionOptions, {
      serverEchoCancellation: false,
    });
  }

  // 8. unsafe_createClientWithApiKey keeps serverEchoCancellation off /v1/auth/session-token.
  const apiKeyCalls = [];
  await withMockFetch(
    async (url, init) => {
      if (isMetricsUrl(url)) {
        return makeMetricsResponse();
      }
      const parsed = init && init.body ? JSON.parse(init.body) : {};
      apiKeyCalls.push({ url: String(url), parsed });
      if (apiKeyCalls.length === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ sessionToken: makeToken() }),
        };
      }
      return makeStartSessionResponse();
    },
    async () => {
      const client = unsafe_createClientWithApiKey(
        'api-key',
        { name: 'Test', avatarId: 'avatar-1', voiceId: 'voice-1' },
        { serverEchoCancellation: true },
      );
      try {
        const sessionId = await client.startSession();
        assert.equal(sessionId, 'session-1');
      } finally {
        await client.stopStreaming();
      }
    },
  );
  assert.equal(apiKeyCalls.length, 2);
  assert.match(apiKeyCalls[0].url, /\/v1\/auth\/session-token$/);
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      apiKeyCalls[0].parsed,
      'serverEchoCancellation',
    ),
    false,
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      apiKeyCalls[0].parsed,
      'sessionOptions',
    ),
    false,
  );
  assert.match(apiKeyCalls[1].url, /\/v1\/engine\/session$/);
  assert.deepEqual(apiKeyCalls[1].parsed.sessionOptions, {
    serverEchoCancellation: true,
  });

  // 9. Constructor rejections (0 fetch calls).
  assertSyncRejectedBeforeFetch(
    () =>
      createClient(makeToken(), {
        serverEchoCancellation: true,
        disableInputAudio: true,
      }),
    /Server echo cancellation cannot be enabled when input audio is disabled/,
  );
  assertSyncRejectedBeforeFetch(
    () =>
      createClient(makeToken(), {
        voiceDetection: { endOfSpeechSensitivity: 0.5 },
        disableInputAudio: true,
      }),
    /Voice detection is disabled because input audio is disabled/,
  );
  for (const bad of ['true', 1, null, {}]) {
    assertSyncRejectedBeforeFetch(
      () => createClient(makeToken(), { serverEchoCancellation: bad }),
      /serverEchoCancellation must be a boolean/,
    );
  }

  // 10a. Post-construction non-boolean mutation rejects before fetch.
  for (const bad of ['true', 1, null, {}]) {
    const opts = { serverEchoCancellation: false };
    const client = createClient(makeToken(), opts);
    opts.serverEchoCancellation = bad;
    await assertRejectedBeforeFetch(
      () => client.startSession(),
      /serverEchoCancellation must be a boolean/,
    );
  }

  // 10b. Post-construction mutation combining serverEchoCancellation: true and disableInputAudio: true.
  {
    const opts = { serverEchoCancellation: false, disableInputAudio: true };
    const client = createClient(makeToken(), opts);
    opts.serverEchoCancellation = true;
    await assertRejectedBeforeFetch(
      () => client.startSession(),
      /Server echo cancellation cannot be enabled when input audio is disabled/,
    );
  }
  {
    const opts = { serverEchoCancellation: true };
    const client = createClient(makeToken(), opts);
    opts.disableInputAudio = true;
    await assertRejectedBeforeFetch(
      () => client.startSession(),
      /Server echo cancellation cannot be enabled when input audio is disabled/,
    );
  }

  // 10c. Post-construction mutation combining voiceDetection and disableInputAudio: true.
  {
    const opts = { voiceDetection: { endOfSpeechSensitivity: 0.5 } };
    const client = createClient(makeToken(), opts);
    opts.disableInputAudio = true;
    await assertRejectedBeforeFetch(
      () => client.startSession(),
      /Voice detection is disabled because input audio is disabled/,
    );
  }

  // 10d. Dynamic getter changing between constructor and startSession rejects before fetch.
  {
    let reads = 0;
    const opts = {};
    Object.defineProperty(opts, 'serverEchoCancellation', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? false : 'INJECTED';
      },
    });
    const client = createClient(makeToken(), opts);
    await assertRejectedBeforeFetch(
      () => client.startSession(),
      /serverEchoCancellation must be a boolean/,
    );
    assert.equal(reads, 2);
  }

  // 10e. Dynamic getter changing only on read 3+ cannot inject after startSession snapshot.
  {
    let reads = 0;
    const opts = {};
    Object.defineProperty(opts, 'serverEchoCancellation', {
      enumerable: true,
      get() {
        reads += 1;
        return reads <= 2 ? false : 'INJECTED';
      },
    });
    const getterCalls = [];
    await withMockFetch(
      async (url, init) => {
        if (isMetricsUrl(url)) {
          return makeMetricsResponse();
        }
        getterCalls.push({
          url: String(url),
          parsed: init && init.body ? JSON.parse(init.body) : {},
        });
        return makeStartSessionResponse();
      },
      async () => {
        const client = createClient(makeToken(), opts);
        try {
          const sessionId = await client.startSession();
          assert.equal(sessionId, 'session-1');
        } finally {
          await client.stopStreaming();
        }
      },
    );
    assert.equal(reads, 2);
    assert.equal(getterCalls.length, 1);
    assert.deepEqual(getterCalls[0].parsed.sessionOptions, {
      serverEchoCancellation: false,
    });
  }

  // 10f. In-flight mutation of disableInputAudio does not affect snapshotted StreamingClient or audio controls.
  {
    const opts = { serverEchoCancellation: true, disableInputAudio: false };
    let streamingDisableInputAudio;
    let muteDelegated = false;
    let unmuteDelegated = false;
    let client;
    await withMockFetch(
      async (url) => {
        if (isMetricsUrl(url)) {
          return makeMetricsResponse();
        }
        opts.disableInputAudio = true;
        return makeStartSessionResponse();
      },
      async () => {
        client = createClient(makeToken(), opts);
        try {
          const sessionId = await client.startSession();
          assert.equal(sessionId, 'session-1');
          streamingDisableInputAudio = client.streamingClient.disableInputAudio;

          const origMute = client.streamingClient.muteInputAudio.bind(
            client.streamingClient,
          );
          client.streamingClient.muteInputAudio = () => {
            muteDelegated = true;
            return origMute();
          };
          const origUnmute = client.streamingClient.unmuteInputAudio.bind(
            client.streamingClient,
          );
          client.streamingClient.unmuteInputAudio = () => {
            unmuteDelegated = true;
            return origUnmute();
          };

          const warnings = [];
          const origWarn = console.warn;
          console.warn = (...args) => {
            warnings.push(args);
          };
          try {
            const muted = client.muteInputAudio();
            assert.equal(muteDelegated, true);
            assert.equal(muted.isMuted, true);
            assert.equal(client.getInputAudioState().isMuted, true);

            const unmuted = client.unmuteInputAudio();
            assert.equal(unmuteDelegated, true);
            assert.equal(unmuted.isMuted, false);
            assert.equal(client.getInputAudioState().isMuted, false);
            assert.equal(warnings.length, 0);

            await assert.rejects(
              () => client.changeAudioInputDevice('dev-1'),
              /while not streaming/,
            );
          } finally {
            console.warn = origWarn;
          }
        } finally {
          await client.stopStreaming();
        }
      },
    );
    assert.equal(streamingDisableInputAudio, false);
    await assert.rejects(
      () => client.changeAudioInputDevice('dev-1'),
      /Cannot change audio input device because input audio is disabled/,
    );
  }

  // 10g. Dynamic getter on voiceDetection.endOfSpeechSensitivity cannot change value after snapshot.
  {
    let reads = 0;
    const voiceDetection = {};
    Object.defineProperty(voiceDetection, 'endOfSpeechSensitivity', {
      enumerable: true,
      get() {
        reads += 1;
        return reads <= 2 ? 0.5 : 99;
      },
    });
    const vdCalls = [];
    await withMockFetch(
      async (url, init) => {
        if (isMetricsUrl(url)) {
          return makeMetricsResponse();
        }
        vdCalls.push({
          url: String(url),
          parsed: init && init.body ? JSON.parse(init.body) : {},
        });
        return makeStartSessionResponse();
      },
      async () => {
        const client = createClient(makeToken(), {
          voiceDetection,
          serverEchoCancellation: false,
        });
        try {
          const sessionId = await client.startSession();
          assert.equal(sessionId, 'session-1');
        } finally {
          await client.stopStreaming();
        }
      },
    );
    assert.equal(reads, 2);
    assert.equal(vdCalls.length, 1);
    assert.deepEqual(vdCalls[0].parsed.sessionOptions, {
      voiceDetection: { endOfSpeechSensitivity: 0.5 },
      serverEchoCancellation: false,
    });
  }

  // 10h. Mid-retry mutation of voiceDetection.endOfSpeechSensitivity does not change retried payload.
  {
    const opts = {
      voiceDetection: { endOfSpeechSensitivity: 0.5 },
      serverEchoCancellation: false,
      api: {
        retry: { maxAttempts: 2, initialBackoffMs: 1, maxBackoffMs: 1 },
      },
    };
    const vdRetryCalls = [];
    await withMockFetch(
      async (url, init) => {
        if (isMetricsUrl(url)) {
          return makeMetricsResponse();
        }
        vdRetryCalls.push({
          url: String(url),
          parsed: init && init.body ? JSON.parse(init.body) : {},
        });
        if (vdRetryCalls.length === 1) {
          opts.voiceDetection.endOfSpeechSensitivity = 99;
          return {
            ok: false,
            status: 500,
            json: async () => ({ message: 'temporary' }),
          };
        }
        return makeStartSessionResponse();
      },
      async () => {
        const client = createClient(makeToken(), opts);
        try {
          const sessionId = await client.startSession();
          assert.equal(sessionId, 'session-1');
        } finally {
          await client.stopStreaming();
        }
      },
    );
    assert.equal(vdRetryCalls.length, 2);
    for (const call of vdRetryCalls) {
      assert.deepEqual(call.parsed.sessionOptions, {
        voiceDetection: { endOfSpeechSensitivity: 0.5 },
        serverEchoCancellation: false,
      });
    }
  }

  console.log('serverEchoCancellationHarness: ok');
}

runHarness().catch((err) => {
  console.error(err);
  process.exit(1);
});

const assert = require('node:assert/strict');
const AnamClient = require('../dist/main/AnamClient').default;
const { AnamEvent, ConnectionClosedCode } = require('../dist/main');
const { PersonaSwitcher } = require('../dist/main/modules/PersonaSwitcher');
const {
  PublicEventEmitter,
} = require('../dist/main/modules/PublicEventEmitter');

global.fetch = async () => ({ ok: true, status: 204, json: async () => ({}) });

function setUp({ isOpen = true } = {}) {
  const events = new PublicEventEmitter();
  const sent = [];
  const switcher = new PersonaSwitcher(events, (message) => {
    if (isOpen) sent.push(JSON.parse(message));
    return isOpen;
  });
  const apply = (changes) =>
    events.emit(AnamEvent.PERSONA_CONFIG_UPDATE_APPLIED, {
      changedFields: Object.fromEntries(
        Object.entries(changes).map(([field, after]) => [
          field,
          { before: 'old', after },
        ]),
      ),
    });
  const warn = (message) => events.emit(AnamEvent.SERVER_WARNING, message);
  return { switcher, events, sent, apply, warn };
}

const state = async (promise) => {
  const waiting = Symbol('waiting');
  return (await Promise.race([
    promise.then(
      () => 'resolved',
      () => 'rejected',
    ),
    Promise.resolve().then(() => new Promise((r) => setImmediate(r, waiting))),
  ])) === waiting
    ? 'waiting'
    : promise.then(
        () => 'resolved',
        () => 'rejected',
      );
};

const tests = {
  async 'sends one message and resolves when every field is confirmed'() {
    const { switcher, sent, apply } = setUp();
    const switched = switcher.switch({
      avatarId: 'patient',
      voiceId: 'low',
      transitionMs: 0,
    });
    assert.deepEqual(sent, [
      {
        message_type: 'persona_config',
        data: { avatarId: 'patient', voiceId: 'low', avatarTransitionMs: 0 },
      },
    ]);
    apply({ avatarId: 'patient' });
    assert.equal(await state(switched), 'waiting');
    apply({ voiceId: 'low' });
    assert.deepEqual(await switched, { avatarId: 'patient', voiceId: 'low' });
  },

  async 'resolves a role on its own confirmation'() {
    const { switcher, sent, apply } = setUp();
    const switched = switcher.switch({ role: 'patient' });
    assert.deepEqual(sent[0].data, { role: 'patient' });
    apply({ avatarId: 'patient-face' });
    assert.equal(await state(switched), 'waiting');
    apply({ role: 'patient' });
    assert.deepEqual(await switched, { role: 'patient' });
  },

  async 'rejects a switch that a later one overtook'() {
    const { switcher, apply } = setUp();
    const first = switcher.switch({ avatarId: 'a' });
    const second = switcher.switch({ avatarId: 'b' });
    const voice = switcher.switch({ voiceId: 'low' });
    apply({ avatarId: 'b' });
    await assert.rejects(first, /a later switch replaced it/);
    assert.deepEqual(await second, { avatarId: 'b' });
    assert.equal(await state(voice), 'waiting');
    apply({ voiceId: 'low' });
    await voice;
  },

  async 'keeps a later switch waiting for its own confirmation'() {
    const { switcher, apply } = setUp();
    const first = switcher.switch({ avatarId: 'a' });
    const second = switcher.switch({ avatarId: 'b' });
    apply({ avatarId: 'a' });
    await first;
    assert.equal(await state(second), 'waiting');
    apply({ avatarId: 'b' });
    await second;
  },

  async 'rejects the switch a warning names, and no other'() {
    const { switcher, apply, warn } = setUp();
    const face = switcher.switch({ avatarId: 'a' });
    const voice = switcher.switch({ voiceId: 'low' });
    warn('Something else went wrong');
    assert.equal(await state(face), 'waiting');
    warn(
      "Persona config update rejected: could not switch avatar to 'a': the avatar could not be loaded or shown",
    );
    await assert.rejects(face, /could not switch avatar to 'a'/);
    assert.equal(await state(voice), 'waiting');
    // A role's avatar failing after the role was confirmed belongs to nobody.
    warn("Persona config update rejected: could not switch avatar to 'x': no");
    assert.equal(await state(voice), 'waiting');
    apply({ voiceId: 'low' });
    await voice;
  },

  async 'settles every repeat of a switch that was merged into one'() {
    const { switcher, apply } = setUp();
    const [first, between, last] = ['a', 'b', 'a'].map((avatarId) =>
      switcher.switch({ avatarId }),
    );
    apply({ avatarId: 'a' });
    assert.deepEqual(await first, { avatarId: 'a' });
    await assert.rejects(between, /a later switch replaced it/);
    assert.deepEqual(await last, { avatarId: 'a' });
  },

  async 'gives a late refusal to the switch it names'() {
    const { switcher, apply, warn } = setUp();
    const unlisted = switcher.switch({ avatarId: 'unlisted' });
    const valid = switcher.switch({ avatarId: 'patient' });
    warn(
      'Persona config update rejected: avatarId "unlisted" is not in this session\'s liveSwitch.avatars',
    );
    await assert.rejects(unlisted, /"unlisted" is not in/);
    // An update the app sent by hand is nobody's switch.
    warn(
      'Persona config update rejected: avatarId "other" is not in this session\'s liveSwitch.avatars',
    );
    assert.equal(await state(valid), 'waiting');
    apply({ avatarId: 'patient' });
    await valid;
  },

  async 'forgets a switch whose channel throws'() {
    const { events, apply } = setUp();
    let broken = true;
    const switcher = new PersonaSwitcher(events, () => {
      if (broken) throw new Error('InvalidStateError');
      return true;
    });
    await assert.rejects(
      switcher.switch({ avatarId: 'a' }),
      /the data channel is not open/,
    );
    broken = false;
    const retry = switcher.switch({ avatarId: 'a' });
    apply({ avatarId: 'a' });
    assert.deepEqual(await retry, { avatarId: 'a' });
  },

  async 'rejects the latest switch when a refusal names none'() {
    const { switcher, warn } = setUp();
    const switched = switcher.switch({ avatarId: 'a' });
    warn(
      'Persona config update rejected: avatarId, avatarTransitionMs, voiceId and role need a liveSwitch set at session start',
    );
    await assert.rejects(switched, /need a liveSwitch set/);
  },

  async 'rejects when the session ends, the channel is shut or time runs out'() {
    const { switcher, events } = setUp();
    const switched = switcher.switch({ role: 'patient' });
    events.emit(AnamEvent.CONNECTION_CLOSED, ConnectionClosedCode.NORMAL);
    await assert.rejects(switched, /the session ended/);

    await assert.rejects(
      setUp({ isOpen: false }).switcher.switch({ avatarId: 'a' }),
      /the data channel is not open/,
    );
    await assert.rejects(
      setUp().switcher.switch({ avatarId: 'a', timeoutMs: 5 }),
      /no confirmation after 5 ms/,
    );
  },

  async 'refuses options that make no sense, without sending them'() {
    const { switcher, sent } = setUp();
    for (const [options, problem] of [
      [{}, /give a role, an avatarId or a voiceId/],
      [{ role: 'a', avatarId: 'b' }, /give it on its own/],
      [{ avatarId: '' }, /avatarId must be a non-empty string/],
      [{ avatarId: 'a', transitionMs: 2001 }, /from 0 to 2000/],
      [{ avatarId: 'a', transitionMs: 1.5 }, /whole number/],
      [{ voiceId: 'a', transitionMs: 10 }, /needs an avatarId or a role/],
      [{ avatarId: 'a', timeoutMs: 0 }, /timeoutMs must be positive/],
    ]) {
      await assert.rejects(switcher.switch(options), problem);
    }
    assert.deepEqual(sent, []);
  },

  async 'is wired into the client and needs a running session'() {
    const client = new AnamClient('header.e30.signature', undefined, {
      metrics: { disableClientMetrics: true },
    });
    await assert.rejects(
      client.switchPersona({ avatarId: 'a' }),
      /not currently streaming/,
    );
    const sent = [];
    client._isStreaming = true;
    client.streamingClient = {
      sendDataMessage: (message) => sent.push(JSON.parse(message)) > 0,
    };
    const switched = client.switchPersona({ avatarId: 'a' });
    client.publicEventEmitter.emit(AnamEvent.PERSONA_CONFIG_UPDATE_APPLIED, {
      changedFields: { avatarId: { before: 'a', after: 'a' } },
    });
    assert.deepEqual(await switched, { avatarId: 'a' });
    assert.equal(sent.length, 1);
  },
};

(async () => {
  for (const [name, test] of Object.entries(tests)) {
    await test();
    console.log(`ok - ${name}`);
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});

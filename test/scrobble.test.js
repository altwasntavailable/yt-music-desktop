'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ScrobbleManager,
  md5,
  normalizeText,
  buildTrackSignature,
  getScrobbleThreshold,
  isScrobbleEligible,
  shouldScrobble,
  lastfmSignature,
  lastfmMobileAuthToken,
  buildListenBrainzPayload,
  MIN_SCROBBLE_DURATION,
  MAX_SCROBBLE_SECONDS
} = require('../src/main/scrobble');

function makeState(overrides = {}) {
  return {
    title: 'Bohemian Rhapsody',
    artist: 'Queen',
    album: 'A Night at the Opera',
    duration: 354,
    currentTime: 0,
    paused: false,
    videoId: 'fJ9rUzIMcZQ',
    isAd: false,
    artwork: '',
    ...overrides
  };
}

// Stub transport that records requests and always succeeds.
function makeTransport() {
  const calls = [];
  const transport = {
    calls,
    async request(request) {
      calls.push(request);
      return { status: 200, ok: true, json: {} };
    }
  };
  return transport;
}

test('md5 produces lowercase hex digests', () => {
  assert.equal(md5(''), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(md5('abc'), '900150983cd24fb0d6963f7d28e17f72');
});

test('normalizeText collapses whitespace and truncates', () => {
  assert.equal(normalizeText('  a\n b\tc  '), 'a b c');
  assert.equal(normalizeText('x'.repeat(300), 10), 'x'.repeat(10));
  assert.equal(normalizeText(undefined), '');
});

test('buildTrackSignature is case-insensitive and ignores extra whitespace', () => {
  const a = makeState({ artist: 'QUEEN', title: '  Bohemian   Rhapsody ' });
  const b = makeState({ artist: 'queen', title: 'Bohemian Rhapsody' });
  assert.equal(buildTrackSignature(a), buildTrackSignature(b));
  const c = makeState({ album: 'News of the World' });
  assert.notEqual(buildTrackSignature(a), buildTrackSignature(c));
});

test('getScrobbleThreshold uses half the duration capped at 4 minutes', () => {
  assert.equal(getScrobbleThreshold(100), 50);
  assert.equal(getScrobbleThreshold(300), 150);
  assert.equal(getScrobbleThreshold(600), MAX_SCROBBLE_SECONDS);
  assert.equal(getScrobbleThreshold(10000), MAX_SCROBBLE_SECONDS);
  assert.equal(getScrobbleThreshold(0), MAX_SCROBBLE_SECONDS);
  assert.equal(getScrobbleThreshold(Number.NaN), MAX_SCROBBLE_SECONDS);
});

test('isScrobbleEligible rejects ads, short tracks, and missing metadata', () => {
  assert.equal(isScrobbleEligible(makeState()), true);
  assert.equal(isScrobbleEligible(makeState({ isAd: true })), false);
  assert.equal(isScrobbleEligible(makeState({ duration: MIN_SCROBBLE_DURATION - 1 })), false);
  assert.equal(isScrobbleEligible(makeState({ title: '' })), false);
  assert.equal(isScrobbleEligible(makeState({ artist: '   ' })), false);
  assert.equal(isScrobbleEligible(null), false);
});

test('shouldScrobble fires once the threshold is reached', () => {
  const state = makeState({ duration: 200 });
  state.currentTime = 99;
  assert.equal(shouldScrobble(state), false);
  state.currentTime = 100;
  assert.equal(shouldScrobble(state), true);
});

test('lastfmSignature sorts params and appends the secret', () => {
  const params = { b: '2', a: '1', format: 'json', api_sig: 'stale', callback: 'x' };
  const secret = 'sec';
  assert.equal(lastfmSignature(params, secret), md5('a1b2' + secret));
});

test('lastfmMobileAuthToken is md5(username + md5(password))', () => {
  assert.equal(lastfmMobileAuthToken('u', 'p'), md5('u' + md5('p')));
});

test('buildListenBrainzPayload includes duration and origin_url in additional_info', () => {
  const state = makeState({ duration: 354 });
  const listen = buildListenBrainzPayload(state, 123, false);
  assert.equal(listen.listen_type, 'single');
  assert.equal(listen.payload.length, 1);
  assert.equal(listen.payload[0].listened_at, 123);
  assert.equal(listen.payload[0].track_metadata.artist_name, 'Queen');
  assert.equal(listen.payload[0].track_metadata.track_name, 'Bohemian Rhapsody');
  assert.equal(listen.payload[0].track_metadata.release_name, 'A Night at the Opera');
  assert.equal(listen.payload[0].track_metadata.additional_info.duration_ms, 354000);
  assert.match(
    listen.payload[0].track_metadata.additional_info.origin_url,
    /music\.youtube\.com\/watch\?v=fJ9rUzIMcZQ/
  );
  assert.equal(listen.payload[0].track_metadata.additional_info.media_player, 'YT Music Desktop');
});

test('manager sends now playing on track start and scrobbles once at the threshold', async () => {
  const transport = makeTransport();
  const manager = new ScrobbleManager({ transport });
  manager.configure({
    enabled: true,
    service: 'listenbrainz',
    listenbrainz: { token: 'token-1', username: 'tester' }
  });

  const state = makeState({ duration: 200 });
  manager.setState({ ...state, currentTime: 10 });
  manager.setState({ ...state, currentTime: 50 });
  await new Promise((resolve) => setImmediate(resolve));

  const bodies = transport.calls.map((call) => JSON.parse(call.body));
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].listen_type, 'playing_now');

  manager.setState({ ...state, currentTime: 100 });
  manager.setState({ ...state, currentTime: 150 });
  await new Promise((resolve) => setImmediate(resolve));

  const latestBodies = transport.calls.map((call) => JSON.parse(call.body));
  const scrobbles = latestBodies.filter((body) => body.listen_type === 'single');
  assert.equal(scrobbles.length, 1);
  assert.equal(manager.getStatus().lastScrobble.title, 'Bohemian Rhapsody');
});

test('manager does not rescrobble the same listen but does after a restart', async () => {
  const transport = makeTransport();
  const manager = new ScrobbleManager({ transport });
  manager.configure({
    enabled: true,
    service: 'listenbrainz',
    listenbrainz: { token: 'token-1', username: 'tester' }
  });

  const state = makeState({ duration: 100 });
  manager.setState({ ...state, currentTime: 60 });
  manager.setState({ ...state, currentTime: 80 });
  await new Promise((resolve) => setImmediate(resolve));
  let scrobbles = transport.calls
    .map((call) => JSON.parse(call.body))
    .filter((body) => body.listen_type === 'single');
  assert.equal(scrobbles.length, 1);

  // Track restarts from the top: a fresh listen may scrobble again.
  manager.setState({ ...state, currentTime: 2 });
  manager.setState({ ...state, currentTime: 60 });
  await new Promise((resolve) => setImmediate(resolve));
  scrobbles = transport.calls
    .map((call) => JSON.parse(call.body))
    .filter((body) => body.listen_type === 'single');
  assert.equal(scrobbles.length, 2);
});

test('manager ignores ads and tracks without an artist', async () => {
  const transport = makeTransport();
  const manager = new ScrobbleManager({ transport });
  manager.configure({
    enabled: true,
    service: 'listenbrainz',
    listenbrainz: { token: 'token-1', username: 'tester' }
  });

  manager.setState(makeState({ isAd: true, currentTime: 999 }));
  manager.setState(makeState({ artist: '', currentTime: 999 }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transport.calls.length, 0);
});

test('manager submits nothing while disabled or disconnected', async () => {
  const transport = makeTransport();
  const manager = new ScrobbleManager({ transport });
  manager.configure({ enabled: true, service: 'lastfm', lastfm: { apiKey: '', secret: '', username: '', sessionKey: '' } });
  manager.setState(makeState({ currentTime: 999 }));
  manager.configure({ enabled: false, service: 'lastfm', lastfm: { apiKey: '', secret: '', username: '', sessionKey: '' } });
  manager.setState(makeState({ currentTime: 999 }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transport.calls.length, 0);
});

test('lastfm connect stores a session key and never the password', async () => {
  const transport = makeTransport();
  const manager = new ScrobbleManager({
    transport: {
      async request(request) {
        const body = new URLSearchParams(request.body);
        assert.ok(body.get('api_sig'));
        assert.ok(!body.has('password'));
        return {
          status: 200,
          ok: true,
          json: { session: { name: 'tester', key: 'session-123' } }
        };
      }
    }
  });
  manager.configure({ enabled: false, service: 'lastfm', lastfm: { apiKey: '', secret: '', username: '', sessionKey: '' } });

  const result = await manager.connect({
    apiKey: 'key-1',
    secret: 'secret-1',
    username: 'tester',
    password: 'hunter2'
  });

  assert.equal(result.ok, true);
  assert.equal(result.persist.lastfm.sessionKey, 'session-123');
  assert.equal(JSON.stringify(result).includes('hunter2'), false);
});

test('lastfm connect reports friendly errors for bad credentials', async () => {
  const manager = new ScrobbleManager({
    transport: {
      async request() {
        return { status: 403, ok: false, json: { error: 4, message: 'Invalid authentication token supplied' } };
      }
    }
  });
  manager.configure({ enabled: false, service: 'lastfm', lastfm: { apiKey: '', secret: '', username: '', sessionKey: '' } });

  const result = await manager.connect({
    apiKey: 'key-1',
    secret: 'secret-1',
    username: 'tester',
    password: 'wrong'
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /username or password/i);
});

test('listenbrainz connect validates the token and returns the user name', async () => {
  const manager = new ScrobbleManager({
    transport: {
      async request(request) {
        assert.equal(request.headers.Authorization, 'Token token-9');
        return { status: 200, ok: true, json: { code: 200, valid: true, user_name: 'lb-user' } };
      }
    }
  });
  manager.configure({ enabled: false, service: 'listenbrainz', listenbrainz: { token: '', username: '' } });

  const result = await manager.connect({ service: 'listenbrainz', token: 'token-9' });
  assert.equal(result.ok, true);
  assert.equal(result.persist.listenbrainz.username, 'lb-user');
  assert.equal(result.persist.listenbrainz.token, 'token-9');
});

test('failed submissions are retried through the pending queue', async () => {
  let attempts = 0;
  const manager = new ScrobbleManager({
    transport: {
      async request() {
        attempts += 1;
        if (attempts < 3) return { status: 500, ok: false, json: { message: 'boom' } };
        return { status: 200, ok: true, json: {} };
      }
    }
  });
  manager.configure({
    enabled: true,
    service: 'listenbrainz',
    listenbrainz: { token: 'token-1', username: 'tester' }
  });

  const state = makeState({ duration: 100 });
  manager.setState({ ...state, currentTime: 60 });
  await new Promise((resolve) => setImmediate(resolve));
  manager.setState({ ...state, currentTime: 61 });
  await new Promise((resolve) => setImmediate(resolve));
  manager.setState({ ...state, currentTime: 62 });
  await new Promise((resolve) => setImmediate(resolve));

  assert.ok(attempts >= 3);
  assert.equal(manager.getStatus().lastError, '');
});

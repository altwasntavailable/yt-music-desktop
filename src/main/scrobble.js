'use strict';

const crypto = require('crypto');

// Standard scrobbler rules: a track counts once it has played for at least
// half its duration or 4 minutes, whichever comes first, and only tracks of
// 30 seconds or more count.
const MIN_SCROBBLE_DURATION = 30;
const MAX_SCROBBLE_SECONDS = 240;

const LASTFM_ENDPOINT = 'https://ws.audioscrobbler.com/2.0/';
const LISTENBRAINZ_ENDPOINT = 'https://api.listenbrainz.org/1/';

const REQUEST_TIMEOUT_MS = 15000;
const MAX_SUBMIT_ATTEMPTS = 4;

function md5(text) {
  return crypto.createHash('md5').update(String(text), 'utf8').digest('hex');
}

function normalizeText(value, max = 256) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// A stable identity for a track across polls. Case-insensitive so a tiny
// metadata change between polls does not restart the session.
function buildTrackSignature(state) {
  return [
    normalizeText(state.artist).toLowerCase(),
    normalizeText(state.title).toLowerCase(),
    normalizeText(state.album).toLowerCase()
  ].join('|');
}

// Seconds of playback required before the track can be submitted.
function getScrobbleThreshold(duration) {
  const seconds = Number(duration) || 0;
  if (seconds <= 0) return MAX_SCROBBLE_SECONDS;
  return Math.min(seconds / 2, MAX_SCROBBLE_SECONDS);
}

function isScrobbleEligible(state) {
  if (!state || state.isAd) return false;
  if (!normalizeText(state.title) || !normalizeText(state.artist)) return false;
  const duration = Number(state.duration) || 0;
  return duration >= MIN_SCROBBLE_DURATION;
}

function shouldScrobble(state) {
  if (!isScrobbleEligible(state)) return false;
  const currentTime = Math.max(0, Number(state.currentTime) || 0);
  return currentTime >= getScrobbleThreshold(state.duration);
}

// Last.fm api_sig: md5 of all parameters (except format/callback) as
// "name+value" sorted by name, followed by the shared secret.
function lastfmSignature(params, secret) {
  const entries = Object.entries(params || {})
    .filter(([key, value]) => key !== 'format' && key !== 'api_sig' && key !== 'callback' && value !== undefined && value !== null && value !== '')
    .map(([key, value]) => [key, String(value)])
    .sort(([a], [b]) => a.localeCompare(b));
  const body = entries.map(([key, value]) => `${key}${value}`).join('');
  return md5(body + secret);
}

function lastfmMobileAuthToken(username, password) {
  return md5(`${username}${md5(password)}`);
}

function lastfmFriendlyError(body) {
  const code = Number(body && body.error);
  if (code === 4) return 'Last.fm says the username or password is wrong.';
  if (code === 10) return 'Last.fm rejected the API key. Check the API key and shared secret.';
  if (code === 26) return 'This Last.fm account is suspended.';
  if (code === 29) return 'Last.fm rate-limited the request. Try again in a few minutes.';
  if (code === 11 || code === 16) return 'Last.fm is temporarily unavailable. The app will retry.';
  if (code) return `Last.fm error ${code}: ${body.message || 'request failed'}.`;
  return null;
}

function listenbrainzFriendlyError(status, body) {
  if (status === 401) return 'ListenBrainz rejected the token. Paste the current user token.';
  if (status === 429) return 'ListenBrainz rate-limited the request. The app will retry.';
  const code = Number(body && body.code);
  if (code === 401) return 'ListenBrainz rejected the token. Paste the current user token.';
  if (code === 429) return 'ListenBrainz rate-limited the request. The app will retry.';
  return `ListenBrainz error ${status}: ${(body && body.message) || 'request failed'}.`;
}

function buildListenBrainzPayload(state, listenedAt, nowPlaying) {
  const additionalInfo = {
    media_player: 'YT Music Desktop',
    submission_client: 'YT Music Desktop'
  };
  if (Number(state.duration) > 0) {
    additionalInfo.duration_ms = Math.round(Number(state.duration) * 1000);
  }
  if (state.videoId) additionalInfo.origin_url = `https://music.youtube.com/watch?v=${state.videoId}`;

  const metadata = {
    artist_name: normalizeText(state.artist, 512),
    track_name: normalizeText(state.title, 512),
    additional_info: additionalInfo
  };
  if (normalizeText(state.album)) metadata.release_name = normalizeText(state.album, 512);

  if (nowPlaying) {
    return { listen_type: 'playing_now', payload: [metadata] };
  }
  return { listen_type: 'single', payload: [{ listened_at: listenedAt, track_metadata: metadata }] };
}

// ---------------------------------------------------------------------------
// ScrobbleManager — owns one or the other service, receives the same
// normalized player state object as Discord Rich Presence, and decides when a
// listen counts. Network calls go through `transport` so tests can inject a
// fake; the default uses global fetch.
// ---------------------------------------------------------------------------

function defaultTransport() {
  return {
    async request({ method, url, headers, body }) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const response = await fetch(url, {
          method,
          headers,
          body,
          signal: controller.signal
        });
        let json = null;
        try {
          json = await response.json();
        } catch {
          // Some endpoints answer success with an empty body.
        }
        return { status: response.status, ok: response.ok, json };
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

class ScrobbleManager {
  constructor(options = {}) {
    this.onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {};
    this.transport = options.transport || defaultTransport();
    this.service = 'lastfm';
    this.enabled = false;
    this.lastfm = { apiKey: '', secret: '', username: '', sessionKey: '' };
    this.listenbrainz = { token: '', username: '' };
    this.connected = false;
    this.lastError = '';
    this.lastScrobble = { title: '', artist: '' };
    this.track = null;
    this.pending = null;
    this.destroyed = false;
    this.lastState = null;
  }

  getStatus() {
    return {
      enabled: this.enabled,
      service: this.service,
      connected: this.connected,
      username: this.username(),
      lastError: this.lastError,
      lastScrobble: { ...this.lastScrobble }
    };
  }

  username() {
    if (this.service === 'listenbrainz') return this.listenbrainz.username;
    return this.lastfm.username;
  }

  emitStatus() {
    try {
      this.onStatus(this.getStatus());
    } catch (error) {
      console.error('[scrobble] Status callback failed:', error.message);
    }
  }

  configure(settings = {}) {
    const scrobble = settings || {};
    const lastfm = scrobble.lastfm || {};
    const listenbrainz = scrobble.listenbrainz || {};

    this.enabled = Boolean(scrobble.enabled);
    this.service = scrobble.service === 'listenbrainz' ? 'listenbrainz' : 'lastfm';
    this.lastfm = {
      apiKey: String(lastfm.apiKey || '').trim(),
      secret: String(lastfm.secret || '').trim(),
      username: String(lastfm.username || '').trim(),
      sessionKey: String(lastfm.sessionKey || '').trim()
    };
    this.listenbrainz = {
      token: String(listenbrainz.token || '').trim(),
      username: String(listenbrainz.username || '').trim()
    };

    this.connected = this.service === 'listenbrainz'
      ? Boolean(this.listenbrainz.token)
      : Boolean(this.lastfm.sessionKey);

    if (!this.enabled || !this.connected) {
      this.track = null;
      this.pending = null;
      if (!this.enabled) this.lastError = '';
    }
    this.emitStatus();
  }

  // Authenticate with the selected service. `password` is used once to obtain
  // a Last.fm session and is never stored; ListenBrainz needs only its token.
  async connect(payload = {}) {
    if (this.destroyed) return { ok: false, error: 'Scrobbling is unavailable.' };
    this.lastError = '';
    this.emitStatus();

    if (this.service === 'listenbrainz') {
      return this.connectListenBrainz(payload);
    }
    return this.connectLastfm(payload);
  }

  async connectLastfm(payload) {
    const apiKey = String(payload.apiKey || '').trim();
    const secret = String(payload.secret || '').trim();
    const username = String(payload.username || '').trim().slice(0, 100);
    const password = String(payload.password || '');

    if (!apiKey || !secret || !username || !password) {
      return { ok: false, error: 'Fill in the API key, shared secret, username, and password.' };
    }

    const params = {
      method: 'auth.getMobileSession',
      api_key: apiKey,
      username,
      authToken: lastfmMobileAuthToken(username, password)
    };
    params.api_sig = lastfmSignature(params, secret);

    let response;
    try {
      response = await this.transport.request({
        method: 'POST',
        url: `${LASTFM_ENDPOINT}?format=json`,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
        body: new URLSearchParams(params).toString()
      });
    } catch (error) {
      return { ok: false, error: 'Could not reach Last.fm. Check your connection.' };
    }

    const body = response.json || {};
    const sessionKey = body.session && body.session.key ? String(body.session.key) : '';
    if (response.ok && sessionKey) {
      return {
        ok: true,
        persist: {
          lastfm: { apiKey, secret, username, sessionKey }
        }
      };
    }

    return { ok: false, error: lastfmFriendlyError(body) || 'Could not sign in to Last.fm.' };
  }

  async connectListenBrainz(payload) {
    const token = String(payload.token || '').trim();

    if (!token) {
      return { ok: false, error: 'Paste your ListenBrainz user token.' };
    }

    let response;
    try {
      response = await this.transport.request({
        method: 'GET',
        url: `${LISTENBRAINZ_ENDPOINT}validate-token`,
        headers: { Authorization: `Token ${token}` }
      });
    } catch (error) {
      return { ok: false, error: 'Could not reach ListenBrainz. Check your connection.' };
    }

    const body = response.json || {};
    if (response.ok && body.valid) {
      return {
        ok: true,
        persist: {
          listenbrainz: { token, username: String(body.user_name || '').trim().slice(0, 100) }
        }
      };
    }

    return { ok: false, error: listenbrainzFriendlyError(response.status, body) };
  }

  // Called by the main process after storing a successful connect() result.
  applyPersist(patch = {}) {
    const merged = {
      enabled: this.enabled,
      service: this.service,
      lastfm: { ...this.lastfm, ...(patch.lastfm || {}) },
      listenbrainz: { ...this.listenbrainz, ...(patch.listenbrainz || {}) }
    };
    this.configure(merged);
  }

  setState(state) {
    if (this.destroyed || !this.enabled || !this.connected) return;
    this.lastState = state || null;

    if (!isScrobbleEligible(state)) {
      if (this.track) {
        this.track = null;
        if (this.service === 'listenbrainz') this.sendNowPlaying(null).catch(() => {});
      }
      return;
    }

    const signature = buildTrackSignature(state);
    const currentTime = Math.max(0, Number(state.currentTime) || 0);

    if (!this.track || this.track.signature !== signature) {
      this.track = {
        signature,
        title: normalizeText(state.title),
        artist: normalizeText(state.artist),
        album: normalizeText(state.album),
        duration: Math.max(0, Number(state.duration) || 0),
        submitted: false,
        lastCurrentTime: currentTime,
        nowPlayingSent: false
      };
    } else if (currentTime < this.track.lastCurrentTime - 2 && currentTime < 5) {
      // The same track restarted from the top: allow one more scrobble.
      this.track.submitted = false;
      this.track.nowPlayingSent = false;
    }
    this.track.lastCurrentTime = currentTime;

    if (!state.paused) {
      if (!this.track.nowPlayingSent) {
        this.track.nowPlayingSent = true;
        this.sendNowPlaying(state).catch(() => {});
      }

      if (!this.track.submitted && shouldScrobble(state)) {
        this.track.submitted = true;
        this.submitScrobble(state).catch(() => {});
      }
    } else if (this.track.nowPlayingSent && this.service === 'listenbrainz') {
      this.track.nowPlayingSent = false;
      this.sendNowPlaying(null).catch(() => {});
    }

    this.flushPending().catch(() => {});
  }

  async flushPending() {
    if (this.destroyed || !this.enabled || !this.connected || !this.pending) return;
    if (this.pending.attempts >= MAX_SUBMIT_ATTEMPTS) {
      this.pending = null;
      return;
    }
    this.pending.attempts += 1;
    try {
      await this.deliver(this.pending.request);
      this.pending = null;
      this.lastError = '';
      this.emitStatus();
    } catch (error) {
      this.lastError = error.message;
      if (this.pending.attempts >= MAX_SUBMIT_ATTEMPTS) {
        this.pending = null;
      }
      this.emitStatus();
    }
  }

  async submitScrobble(state) {
    const request = this.service === 'listenbrainz'
      ? this.buildListenBrainzRequest(state, 'scrobble')
      : this.buildLastfmRequest(state, 'scrobble');
    this.lastScrobble = {
      title: normalizeText(state.title),
      artist: normalizeText(state.artist)
    };
    try {
      await this.deliver(request);
      this.lastError = '';
      this.emitStatus();
    } catch (error) {
      this.pending = { request, attempts: 1 };
      this.lastError = error.message;
      this.emitStatus();
    }
  }

  async sendNowPlaying(state) {
    const request = this.service === 'listenbrainz'
      ? this.buildListenBrainzRequest(state, 'playing_now')
      : this.buildLastfmRequest(state, 'playing_now');
    if (!request) return;
    try {
      await this.deliver(request);
      this.lastError = '';
    } catch (error) {
      this.lastError = error.message;
      this.emitStatus();
    }
  }

  buildLastfmRequest(state, kind) {
    if (!state) return null;
    const apiKey = this.lastfm.apiKey;
    const sessionKey = this.lastfm.sessionKey;
    if (!apiKey || !sessionKey) return null;

    const params = kind === 'scrobble'
      ? {
          method: 'track.scrobble',
          artist: normalizeText(state.artist, 256),
          track: normalizeText(state.title, 256),
          timestamp: String(Math.floor(Date.now() / 1000)),
          api_key: apiKey,
          sk: sessionKey
        }
      : {
          method: 'track.updateNowPlaying',
          artist: normalizeText(state.artist, 256),
          track: normalizeText(state.title, 256),
          api_key: apiKey,
          sk: sessionKey
        };

    if (normalizeText(state.album)) params.album = normalizeText(state.album, 256);
    if (Number(state.duration) > 0) params.duration = String(Math.round(Number(state.duration)));
    params.api_sig = lastfmSignature(params, this.lastfm.secret);

    return {
      method: 'POST',
      url: `${LASTFM_ENDPOINT}?format=json`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body: new URLSearchParams(params).toString()
    };
  }

  buildListenBrainzRequest(state, kind) {
    const token = this.listenbrainz.token;
    if (!token) return null;
    if (kind === 'playing_now' && !state) {
      return {
        method: 'POST',
        url: `${LISTENBRAINZ_ENDPOINT}submit-listens`,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Token ${token}`
        },
        body: JSON.stringify({ listen_type: 'playing_now', payload: [] })
      };
    }
    return {
      method: 'POST',
      url: `${LISTENBRAINZ_ENDPOINT}submit-listens`,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Token ${token}`
      },
      body: JSON.stringify(buildListenBrainzPayload(state, Math.floor(Date.now() / 1000), kind === 'playing_now'))
    };
  }

  async deliver(request) {
    const response = await this.transport.request(request);
    if (response.ok) return;

    if (this.service === 'listenbrainz') {
      throw new Error(listenbrainzFriendlyError(response.status, response.json || {}));
    }
    throw new Error(lastfmFriendlyError(response.json || {}) || 'Last.fm rejected the submission.');
  }

  destroy() {
    this.destroyed = true;
    this.track = null;
    this.pending = null;
  }
}

module.exports = {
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
};

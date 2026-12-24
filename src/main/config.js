'use strict';

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const DEFAULTS = {
  audioOnly: true,
  blockAds: true,
  skipStillWatching: true,
  playbackSpeed: 1,
  fadeTransitions: false,
  normalizeVolume: false,
  sponsorBlock: {
    enabled: true,
    categories: ['sponsor', 'selfpromo', 'interaction', 'music_offtopic']
  },
  closeToTray: true,
  preventSleep: true,
  launchAtLogin: false,
  notifications: true,
  lyricsOffset: 0,
  downloads: {
    dir: '',
    audioQuality: 'best',
    videoQuality: '1080',
    embedMetadata: true,
    embedThumbnail: true,
    cutSponsorBlock: false
  },
  discord: {
    enabled: false,
    useCustom: false,
    clientId: ''
  },
  scrobble: {
    enabled: false,
    service: 'lastfm',
    lastfm: { apiKey: '', secret: '', username: '', sessionKey: '' },
    listenbrainz: { token: '', username: '' }
  },
  hotkeys: {
    enabled: false,
    playPause: 'Ctrl+Alt+Space',
    next: 'Ctrl+Alt+Right',
    previous: 'Ctrl+Alt+Left'
  },
  equalizer: {
    enabled: false,
    preset: 'Flat',
    preamp: 0,
    gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
  },
  window: {
    width: 1280,
    height: 820,
    x: null,
    y: null,
    maximized: false,
    mini: { x: null, y: null }
  }
};

let data = null;
let filePath = null;
let saveTimer = null;
let initialized = false;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (isPlainObject(value) && isPlainObject(base[key])) {
      out[key] = deepMerge(base[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function sanitize(input) {
  const merged = deepMerge(DEFAULTS, isPlainObject(input) ? input : {});

  merged.audioOnly = Boolean(merged.audioOnly);
  merged.blockAds = Boolean(merged.blockAds);
  merged.skipStillWatching = Boolean(merged.skipStillWatching);
  merged.playbackSpeed = clampNumber(merged.playbackSpeed, 0.5, 2, 1);
  merged.fadeTransitions = Boolean(merged.fadeTransitions);
  merged.normalizeVolume = Boolean(merged.normalizeVolume);

  const sb = merged.sponsorBlock || {};
  const allowedCategories = [
    'sponsor', 'selfpromo', 'interaction', 'intro', 'outro',
    'preview', 'music_offtopic', 'filler'
  ];
  const categories = Array.isArray(sb.categories)
    ? sb.categories.filter((value) => allowedCategories.includes(value))
    : [];
  merged.sponsorBlock = {
    enabled: Boolean(sb.enabled),
    categories: Array.isArray(sb.categories)
      ? Array.from(new Set(categories))
      : ['sponsor', 'selfpromo', 'interaction', 'music_offtopic']
  };

  merged.closeToTray = Boolean(merged.closeToTray);
  merged.preventSleep = Boolean(merged.preventSleep);
  merged.launchAtLogin = Boolean(merged.launchAtLogin);
  merged.notifications = Boolean(merged.notifications);
  merged.lyricsOffset = clampNumber(merged.lyricsOffset, -15, 15, 0);

  const downloadSettings = merged.downloads || {};
  const audioQualities = ['best', '320', '256', '192', '128'];
  const videoQualities = ['best', '1080', '720', '480'];
  merged.downloads = {
    dir: typeof downloadSettings.dir === 'string'
      ? downloadSettings.dir.trim().slice(0, 1000)
      : '',
    audioQuality: audioQualities.includes(String(downloadSettings.audioQuality))
      ? String(downloadSettings.audioQuality)
      : 'best',
    videoQuality: videoQualities.includes(String(downloadSettings.videoQuality))
      ? String(downloadSettings.videoQuality)
      : '1080',
    embedMetadata: downloadSettings.embedMetadata !== false,
    embedThumbnail: downloadSettings.embedThumbnail !== false,
    cutSponsorBlock: Boolean(downloadSettings.cutSponsorBlock)
  };

  merged.discord = {
    enabled: Boolean(merged.discord && merged.discord.enabled),
    useCustom: Boolean(merged.discord && merged.discord.useCustom),
    clientId: String((merged.discord && merged.discord.clientId) || '').trim().slice(0, 32)
  };

  const scr = merged.scrobble || {};
  const lfm = scr.lastfm || {};
  const lb = scr.listenbrainz || {};
  merged.scrobble = {
    enabled: Boolean(scr.enabled),
    service: scr.service === 'listenbrainz' ? 'listenbrainz' : 'lastfm',
    lastfm: {
      apiKey: String(lfm.apiKey || '').trim().slice(0, 64),
      secret: String(lfm.secret || '').trim().slice(0, 64),
      username: String(lfm.username || '').trim().slice(0, 100),
      sessionKey: String(lfm.sessionKey || '').trim().slice(0, 64)
    },
    listenbrainz: {
      token: String(lb.token || '').trim().slice(0, 80),
      username: String(lb.username || '').trim().slice(0, 100)
    }
  };

  const hotkeys = merged.hotkeys || {};
  const sanitizeAccelerator = (value, fallback) => {
    const text = String(value || '').trim().slice(0, 60);
    return /^[A-Za-z0-9+ -]{1,60}$/.test(text) ? text : fallback;
  };
  merged.hotkeys = {
    enabled: Boolean(hotkeys.enabled),
    playPause: sanitizeAccelerator(hotkeys.playPause, DEFAULTS.hotkeys.playPause),
    next: sanitizeAccelerator(hotkeys.next, DEFAULTS.hotkeys.next),
    previous: sanitizeAccelerator(hotkeys.previous, DEFAULTS.hotkeys.previous)
  };

  const eq = merged.equalizer || {};
  const gains = Array.isArray(eq.gains) ? eq.gains : [];
  merged.equalizer = {
    enabled: Boolean(eq.enabled),
    preset: typeof eq.preset === 'string' && eq.preset ? eq.preset.slice(0, 40) : 'Flat',
    preamp: clampNumber(eq.preamp, -15, 15, 0),
    gains: Array.from({ length: 10 }, (_, i) => clampNumber(gains[i], -15, 15, 0))
  };

  const win = merged.window || {};
  const optionalCoordinate = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(number) : null;
  };
  merged.window = {
    width: Math.round(clampNumber(win.width, 720, 5000, DEFAULTS.window.width)),
    height: Math.round(clampNumber(win.height, 420, 3500, DEFAULTS.window.height)),
    x: optionalCoordinate(win.x),
    y: optionalCoordinate(win.y),
    maximized: Boolean(win.maximized),
    mini: {
      x: optionalCoordinate(win.mini && win.mini.x),
      y: optionalCoordinate(win.mini && win.mini.y)
    }
  };

  return merged;
}

function init() {
  if (initialized) return;
  initialized = true;
  filePath = path.join(app.getPath('userData'), 'config.json');

  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    data = sanitize(JSON.parse(raw));
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      console.error('[config] Could not read config, using defaults:', error.message);
      try {
        fs.renameSync(filePath, `${filePath}.broken-${Date.now()}`);
      } catch {
        // Ignore backup failures.
      }
    }
    data = sanitize(DEFAULTS);
  }
}

function get() {
  if (!data) init();
  return data;
}

function update(patch) {
  if (!data) init();
  data = sanitize(deepMerge(data, patch || {}));
  scheduleSave();
  return data;
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 150);
}

function saveNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!filePath || !data) return;

  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    console.error('[config] Could not save config:', error.message);
  }
}

function flush() {
  saveNow();
}

module.exports = {
  DEFAULTS,
  init,
  get,
  update,
  flush
};

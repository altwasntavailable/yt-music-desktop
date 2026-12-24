'use strict';

/* global desktop */

const titleEl = document.getElementById('title');
const artistEl = document.getElementById('artist');
const artEl = document.getElementById('art');
const artFallback = document.getElementById('art-fallback');
const playIcon = document.getElementById('icon-play');
const pauseIcon = document.getElementById('icon-pause');
const progressFill = document.getElementById('progress-fill');
const playBtn = document.getElementById('btn-play');

let state = null;
let lastFrameAt = 0;

function formatArtwork() {
  const artwork = state && state.artwork ? state.artwork : '';
  if (artwork) {
    artEl.src = artwork;
    artEl.hidden = false;
    artFallback.hidden = true;
  } else {
    artEl.removeAttribute('src');
    artEl.hidden = true;
    artFallback.hidden = false;
  }
}

function render() {
  const playing = Boolean(state && state.title && !state.isAd);
  const paused = Boolean(state && state.paused);

  titleEl.textContent = playing ? state.title : 'Nothing playing';
  artistEl.textContent = playing
    ? (state.artist || 'YouTube Music')
    : 'Open YT Music and play something';

  playIcon.hidden = playing && !paused;
  pauseIcon.hidden = !(playing && !paused);
  playBtn.classList.toggle('playing', playing && !paused);

  formatArtwork();
  updateProgress();
}

function updateProgress() {
  const duration = state ? Number(state.duration) || 0 : 0;
  const current = state ? Number(state.currentTime) || 0 : 0;
  if (duration <= 0) {
    progressFill.style.width = '0%';
    return;
  }
  const percent = Math.max(0, Math.min(100, (current / duration) * 100));
  progressFill.style.width = `${percent}%`;
}

// Interpolate between the ~1s state pushes so the bar moves smoothly.
function tick(now) {
  if (!state || state.paused || !state.duration || !state.currentTime) {
    lastFrameAt = now;
    requestAnimationFrame(tick);
    return;
  }
  if (lastFrameAt) {
    const delta = Math.min(2, (now - lastFrameAt) / 1000);
    state.currentTime = Math.min(Number(state.duration), Number(state.currentTime) + delta);
  }
  lastFrameAt = now;
  updateProgress();
  requestAnimationFrame(tick);
}

desktop.mini.onState((next) => {
  state = next || null;
  render();
});

desktop.mini.getState().then((initial) => {
  state = initial || null;
  render();
}).catch(() => {});

playBtn.addEventListener('click', () => desktop.mini.command('play-pause'));
document.getElementById('btn-next').addEventListener('click', () => desktop.mini.command('next'));
document.getElementById('btn-prev').addEventListener('click', () => desktop.mini.command('previous'));
document.getElementById('btn-close').addEventListener('click', () => desktop.mini.close());
document.getElementById('btn-open').addEventListener('click', () => desktop.mini.openMain());

render();
requestAnimationFrame(tick);

/* ============================================================
   now-playing.js — "currently listening" widget for benngagne.ca

   Polls bennspotify-api and renders the result into the
   #np-state container in index.html.
   ============================================================ */

(() => {
  'use strict';

  /* ---------- 1. CONFIG --------------------------------------- */

  const CONFIG = {
    endpoints: {
      currentlyPlaying: 'https://benngagne.ca/bennspotify-api',
      recentlyPlayed:   'https://benngagne.ca/bennspotify-api/recently-played',
    },

    // Show the last-played track (with "x min ago") when nothing is
    // currently playing. Set false to just show "nothing playing".
    useRecentlyPlayedFallback: true,

    // Poll cadence, in ms
    pollPlaying: 3000,   // while a track is playing
    pollIdle:    60000,   // paused / idle / error

    // Give up on a hung request instead of stalling the poll chain
    fetchTimeout: 10000,

    // Width of the ▓▓▓░░░ progress bar, in blocks
    barWidth: 14,
  };

  /* ---------- tiny utils ------------------------------------------------- */

  const $ = (id) => document.getElementById(id);

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  const fmtTime = (ms) => {
    if (!Number.isFinite(ms) || ms < 0) return '0:00';
    const total = Math.floor(ms / 1000);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  };

  const fmtAgo = (iso) => {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    const mins = Math.max(0, Math.floor((Date.now() - t) / 60000));
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} min ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs} hr ago`;
    const days = Math.floor(hrs / 24);
    return days === 1 ? 'yesterday' : `${days} days ago`;
  };

  /* ---------- 2. API layer — the only code that knows the JSON shape ---- */

  async function fetchJSON(url) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), CONFIG.fetchTimeout);
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /* Response shapes, straight from the bennspotify-api server.js:

     currently playing  { track, album, artists:[{name}], art:[{url,width,height}],
                          spotifyopen_url, preview_url, is_playing,
                          progress_ms, duration_ms, context }       → {} when idle

     recently played    { track, album, artists:[{name}], art:[{url,width,height}],
                          spotifyopen_url, preview_url, played_at } → {} when none */

  function pickArt(art) {
    if (!Array.isArray(art) || art.length === 0) return null;
    const sorted = art.slice().sort((a, b) => (a.width || 0) - (b.width || 0));
    const thumb = sorted.find((i) => (i.width || 0) >= 56) || sorted[0];
    return thumb.url;
  }

  function normalizePlaying(data) {
    if (!data || !data.track) return null;               // API sends {} when idle
    return {
      mode: data.is_playing ? 'playing' : 'paused',
      track: data.track,
      artists: (data.artists || []).map((a) => a.name).join(', '),
      album: data.album || '',
      artUrl: pickArt(data.art),
      url: data.spotifyopen_url || '#',
      progressMs: Number.isFinite(data.progress_ms) ? data.progress_ms : null,
      durationMs: Number.isFinite(data.duration_ms) ? data.duration_ms : null,
    };
  }

  function normalizeRecent(data) {
    if (!data || !data.track) return null;               // API sends {} when none
    return {
      mode: 'recent',
      track: data.track,
      artists: (data.artists || []).map((a) => a.name).join(', '),
      album: data.album || '',
      artUrl: pickArt(data.art),
      url: data.spotifyopen_url || '#',
      ago: fmtAgo(data.played_at),
    };
  }

  /* ---------- 3. Rendering --------- */

  const cardEl = $('np-card');
  const statusEl = $('np-status');
  let timer = null;      // poll scheduler (setTimeout handle)
  let clock = null;      // 1 s progress tick (setInterval handle)
  let snapshot = null;   // { m, at } — last playing model + local arrival time
  let lastCardKey = null; // track+artists of the card currently in the DOM

  function bar(fraction) {
    const n = Math.round(Math.min(1, Math.max(0, fraction)) * CONFIG.barWidth);
    return `<span class="np-bar"><b>${'▓'.repeat(n)}</b><i>${'░'.repeat(CONFIG.barWidth - n)}</i></span>`;
  }

  function cardHTML(m, showEq) {
    const art = m.artUrl
      ? `<img class="np-art" src="${esc(m.artUrl)}" alt="Album cover for ${esc(m.track)}" loading="lazy">`
      : `<span class="np-art np-art--placeholder" aria-hidden="true">♪</span>`;
    return `
      <a class="np-card" href="${esc(m.url)}" target="_blank" rel="noopener noreferrer">
        ${art}
        <span class="np-meta">
          <span class="np-track">${esc(m.track)}</span>
          <span class="np-artist">${esc(m.artists)}</span>
          ${m.album ? `<span class="np-album">${esc(m.album)}</span>` : ''}
        </span>
        <span class="np-eq${showEq ? '' : ' np-eq--still'}" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
      </a>`;
  }

  // Only the status line is aria-live, so screen readers announce track
  // state without re-reading the whole card (image alt text included).
  function renderPlaying(m) {
    snapshot = { m, at: Date.now() };
    const playing = m.mode === 'playing';
    // Rebuild the card only when the track changed — rewriting it every poll
    // restarts the equalizer animation and re-decodes the artwork.
    const key = `${m.track}\u0000${m.artists}`;
    if (key !== lastCardKey) {
      lastCardKey = key;
      cardEl.innerHTML = cardHTML(m, playing);
    } else {
      const eq = cardEl.querySelector('.np-eq');
      if (eq) eq.classList.toggle('np-eq--still', !playing);
    }
    let extra = '';
    if (m.progressMs !== null && m.durationMs) {
      extra = `${bar(m.progressMs / m.durationMs)}<span class="np-time">${fmtTime(m.progressMs)} / ${fmtTime(m.durationMs)}</span>`;
    }
    statusEl.innerHTML =
      `<span class="np-status ${playing ? 'np-status--playing' : 'np-status--paused'}">` +
      `${playing ? '[▶] now playing' : '[||] paused'}</span>${extra}`;
    startClock();
  }

  function renderRecent(m) {
    stopClock();
    lastCardKey = null;
    cardEl.innerHTML = cardHTML(m, false);
    statusEl.innerHTML =
      `<span class="np-status np-status--idle">[~] last played</span>` +
      `${m.ago ? `<span class="np-time">${esc(m.ago)}</span>` : ''}`;
  }

  function renderIdle(msg) {
    stopClock();
    lastCardKey = null;
    cardEl.innerHTML = '';
    statusEl.innerHTML =
      `<span class="np-status np-status--idle">[·] ${esc(msg)}</span>`;
  }

  function renderError() {
    stopClock();
    lastCardKey = null;
    cardEl.innerHTML = '';
    statusEl.innerHTML =
      `<span class="np-status np-status--offline">[!] music daemon unreachable · retrying</span>`;
  }

  /* ---------- 4. Progress clock (ticks the bar between polls) ----------- */

  function startClock() {
    stopClock();
    if (!snapshot || snapshot.m.mode !== 'playing' || !snapshot.m.durationMs) return;
    clock = setInterval(() => {
      const { m, at } = snapshot;
      const elapsed = m.progressMs + (Date.now() - at);
      if (elapsed >= m.durationMs) { stopClock(); tick(); return; }  // track ended — poll now
      const barEl = statusEl.querySelector('.np-bar');
      const timeEl = statusEl.querySelector('.np-time');
      if (barEl) barEl.outerHTML = bar(elapsed / m.durationMs);
      if (timeEl) timeEl.textContent = `${fmtTime(elapsed)} / ${fmtTime(m.durationMs)}`;
    }, 1000);
  }

  function stopClock() {
    if (clock) { clearInterval(clock); clock = null; }
  }

  /* ---------- 5. Polling scheduler --------------------------------------- */

  async function refresh() {
    try {
      const data = await fetchJSON(CONFIG.endpoints.currentlyPlaying);
      const model = normalizePlaying(data);
      if (model) {
        renderPlaying(model);
        return CONFIG.pollPlaying;
      }

      if (CONFIG.useRecentlyPlayedFallback) {
        const recent = normalizeRecent(await fetchJSON(CONFIG.endpoints.recentlyPlayed));
        if (recent) {
          renderRecent(recent);
          return CONFIG.pollIdle;
        }
      }

      renderIdle('nothing playing right now');
      return CONFIG.pollIdle;
    } catch (err) {
      console.warn('[now-playing] fetch failed:', err);
      renderError();
      return CONFIG.pollIdle;
    }
  }

  async function tick() {
    schedule(await refresh());
  }

  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(tick, ms);
  }

  /* ---------- boot + tab visibility -------------------------------------- */

  // Don't hammer the API while the tab is hidden; refresh instantly on return.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(timer);
      stopClock();
    } else {
      tick();
    }
  });

  tick();

  /* Seed the status line — the HTML keeps it empty so the <noscript>
     fallback doesn't sit next to a stale "connecting" message. */
  statusEl.innerHTML =
    `<span class="np-status np-status--idle">connecting to music daemon</span>`;
})();

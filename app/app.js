/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 naromil
 *
 * Question Trainer - the app: routing, rendering, storage.
 *
 * Reads questions/index.json and the set files it lists at startup, depends on
 * window.QTCore for the pure logic. Progress lives in localStorage and, when
 * served by serve.py, is mirrored to disk. An in-flight session is kept in
 * sessionStorage, so a reload resumes the same question, selection, clock and
 * graded feedback; every graded answer is also saved to progress.
 */
(function () {
  'use strict';

  var C = window.QTCore;
  var appEl = document.getElementById('app');
  var noticeEl = document.getElementById('notice');
  var pillsEl = document.getElementById('pills');

  if (!C) {
    appEl.innerHTML = '<div class="card"><h2>Could not load the trainer logic</h2>' +
      '<p>Expected <code>core.js</code> next to this page.</p></div>';
    return;
  }

  var STATE_KEY = 'questiontrainer.state.v1';
  /* The in-flight session is deliberately separate from progress: it holds the
   * question order, cursor and per-answer reward, and dies with the tab. */
  var SESSION_KEY = 'questiontrainer.session.v1';
  var BANK_URL = '../questions/index.json';
  var INBOX_URL = '../inbox/';
  var INBOX_IMAGE_BASE = new URL(INBOX_URL, location.href).href;
  /* Bare image paths are relative to the questions/ directory, not to the
   * page or to the set file, so an archived copy resolves the same way. */
  var IMAGE_BASE = new URL('.', new URL(BANK_URL, location.href)).href;
  var SOURCE_SETS = [];
  var LOAD_ERRORS = [];
  /* The inbox (inbox/index.json at the top of the repository): asked, not
   * graded. At most one set, and its answers from inbox/responses.json. */
  var INBOX_SETS = [];
  var INBOX_RESPONSES = {};
  var INBOX_KEY = 'questiontrainer.responses.v1';
  /* inbox/overview.json, normalised; null when there is none. */
  var OVERVIEW = null;
  var LOCAL_STATE_PRESENT = false;
  var PERSISTENCE_MODE = 'browser';
  var PROGRESS_PATH = '';
  var pushBusy = false;
  var pushQueued = false;
  /* The last browser cache write and the last disk mirror each report their
   * own health; the notice and Settings read both. */
  var localWriteFailed = false;
  var diskPushFailed = false;
  /* The server answered 500 for the progress file: the browser copy is still
   * trustworthy, and the next save may replace the unreadable file. */
  var diskUnreadable = false;
  var pushRetryPending = false;
  var state = loadState();
  var session = null;
  var questionJustDeleted = false;
  /* How to take back the last in-session delete, while its note is shown. */
  var deleteUndo = null;
  var timer = null;
  /* Home list controls. The address carries them (see syncHomeHash), so a
   * reload or Back restores them; a bare "#/" link keeps the last values. */
  var homeQuery = '';
  var homeSort = 'index';
  /* Question browser filters; unlike the home controls, they last until a
   * reload. The set, unit and selected question live in the hash. */
  var browseQuery = '';
  var browseShowDeleted = true;
  /* The browser that is on screen, for the keyboard handler. */
  var browseView = null;
  /* The trouble rows last painted on Progress; the per-set practice buttons
   * reuse them instead of re-walking the bank. */
  var lastTroubleRows = [];
  /* Which hash was on screen for the last full render; a route change moves
   * focus and the scroll position, an in-place re-render keeps both. */
  var lastRenderedHash = null;

  /* ------------------------------------------------------------ helpers */
  var ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return ESCAPES[ch];
    });
  }
  function $(selector, root) { return (root || document).querySelector(selector); }
  function $$(selector, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(selector));
  }

  /* Image error events do not bubble, but they can be captured at the
   * document. A failed question image gets a readable line instead of only
   * the browser's broken-image icon. */
  document.addEventListener('error', function (event) {
    var img = event.target;
    if (!img || img.tagName !== 'IMG' || !img.classList ||
        !img.classList.contains('q-figure-img')) return;
    if (img.parentNode && img.parentNode.classList) img.parentNode.classList.add('is-broken');
  }, true);
  function fmtTime(ms) {
    var total = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(total / 60) + ':' + ('0' + (total % 60)).slice(-2);
  }
  function fmtDate(ms) {
    try {
      return new Date(ms).toLocaleDateString(undefined, {
        year: 'numeric', month: 'short', day: 'numeric'
      });
    } catch (err) {
      return '';
    }
  }
  /* "Mon", "Tue"… for a local YYYY-MM-DD date key. */
  function weekdayLabel(key) {
    var parts = String(key).split('-');
    var date = new Date(+parts[0], +parts[1] - 1, +parts[2], 12);
    try {
      return date.toLocaleDateString(undefined, { weekday: 'short' });
    } catch (err) {
      return key;
    }
  }
  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
  function clampInt(n, lo, hi) { return Math.min(hi, Math.max(lo, n | 0)); }
  function letterFor(index) { return C.letterFor(index); }
  /* The line under a mastery bar. Never-attempted rows omit the first-try
   * share: "0% first try" would read like a measured failure. With markDone
   * (unit rows), a unit whose every question was answered at least once gets
   * its "X/X answered" boxed, so completed units stand out. */
  function metaText(row, markDone) {
    var answered = row.attempted + '/' + row.total + ' answered';
    if (markDone && row.total > 0 && row.attempted >= row.total) {
      answered = '<span class="answered-all" title="Every question answered at least once">' +
        answered + '</span>';
    }
    var text = row.points + '% mastery · ' + answered;
    if (row.attempted > 0) text += ' · ' + row.accuracy + '% first try';
    return text;
  }

  /* ------------------------------------------------------------ storage */
  function loadState() {
    var raw = null;
    try {
      var stored = localStorage.getItem(STATE_KEY);
      if (stored) {
        raw = JSON.parse(stored);
        LOCAL_STATE_PRESENT = !!raw && raw.app === C.STATE_APP && raw.v === C.STATE_VERSION;
      }
    } catch (err) { raw = null; }
    return C.sanitizeState(raw, Date.now());
  }

  function progressUrl() {
    return new URL('../api/progress', location.href).href;
  }

  function writeLocal() {
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify(state));
      localWriteFailed = false;
      return true;
    } catch (err) {
      localWriteFailed = true;
      return false;
    }
  }

  /* Fire-and-forget disk mirror. Posts are serialised so a slow request cannot
   * let an older state overwrite a newer one; answers never wait for it. */
  function pushProgress(retry) {
    if (PERSISTENCE_MODE !== 'disk' || location.protocol === 'file:') return;
    if (pushBusy) { pushQueued = true; return; }
    pushBusy = true;
    var wasFailed = diskPushFailed;
    var wasUnreadable = diskUnreadable;
    var body;
    try { body = JSON.stringify(state); } catch (err) {
      pushBusy = false;
      diskPushFailed = true;
      if (!wasFailed) renderNotice();
      return;
    }
    fetch(progressUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body,
      cache: 'no-store'
    }).then(function (response) {
      var path = response.headers.get('X-Progress-Path');
      if (path) PROGRESS_PATH = path;
      if (response.status === 409) {
        /* The disk copy changed underneath this page. Merge it once, then
         * re-post; a second rejection is reported instead of looping. */
        if (retry) {
          diskPushFailed = true;
          return null;
        }
        return resolveProgressConflict();
      }
      if (!response.ok) throw new Error('HTTP ' + response.status);
      diskPushFailed = false;
      diskUnreadable = false;
    }).catch(function () {
      /* localStorage is still authoritative for this page. */
      diskPushFailed = true;
    }).then(function () {
      pushBusy = false;
      if (wasFailed !== diskPushFailed || wasUnreadable !== diskUnreadable) renderNotice();
      if (pushQueued) {
        pushQueued = false;
        var again = pushRetryPending;
        pushRetryPending = false;
        pushProgress(again);
      }
    });
  }

  /* Read the newer disk copy, fold this page's changes into it, and queue the
   * single re-post. Only chrome is repainted: a full render here would steal
   * focus from whatever the user is doing. */
  function resolveProgressConflict() {
    return fetch(progressUrl(), { cache: 'no-store' }).then(function (response) {
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return response.json();
    }).then(function (raw) {
      /* sanitizeState() is total: a malformed payload would become an empty
       * state and could erase real progress. Treat it as a failed read. */
      if (!raw || typeof raw !== 'object' || raw.app !== C.STATE_APP ||
          raw.v !== C.STATE_VERSION) {
        throw new Error('invalid progress state');
      }
      var serverState = C.sanitizeState(raw, Date.now());
      state = C.mergeStates(serverState, state, Date.now());
      C.stampState(state, Date.now());
      writeLocal();
      applyTheme();
      renderPills();
      renderNotice();
      pushRetryPending = true;
      pushQueued = true;
    });
  }

  /* Progress is saved in two places; either can fail on its own, so both
   * report through the notice while the page keeps working. */
  function saveState() {
    /* Every local change needs a fresh stamp: a later boot lets the disk copy
     * win ties, so a failed POST would otherwise lose settings/imports. */
    C.stampState(state, Date.now());
    var saved = writeLocal();
    pushProgress();
    renderNotice();
    return saved;
  }

  /* Another tab saved. Adopt its state only when it is newer, and never write
   * back: a storage echo would otherwise ping-pong between tabs. */
  window.addEventListener('storage', function (event) {
    if (event.key !== STATE_KEY || !event.newValue) return;
    var raw = null;
    try {
      raw = JSON.parse(event.newValue);
    } catch (err) {
      return;
    }
    /* sanitizeState() is total: anything that parses but is not a progress
     * state would become an empty state stamped now, wiping this tab. */
    if (!raw || typeof raw !== 'object' || raw.app !== C.STATE_APP ||
        raw.v !== C.STATE_VERSION) return;
    var incoming = C.sanitizeState(raw, Date.now());
    if (!(incoming.updated > state.updated)) return;
    state = incoming;
    applyTheme();
    renderNotice();
    renderPills();
    render();
  });

  function clearStoredState() {
    try { localStorage.removeItem(STATE_KEY); } catch (err) { /* ignore */ }
  }

  /* ------------------------------------------------------ session storage */
  /* Unlike progress, the session snapshot is disposable: it mirrors the
   * in-memory session so a reload can rebuild it without touching progress or
   * replaying applyAnswer. Results carry the reward as it was at answer time,
   * because mastery may have moved on since then. */
  function clearStoredSession() {
    try { sessionStorage.removeItem(SESSION_KEY); } catch (err) { /* ignore */ }
  }

  function persistSession() {
    if (!session) return;
    var snapshot = C.makeSessionSnapshot(session, elapsedMs());
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(snapshot));
    } catch (err) {
      /* Private mode or a full quota: the session still runs in memory. */
    }
  }

  /* Rebuild the session from sessionStorage. The bank is already loaded, so
   * every id can be checked against the current set; a session whose ids no
   * longer resolve is dropped rather than half-restored. */
  function restoreStoredSession() {
    var raw = null;
    var stored = null;
    try {
      stored = sessionStorage.getItem(SESSION_KEY);
      if (stored) raw = JSON.parse(stored);
    } catch (err) { clearStoredSession(); return; }
    if (stored == null) return;

    var cfg = raw && raw.cfg;
    var set = C.findSet(state, SOURCE_SETS, cfg && cfg.setId);
    if (!set) { clearStoredSession(); return; }
    var restored = C.restoreSessionSnapshot(raw, set);
    if (!restored) { clearStoredSession(); return; }
    session = restored;
  }

  /* Read the server's copy at boot. A newer (or equal) disk state wins; a 204
   * or an older copy means this browser's state is pushed immediately. */
  async function initProgress() {
    if (location.protocol === 'file:' || typeof fetch !== 'function') return;
    try {
      var response = await fetch(progressUrl(), { cache: 'no-store' });
      var path = response.headers.get('X-Progress-Path');
      if (path) PROGRESS_PATH = path;
      if (response.status === 204) {
        PERSISTENCE_MODE = 'disk';
        pushProgress();
        return;
      }
      if (response.status === 500) {
        /* The file exists but cannot be read. Keep the browser copy and let
         * the next save replace the file; do not fall back to browser mode. */
        PERSISTENCE_MODE = 'disk';
        diskUnreadable = true;
        return;
      }
      if (!response.ok) throw new Error('HTTP ' + response.status);
      var raw = await response.json();
      PERSISTENCE_MODE = 'disk';
      if (!raw || typeof raw !== 'object' || raw.app !== C.STATE_APP ||
          raw.v !== C.STATE_VERSION) {
        pushProgress();
        return;
      }
      var serverState = C.sanitizeState(raw, Date.now());
      var localUpdated = LOCAL_STATE_PRESENT ? state.updated : -Infinity;
      if (serverState.updated >= localUpdated) {
        state = serverState;
        writeLocal();
        applyTheme();
        return;
      }
      pushProgress();
    } catch (err) {
      /* Plain static server or file://: keep working from localStorage. */
      PERSISTENCE_MODE = 'browser';
      diskPushFailed = false;
    }
  }

  /* ------------------------------------------------------------ theming */
  /* The top-bar button shows the current theme: half-filled circle for the
   * automatic (system) setting, a sun for light and a moon for dark. Its label
   * names both the current setting and what a click will switch to. */
  function updateThemeToggle() {
    var button = document.getElementById('theme-toggle');
    if (!button) return;
    var theme = state.settings.theme || 'auto';
    var symbol = theme === 'light' ? '☀' : (theme === 'dark' ? '☾' : '◐');
    var icon = document.getElementById('theme-toggle-icon');
    if (icon) icon.textContent = symbol;
    else button.textContent = symbol;
    var label = 'Theme: ' + theme + ' — switch to ' + C.nextTheme(theme);
    button.setAttribute('aria-label', label);
    button.setAttribute('title', label);
  }

  function applyTheme() {
    document.documentElement.setAttribute('data-theme', state.settings.theme || 'auto');
    updateThemeToggle();
  }

  /* Quick toggle: auto -> light -> dark -> auto. The Settings select goes
   * through applyTheme too, so both controls always agree. */
  (function () {
    var button = document.getElementById('theme-toggle');
    if (!button) return;
    button.addEventListener('click', function () {
      state.settings.theme = C.nextTheme(state.settings.theme || 'auto');
      applyTheme();
      var select = document.getElementById('theme');
      if (select) select.value = state.settings.theme;
      saveState();
    });
  })();

  /* ------------------------------------------------------ feedback effects */
  /* A correct answer is rewarded on three channels that agree with each other:
   * the card pulses (a warmer second ring once a streak is running), sparks
   * burst from the verdict icon, and a synthesised chime lands — brighter for a
   * first-time correct than for a repeat, with a note added every few of a
   * run. A miss keeps the single shake and the low two-tone, so the pair stays
   * legible as opposites.
   *
   * Audio is WebAudio, so no assets ship and nothing plays until the answer
   * click (a user gesture), which is also what autoplay policy wants. Settings
   * can mute the sound; prefers-reduced-motion skips every animation and the
   * spark layer, and the textual reward is identical either way. */
  var audioCtx = null;
  var hasAudioCtx = false;

  function audio() {
    if (hasAudioCtx) return audioCtx;
    hasAudioCtx = true;
    var Ctor = window.AudioContext || window.webkitAudioContext;
    try { audioCtx = Ctor ? new Ctor() : null; } catch (err) { audioCtx = null; }
    return audioCtx;
  }

  /* One enveloped note; `at` is an absolute AudioContext time. */
  function note(ctx, freq, at, dur, type, peak) {
    var osc = ctx.createOscillator();
    var gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, at);
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(peak, at + 0.012);
    gain.gain.setValueAtTime(peak, at + dur - 0.05);
    gain.gain.linearRampToValueAtTime(0, at + dur);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(at);
    osc.stop(at + dur + 0.02);
  }

  /* How many extra notes a running streak earns. Capped at three: a long run
   * should feel good, not turn every answer into a fanfare. */
  function streakNotes(streak) {
    if (streak >= 8) return 3;
    if (streak >= 5) return 2;
    if (streak >= 3) return 1;
    return 0;
  }

  function playVerdict(reward) {
    if (!state.settings.sound) return;
    var ctx = audio();
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume();
    var at = ctx.currentTime + 0.01;
    if (!reward.correct) {
      note(ctx, 196, at, 0.17, 'square', 0.05);
      note(ctx, 147, at + 0.13, 0.22, 'square', 0.05);
      return;
    }
    note(ctx, 660, at, 0.12, 'sine', 0.08);
    note(ctx, 990, at + 0.11, 0.16, 'sine', 0.08);
    /* A first-time correct is the one that pays full mastery, so it lands an
     * octave above the repeat coin: the ear separates "new" from "again"
     * without reading the chip. */
    if (reward.coin === 'new') note(ctx, 1320, at + 0.22, 0.20, 'triangle', 0.05);
    var extra = streakNotes(reward.streak);
    if (extra >= 1) note(ctx, 1188, at + 0.30, 0.14, 'sine', 0.06);
    if (extra >= 2) note(ctx, 1320, at + 0.40, 0.16, 'sine', 0.06);
    if (extra >= 3) note(ctx, 1584, at + 0.52, 0.30, 'sine', 0.05);
  }

  function reduceMotion() {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  /* Sparks thrown from the verdict icon. DOM nodes rather than a canvas: a
   * dozen spans for under a second cost nothing, inherit the theme's colours
   * through CSS variables, and leave no resize or DPR handling behind. */
  function burst(anchor, count) {
    if (reduceMotion() || !anchor || !anchor.isConnected) return;
    var rect = anchor.getBoundingClientRect();
    var layer = document.createElement('div');
    layer.className = 'burst';
    layer.setAttribute('aria-hidden', 'true');
    var cx = rect.left + rect.width / 2;
    var cy = rect.top + rect.height / 2;
    for (var i = 0; i < count; i++) {
      var dot = document.createElement('span');
      var angle = (Math.PI * 2 * i) / count + Math.random() * 0.5;
      var dist = 34 + Math.random() * 54;
      var size = 4 + Math.random() * 4;
      dot.className = 'spark spark-' + (i % 3);
      dot.style.left = cx + 'px';
      dot.style.top = cy + 'px';
      dot.style.width = size + 'px';
      dot.style.height = size + 'px';
      dot.style.setProperty('--dx', Math.cos(angle) * dist + 'px');
      dot.style.setProperty('--dy', (Math.sin(angle) * dist - 12) + 'px');
      dot.style.setProperty('--fall', Math.round(8 + Math.random() * 28) + 'px');
      dot.style.setProperty('--rot', (Math.random() * 240 - 120) + 'deg');
      dot.style.animationDelay = (i % 4) * 12 + 'ms';
      layer.appendChild(dot);
    }
    document.body.appendChild(layer);
    window.setTimeout(function () {
      if (layer.parentNode) layer.parentNode.removeChild(layer);
    }, 1100);
  }

  /* The mastery total counts up instead of appearing, so the reward reads as a
   * change rather than as a static label. */
  function countUp(el, from, to, suffix) {
    if (!el) return;
    el.textContent = from + suffix;
    if (reduceMotion() || from === to) { el.textContent = to + suffix; return; }
    var start = null;
    var span = 420;
    function step(ts) {
      if (start == null) start = ts;
      var t = Math.min(1, (ts - start) / span);
      var eased = 1 - Math.pow(1 - t, 3);
      el.textContent = Math.round(from + (to - from) * eased) + suffix;
      if (t < 1) window.requestAnimationFrame(step);
    }
    window.requestAnimationFrame(step);
  }

  /* The header repeats the live mastery total, so it animates the same way as
   * the reward line and changes colour for the direction of the answer. A
   * restored answer passes animate=false: it shows the recorded totals at
   * once instead of replaying the count-up. */
  function updatePracticeStatus(result, streak, animate) {
    var animated = animate !== false;
    var view = document.getElementById('practice-view');
    if (view) {
      view.setAttribute('data-mood',
        !result.correct ? 'wrong' : (streak >= 3 ? 'streak' : 'right'));
    }
    var chip = document.getElementById('mastery-pill');
    if (chip) {
      chip.classList.remove('is-up', 'is-down');
      if (animated) {
        void chip.offsetWidth;
        if (result.pointsDelta > 0) chip.classList.add('is-up');
        else if (result.pointsDelta < 0) chip.classList.add('is-down');
      }
    }
    var masteryValue = document.getElementById('mastery-pill-value');
    if (animated) {
      countUp(masteryValue, result.pointsBefore, result.pointsAfter, '%');
    } else if (masteryValue) {
      masteryValue.textContent = result.pointsAfter + '%';
    }
    var run = document.getElementById('streak-chip');
    if (!run) return;
    if (streak >= 2) {
      var value = document.getElementById('streak-value');
      if (value) value.textContent = streak;
      run.hidden = false;
      run.classList.toggle('hot', streak >= 5);
      if (animated) {
        run.classList.remove('pop');
        void run.offsetWidth;
        run.classList.add('pop');
      }
    } else {
      run.hidden = true;
    }
  }

  /* The results ring fills from empty to the session score; the number and the
   * conic-gradient share one eased clock so they cannot disagree. */
  function animateScore(percent) {
    var ring = document.getElementById('score-ring');
    var value = document.getElementById('score-value');
    if (!ring || !value) return;
    if (reduceMotion()) {
      ring.style.setProperty('--pct', percent);
      value.textContent = percent + '%';
      return;
    }
    var start = null;
    var span = 720;
    function step(ts) {
      if (start == null) start = ts;
      var t = Math.min(1, (ts - start) / span);
      var eased = 1 - Math.pow(1 - t, 3);
      var shown = Math.round(percent * eased);
      ring.style.setProperty('--pct', shown);
      value.textContent = shown + '%';
      if (t < 1) window.requestAnimationFrame(step);
      else ring.classList.add('done');
    }
    window.requestAnimationFrame(step);
  }

  /* A finished session gets a short rising chord; it only plays for a solid
   * score and only when sound is on, so a weak run stays quiet. */
  function playResults(percent) {
    if (!state.settings.sound || percent < 70) return;
    var ctx = audio();
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume();
    var at = ctx.currentTime + 0.05;
    var chord = [523.25, 659.25, 783.99];
    for (var i = 0; i < chord.length; i++) {
      note(ctx, chord[i], at + i * 0.09, 0.34, 'sine', 0.055);
    }
    if (percent >= 100) note(ctx, 1046.5, at + 0.3, 0.4, 'triangle', 0.05);
  }

  /* The card carries the effect class for one animation; showQuestion resets
   * the card's className, so the same node replays it on the next question. */
  function flashCard(reward) {
    var card = document.getElementById('qcard');
    if (!card) return;
    card.classList.remove('fx-correct', 'fx-wrong', 'fx-streak');
    if (!reward.correct) { card.classList.add('fx-wrong'); return; }
    card.classList.add('fx-correct');
    if (reward.streak >= 3) card.classList.add('fx-streak');
  }

  /* One call for the whole reward, so the three channels cannot drift apart:
   * card pulse, spark burst, chime — each scaled to what the answer was worth. */
  function celebrate(reward, pointsBefore) {
    flashCard(reward);
    playVerdict(reward);
    if (!reward.correct) return;
    var count = reward.coin === 'new' ? 16 : 10;
    if (reward.streak >= 5) count += 6;
    else if (reward.streak >= 3) count += 3;
    burst(document.querySelector('#feedback .verdict .icon'), count);
    countUp(document.getElementById('mastery-now'), pointsBefore, reward.pointsAfter, '%');
  }

  /* ------------------------------------------------------------ data load */
  /* A set is a directory under questions/. questions/index.json names the
   * directories; each one has an index.json naming its unit files. Every error
   * is prefixed with the path it came from. */
  function fetchJSON(url) {
    return fetch(url, { cache: 'no-store' }).then(function (response) {
      if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + response.statusText);
      return response.text();
    }).then(function (text) {
      try {
        return JSON.parse(text);
      } catch (err) {
        throw new Error('invalid JSON: ' + err.message);
      }
    });
  }

  function fetchUnit(name, file, folderUrl) {
    return fetchJSON(new URL(file, folderUrl)).then(function (raw) {
      return { file: name + '/' + file, raw: raw };
    }).catch(function (err) {
      return { file: name + '/' + file, error: err.message };
    });
  }

  /* Read one set directory: its index.json, then every unit it lists. A bad
   * unit is reported and dropped; a bad directory index drops the whole set. */
  async function loadFolder(name, indexUrl, build, given) {
    var folderUrl = new URL(name + '/', indexUrl);
    var descriptor = given;
    if (!descriptor) {
      try {
        descriptor = await fetchJSON(new URL('index.json', folderUrl));
      } catch (err) {
        return { set: null, errors: [name + '/index.json: ' + err.message] };
      }
    }

    var folder;
    try {
      folder = C.normalizeFolder(descriptor, name);
    } catch (err) {
      return { set: null, errors: [name + '/index.json: ' + err.message] };
    }

    var entries = await Promise.all(folder.units.map(function (file) {
      return fetchUnit(name, file, folderUrl);
    }));
    var built = (build || C.buildSet)(folder, entries);
    return { set: built.set, errors: built.errors };
  }

  async function loadBank() {
    SOURCE_SETS = [];
    LOAD_ERRORS = [];
    await Promise.all([loadInbox(), loadOverview()]);
    var indexUrl = new URL(BANK_URL, location.href);
    var index;
    try {
      index = await fetchJSON(indexUrl);
    } catch (err) {
      var message = 'Could not read ' + indexUrl.pathname + ': ' + err.message;
      if (location.protocol === 'file:') {
        message += ' Most browsers block reading local JSON from file://; ' +
          'serve the repository with ./qt and open /app/.';
      }
      LOAD_ERRORS.push(message);
      return;
    }
    if (!index || typeof index !== 'object' || Array.isArray(index) ||
        !Array.isArray(index.sets)) {
      LOAD_ERRORS.push('questions/index.json must be an object with a "sets" array of ' +
        'set directory names.');
      return;
    }

    var names = [];
    index.sets.forEach(function (value) {
      var name = typeof value === 'string' ? value.trim() : '';
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
        LOAD_ERRORS.push('questions/index.json: ' + JSON.stringify(value) +
          ' is not a set directory name.');
        return;
      }
      names.push(name);
    });

    var results = await Promise.all(names.map(function (name) {
      return loadFolder(name, indexUrl);
    }));
    var seen = {};
    results.forEach(function (result, i) {
      LOAD_ERRORS = LOAD_ERRORS.concat(result.errors);
      if (!result.set) return;
      if (seen[result.set.id]) {
        LOAD_ERRORS.push(names[i] + ': duplicate set id "' + result.set.id +
          '" (already loaded from another directory).');
        return;
      }
      seen[result.set.id] = true;
      SOURCE_SETS.push(result.set);
    });
  }

  /* The inbox lives apart from the bank, in inbox/ at the top of the
   * repository: index.json names its unit files like a set folder does (the
   * title and id may be left out), responses.json holds the answers and
   * overview.json the brief. Every file is optional; a missing one is quiet. */
  async function fetchOptional(url) {
    var response = await fetch(url, { cache: 'no-store' });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('HTTP ' + response.status);
    var text = await response.text();
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new Error('invalid JSON: ' + err.message);
    }
  }

  async function loadInbox() {
    INBOX_SETS = [];
    INBOX_RESPONSES = {};
    var base = new URL(INBOX_URL, location.href);
    var descriptor;
    try {
      descriptor = await fetchOptional(new URL('index.json', base));
    } catch (err) {
      LOAD_ERRORS.push('inbox/index.json: ' + err.message);
      return;
    }
    if (!descriptor) return;
    if (descriptor && typeof descriptor === 'object' && !Array.isArray(descriptor) &&
        !descriptor.title) descriptor.title = 'Inbox';
    var stored = {};
    try {
      stored = (await fetchOptional(new URL('responses.json', base))) || {};
    } catch (err) {
      LOAD_ERRORS.push('inbox/responses.json: ' + err.message);
    }
    var result = await loadFolder('inbox', new URL('../', base), C.buildInboxSet, descriptor);
    LOAD_ERRORS = LOAD_ERRORS.concat(result.errors);
    if (!result.set) return;
    INBOX_SETS.push(result.set);
    INBOX_RESPONSES[result.set.id] = C.responsesFor(result.set, stored);
  }

  async function loadOverview() {
    OVERVIEW = null;
    try {
      var raw = await fetchOptional(new URL('overview.json', new URL(INBOX_URL, location.href)));
      if (raw) OVERVIEW = C.normalizeOverview(raw);
    } catch (err) {
      LOAD_ERRORS.push('inbox/overview.json: ' + err.message);
    }
  }

  /* Without the server (plain static hosting or file://) answers stay in this
   * browser; they are laid over whatever responses.json the bank holds. */
  function readLocalResponses() {
    try {
      var raw = JSON.parse(localStorage.getItem(INBOX_KEY) || '{}');
      return raw && typeof raw === 'object' ? raw : {};
    } catch (err) {
      return {};
    }
  }

  function overlayLocalResponses() {
    if (PERSISTENCE_MODE === 'disk') return;
    var local = readLocalResponses();
    INBOX_SETS.forEach(function (set) {
      var mine = C.responsesFor(set, { responses: local[set.id] || {} });
      Object.keys(mine).forEach(function (id) { INBOX_RESPONSES[set.id][id] = mine[id]; });
    });
  }

  function noticeHTML() {
    var html = '';
    if (LOAD_ERRORS.length) {
      html += '<div class="warnbox"><b>Question data problems</b><ul>' +
        LOAD_ERRORS.map(function (error) { return '<li>' + esc(error) + '</li>'; }).join('') +
        '</ul><p class="small">Edit <code>questions/index.json</code> and the files it lists. ' +
        '<a href="#/format">See the format</a>.</p></div>';
    }
    if (localWriteFailed) {
      html += '<div class="warnbox"><b>Progress could not be saved in this browser</b>' +
        '<p>Browser storage is full or blocked, so answers may be lost on reload. ' +
        'Export your progress from <a href="#/settings">Settings</a>, then free up storage.</p></div>';
    }
    if (PERSISTENCE_MODE === 'disk' && diskPushFailed) {
      html += '<div class="warnbox"><b>Disk mirror failed</b>' +
        '<p>Progress is saved in this browser only; the server mirror did not accept ' +
        'the last write.</p></div>';
    }
    if (PERSISTENCE_MODE === 'disk' && diskUnreadable) {
      html += '<div class="warnbox"><b>Progress file could not be read</b>' +
        '<p>The server could not read the progress file, so your browser copy is safe ' +
        'and in use. The next save replaces the unreadable file after keeping it as ' +
        '<code>.bak</code>. You can repair it now in ' +
        '<a href="#/settings">Settings → Progress data</a>.</p></div>';
    }
    return html;
  }

  function renderNotice() {
    if (noticeEl) noticeEl.innerHTML = noticeHTML();
  }

  /* ------------------------------------------------------------ chrome */
  /* Archived sets keep their review dates, but only active sets drive the
   * global due counters; the Archive page still shows each set's own due. */
  /* { total, archived }: due questions in every set you can review, and how
   * many of them are in archived sets (they keep Review in the Archive). */
  function dueNow(now) {
    return C.dueCounts(state, SOURCE_SETS, now || Date.now());
  }

  /* A line under a due figure saying how much of it is in the Archive
   * ("12 in the Archive", "all in the Archive"), or nothing. */
  function archivedDueNote(due) {
    return due.archived
      ? '<span class="due-where">' + (due.archived === due.total ? 'all' : due.archived) +
        ' in the Archive</span>'
      : '';
  }

  function renderPills() {
    var sets = C.allSets(state, SOURCE_SETS);
    if (!pillsEl) return;
    if (!sets.length) {
      pillsEl.innerHTML = '';
      return;
    }
    var stats = C.overallStats(state, sets);
    var due = dueNow();
    pillsEl.innerHTML =
      '<span class="pill" title="Questions answered at least once">' +
        stats.seen + '/' + stats.bankSize + ' seen</span>' +
      '<span class="pill" title="Questions answered right on the first attempt">' +
        stats.accuracy + '% right</span>' +
      (stats.streak ? '<span class="pill" title="Consecutive days with practice">' +
        plural(stats.streak, 'day') + ' streak</span>' : '') +
      (due.total ? '<span class="pill" title="Due for spaced review' +
        (due.archived ? ', ' + due.archived + ' of them in archived sets' : '') + '">↻ ' +
        due.total + ' due</span>' : '');
  }

  function setActiveNav(route) {
    /* Practice, the browser and search belong to the list their set is on: the
     * set list, or the Archive for an archived set. */
    var path = route.path;
    var active = path;
    if (path === '/practice' || path === '/browse') {
      active = homeOf(route.params.get('set') || '').route;
    } else if (path === '/search') {
      active = searchHome(route.params.get('archived') === '1').route;
    } else if (path === '/inbox' || path === '/overview') {
      active = '/';
    }
    $$('#nav a').forEach(function (link) {
      if (link.getAttribute('data-route') === active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
  }

  function stopTimer() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  /* The session clock measures answering time: it runs while a question is
   * open and stops the moment the answer is graded, so reading the explanation
   * never counts. `elapsed` holds the accumulated milliseconds. */
  function elapsedMs() {
    if (!session) return 0;
    return session.elapsed + (session.runningSince ? Date.now() - session.runningSince : 0);
  }

  function paintTimer() {
    var el = document.getElementById('timer');
    if (!el) return;
    var paused = !(session && session.runningSince);
    el.textContent = (paused ? '⏸ ' : '') + fmtTime(elapsedMs());
    el.classList.toggle('is-paused', paused);
    el.title = paused
      ? (session && session.checked ? 'Paused while you review this answer'
        : 'Paused while the tab is hidden')
      : 'Time spent answering';
  }

  function resumeTimer() {
    if (!session || session.runningSince || document.hidden) return;
    session.runningSince = Date.now();
    stopTimer();
    paintTimer();
    timer = setInterval(paintTimer, 1000);
  }

  function pauseTimer() {
    if (session && session.runningSince) {
      session.elapsed += Date.now() - session.runningSince;
      session.runningSince = null;
    }
    stopTimer();
    paintTimer();
    /* Pausing is a natural save point: it also covers a reload while the tab
     * is hidden or the session is being left. */
    if (session) persistSession();
  }

  /* Answering time stops while the tab is hidden. On return it resumes only
   * while an unanswered question is open; reading feedback stays paused. */
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      pauseTimer();
      return;
    }
    if (parseHash().path === '/practice' && session &&
        session.index < session.questions.length && !session.checked) {
      resumeTimer();
    }
  });

  /* A reload or a closed tab does not fire visibilitychange in every browser;
   * pagehide is the reliable last chance to bank the answering time. */
  window.addEventListener('pagehide', function () {
    pauseTimer();
  });

  /* ------------------------------------------------------------ routing */
  /* Every screen names itself in the tab, the history list and to screen
   * readers: "Practice · <set> — Question Trainer". */
  function setPageTitle(parts) {
    document.title = C.pageTitle(parts);
  }

  function parseHash() {
    var raw = location.hash.replace(/^#/, '') || '/';
    var cut = raw.indexOf('?');
    return {
      path: cut < 0 ? raw : raw.slice(0, cut),
      params: new URLSearchParams(cut < 0 ? '' : raw.slice(cut + 1))
    };
  }

  function render() {
    pauseTimer();
    var route = parseHash();
    var hash = location.hash;
    var routeChanged = lastRenderedHash !== null && hash !== lastRenderedHash;
    lastRenderedHash = hash;
    /* A hash navigation swaps the whole page under an unchanged document, so
     * a keyboard or screen-reader user would otherwise be left on a control
     * that no longer exists. Land on the main landmark before painting. */
    if (routeChanged) {
      var main = document.getElementById('main');
      if (main) main.focus({ preventScroll: true });
    }
    setActiveNav(route);
    renderNotice();
    renderPills();

    /* Leaving practice abandons the finished session so the same link starts
     * a fresh one next time. Its sessionStorage copy goes with it. */
    if (route.path !== '/practice' && session && session.index >= session.questions.length) {
      session = null;
      clearStoredSession();
    }

    if (route.path === '/archive') renderArchive();
    else if (route.path === '/stats') renderStats();
    else if (route.path === '/settings') renderSettings(route);
    else if (route.path === '/format') renderFormat();
    else if (route.path === '/practice') renderPractice(route.params);
    else if (route.path === '/browse') renderBrowse(route.params);
    else if (route.path === '/search') renderSearch(route.params);
    else if (route.path === '/inbox') renderInbox(route.params);
    else if (route.path === '/overview') renderOverview();
    else renderHome(route.params);
    if (routeChanged) {
      appEl.classList.remove('view-in');
      void appEl.offsetWidth;
      appEl.classList.add('view-in');
      window.scrollTo(0, 0);
    }
  }

  /* ------------------------------------------------------------ home */
  function practiceHref(setId, unitId, mode) {
    var href = '#/practice?set=' + encodeURIComponent(setId);
    if (unitId) href += '&unit=' + encodeURIComponent(unitId);
    if (mode) href += '&mode=' + mode;
    return href;
  }

  function browseHref(setId, unitId, questionId) {
    var href = '#/browse?set=' + encodeURIComponent(setId);
    if (unitId) href += '&unit=' + encodeURIComponent(unitId);
    if (questionId) href += '&q=' + encodeURIComponent(questionId);
    return href;
  }

  /* Where a set's screens go back to: the Archive for an archived set (that is
   * where its Practice, Review and Browse were opened), else the set list. */
  function homeOf(setId) {
    return state && state.archived && state.archived[setId]
      ? { route: '/archive', href: '#/archive', back: '← Archive', label: 'Back to the Archive' }
      : { route: '/', href: '#/', back: '← Sets', label: 'Back to sets' };
  }

  /* One unit inside a set card: its mastery and coverage, what is due, and the
   * same three options a set has. */
  function unitRowHTML(row, archived) {
    var meta = metaText(row, true);
    return '<li class="unit-row">' +
      '<div class="unit-head"><b>' + esc(row.title) + '</b>' +
        (row.due ? '<span class="tag due">' + row.due + ' due</span>' : '') + '</div>' +
      '<div class="bar unit-bar tier-' + row.tier.key + '" title="' + row.points +
        '% mastery"><i style="width:' + row.points + '%"></i></div>' +
      '<div class="meta small">' + meta + '</div>' +
      '<div class="row unit-actions">' +
        '<a class="btn btn-sm btn-primary" href="' + practiceHref(row.setId, row.id, null) +
          '">Practice</a>' +
        '<a class="btn btn-sm" href="' + practiceHref(row.setId, row.id, 'review') +
          '">Review</a>' +
        '<a class="btn btn-sm" href="' + browseHref(row.setId, row.id, null) +
          '">Browse</a>' +
        (archived ? '' : '<button type="button" class="btn btn-ghost btn-sm" ' +
          'data-archive-unit="' + esc(row.id) + '" data-set="' + esc(row.setId) +
          '">Archive</button>') +
      '</div></li>';
  }

  /* A set card is a long row, not a tile. A set made of several units also gets
   * a units panel on its right, each unit carrying its own three options. */
  function setCard(row) {
    var tier = row.tier;
    var multi = row.units > 1;
    var due = row.due ? '<span class="tag due">' + row.due + ' due</span>' : '';
    return '<article class="card set-card" data-units="' + row.units + '"' +
      (multi ? ' data-multi="1"' : '') + '>' +
      '<div class="set-main">' +
        '<div class="spread"><h3>' + esc(row.title) + '</h3>' +
          '<span class="row">' +
            '<span class="tag ' + tier.key + '">' + tier.label + '</span>' +
            (multi ? '<span class="tag units">' + plural(row.units, 'unit') + '</span>' : '') +
          '</span></div>' +
        (row.description ? '<p class="muted small">' + esc(row.description) + '</p>' : '') +
        '<div class="bar tier-' + tier.key + '"><i style="width:' + row.points + '%"></i></div>' +
        '<div class="meta">' + metaText(row) + (due ? ' ' + due : '') + '</div>' +
        '<div class="row set-actions">' +
          '<a class="btn btn-sm btn-primary" href="' + practiceHref(row.id, null, null) +
            '">Practice</a>' +
          '<a class="btn btn-sm" href="' + practiceHref(row.id, null, 'review') +
            '">Review</a>' +
          '<a class="btn btn-sm" href="' + browseHref(row.id, null, null) +
            '">Browse</a>' +
          '<button type="button" class="btn btn-ghost btn-sm" data-archive="' + esc(row.id) +
            '">Archive</button>' +
        '</div>' +
      '</div>' +
      (multi
        ? '<div class="set-units"><h4>Units</h4><ul class="unit-list">' +
          row.unitRows.map(function (unitRow) { return unitRowHTML(unitRow); }).join('') +
          '</ul></div>'
        : '') +
      '</article>';
  }

  function bindArchiveButtons(root) {
    $$('[data-archive]', root || appEl).forEach(function (button) {
      button.addEventListener('click', function () {
        archiveSet(button.getAttribute('data-archive'));
      });
    });
    $$('[data-archive-unit]', root || appEl).forEach(function (button) {
      button.addEventListener('click', function () {
        archiveUnit(button.getAttribute('data-set'), button.getAttribute('data-archive-unit'));
      });
    });
  }

  function archiveSet(setId) {
    var set = C.findSet(state, SOURCE_SETS, setId);
    if (!set) return;
    if (!window.confirm('Archive "' + set.title + '"? You can restore it from the Archive page.')) {
      return;
    }
    /* activeSets() hides archived units, but the snapshot should keep the set's
     * original unit order, so hand archiveSet the unfiltered copy when one is
     * available. A local copy wins over the source, matching activeSets(). */
    var full = state.local[setId] || sourceSet(setId) || set;
    C.archiveSet(state, full, Date.now());
    if (!saveState()) {
      window.alert('The archive could not be saved because browser storage is full.');
    }
    render();
  }

  function archiveUnit(setId, unitId) {
    var set = C.findSet(state, SOURCE_SETS, setId);
    var unit = set ? C.unitOf(set, unitId) : null;
    if (!unit) return;
    if (!window.confirm('Archive the unit "' + unit.title + '" of ' + set.title +
        '? You can restore it from the Archive page.')) {
      return;
    }
    C.archiveUnit(state, set, unit, Date.now());
    if (!saveState()) {
      window.alert('The archive could not be saved because browser storage is full.');
    }
    render();
  }

  /* Paint only the set list, its count and the no-match state from the rows
   * the controls filter. The search input itself is never replaced, so it
   * keeps focus and the caret while typing. */
  function renderSetRows(activeRows) {
    var list = document.getElementById('set-rows');
    if (!list) return;
    var rows = C.sortSetRows(C.filterSetRows(activeRows, homeQuery), homeSort);
    list.innerHTML = rows.map(setCard).join('');
    syncHomeHash();

    var count = document.getElementById('set-list-count');
    if (count) {
      var unitCount = rows.reduce(function (n, row) { return n + row.units; }, 0);
      var heading = homeQuery
        ? rows.length + ' of ' + plural(activeRows.length, 'set') + ' shown'
        : (unitCount !== rows.length
          ? plural(rows.length, 'set') + ' · ' + plural(unitCount, 'unit')
          : plural(rows.length, 'set'));
      count.textContent = ' · ' + heading;
    }

    var empty = document.getElementById('set-empty');
    if (empty) {
      empty.hidden = rows.length > 0;
      empty.innerHTML = rows.length ? '' :
        '<p>No sets match “' + esc(homeQuery) + '”.</p>' +
        '<button type="button" class="btn btn-sm" id="clear-filter">Clear</button>';
      var clear = document.getElementById('clear-filter');
      if (clear) clear.addEventListener('click', function () {
        homeQuery = '';
        var input = document.getElementById('set-filter');
        if (input) { input.value = ''; input.focus(); }
        renderSetRows(activeRows);
      });
    }

    bindArchiveButtons(list);
  }

  /* Keep the filter and sort in the address without a hashchange, like
   * Search: the list repaints in place and the input keeps focus. */
  function syncHomeHash() {
    var hash = C.setListHash(homeQuery, homeSort);
    var current = location.hash || '#/';
    if (current === hash) return;
    history.replaceState(null, '', hash);
    lastRenderedHash = location.hash;
  }

  function bindHomeControls(activeRows) {
    var input = document.getElementById('set-filter');
    if (input) input.addEventListener('input', function (event) {
      homeQuery = event.target.value;
      renderSetRows(activeRows);
    });
    var select = document.getElementById('set-sort');
    if (select) select.addEventListener('change', function (event) {
      homeSort = C.setSortOf(event.target.value);
      renderSetRows(activeRows);
    });
  }

  function renderHome(params) {
    setPageTitle(['Sets']);
    /* An address that names a filter or a sort wins; a bare one keeps what
     * the list showed last. */
    if (params && (params.has('q') || params.has('sort'))) {
      homeQuery = params.get('q') || '';
      homeSort = C.setSortOf(params.get('sort'));
    }
    var active = C.activeSets(state, SOURCE_SETS);
    var archived = C.archivedSets(state);
    var all = C.allSets(state, SOURCE_SETS);
    var now = Date.now();
    var allRows = C.allSetStats(state, all, now);
    var stats = C.statsFromRows(state, allRows, now);
    var due = dueNow(now);
    var rows = active.map(function (set) { return C.setStats(state, set, now); });

    var html = overviewStripHTML() + '<div class="hero">' +
      '<div class="card"><h1>Question Trainer</h1>' +
      '<p class="muted">Pick one question set and work through it. A set is a folder of one ' +
      'or more units; practice it whole or one unit at a time. Every session stays inside ' +
      'that set; there is no mixed practice. Correct answers build mastery, ' +
      'spaced review brings questions back, and finished sets or units can be archived.</p>' +
      '</div>' +
      '<div class="card"><div class="statgrid">' +
        '<div class="stat"><b>' + stats.seen + '<span class="muted">/' +
          stats.bankSize + '</span></b><span>questions seen</span></div>' +
        '<div class="stat"><b>' + stats.accuracy + '%</b><span>first-try correct</span></div>' +
        '<div class="stat"><b>' + stats.mastered + '</b><span>sets mastered</span></div>' +
        '<div class="stat"><b>' + due.total + '</b><span>due for review' +
          archivedDueNote(due) + '</span></div>' +
      '</div></div></div>';
    if (!overviewOn()) html += inboxCardsHTML();

    if (rows.length) {
      var sorts = [
        { value: 'index', label: 'Index order' },
        { value: 'title', label: 'Title A–Z' },
        { value: 'mastery', label: 'Mastery' },
        { value: 'due', label: 'Most due' }
      ];
      html += '<section class="set-list">' +
        '<h2>Question sets<span id="set-list-count" aria-live="polite"></span></h2>' +
        '<div class="set-tools">' +
          '<label class="set-search"><span class="sr-only">Filter sets</span>' +
            '<input type="search" id="set-filter" placeholder="Filter sets" value="' +
              esc(homeQuery) + '" autocomplete="off" spellcheck="false"></label>' +
          '<label class="set-sort">Sort sets <select id="set-sort">' +
            sorts.map(function (option) {
              return '<option value="' + option.value + '"' +
                (homeSort === option.value ? ' selected' : '') + '>' +
                option.label + '</option>';
            }).join('') +
          '</select></label>' +
          '<a class="btn btn-sm" href="#/search" title="Find questions in every set">' +
            'Search questions</a>' +
        '</div>' +
        '<div class="sets" id="set-rows"></div>' +
        '<div class="set-empty" id="set-empty" hidden></div>' +
        '</section>';
    } else {
      html += '<div class="card home-empty"><h2>' +
        (archived.length ? 'All sets are archived' : 'No question sets loaded') + '</h2>' +
        '<p class="muted">' + (archived.length
          ? 'Practice and review them in the Archive' + (due.archived
            ? ': ' + plural(due.archived, 'question') + ' due there now'
            : '') + ', or restore a set to put it back here.'
          : 'Add your sets to <code>questions/index.json</code>, then reload the page. ' +
            'The format is on the <a href="#/format">format page</a>.') + '</p>' +
        (archived.length ? '<p class="row"><a class="btn btn-primary" href="#/archive">' +
          'Open Archive</a>' + (Object.keys(state.archived || {}).length
            ? '<a class="btn" href="' + searchHref('', true) + '">Search questions</a>'
            : '') + '</p>' : '') +
        '</div>';
    }

    appEl.innerHTML = html;
    if (rows.length) {
      renderSetRows(rows);
      bindHomeControls(rows);
    }
  }

  /* ------------------------------------------------------------ search */
  /* Matches past this many are counted but not listed. */
  var SEARCH_LIMIT = 200;

  function matchCount(n) { return n + (n === 1 ? ' match' : ' matches'); }

  function searchHref(query, withArchived) {
    var parts = [];
    if (query) parts.push('q=' + encodeURIComponent(query));
    if (withArchived) parts.push('archived=1');
    return '#/search' + (parts.length ? '?' + parts.join('&') : '');
  }

  /* Where a search goes back to: the Archive when it takes in archived sets
   * (it was opened there, or they were ticked in), the set list otherwise. */
  function searchHome(withArchived) {
    return withArchived
      ? { route: '/archive', href: '#/archive', back: '← Archive' }
      : { route: '/', href: '#/', back: '← Sets' };
  }

  /* One question search over every active set, from the Sets screen, or over
   * the archived sets too (opened from the Archive, or ticked in). Each match
   * opens the question in Browse. The query and the tick live in the hash, so
   * Back from Browse returns to the same results. */
  function renderSearch(params) {
    var query = params.get('q') || '';
    var withArchived = params.get('archived') === '1';
    var home = searchHome(withArchived);
    setPageTitle(query ? ['Search', query] : ['Search']);
    appEl.innerHTML =
      '<div class="search-view">' +
        '<div class="prac-head">' +
          '<a class="btn btn-ghost btn-sm" id="search-back" href="' + home.href + '">' +
            home.back + '</a>' +
          '<h1 class="head-title">Search questions</h1>' +
        '</div>' +
        '<div class="set-tools">' +
          '<label class="set-search"><span class="sr-only">Search every set</span>' +
            '<input type="search" id="question-search" placeholder="Search every set" ' +
              'value="' + esc(query) + '" autocomplete="off" spellcheck="false"></label>' +
          '<label class="set-sort"><input type="checkbox" id="search-archived"' +
            (withArchived ? ' checked' : '') + '> Archived sets too</label>' +
        '</div>' +
        '<p class="small muted" id="search-count" aria-live="polite"></p>' +
        '<div id="search-results"></div>' +
      '</div>';
    paintSearch(query, withArchived);
    var input = document.getElementById('question-search');
    var archivedBox = document.getElementById('search-archived');
    function update() {
      var value = input.value;
      var archived = archivedBox.checked;
      var hash = searchHref(value.trim() ? value : '', archived);
      /* Repaint in place so the input keeps focus; the hash follows quietly. */
      if (location.hash !== hash) {
        history.replaceState(null, '', hash);
        lastRenderedHash = location.hash;
      }
      var back = document.getElementById('search-back');
      var target = searchHome(archived);
      if (back) {
        back.setAttribute('href', target.href);
        back.textContent = target.back;
      }
      setActiveNav(parseHash());
      setPageTitle(value.trim() ? ['Search', value.trim()] : ['Search']);
      paintSearch(value, archived);
    }
    input.addEventListener('input', update);
    archivedBox.addEventListener('change', update);
    if (!query) input.focus({ preventScroll: true });
  }

  function paintSearch(query, withArchived) {
    var count = document.getElementById('search-count');
    var list = document.getElementById('search-results');
    if (!count || !list) return;
    var sets = C.searchSets(state, SOURCE_SETS, withArchived);
    var archivedIds = state.archived || {};
    var found = C.searchQuestions(state, sets, query, SEARCH_LIMIT);
    if (!query.trim()) {
      var archivedCount = sets.filter(function (set) { return !!archivedIds[set.id]; }).length;
      count.textContent = 'Type to search the questions, passages, choices and ' +
        'explanations of ' + (withArchived
          ? plural(sets.length - archivedCount, 'active set') + ' and ' +
            plural(archivedCount, 'archived set')
          : 'all ' + plural(sets.length, 'active set') +
            (Object.keys(archivedIds).length ? ' (tick Archived sets too for the rest)' : '')) +
        '.';
      list.innerHTML = '';
      return;
    }
    count.textContent = found.total === found.matches.length
      ? matchCount(found.total)
      : 'Showing the first ' + found.matches.length + ' of ' + found.total + ' matches';
    if (!found.total) {
      list.innerHTML = '<div class="card"><p>No questions match “' + esc(query.trim()) +
        '”.</p><p class="small muted">' + (withArchived
          ? 'Deleted questions and archived single units are not searched; find them in ' +
            'the <a href="#/archive">Archive</a>.'
          : 'Deleted questions and archived sets are not searched; tick ' +
            '<b>Archived sets too</b>, or find them in the <a href="#/archive">Archive</a>.') +
        '</p></div>';
      return;
    }
    var groups = [];
    found.matches.forEach(function (match) {
      var last = groups[groups.length - 1];
      if (!last || last.set !== match.set) {
        last = { set: match.set, items: [] };
        groups.push(last);
      }
      last.items.push(match);
    });
    list.innerHTML = groups.map(function (group) {
      var multi = C.unitsOf(group.set).length > 1;
      return '<section class="card search-group"><h2>' + esc(group.set.title) +
        (archivedIds[group.set.id] ? ' <span class="tag">archived</span>' : '') +
        ' <span class="muted small">· ' + matchCount(group.items.length) +
        '</span></h2><ol class="browse-list">' +
        group.items.map(function (match) {
          var rec = questionRecord(match.set.id, match.question.id);
          var badge = rec ? '<span class="tag ' + shareTier(rec.s) + '">' +
            Math.round(rec.s / 10) + '%</span>' : '<span class="tag new">new</span>';
          return '<li><a class="browse-item search-hit" href="' +
            esc(browseHref(match.set.id, '', match.question.id)) + '">' +
            (multi ? '<span class="tag units">' + esc(match.unit.title) + '</span>' : '') +
            '<span class="browse-stem">' + esc(match.question.question) + '</span>' +
            badge + '</a></li>';
        }).join('') + '</ol></section>';
    }).join('');
    /* Browse keeps its own filter between visits; clear it so the chosen
     * question is the one that opens. */
    $$('.search-hit', list).forEach(function (link) {
      link.addEventListener('click', function () { browseQuery = ''; });
    });
  }

  /* ------------------------------------------------------------ archive */
  function sourceSet(setId) {
    for (var i = 0; i < SOURCE_SETS.length; i++) {
      if (SOURCE_SETS[i].id === setId) return SOURCE_SETS[i];
    }
    return null;
  }

  function bindRestoreButtons() {
    $$('[data-restore]', appEl).forEach(function (button) {
      button.addEventListener('click', function () {
        restoreSet(button.getAttribute('data-restore'));
      });
    });
    $$('[data-restore-unit]', appEl).forEach(function (button) {
      button.addEventListener('click', function () {
        restoreUnit(button.getAttribute('data-set'), button.getAttribute('data-restore-unit'));
      });
    });
  }

  function restoreSet(setId) {
    C.restoreSet(state, setId, sourceSet(setId), Date.now());
    saveState();
    render();
  }

  function restoreUnit(setId, unitId) {
    C.restoreUnit(state, setId, unitId, sourceSet(setId), Date.now());
    saveState();
    render();
  }

  function archivedSetCard(entry, now) {
    var row = C.setStats(state, C.withoutDeleted(state, entry) || entry, now);
    var inSource = !!sourceSet(entry.id);
    return '<article class="card set-card" data-units="' + row.units + '"' +
      (row.units > 1 ? ' data-multi="1"' : '') + '>' +
      '<div class="set-main">' +
        '<div class="spread"><h3>' + esc(row.title) + '</h3>' +
          '<span class="tag archived">archived</span></div>' +
        '<div class="set-text">' +
          (row.description ? '<p class="muted small">' + esc(row.description) + '</p>' : '') +
          '<p class="small muted">Archived ' + esc(fmtDate(entry.archivedAt)) + ' · ' +
            plural(row.units, 'unit') + '. ' +
            (inSource
              ? 'The source folder is still listed in <code>questions/index.json</code>.'
              : 'The source folder is no longer listed; the archived copy is kept in this browser.') +
          '</p>' +
        '</div>' +
        '<div class="bar tier-' + row.tier.key + '"><i style="width:' + row.points +
          '%"></i></div>' +
        '<div class="meta">' + metaText(row) +
          (row.due ? ' · ' + row.due + ' due' : '') + '</div>' +
        '<div class="row set-actions">' +
          '<a class="btn btn-sm btn-primary" href="' + practiceHref(row.id, null, null) +
            '">Practice</a>' +
          '<a class="btn btn-sm" href="' + practiceHref(row.id, null, 'review') +
            '">Review</a>' +
          '<a class="btn btn-sm" href="' + browseHref(row.id, null, null) +
            '">Browse</a>' +
          '<button type="button" class="btn btn-sm" data-restore="' + esc(row.id) +
            '">Restore</button>' +
        '</div>' +
      '</div>' +
      (row.units > 1
        ? '<div class="set-units"><h4>Units</h4><ul class="unit-list">' +
          row.unitRows.map(function (unitRow) { return unitRowHTML(unitRow, true); }).join('') +
          '</ul></div>'
        : '') +
      '</article>';
  }

  function archivedUnitCard(entry, now) {
    var kept = C.withoutDeleted(state, { id: entry.setId, title: '', units: [entry] });
    var row = C.unitStats(state, { id: entry.setId }, kept ? C.unitsOf(kept)[0] : entry, now);
    return '<article class="card set-card" data-units="0">' +
      '<div class="set-main">' +
        '<div class="spread"><h3>' + esc(entry.title) + '</h3>' +
          '<span class="tag archived">archived unit</span></div>' +
        '<p class="small muted">Unit of ' + esc(entry.setTitle || entry.setId) + ', archived ' +
          esc(fmtDate(entry.archivedAt)) + '.</p>' +
        '<div class="bar tier-' + row.tier.key + '" title="' + row.points +
          '% mastery"><i style="width:' + row.points + '%"></i></div>' +
        '<div class="meta">' + metaText(row) +
          (row.due ? ' · ' + row.due + ' due' : '') + '</div>' +
        '<div class="row set-actions">' +
          '<button type="button" class="btn btn-sm btn-primary" data-restore-unit="' +
            esc(entry.id) + '" data-set="' + esc(entry.setId) + '">Restore</button>' +
        '</div>' +
      '</div></article>';
  }

  function renderArchive() {
    setPageTitle(['Archive']);
    var rows = C.archivedSets(state);
    var now = Date.now();
    var html = '<div class="card"><h1>Archive</h1>' +
      '<p class="muted">Archived sets and units keep their question copy and progress in this ' +
      'browser (mirrored to disk when served with <code>./qt</code>). Restore one to put it ' +
      'back on the set list.</p>' +
      (Object.keys(state.archived || {}).length
        ? '<div class="row"><a class="btn btn-sm" href="' + searchHref('', true) +
          '" title="Find questions in every set, archived ones included">' +
          'Search questions</a></div>'
        : '') + '</div>';

    if (!rows.length) {
      html += '<div class="card"><h2>Nothing archived</h2>' +
        '<p class="muted">Archive a finished set or unit from its card on the ' +
        '<a href="#/">set list</a>.</p>' +
        '</div>';
    } else {
      html += '<div class="sets">' + rows.map(function (entry) {
        return entry.kind === 'unit'
          ? archivedUnitCard(entry, now)
          : archivedSetCard(entry, now);
      }).join('') + '</div>';
    }
    html += deletedSectionHTML();

    appEl.innerHTML = html;
    bindRestoreButtons();
    $$('[data-restore-question]', appEl).forEach(function (button) {
      button.addEventListener('click', function () {
        C.restoreQuestion(state, button.getAttribute('data-set'),
          button.getAttribute('data-restore-question'), Date.now());
        saveState();
        render();
      });
    });
  }

  /* Deleted questions of active sets, archived sets and archived units alike,
   * each with a way back. */
  function deletedSectionHTML() {
    var sets = C.browseSets(state, SOURCE_SETS);
    C.archivedSets(state).forEach(function (entry) {
      sets.push(entry.kind === 'unit'
        ? { id: entry.setId, title: entry.setTitle || entry.setId, units: [entry] }
        : entry);
    });
    var rows = C.deletedQuestions(state, sets);
    if (!rows.length) return '';
    return '<section class="card deleted-section"><h2>Deleted questions</h2>' +
      '<p class="muted small">Deleted questions are left out of practice, review, mastery ' +
      'and stats. Their files and progress are kept, so a restore brings them back as ' +
      'they were.</p><ul class="deleted-list">' +
      rows.map(function (row) {
        return '<li class="deleted-row"><div class="deleted-text">' +
            '<div class="small muted">' + esc(row.set.title) +
              (C.unitsOf(row.set).length > 1 ? ' · ' + esc(row.unit.title) : '') +
              (row.at ? ' · deleted ' + esc(fmtDate(row.at)) : '') + '</div>' +
            '<div class="deleted-stem">' + esc(row.q.question) + '</div>' +
          '</div><div class="row unit-actions">' +
            '<a class="btn btn-sm" href="' + browseHref(row.set.id, null, row.q.id) +
              '">View</a>' +
            '<button type="button" class="btn btn-sm btn-primary" data-restore-question="' +
              esc(row.q.id) + '" data-set="' + esc(row.set.id) + '">Restore</button>' +
          '</div></li>';
      }).join('') + '</ul></section>';
  }

  /* ------------------------------------------------------------ browse */
  /* Every question of the set in unit order, numbered across the whole set so
   * a number stays put while the list is filtered. */
  function browseEntries(set) {
    var out = [];
    C.unitsOf(set).forEach(function (unit) {
      unit.questions.forEach(function (question) {
        out.push({
          n: out.length + 1,
          unit: unit,
          q: question,
          deleted: C.isDeleted(state, set.id, question.id)
        });
      });
    });
    return out;
  }

  function browseFilter(entries, unitId) {
    var needle = browseQuery.trim().toLowerCase();
    return entries.filter(function (entry) {
      if (unitId && entry.unit.id !== unitId) return false;
      if (entry.deleted && !browseShowDeleted) return false;
      if (!needle) return true;
      var hay = [entry.q.id, entry.q.question, entry.q.passage]
        .concat(entry.q.choices).join('\n').toLowerCase();
      return hay.indexOf(needle) >= 0;
    });
  }

  function questionRecord(setId, questionId) {
    return state.q[C.questionKey(setId, questionId)] || null;
  }

  function recordText(rec, now) {
    if (!rec) return 'Not answered yet';
    return Math.round(rec.s / 10) + '% mastery share · ' + rec.c + '/' + rec.a +
      ' correct · ' + (rec.f ? 'right' : 'missed') + ' on the first try · ' +
      (rec.due <= now ? 'due now' : 'due ' + fmtDate(rec.due));
  }

  /* Point the hash at the shown question without a hashchange: moving through
   * the list repaints the panes in place, so scroll and focus stay put. */
  function syncBrowseHash(setId, unitId, questionId) {
    var hash = browseHref(setId, unitId, questionId);
    if (location.hash !== hash) history.replaceState(null, '', hash);
    lastRenderedHash = location.hash;
  }

  /* The live question set drops a question deleted under it; the answers it
   * already graded are saved, only the cursor is lost. */
  function dropSessionWith(setId, questionId) {
    if (!session || session.cfg.setId !== setId ||
        session.index >= session.questions.length) return;
    var hit = session.questions.some(function (question) { return question.id === questionId; });
    if (!hit) return;
    session = null;
    clearStoredSession();
  }

  function renderBrowse(params) {
    var setId = params.get('set') || '';
    var set = C.findBrowseSet(state, SOURCE_SETS, setId);
    if (!set) { renderMissingSet(setId); return; }
    var units = C.unitsOf(set);
    var unitId = params.get('unit') || '';
    if (unitId && !C.unitOf(set, unitId)) unitId = '';
    var current = params.get('q') || '';
    var browseUnit = unitId ? C.unitOf(set, unitId) : null;
    setPageTitle(['Browse', browseUnit ? set.title + ' · ' + browseUnit.title : set.title]);
    var all = browseEntries(set);
    var deletedCount = all.filter(function (entry) { return entry.deleted; }).length;
    var archived = !!state.archived[set.id];

    appEl.innerHTML =
      '<div class="browse-view">' +
        '<div class="prac-head">' +
          '<a class="btn btn-ghost btn-sm" href="' + homeOf(set.id).href + '">' +
            homeOf(set.id).back + '</a>' +
          '<h1 class="head-title">' + esc(set.title) +
            ' <span class="muted small head-mode">· Browse</span></h1>' +
          '<span class="muted small">' + plural(all.length, 'question') +
            (deletedCount ? ' · ' + deletedCount + ' deleted' : '') + '</span>' +
        '</div>' +
        '<div class="set-tools">' +
          (units.length > 1
            ? '<label class="set-sort">Unit <select id="browse-unit">' +
              '<option value="">All units</option>' +
              units.map(function (unit) {
                return '<option value="' + esc(unit.id) + '"' +
                  (unit.id === unitId ? ' selected' : '') + '>' + esc(unit.title) + '</option>';
              }).join('') + '</select></label>'
            : '') +
          '<label class="set-search"><span class="sr-only">Filter questions</span>' +
            '<input type="search" id="browse-filter" placeholder="Filter questions" value="' +
              esc(browseQuery) + '" autocomplete="off" spellcheck="false"></label>' +
          '<label class="set-sort"><input type="checkbox" id="browse-deleted"' +
            (browseShowDeleted ? ' checked' : '') + '> Show deleted</label>' +
        '</div>' +
        '<div class="browse-grid">' +
          '<nav class="card browse-nav" aria-label="Questions">' +
            '<p class="small muted" id="browse-count" aria-live="polite"></p>' +
            '<ol class="browse-list" id="browse-list"></ol>' +
          '</nav>' +
          '<section class="card browse-viewer" id="browse-viewer" tabindex="-1" ' +
            'aria-label="Question"></section>' +
        '</div>' +
      '</div>';

    var view = { set: set, unitId: unitId, current: current };
    paintBrowse(view);

    var unitSelect = $('#browse-unit');
    if (unitSelect) unitSelect.addEventListener('change', function (event) {
      view.unitId = event.target.value;
      paintBrowse(view);
    });
    $('#browse-filter').addEventListener('input', function (event) {
      browseQuery = event.target.value;
      paintBrowse(view);
    });
    $('#browse-deleted').addEventListener('change', function (event) {
      browseShowDeleted = event.target.checked;
      paintBrowse(view);
    });
    $('#browse-list').addEventListener('click', function (event) {
      var button = event.target.closest('[data-qid]');
      if (!button) return;
      view.current = button.getAttribute('data-qid');
      paintBrowse(view);
    });
    $('#browse-viewer').addEventListener('click', function (event) {
      var button = event.target.closest('button');
      if (!button) return;
      if (button.id === 'browse-prev') stepBrowse(view, -1);
      else if (button.id === 'browse-next') stepBrowse(view, 1);
      else if (button.hasAttribute('data-browse-delete')) toggleDeleted(view, true);
      else if (button.hasAttribute('data-browse-restore')) toggleDeleted(view, false);
      else if (button.hasAttribute('data-browse-reset')) resetQuestion(view);
    });
    browseView = view;
  }


  function stepBrowse(view, step) {
    var list = browseFilter(browseEntries(view.set), view.unitId);
    var at = -1;
    for (var i = 0; i < list.length; i++) {
      if (list[i].q.id === view.current) { at = i; break; }
    }
    var next = list[at + step];
    if (!next) return;
    view.current = next.q.id;
    paintBrowse(view);
  }

  function toggleDeleted(view, on) {
    var setId = view.set.id;
    var questionId = view.current;
    if (on) {
      /* With deleted questions hidden, the cursor moves on to a neighbour
       * rather than onto an empty pane. */
      if (!browseShowDeleted) {
        var list = browseFilter(browseEntries(view.set), view.unitId);
        for (var i = 0; i < list.length; i++) {
          if (list[i].q.id !== questionId) continue;
          var neighbour = list[i + 1] || list[i - 1];
          if (neighbour) view.current = neighbour.q.id;
          break;
        }
      }
      C.deleteQuestion(state, setId, questionId, Date.now());
      dropSessionWith(setId, questionId);
    } else {
      C.restoreQuestion(state, setId, questionId, Date.now());
    }
    if (!saveState()) {
      window.alert('The change could not be saved because browser storage is full.');
    }
    syncBrowseHash(setId, view.unitId, view.current);
    render();
    var again = $('#browse-viewer [data-browse-restore], #browse-viewer [data-browse-delete]');
    if (again) again.focus({ preventScroll: true });
  }

  function resetQuestion(view) {
    if (!window.confirm('Reset progress for this question? Its history, mastery share ' +
        'and review date are forgotten.')) return;
    C.resetQuestionProgress(state, view.set.id, view.current, Date.now());
    if (!saveState()) {
      window.alert('The reset could not be saved because browser storage is full.');
    }
    paintBrowse(view);
  }

  /* Repaint the list and the viewer from the view and the filters. Focus on a
   * repainted control is carried over to its replacement. */
  function paintBrowse(view) {
    var listEl = document.getElementById('browse-list');
    var viewer = document.getElementById('browse-viewer');
    if (!listEl || !viewer) return;
    var active = document.activeElement;
    var focusId = active && active.id && viewer.contains(active) ? active.id : '';
    var focusList = !!active && listEl.contains(active);

    var all = browseEntries(view.set);
    var list = browseFilter(all, view.unitId);
    var entry = null;
    for (var i = 0; i < list.length; i++) {
      if (list[i].q.id === view.current) { entry = list[i]; break; }
    }
    if (!entry && list.length) entry = list[0];
    var at = entry ? list.indexOf(entry) : -1;
    view.current = entry ? entry.q.id : '';
    syncBrowseHash(view.set.id, view.unitId, view.current);

    var count = document.getElementById('browse-count');
    if (count) {
      var scope = view.unitId ? C.questionsOf(view.set, view.unitId).length : all.length;
      count.textContent = list.length === scope
        ? plural(list.length, 'question')
        : list.length + ' of ' + plural(scope, 'question');
    }
    listEl.innerHTML = list.map(function (item) {
      var rec = questionRecord(view.set.id, item.q.id);
      var badge = item.deleted
        ? '<span class="tag archived">deleted</span>'
        : rec ? '<span class="tag ' + shareTier(rec.s) + '">' + Math.round(rec.s / 10) +
          '%</span>' : '<span class="tag new">new</span>';
      return '<li><button type="button" class="browse-item' +
        (item.deleted ? ' is-deleted' : '') + '" data-qid="' + esc(item.q.id) + '"' +
        (item === entry ? ' aria-current="true"' : '') + '>' +
        '<span class="browse-num">' + item.n + '</span>' +
        '<span class="browse-stem">' + esc(item.q.question) + '</span>' + badge +
        '</button></li>';
    }).join('');

    if (!entry) {
      viewer.innerHTML = '<h2>No questions match</h2><p class="muted">' +
        (all.length ? 'Change the filter or show deleted questions.'
          : 'This set has no questions.') + '</p>';
      return;
    }

    var rec = questionRecord(view.set.id, entry.q.id);
    var multi = C.unitsOf(view.set).length > 1;
    viewer.innerHTML =
      '<div class="spread browse-head">' +
        '<span class="small muted">Question ' + entry.n + ' of ' + all.length +
          (multi ? ' · ' + esc(entry.unit.title) : '') +
          ' · <code>' + esc(entry.q.id) + '</code></span>' +
        '<span class="row browse-step">' +
          '<button type="button" class="btn btn-sm" id="browse-prev"' +
            (at <= 0 ? ' disabled' : '') + ' aria-label="Previous question">←</button>' +
          '<span class="small muted">' + (at + 1) + '/' + list.length + '</span>' +
          '<button type="button" class="btn btn-sm" id="browse-next"' +
            (at >= list.length - 1 ? ' disabled' : '') + ' aria-label="Next question">→</button>' +
        '</span>' +
      '</div>' +
      '<p class="small muted browse-record">' +
        (entry.deleted ? '<span class="tag archived">deleted</span> ' : '') +
        esc(recordText(rec, Date.now())) + '</p>' +
      '<div class="row browse-actions">' +
        (entry.deleted
          ? '<button type="button" class="btn btn-sm btn-primary" id="browse-restore" ' +
            'data-browse-restore>Restore question</button>'
          : '<button type="button" class="btn btn-sm btn-danger" id="browse-delete" ' +
            'data-browse-delete>Delete question</button>') +
        '<button type="button" class="btn btn-sm btn-ghost is-danger" id="browse-reset" ' +
          'data-browse-reset' + (rec ? '' : ' disabled') + '>Reset progress</button>' +
        (entry.deleted ? '' : '<a class="btn btn-sm" href="' +
          practiceHref(view.set.id, multi ? entry.unit.id : null, null) + '">Practice ' +
          (multi ? 'this unit' : 'this set') + '</a>') +
      '</div>' +
      '<div class="browse-question">' + staticQuestionHTML(entry.q) + '</div>';

    var selected = listEl.querySelector('[aria-current="true"]');
    if (selected) {
      selected.scrollIntoView({ block: 'nearest' });
      if (focusList) selected.focus({ preventScroll: true });
    }
    if (focusId) {
      var again = document.getElementById(focusId);
      if (again && !again.disabled) again.focus({ preventScroll: true });
      else viewer.focus({ preventScroll: true });
    }
  }

  function shareTier(share) {
    return C.tierOf(Math.round(share / 10), 1).key;
  }

  /* ------------------------------------------------------------ practice */
  function sameCfg(a, b) {
    return a && a.setId === b.setId && a.mode === b.mode && a.length === b.length &&
      (a.unitId || '') === (b.unitId || '');
  }

  function createSession(cfg, preselect) {
    var set = C.findSet(state, SOURCE_SETS, cfg.setId);
    if (!set) return null;
    /* A retry starts from the authored questions: the shuffle is per session. */
    var questions = preselect ? preselect.map(C.originalQuestion) : C.selectSession(state, set.id, C.questionsOf(set, cfg.unitId), {
      mode: cfg.mode === 'review' ? 'review' : 'practice',
      length: cfg.length,
      now: Date.now()
    });
    session = {
      cfg: cfg,
      set: set,
      questions: questions,
      index: 0,
      results: [],
      selected: null,
      excluded: {},
      checked: false,
      shuffle: false,
      elapsed: 0,
      runningSince: null
    };
    if (session.questions.length) {
      state.totals.sessions += 1;
      saveState();
    }
    persistSession();
    return session;
  }

  function modeLabel(mode) {
    if (mode === 'review') return 'Spaced review';
    if (mode === 'retry') return 'Retry misses';
    return 'Practice';
  }

  function sessionTitle() {
    if (!session) return '';
    var unit = C.unitOf(session.set, session.cfg.unitId);
    return unit ? session.set.title + ' · ' + unit.title : session.set.title;
  }

  function renderMissingSet(setId) {
    setPageTitle(['Set not found']);
    appEl.innerHTML = '<div class="card"><h2>Question set not found</h2>' +
      '<p>No set with id <code>' + esc(setId) + '</code> is loaded from ' +
      '<code>questions/index.json</code> or archived.</p>' +
      '<p><a class="btn btn-primary" href="#/">Back to sets</a></p></div>';
  }

  function renderMissingUnit(set, unitId) {
    setPageTitle(['Unit not found', set.title]);
    appEl.innerHTML = '<div class="card"><h2>Unit not found</h2>' +
      '<p>' + esc(set.title) + ' has no unit with id <code>' + esc(unitId) +
      '</code>. It may have been archived or removed from the folder.</p>' +
      '<p><a class="btn btn-primary" href="#/">Back to sets</a></p></div>';
  }

  function renderEmptySession() {
    setPageTitle([session ? modeLabel(session.cfg.mode) : 'Practice', sessionTitle()]);
    var review = session && session.cfg.mode === 'review';
    var home = homeOf(session ? session.cfg.setId : '');
    appEl.innerHTML = '<div class="card"><h2>' +
      (review ? 'Nothing is due for review' : 'Nothing to practice here') + '</h2>' +
      '<p class="muted">' + (review
        ? nothingDueText()
        : 'This has no questions to serve.') + '</p>' +
      '<div class="row">' +
        '<a class="btn btn-primary" href="' + practiceHref(
          session ? session.cfg.setId : '', session ? session.cfg.unitId : '', null) +
          '">Practice this again</a>' +
        '<a class="btn" href="' + home.href + '">' + home.label + '</a>' +
      '</div></div>';
  }

  /* The empty review screen says when the schedule next asks for something,
   * since the gaps run from a day to months. */
  function nothingDueText() {
    var now = Date.now();
    var next = session
      ? C.nextDueAt(state, session.set.id, C.questionsOf(session.set, session.cfg.unitId), now)
      : null;
    if (next === null) {
      return 'No question here is scheduled yet. Questions join the review schedule ' +
        'once you answer them in practice.';
    }
    var days = C.calendarDaysBetween(now, next);
    var when = days <= 0 ? 'later today' : days === 1 ? 'tomorrow' : 'in ' + days + ' days';
    return 'The next review is due <strong>' + when + '</strong> (' + esc(fmtDate(next)) + '). ' +
      'A miss is due again right away; a corrected question comes back after a day ' +
      'or more, and one you have never missed waits 14 days or more.';
  }

  /* Practice honours the practice-all switch; review ignores it and keeps
   * the chosen length as the cap on what is due. A retry link carries its
   * own count. The count is over the questions this session can serve: the
   * unit's own list, or the whole set. */
  function practiceCfg(set, unitId, mode, params) {
    var pool = C.questionsOf(set, unitId);
    var requested = parseInt(params.get('n'), 10);
    var defaultLength = mode === 'review'
      ? state.settings.length
      : C.sessionLength(state.settings, pool.length);
    return {
      setId: set.id,
      unitId: unitId,
      mode: mode,
      length: clampInt(requested > 0 ? requested : defaultLength, 1, 50)
    };
  }

  function renderPractice(params) {
    var setId = params.get('set') || '';
    var unitId = params.get('unit') || '';
    var set = C.findSet(state, SOURCE_SETS, setId);
    if (!set) { renderMissingSet(setId); return; }
    /* A unit link names a unit of this set, archived or not. */
    if (unitId && !C.unitOf(set, unitId)) { renderMissingUnit(set, unitId); return; }

    var mode = params.get('mode');
    if (mode !== 'review' && mode !== 'retry') mode = 'practice';
    if (mode === 'retry' && (!session || session.cfg.setId !== setId ||
        session.cfg.mode !== 'retry')) {
      mode = 'practice';
    }
    var cfg = practiceCfg(set, unitId, mode, params);
    if (!session || !sameCfg(session.cfg, cfg)) createSession(cfg);

    if (!session || !session.questions.length) { renderEmptySession(); return; }
    if (session.index >= session.questions.length) { renderResults(); return; }

    setPageTitle([modeLabel(session.cfg.mode), sessionTitle()]);
    var record = state.sets[set.id] || {};
    var questions = C.questionsOf(set);
    var mastery = C.masteryOf(state, set.id, questions);
    var run = record.streak || 0;

    appEl.innerHTML =
      '<div class="practice-view" id="practice-view">' +
        '<div class="prac-head">' +
          '<a class="btn btn-ghost btn-sm" href="' + homeOf(set.id).href + '">' +
            homeOf(set.id).back + '</a>' +
          '<h1 class="head-title">' + esc(sessionTitle()) +
            ' <span class="muted small head-mode">· ' +
            esc(modeLabel(session.cfg.mode)) + '</span></h1>' +
          '<div class="prac-tools">' +
            '<span class="pill mastery-pill" id="mastery-pill" title="Mastery of ' +
              esc(set.title) + ' averaged over all ' + questions.length + ' questions — ' +
              'first-try answers count most; repeats add, misses take away">Mastery ' +
              '<b id="mastery-pill-value">' + mastery + '%</b></span>' +
            '<span class="pill streak-chip" id="streak-chip"' +
              (run >= 2 ? '' : ' hidden') + ' title="Correct answers in a row in this set">' +
              '🔥 <b id="streak-value">' + run + '</b></span>' +
            '<span class="pill timer-pill" id="timer">0:00</span>' +
            '<span class="pill sound-pill" id="sound-pill"' +
              (state.settings.sound ? ' hidden' : '') +
              ' title="Answer sounds are off. Press M to turn them back on.">Muted</span>' +
            '<span class="sr-only" id="sound-status" aria-live="polite"></span>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="shuffle-toggle"' +
              ' aria-pressed="' + (session.shuffle ? 'true' : 'false') + '"' +
              ' title="Show the choices of the questions still to answer in a random ' +
              'order, for this session only">' + shuffleLabel() + '</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="end-session"' +
              ' title="Stop here and see the results for the questions answered so far">' +
              'End session</button>' +
          '</div>' +
        '</div>' +
        '<div class="dots" id="dots" aria-hidden="true"></div>' +
        '<div class="card" id="qcard"></div>' +
      '</div>';

    /* A repaint of a session with progress must not reset the cursor: leaving
     * for another route and coming back keeps the selection, the graded
     * feedback and the crossed-out choices. A new session's first, untouched
     * question still takes the entrance animation. */
    var keep = session.index > 0 || session.checked || session.selected != null ||
      Object.keys(session.excluded).length > 0 || session.results.length > 0;
    document.getElementById('end-session').addEventListener('click', endSessionEarly);
    document.getElementById('shuffle-toggle').addEventListener('click', toggleShuffle);
    showQuestion(session.index, keep);
  }

  function shuffleLabel() {
    return 'Shuffle choices: ' + (session && session.shuffle ? 'on' : 'off');
  }

  /* Per-session choice shuffle. It applies to the question on screen while it
   * is unanswered and to every later one; answered questions keep the order
   * they were answered in. The next session starts in authored order. */
  function toggleShuffle() {
    if (!session || session.index >= session.questions.length) return;
    C.setSessionShuffle(session, !session.shuffle, Math.random);
    persistSession();
    var button = document.getElementById('shuffle-toggle');
    if (button) {
      button.setAttribute('aria-pressed', String(!!session.shuffle));
      button.textContent = shuffleLabel();
    }
    if (!session.checked) showQuestion(session.index, true);
  }

  /* Stop before the last question. With answers to show this is the results
   * screen; with none there is nothing to summarise, so it returns to the
   * sets. Answers already given were saved when they were checked. */
  function endSessionEarly() {
    if (!session || session.index >= session.questions.length) return;
    if (!session.results.length) {
      var home = homeOf(session.cfg.setId).href;
      session = null;
      clearStoredSession();
      location.hash = home;
      return;
    }
    C.endSession(session);
    persistSession();
    renderResults();
    window.scrollTo(0, 0);
  }

  /* Delete the question on screen and carry on with the next one. The delete
   * mark is the same one Browse sets, so the question's progress is kept and
   * it can be restored. */
  function deleteCurrentQuestion() {
    if (!session || session.index >= session.questions.length) return;
    var question = session.questions[session.index];
    var undo = C.questionRemovalUndo(session);
    deleteUndo = null;
    C.deleteQuestion(state, session.cfg.setId, question.id, Date.now());
    if (!saveState()) {
      window.alert('The change could not be saved because browser storage is full.');
    }
    C.removeCurrentQuestion(session);

    /* Results only ever point at questions still in the session, so an empty
     * session has nothing to summarise. */
    if (!session.questions.length) {
      var home = homeOf(session.cfg.setId).href;
      session = null;
      clearStoredSession();
      location.hash = home;
      return;
    }
    /* Mastery is now averaged without the question. The default length follows
     * the pool, so the config is refreshed too, or the next render would see a
     * different session and start over. */
    session.set = C.findSet(state, SOURCE_SETS, session.cfg.setId) || session.set;
    session.cfg = practiceCfg(session.set, session.cfg.unitId || '', session.cfg.mode,
      parseHash().params);
    persistSession();
    window.scrollTo(0, 0);
    if (session.index >= session.questions.length) {
      renderResults();
      return;
    }
    questionJustDeleted = true;
    deleteUndo = undo;
    render();
    var card = document.getElementById('qcard');
    if (card) card.classList.add('q-enter');
    focusQuestionOrMain();
  }

  /* Undo on the "Question deleted" note: clear the delete mark and put the
   * question back in the session where it was, graded feedback and all. It
   * is offered until the next question is checked or the view is redrawn. */
  function undoDeleteQuestion() {
    var undo = deleteUndo;
    deleteUndo = null;
    if (!session || !undo || !C.undoQuestionRemoval(session, undo)) {
      dropDeleteUndo();
      return;
    }
    C.restoreQuestion(state, session.cfg.setId, undo.question.id, Date.now());
    if (!saveState()) {
      window.alert('The change could not be saved because browser storage is full.');
    }
    session.set = C.findSet(state, SOURCE_SETS, session.cfg.setId) || session.set;
    session.cfg = practiceCfg(session.set, session.cfg.unitId || '', session.cfg.mode,
      parseHash().params);
    persistSession();
    render();
    focusQuestionOrMain();
  }

  /* The note stays, but its Undo no longer applies. */
  function dropDeleteUndo() {
    deleteUndo = null;
    var button = document.getElementById('undo-delete');
    if (button && button.parentNode) button.parentNode.removeChild(button);
  }

  function resultAt(index) {
    for (var i = 0; i < session.results.length; i++) {
      if (session.results[i].index === index) return session.results[i];
    }
    return null;
  }

  function renderDots() {
    var dots = document.getElementById('dots');
    if (!dots) return;
    dots.innerHTML = session.questions.map(function (question, i) {
      var result = resultAt(i);
      var cls = result ? (result.correct ? 'correct' : 'wrong')
        : (i === session.index && !session.checked ? 'current' : '');
      var status = result ? (result.correct ? 'correct' : 'incorrect') : 'not answered';
      var title = 'Question ' + (i + 1) + ' · ' + status + ' · ' +
        question.question.slice(0, 60);
      return '<span class="dot ' + cls + '" title="' + esc(title) + '"></span>';
    }).join('');
  }

  /* The row carries every state class; the choice button inside it chooses the
   * answer and the trailing button is the cross-out toggle. */
  function rowClass(index, question) {
    var cls = session.checked ? 'choice-row' : 'choice-row live';
    if (session.excluded[index]) cls += ' is-excluded';
    if (!session.checked) return cls + (index === session.selected ? ' selected' : '');
    if (index === question.answer) return cls + ' is-correct';
    if (index === session.selected) return cls + ' is-wrong';
    return cls + ' dimmed';
  }

  /* Option eliminator: cross out the choices you have ruled out. It is
   * undoable and never changes the answer by itself. */
  function elimHTML(index, letter) {
    var excluded = !!session.excluded[index];
    var label = (excluded ? 'Include' : 'Exclude') + ' choice ' + letter;
    return '<button type="button" class="elim" data-exclude="' + index + '"' +
      ' aria-pressed="' + (excluded ? 'true' : 'false') + '" aria-label="' + label +
      '" title="' + label + '"><span aria-hidden="true">✕</span></button>';
  }

  function choiceHTML(index, question, text) {
    var letter = letterFor(index);
    return '<div class="' + rowClass(index, question) + '">' +
      '<button type="button" class="choice" role="radio" aria-checked="false" data-i="' +
        index + '">' +
        '<span class="letter">' + letter + '</span>' +
        '<span class="choice-text">' + esc(text) + '</span></button>' +
      '<span class="choice-flag" aria-hidden="true"></span>' +
      elimHTML(index, letter) + '</div>';
  }

  function showQuestion(index, keepState, focusStem) {
    var question = session.questions[index];
    var deletedNote = questionJustDeleted
      ? '<p class="deleted-note small" role="status">Question deleted. ' +
        (deleteUndo ? '<button type="button" class="undo-delete" id="undo-delete">' +
          'Undo</button> ' : '') +
        'You can also restore it from the <a href="#/archive">Archive</a>.</p>'
      : '';
    if (!questionJustDeleted) deleteUndo = null;
    questionJustDeleted = false;
    if (!keepState) {
      session.selected = null;
      session.checked = false;
      session.excluded = {};
    }
    /* A fast key sequence can reach the next question while the last burst is
     * still in the air; drop those layers so sparks never trail onto a fresh
     * question. */
    $$('.burst').forEach(function (layer) {
      if (layer.parentNode) layer.parentNode.removeChild(layer);
    });
    renderDots();

    var choices = C.choicesFor(question).map(function (text, i) {
      return '<li class="choice-item" style="--i:' + i + '">' +
        choiceHTML(i, question, text) + '</li>';
    }).join('');

    /* A unit session names its unit; a whole-set session of a multi-unit set
     * names the unit each question comes from. */
    var unitTag = '';
    if (session.cfg.unitId) {
      unitTag = (C.unitOf(session.set, session.cfg.unitId) || {}).title || '';
    } else if (C.unitsOf(session.set).length > 1) {
      unitTag = (C.unitOfQuestion(session.set, question.id) || {}).title || '';
    }

    var card = document.getElementById('qcard');
    card.className = 'card';
    card.innerHTML =
      deletedNote +
      '<div class="q-meta">' +
        '<span class="tag">' + esc(session.set.title) + '</span>' +
        (unitTag ? '<span class="tag units">' + esc(unitTag) + '</span>' : '') +
        '<span class="tag">' + (index + 1) + ' of ' + session.questions.length + '</span>' +
        '<button type="button" class="q-delete" id="delete-question"' +
          ' aria-keyshortcuts="Delete" title="Leave this question out of practice and ' +
          'review. Restore it from the Archive.">Delete question ' +
          '<kbd aria-hidden="true">Del</kbd></button>' +
      '</div>' +
      passageHTML(question.passage) +
      figureHTML(question) +
      '<div class="stem" tabindex="-1">' + esc(question.question) + '</div>' +
      '<ul class="choices" id="choices" role="radiogroup" aria-label="Answer choices">' +
        choices + '</ul>' +
      '<div class="actions">' +
        '<button type="button" class="btn btn-primary" id="action" disabled>' +
          'Check answer</button>' +
        '<span class="kbdhint"><kbd>A</kbd>–<kbd>Z</kbd> / <kbd>1</kbd>–<kbd>9</kbd> choose · ' +
          '<kbd>Shift</kbd>+letter cross out · <kbd>Enter</kbd> check / next</span>' +
        '<button type="button" class="shortcut-help" id="shortcut-help"' +
          ' aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)">?</button>' +
      '</div>' +
      '<div id="feedback" aria-live="polite"></div>';

    /* A fresh question slides in and its choices cascade; the stage halo
     * returns to neutral until this question is graded. A restored question
     * is not new, so it appears as it was left. */
    if (!keepState) card.classList.add('q-enter');
    var view = document.getElementById('practice-view');
    if (view) view.removeAttribute('data-mood');

    $$('#choices .choice').forEach(function (button) {
      button.addEventListener('click', function () {
        selectChoice(parseInt(button.getAttribute('data-i'), 10));
      });
    });
    $$('#choices .elim').forEach(function (button) {
      button.addEventListener('click', function () {
        toggleExcluded(parseInt(button.getAttribute('data-exclude'), 10));
      });
    });
    document.getElementById('action').addEventListener('click', action);
    document.getElementById('delete-question').addEventListener('click', deleteCurrentQuestion);
    var undoButton = document.getElementById('undo-delete');
    if (undoButton) undoButton.addEventListener('click', undoDeleteQuestion);
    var shortcutHelp = document.getElementById('shortcut-help');
    if (shortcutHelp) {
      shortcutHelp.addEventListener('click', function () {
        openShortcuts(shortcutHelp);
      });
    }

    if (session.checked) {
      var record = resultAt(index);
      if (record) {
        renderGraded(record, false);
        /* The clock stays frozen at the answering time. */
        paintTimer();
        return;
      }
      /* Defensive: a checked cursor with no record cannot show feedback. */
      session.checked = false;
      session.selected = null;
      session.excluded = {};
    }
    syncChoices();
    /* A new question is announced by landing focus on its stem; the card was
     * just rebuilt, so the previous focus target is gone. */
    if (focusStem) {
      var stem = $('.stem', card);
      if (stem) stem.focus({ preventScroll: true });
    }
    resumeTimer();
  }

  /* Re-paint every row from the session state, including the cross-out buttons.
   * The radiogroup keeps one tab stop: the chosen choice, or the first one
   * that can still be chosen, so Tab enters the group instead of walking
   * every option. */
  function syncChoices() {
    var question = session.questions[session.index];
    var count = C.choicesFor(question).length;
    var tabStop = session.selected != null ? session.selected : -1;
    for (var j = 0; tabStop < 0 && j < count; j++) {
      if (!session.excluded[j]) tabStop = j;
    }
    $$('#choices .choice-row').forEach(function (row, i) {
      var letter = letterFor(i);
      var excluded = !!session.excluded[i];
      var label = (excluded ? 'Include' : 'Exclude') + ' choice ' + letter;
      row.className = rowClass(i, question);
      var choice = $('.choice', row);
      choice.setAttribute('aria-checked', String(i === session.selected));
      choice.tabIndex = !session.checked && i === tabStop ? 0 : -1;
      choice.disabled = session.checked;
      var elim = $('.elim', row);
      elim.disabled = session.checked;
      elim.setAttribute('aria-pressed', String(excluded));
      elim.setAttribute('aria-label', label);
      elim.setAttribute('title', label);
    });
    document.getElementById('action').disabled = session.selected == null;
  }

  function selectChoice(index) {
    /* A crossed-out choice is out of the running; undo the cross-out first. */
    if (session.checked || session.excluded[index]) return;
    session.selected = index;
    syncChoices();
    persistSession();
  }

  /* Crossing out is a note to self, so a choice can never be both chosen and
   * crossed out: excluding the selected choice clears the selection. */
  function toggleExcluded(index) {
    if (session.checked) return;
    if (session.excluded[index]) delete session.excluded[index];
    else {
      session.excluded[index] = true;
      if (session.selected === index) session.selected = null;
    }
    syncChoices();
    persistSession();
  }

  function action() {
    if (!session.checked) checkAnswer();
    else nextQuestion();
  }

  function textWithBreaks(value) {
    return esc(value).replace(/\n/g, '<br>');
  }

  function whyBlockHTML(question, index) {
    var text = question.explanations ? question.explanations[index] : '';
    if (!text) return '';
    var letter = letterFor(index);
    return '<div class="choice-why"><b>Choice ' + letter + ' is ' +
      (index === question.answer ? 'correct' : 'incorrect') + '.</b> ' +
      textWithBreaks(text) + '</div>';
  }

  function explanationHTML(question) {
    if (!question.explanation) return '';
    return '<div class="explanation">' +
      question.explanation.split(/\n{2,}/).map(function (block) {
        return '<p>' + textWithBreaks(block) + '</p>';
      }).join('') + '</div>';
  }

  /* Read-only rendering of a question, used in review lists. */
  function staticQuestionHTML(question) {
    var choices = C.choicesFor(question).map(function (text, i) {
      var letter = letterFor(i);
      var cls = i === question.answer ? ' is-correct' : ' dimmed';
      return '<li class="choice-item"><div class="choice-row is-static' + cls + '">' +
        '<div class="choice"><span class="letter">' + letter + '</span>' +
        '<span class="choice-text">' + esc(text) + '</span></div>' +
        '<span class="choice-flag" aria-hidden="true"></span></div>' +
        whyBlockHTML(question, i) + '</li>';
    }).join('');
    return passageHTML(question.passage) +
      figureHTML(question) +
      '<div class="stem">' + esc(question.question) + '</div>' +
      '<ul class="choices">' + choices + '</ul>' +
      explanationHTML(question);
  }

  /* The stimulus block: blank lines separate paragraphs, lines starting with a
   * bullet become a list, and consecutive lines join into one paragraph. */
  function passageHTML(text) {
    if (!text) return '';
    return '<div class="stimulus">' + richTextHTML(text) + '</div>';
  }

  /* Optional question figure, placed between the passage and the stem. The
   * error text is revealed only if the browser fails to load the image. */
  function figureHTML(question) {
    if (!question.image) return '';
    var src = C.resolveImage(question.image, IMAGE_BASE);
    if (!src) return '';
    return '<figure class="q-figure">' +
      '<img class="q-figure-img" src="' + esc(src) + '" alt="' +
        esc(question.imageAlt || '') + '" loading="lazy" decoding="async">' +
      '<div class="figure-error">Image could not be loaded.</div>' +
      (question.imageCaption
        ? '<figcaption>' + esc(question.imageCaption) + '</figcaption>' : '') +
    '</figure>';
  }

  function richTextHTML(value) {
    var html = '';
    value.split(/\n{2,}/).forEach(function (block) {
      var parts = [];
      block.split('\n').forEach(function (raw) {
        var line = raw.trim();
        if (!line) return;
        var bullet = /^[•‣▪]\s*/.exec(line);
        if (bullet) {
          parts.push({ kind: 'li', text: line.slice(bullet[0].length) });
          return;
        }
        var last = parts[parts.length - 1];
        if (last && last.kind === 'p') last.text += ' ' + line;
        else parts.push({ kind: 'p', text: line });
      });
      var inList = false;
      parts.forEach(function (part) {
        if (part.kind === 'li') {
          if (!inList) { html += '<ul>'; inList = true; }
          html += '<li>' + esc(part.text) + '</li>';
          return;
        }
        if (inList) { html += '</ul>'; inList = false; }
        html += '<p>' + esc(part.text) + '</p>';
      });
      if (inList) html += '</ul>';
    });
    return html;
  }

  /* Paint the graded question: rows, per-choice notes, action label and the
   * feedback card. A live answer animates the reward; a restored one passes
   * animate=false so nothing is replayed and progress is never touched. */
  function renderGraded(record, animate) {
    var question = record.question;
    var streak = record.streak;

    syncChoices();
    $$('#choices .choice-item').forEach(function (item, i) {
      if (question.explanations && question.explanations[i]) {
        item.insertAdjacentHTML('beforeend', whyBlockHTML(question, i));
      }
    });

    var last = session.index === session.questions.length - 1;
    var actionBtn = document.getElementById('action');
    actionBtn.textContent = last ? 'See results' : 'Next question';
    actionBtn.disabled = false;

    /* The reward line: the mastery delta with the new total, the streak once
     * there is one to show, and when the item comes back. */
    var signed = (record.pointsDelta > 0 ? '+' : '') + record.pointsDelta;
    var masteryClass = record.pointsDelta > 0 ? 'up'
      : (record.pointsDelta < 0 ? 'down' : 'flat');
    var mastery = '<span class="mastery-delta ' + masteryClass + '">' +
      (record.pointsDelta === 0 ? 'no change' : signed) + '</span>' +
      ' <span class="muted">mastery now <b class="mastery-now ' + masteryClass +
        '" id="mastery-now">' + record.pointsAfter + '%</b></span>';

    var gapDays = C.SRS_INTERVALS_DAYS[record.boxAfter];
    var when = gapDays === 0
      ? 'back in the next review session'
      : 'next review in ' + plural(gapDays, 'day');

    var streakBadge = (record.correct && streak >= 2)
      ? ' <span class="streak-badge' + (streak >= 5 ? ' hot' : '') + '">🔥 ' +
        streak + ' in a row</span>'
      : '';

    document.getElementById('feedback').innerHTML =
      '<div class="feedback ' + (record.correct ? 'correct' : 'incorrect') + '">' +
        '<div class="verdict"><span class="icon" aria-hidden="true">' +
          (record.correct ? '✓' : '✗') + '</span>' +
          (record.correct
            ? 'Correct' + (record.coin === 'repeat' ? ' — you had this one right before' : '')
            : 'Not quite — the answer is ' + record.expected +
              (record.chosen !== record.expected ? ' (you chose ' + record.chosen + ')' : '')) +
          streakBadge +
        '</div>' +
        explanationHTML(question) +
        '<div class="reward small">' + mastery +
          '<span class="review-chip">↻ ' + when + '</span>' +
        '</div>' +
      '</div>';
    updatePracticeStatus(record, streak, animate);
    renderDots();
    /* core's answer result carries what the answer was worth; the streak lives
     * on the set record and was copied into the result at answer time. */
    if (animate) {
      celebrate({
        correct: record.correct,
        coin: record.coin,
        streak: streak,
        pointsAfter: record.pointsAfter
      }, record.pointsBefore);
    }
  }

  function checkAnswer() {
    if (session.checked || session.selected == null) return;
    /* An undo would now land behind an answered question. */
    if (deleteUndo) dropDeleteUndo();
    var question = session.questions[session.index];
    var questions = C.questionsOf(session.set);
    var pointsBefore = C.masteryOf(state, session.set.id, questions);
    var result = C.applyAnswer(state, session.set.id, question, session.selected, Date.now());
    var pointsAfter = C.masteryOf(state, session.set.id, questions);
    session.checked = true;
    var record = {
      index: session.index,
      questionId: question.id,
      question: question,
      chosen: result.chosen,
      correct: result.correct,
      expected: result.expected,
      pointsDelta: pointsAfter - pointsBefore,
      coin: result.coin,
      pointsBefore: pointsBefore,
      pointsAfter: pointsAfter,
      boxBefore: result.boxBefore,
      boxAfter: result.boxAfter,
      streak: (state.sets[session.set.id] || {}).streak || 0
    };
    session.results.push(record);
    /* pauseTimer() both records the answering time and saves the session. */
    pauseTimer();
    saveState();
    renderPills();
    renderGraded(record, true);
  }

  /* Moving on is the reward for an answer: the graded card slides out to the
   * left, then the next question comes in from the right and the dot of the
   * question just answered pops. The exit takes LEAVE_MS; input during it is
   * ignored, so a double Enter can't skip a question. Reduced motion skips the
   * exit and goes straight on. */
  var LEAVE_MS = 170;
  var advancing = null;

  function nextQuestion() {
    if (!session || !session.checked || advancing) return;
    var card = document.getElementById('qcard');
    if (reduceMotion() || !card) { advance(); return; }
    var current = session;
    card.classList.add('q-leave');
    advancing = setTimeout(function () {
      advancing = null;
      /* The view may have changed during the exit (nav click, ended session):
       * only go on from the same card of the same session. */
      if (session !== current || !card.isConnected) return;
      advance();
    }, LEAVE_MS);
  }

  function advance() {
    session.index += 1;
    if (session.index >= session.questions.length) {
      renderResults();
    } else {
      showQuestion(session.index, false, true);
      persistSession();
    }
    window.scrollTo(0, 0);
  }

  function renderResults() {
    setPageTitle(['Results', sessionTitle()]);
    pauseTimer();
    var results = session.results.slice().sort(function (a, b) { return a.index - b.index; });
    var correct = results.filter(function (r) { return r.correct; }).length;
    var missed = results.filter(function (r) { return !r.correct; });
    var percent = results.length ? Math.round((correct / results.length) * 100) : 0;
    var early = C.endedEarly(session);

    var delta = results.reduce(function (sum, r) { return sum + r.pointsDelta; }, 0);
    var deltas = delta === 0 ? ''
      : '<span class="tag ' + (delta > 0 ? 'mastered' : 'warn') + '">' +
        esc(sessionTitle()) + ' ' + (delta > 0 ? '+' : '') + delta + '</span>';

    /* Each row opens its question in Browse, with its record and every
     * explanation. A new tab keeps these results: leaving practice in this
     * tab would end the finished session. */
    var rows = results.map(function (r, i) {
      var question = r.question;
      return '<div class="result-row" style="--i:' + i + '">' +
        '<span class="n">' + (i + 1) + '</span>' +
        '<span class="' + (r.correct ? 'ok' : 'no') + '" aria-hidden="true">' +
          (r.correct ? '✓' : '✗') + '</span>' +
        '<span class="sr-only">' + (r.correct ? 'Correct' : 'Incorrect') + '</span>' +
        '<a class="grow result-link" target="_blank" rel="noopener" href="' +
          browseHref(session.set.id, session.cfg.unitId || '', question.id) +
          '" title="Open this question in Browse (new tab)">' +
          esc(question.question.slice(0, 80)) +
          (question.question.length > 80 ? '…' : '') +
          '<span class="sr-only"> (opens in Browse in a new tab)</span></a>' +
        '<span class="muted small"><span class="sr-only">your answer </span>' + r.chosen +
          (r.correct ? '' : ' <span aria-hidden="true">→</span>' +
            '<span class="sr-only">, correct answer </span>' + r.expected) + '</span>' +
      '</div>';
    }).join('');

    var review = missed.map(function (r) {
      return '<div class="review-item"><div class="q-meta"><span class="tag">' +
        esc(sessionTitle()) + '</span><span class="tag warn">you chose ' + r.chosen +
        '</span></div>' + staticQuestionHTML(r.question) + '</div>';
    }).join('');

    var scoreTier = percent >= 80 ? 'high' : (percent >= 50 ? 'mid' : 'low');
    var deltaClass = delta > 0 ? 'ok' : (delta < 0 ? 'no' : '');
    var time = fmtTime(elapsedMs());
    appEl.innerHTML =
      '<div class="card"><div class="results-head"><div>' +
        '<h1 id="results-title" tabindex="-1">' +
          (early ? 'Session ended' : 'Session complete') + '</h1><div class="muted">' +
        esc(sessionTitle()) + ' · ' +
        esc(modeLabel(session.cfg.mode)) + ' · ' + time +
        (early ? ' · ' + results.length + ' of ' + session.questions.length + ' answered' : '') +
        '</div></div>' +
        '<div class="score-ring tier-' + scoreTier + '" id="score-ring">' +
          '<div class="score-inner"><b id="score-value">0%</b><span>score</span></div>' +
        '</div>' +
      '</div>' +
      '<div class="statgrid">' +
        '<div class="stat"><b>' + correct + '/' + results.length +
          '</b><span>correct</span></div>' +
        '<div class="stat"><b>' + missed.length + '</b><span>coming back in review</span></div>' +
        '<div class="stat"><b class="' + deltaClass + '">' +
          (delta > 0 ? '+' : '') + delta + '</b><span>mastery this session</span></div>' +
      '</div>' +
      '<div class="row" style="margin-top:.9rem">' +
        (missed.length ? '<button class="btn btn-primary" id="retry" aria-keyshortcuts="R">' +
          'Retry the ' + plural(missed.length, 'missed question') +
          ' <kbd class="btn-kbd" aria-hidden="true">R</kbd></button>' : '') +
        '<button type="button" class="btn" id="again" aria-keyshortcuts="P">Practice again' +
          ' <kbd class="btn-kbd" aria-hidden="true">P</kbd></button>' +
        '<a class="btn btn-ghost" href="' + homeOf(session.cfg.setId).href + '">' +
          homeOf(session.cfg.setId).label + '</a>' +
      '</div>' +
      (deltas ? '<div class="row" style="margin-top:.7rem">' +
        '<span class="muted small">Mastery:</span>' + deltas + '</div>' : '') +
      '</div>' +
      '<div class="card"><h2>Question by question</h2>' + rows + '</div>' +
      (review ? '<div class="card"><h2>Review your misses</h2>' + review + '</div>' : '');

    animateScore(percent);
    playResults(percent);
    if (percent >= 80) {
      window.setTimeout(function () {
        burst(document.getElementById('score-ring'), percent >= 100 ? 34 : 24);
      }, 420);
    }
    var again = document.getElementById('again');
    if (again) {
      again.addEventListener('click', function () {
        /* Start from the clean practice URL: the results may belong to a retry
         * run, whose mode and question count must not leak into the new one. */
        var setId = session.set.id;
        var unitId = session.cfg.unitId || '';
        var target = practiceHref(setId, unitId, null);
        session = null;
        clearStoredSession();
        if (location.hash === target) {
          render();
          window.scrollTo(0, 0);
          focusQuestionOrMain();
        } else location.hash = target;
      });
    }

    var retry = document.getElementById('retry');
    if (retry) {
      retry.addEventListener('click', function () {
        var setId = session.set.id;
        var unitId = session.cfg.unitId || '';
        var questions = missed.map(function (r) { return r.question; });
        createSession({ setId: setId, unitId: unitId, mode: 'retry', length: questions.length },
          questions);
        var target = '#/practice?set=' + encodeURIComponent(setId) +
          (unitId ? '&unit=' + encodeURIComponent(unitId) : '') +
          '&mode=retry&n=' + questions.length;
        /* The hashchange handler renders the retry session; render directly
         * only when the URL is already the same and no event would fire. */
        if (location.hash === target) {
          render();
          window.scrollTo(0, 0);
          focusQuestionOrMain();
        } else location.hash = target;
      });
    }

    /* The session view this replaces had focus on an action that no longer
     * exists; land on the results heading so the outcome is announced. */
    var title = document.getElementById('results-title');
    if (title) title.focus({ preventScroll: true });
  }

  /* ------------------------------------------------------------ stats */
  function resetSetProgress(setId) {
    var set = C.findSet(state, SOURCE_SETS, setId);
    var title = set ? set.title : setId;
    if (!window.confirm('Reset progress for "' + title + '"? Per-question history, ' +
        'mastery and review dates are forgotten. Daily activity and all-time totals ' +
        'are kept.')) return;
    C.resetSetProgress(state, setId, Date.now());
    if (!saveState()) {
      window.alert('The reset could not be saved because browser storage is full.');
    }
    render();
  }

  /* Trouble rows come from allSets(), archived history included. A practice
   * button may only offer questions the resolved set still exposes: an
   * archived unit of an active set (or a fully archived set) would otherwise
   * build a preselected session that a reload cannot restore. */
  function troublePracticeBySet() {
    var groups = {};
    lastTroubleRows.forEach(function (row) {
      var set = C.findSet(state, SOURCE_SETS, row.set.id);
      if (!set) return;
      var questions = C.questionsOf(set);
      var found = false;
      for (var i = 0; i < questions.length; i++) {
        if (questions[i].id === row.q.id) { found = true; break; }
      }
      if (!found) return;
      if (!groups[set.id]) groups[set.id] = [];
      groups[set.id].push(row);
    });
    return groups;
  }

  function bindStatsButtons() {
    $$('[data-reset-set]', appEl).forEach(function (button) {
      button.addEventListener('click', function () {
        resetSetProgress(button.getAttribute('data-reset-set'));
      });
    });
    $$('[data-practice-set]', appEl).forEach(function (button) {
      button.addEventListener('click', function () {
        var setId = button.getAttribute('data-practice-set');
        var rows = troublePracticeBySet()[setId] || [];
        var questions = rows.map(function (row) { return row.q; });
        if (!questions.length) return;
        var created = createSession({
          setId: setId,
          unitId: '',
          mode: 'retry',
          length: questions.length
        }, questions);
        if (!created) return;
        var hash = '#/practice?set=' + encodeURIComponent(setId) +
          '&mode=retry&n=' + questions.length;
        if (location.hash === hash) render();
        else location.hash = hash;
      });
    });
  }

  function renderStats() {
    setPageTitle(['Progress']);
    var sets = C.allSets(state, SOURCE_SETS);
    var now = Date.now();
    var rows = C.allSetStats(state, sets, now);
    var stats = C.statsFromRows(state, rows, now);
    var days = C.activity(state, 14);
    var peak = days.reduce(function (n, day) { return Math.max(n, day.a); }, 0);
    var trouble = C.troubleSpots(state, sets, 8);
    var due = dueNow(now);
    /* The chart is a 14-day window; its total must be the sum of those days,
     * not the all-time answer count shown elsewhere on the page. */
    var fortnight = days.reduce(function (n, day) { return n + day.a; }, 0);
    var busiest = days.reduce(function (best, day) { return day.a > best.a ? day : best; }, days[0]);

    var activity = '<div class="spark" aria-hidden="true">' + days.map(function (day) {
      var h = peak ? Math.round((day.a / peak) * 100) : 0;
      return '<div class="' + (day.a ? 'has' : '') + '" style="height:' + Math.max(h, 6) +
        '%" title="' + day.date + ': ' + plural(day.a, 'question') + ', ' + day.c +
        ' right"></div>';
    }).join('') + '</div>' +
    '<div class="spark-legend"><span>' + days[0].date + '</span>' +
      '<span>' + plural(fortnight, 'answer') + ' in 14 days</span>' +
      '<span>today</span></div>' +
    '<p class="sr-only">Last 14 days: ' + plural(fortnight, 'answer') + '; busiest day ' +
      busiest.date + ' with ' + plural(busiest.a, 'answer') + '.</p>';

    /* Review load for the coming week, over every set you can review: archived
     * whole sets keep Review in the Archive, so their schedules count too. */
    var reviewable = C.reviewableSets(state, SOURCE_SETS);
    var forecast = C.reviewForecast(state, reviewable, now, 7);
    var archivedReviewable = reviewable.filter(function (set) {
      return !!(state.archived || {})[set.id];
    });
    var forecastArchived = C.reviewForecast(state, archivedReviewable, now, 7)
      .reduce(function (n, day) { return n + day.n; }, 0);
    var forecastPeak = forecast.reduce(function (n, day) { return Math.max(n, day.n); }, 0);
    var forecastTotal = forecast.reduce(function (n, day) { return n + day.n; }, 0);
    var forecastHTML = '<ol class="forecast">' + forecast.map(function (day, i) {
      var h = forecastPeak ? Math.round((day.n / forecastPeak) * 100) : 0;
      var label = i === 0 ? 'Today' : weekdayLabel(day.date);
      return '<li' + (day.n ? ' class="has"' : '') + ' title="' + day.date + ': ' +
        plural(day.n, 'question') + ' due">' +
        '<b>' + day.n + '</b>' +
        '<span class="forecast-bar" aria-hidden="true"><i style="height:' +
          Math.max(h, 6) + '%"></i></span>' +
        '<span class="forecast-day">' + label +
          '<span class="sr-only">: ' + plural(day.n, 'question') + ' due</span></span></li>';
    }).join('') + '</ol>' +
    '<p class="small muted">' + plural(forecastTotal, 'review') +
      ' in the next 7 days' + (forecastArchived
        ? ' (' + (forecastArchived === forecastTotal ? 'all' : forecastArchived) +
          ' in the Archive)'
        : '') + '. Today includes everything already due.</p>';

    var table = rows.length ? rows.map(function (row) {
      return '<tr><td>' + esc(row.title) +
        (row.archived ? ' <span class="tag">archived</span>' : '') +
        (row.units > 1 ? ' <span class="tag units">' + plural(row.units, 'unit') + '</span>' : '') +
        '</td>' +
        '<td><div class="bar tier-' + row.tier.key + '"><i style="width:' + row.points +
          '%"></i></div></td>' +
        '<td class="num">' + row.points + '%</td>' +
        '<td><span class="tag ' + row.tier.key + '">' + row.tier.label + '</span></td>' +
        '<td class="num">' + row.attempted + '/' + row.total + '</td>' +
        '<td class="num">' + (row.attempted ? row.accuracy + '%' : '—') + '</td>' +
        '<td class="num">' + (row.due || '—') + '</td>' +
        '<td class="num"><button type="button" class="btn btn-ghost btn-sm is-danger" ' +
          'data-reset-set="' + esc(row.id) + '" aria-label="Reset progress for ' +
          esc(row.title) + '">Reset</button></td></tr>';
    }).join('') : '<tr><td colspan="8" class="muted">No sets loaded.</td></tr>';

    lastTroubleRows = trouble;
    var practiceGroups = troublePracticeBySet();
    var troubleSets = Object.keys(practiceGroups).map(function (setId) {
      var groupRows = practiceGroups[setId];
      return { id: setId, title: groupRows[0].set.title, n: groupRows.length };
    });
    var troubleButtons = troubleSets.map(function (entry) {
      /* Several sets can have trouble spots, so each button names its set. */
      var label = (entry.n === 1
        ? 'Practice this question'
        : 'Practice these ' + entry.n) +
        ' <span class="muted">· ' + esc(entry.title) + '</span>';
      var aria = entry.n === 1
        ? 'Practice this trouble question from ' + esc(entry.title)
        : 'Practice these ' + entry.n + ' trouble questions from ' + esc(entry.title);
      return '<button type="button" class="btn btn-sm" data-practice-set="' +
        esc(entry.id) + '" aria-label="' + aria + '">' + label + '</button>';
    }).join('');

    var troubleHTML = (troubleButtons
      ? '<div class="row" style="margin-bottom:.7rem">' + troubleButtons + '</div>'
      : '') + (trouble.length ? trouble.map(function (row) {
      var where = esc(row.set.title) +
        (row.unit && row.unit.title !== row.set.title ? ' · ' + esc(row.unit.title) : '');
      return '<details class="review-item"><summary>' + where + ' — missed ' +
        row.wrong + ' of ' + row.attempts + ' attempts</summary>' +
        '<div style="margin-top:.7rem">' + staticQuestionHTML(row.q) + '</div></details>';
    }).join('') : '<p class="muted small">No repeated misses yet.</p>');

    appEl.innerHTML =
      '<div class="card"><h1>Your progress</h1>' +
      '<div class="statgrid">' +
        '<div class="stat"><b>' + stats.answered + '</b><span>answers given</span></div>' +
        '<div class="stat"><b>' + stats.accuracy + '%</b><span>first-try correct</span></div>' +
        '<div class="stat"><b>' + stats.seen + '/' + stats.bankSize +
          '</b><span>questions seen</span></div>' +
        '<div class="stat"><b>' + stats.mastered + '</b><span>sets mastered</span></div>' +
        '<div class="stat"><b>' + stats.streak + '</b><span>day streak</span></div>' +
        '<div class="stat"><b>' + due.total + '</b><span>due now' +
          archivedDueNote(due) + '</span></div>' +
      '</div></div>' +
      '<div class="card"><h2>Last 14 days</h2>' + activity + '</div>' +
      '<div class="card"><h2>Next 7 days</h2>' + forecastHTML + '</div>' +
      '<div class="card"><h2>Sets</h2>' +
        '<div class="table-scroll" role="region" aria-label="Set progress table" tabindex="-1">' +
        '<table class="sets-table">' +
        '<thead><tr>' +
        '<th scope="col">Set</th><th scope="col"><span class="sr-only">Mastery bar</span></th>' +
        '<th class="num" scope="col">Mastery</th><th scope="col">Tier</th>' +
        '<th class="num" scope="col">Seen</th><th class="num" scope="col">First try</th>' +
        '<th class="num" scope="col">Due</th>' +
        '<th scope="col"><span class="sr-only">Actions</span></th>' +
        '</tr></thead><tbody>' + table + '</tbody></table></div>' +
        '<p class="table-hint small muted" aria-hidden="true">' +
          'Scroll sideways for more columns →</p></div>' +
      '<div class="card"><h2>Trouble spots</h2>' + troubleHTML + '</div>';
    bindStatsButtons();
    syncTableHint();
  }

  /* A sideways-scrolling table is only reachable by keyboard when it actually
   * overflows; the hint next to it follows the same condition. */
  function syncTableHint() {
    var wrap = document.querySelector('.table-scroll');
    if (!wrap) return;
    var overflows = wrap.scrollWidth > wrap.clientWidth + 1;
    wrap.setAttribute('tabindex', overflows ? '0' : '-1');
    var hint = document.querySelector('.table-hint');
    if (hint) hint.classList.toggle('show', overflows);
  }

  /* ------------------------------------------------------------ settings */
  function persistenceHTML() {
    var html = '';
    if (localWriteFailed) {
      html += '<p class="small warnline">Browser storage is full or blocked, so answers ' +
        'may be lost on reload. Export your progress now, then free up storage.</p>';
    }
    if (PERSISTENCE_MODE === 'disk') {
      if (diskUnreadable) {
        html += '<p class="small warnline">The progress file at <code>' +
          esc(PROGRESS_PATH || 'progress/progress.json') +
          '</code> could not be read. Your browser copy is safe and is being used. ' +
          'The next save replaces the unreadable file after keeping it as ' +
          '<code>.bak</code>.</p>' +
          '<div class="row"><button type="button" class="btn" id="repair-progress">' +
          'Replace with browser copy</button></div>';
      }
      html += diskPushFailed
        ? '<p class="small muted">Saved in this browser only; the server mirror at <code>' +
          esc(PROGRESS_PATH || 'progress/progress.json') +
          '</code> did not accept the last write.</p>'
        : '<p class="small muted">Saved to disk at <code>' +
          esc(PROGRESS_PATH || 'progress/progress.json') +
          '</code> and cached in this browser.</p>';
      return html;
    }
    html += '<p class="small muted">Browser-only: this page cannot reach the progress API. ' +
      'Start the trainer with <code>./qt</code> (or <code>python3 serve.py</code>) to save ' +
      'progress to disk.</p>';
    return html;
  }

  /* "12 answers, 3 sessions, 1 archived set": what a progress state holds, as
   * the import confirmation and its note name it. */
  function summaryText(summary) {
    var parts = [
      plural(summary.answers, 'answer'),
      plural(summary.sessions, 'session'),
      plural(summary.archivedSets, 'archived set')
    ];
    if (summary.archivedUnits) parts.push(plural(summary.archivedUnits, 'archived unit'));
    return parts.join(', ');
  }

  function renderSettings(route) {
    setPageTitle(['Settings']);
    var lengthValues = C.SESSION_LENGTHS.slice();
    /* Keep an imported legacy length visible instead of showing a select whose
     * value does not exist; the next change replaces it with a current one. */
    if (lengthValues.indexOf(state.settings.length) < 0) {
      lengthValues.push(state.settings.length);
    }
    var lengths = lengthValues.map(function (n) {
      return '<option value="' + n + '"' + (state.settings.length === n ? ' selected' : '') +
        '>' + n + '</option>';
    }).join('');

    appEl.innerHTML =
      '<div class="card"><h1>Settings</h1>' +
      '<h2 class="section-label">Session</h2>' +
      '<label class="field"><span class="field-text">Questions per session</span>' +
        '<select id="length">' + lengths + '</select></label>' +
      '<label class="field check"><input type="checkbox" id="practice-all"' +
        (state.settings.practiceAll !== false ? ' checked' : '') + '>' +
        '<span class="field-text">Practice every question in a set with 30 or fewer ' +
        'questions, regardless of the session length ' +
        '<span class="muted small">(spaced review always serves only what is due)' +
        '</span></span></label>' +
      '<label class="field"><span class="field-text">Theme</span>' +
        '<select id="theme">' +
        ['auto', 'light', 'dark'].map(function (theme) {
          return '<option value="' + theme + '"' +
            (state.settings.theme === theme ? ' selected' : '') + '>' + theme + '</option>';
        }).join('') + '</select></label>' +
      '<h2 class="section-label" style="margin-top:1.1rem">Feedback</h2>' +
      '<label class="field check"><input type="checkbox" id="s-sound"' +
        (state.settings.sound ? ' checked' : '') + '>' +
        '<span class="field-text">Sound effect on a correct and on a wrong answer ' +
        '<span class="muted small">(a right answer also pulses the card, throws ' +
        'sparks from the tick, counts the new mastery up and chimes a note longer once a ' +
        'streak is running; the clock pauses while you read the feedback either way)' +
        '</span></span></label>' +
      '<h2 class="section-label" style="margin-top:1.1rem">Sets page</h2>' +
      '<label class="field check"><input type="checkbox" id="s-overview"' +
        (state.settings.overview !== false ? ' checked' : '') + '>' +
        '<span class="field-text">Show the overview strip at the top of the Sets page ' +
        '<span class="muted small">(what is waiting in the inbox and in ' +
        '<code>inbox/overview.json</code>, and the way to the Overview page; with it ' +
        'off, the inbox is listed as a card)' +
        '</span></span></label>' +
      '</div>' +
      '<div class="card"><h2>Question data</h2>' +
      '<p class="small muted">Loaded <b>' + SOURCE_SETS.length + '</b> ' +
        (SOURCE_SETS.length === 1 ? 'set' : 'sets') + ' with <b>' +
        SOURCE_SETS.reduce(function (n, set) { return n + C.unitsOf(set).length; }, 0) +
        ' units</b> from <code>questions/index.json</code>.' +
        (LOAD_ERRORS.length ? ' <b>' + LOAD_ERRORS.length + '</b> data ' +
          plural(LOAD_ERRORS.length, 'problem') + ' — see the banner at the top.' : '') +
        ' <a href="#/format">JSON format</a>.</p>' +
      '<p class="small muted">There is no mixed practice: each session draws only from the ' +
        'set or unit you choose.</p></div>' +
      '<div class="card"><h2>Progress data</h2>' +
      persistenceHTML() +
      '<p class="muted small">Back it up as JSON if you switch machines or clear site ' +
        'data. Archived sets are included in the export.</p>' +
      '<div class="row"><button type="button" class="btn" id="export">Export JSON</button>' +
        '<button type="button" class="btn" id="import-btn" title="Merge a progress ' +
          'export into the progress here">Import JSON</button>' +
        '<button type="button" class="btn" id="replace-btn" title="Overwrite the ' +
          'progress here with a progress export">Replace from JSON</button>' +
        '<button type="button" class="btn btn-danger" id="reset">Reset all data</button>' +
        '<input type="file" id="import-file" accept="application/json" hidden></div>' +
      '<p class="small muted" id="note" role="status" style="margin-top:.7rem"></p>' +
      '</div>';

    var note = document.getElementById('note');
    $('#length').addEventListener('change', function (event) {
      state.settings.length = parseInt(event.target.value, 10);
      saveState();
    });
    $('#practice-all').addEventListener('change', function (event) {
      state.settings.practiceAll = event.target.checked;
      saveState();
    });
    $('#theme').addEventListener('change', function (event) {
      state.settings.theme = event.target.value;
      applyTheme();
      saveState();
    });
    $('#s-sound').addEventListener('change', function (event) {
      state.settings.sound = event.target.checked;
      saveState();
      /* Switching it on chimes once, so the setting proves itself with the same
       * reward a first-time correct earns. */
      if (state.settings.sound) playVerdict({ correct: true, coin: 'new', streak: 0 });
    });
    $('#s-overview').addEventListener('change', function (event) {
      state.settings.overview = event.target.checked;
      saveState();
    });
    var repair = document.getElementById('repair-progress');
    if (repair) repair.addEventListener('click', function () {
      diskUnreadable = false;
      diskPushFailed = false;
      pushProgress();
      renderSettings(route);
    });
    $('#export').addEventListener('click', function () {
      var blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      var link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = C.exportFileName(Date.now());
      link.click();
      URL.revokeObjectURL(link.href);
    });
    /* Import merges the file into this browser's progress; Replace overwrites
     * it. Both read the same hidden file input. */
    var importMode = 'merge';
    $('#import-btn').addEventListener('click', function () {
      importMode = 'merge';
      $('#import-file').click();
    });
    $('#replace-btn').addEventListener('click', function () {
      importMode = 'replace';
      $('#import-file').click();
    });
    $('#import-file').addEventListener('change', function (event) {
      var input = event.target;
      var file = input.files[0];
      /* Clear the input now, so picking the same file again (after a refusal,
       * a cancelled confirmation or a fix to the file) still fires a change. */
      input.value = '';
      if (!file) return;
      file.text().then(function (text) {
        var result = C.parseProgressImport(text, Date.now());
        if (!result.ok) {
          note.textContent = result.message;
          return;
        }
        var merge = importMode === 'merge';
        var question = merge
          ? 'Merge the progress in "' + file.name + '" (' +
            summaryText(C.progressSummary(result.state)) + ') into your current progress (' +
            summaryText(C.progressSummary(state)) + ')? Each question keeps its most ' +
            'recent record, counters keep the larger value, and your settings and ' +
            'archived copies here stay as they are.'
          : 'Replace your current progress (' +
            summaryText(C.progressSummary(state)) + ') with the progress in "' + file.name +
            '" (' + summaryText(C.progressSummary(result.state)) + ')? ' +
            'Everything here now is overwritten; export it first to keep a copy.';
        if (!window.confirm(question)) {
          note.textContent = 'Import cancelled. Your progress is unchanged.';
          return;
        }
        state = merge ? C.mergeImported(state, result.state, Date.now()) : result.state;
        var saved = saveState();
        applyTheme();
        renderPills();
        /* The controls above show the old settings; repaint them from the
         * imported ones, then report on the fresh page. */
        renderSettings(route);
        document.getElementById('note').textContent = (merge ? 'Merged: ' : 'Imported: ') +
          summaryText(C.progressSummary(state)) + '.' +
          (saved ? '' : ' The browser could not save it (storage is full).');
      }, function (err) {
        note.textContent = 'Could not read "' + file.name + '"' +
          (err && err.message ? ': ' + err.message : '') + '. Your progress is unchanged.';
      });
    });
    $('#reset').addEventListener('click', function () {
      if (!window.confirm('Delete all practice history, progress and archived copies? ' +
          'Your source sets stay in questions/index.json.')) return;
      clearStoredState();
      state = C.emptyState(Date.now());
      session = null;
      clearStoredSession();
      saveState();
      applyTheme();
      renderPills();
      renderSettings(route);
      document.getElementById('main').focus({ preventScroll: true });
    });
  }

  /* ------------------------------------------------------------ format */
  function renderFormat() {
    setPageTitle(['Format']);
    var indexExample = JSON.stringify({ sets: ['example-set'] }, null, 2);
    var folderExample = JSON.stringify({
      id: 'example-set',
      title: 'Example Set',
      description: 'Optional one-line description.',
      units: ['unit-1.json', 'unit-2.json']
    }, null, 2);
    var unitExample = JSON.stringify({
      id: 'unit-1',
      title: 'Unit 1',
      questions: [
        {
          id: 'q1',
          passage: 'Optional context or passage.',
          image: 'images/australia-map.png',
          imageAlt: 'Map of Australia with Canberra marked.',
          imageCaption: 'Optional caption under the image.',
          question: 'What is the capital of Australia?',
          choices: ['Sydney', 'Canberra', 'Melbourne', 'Perth'],
          answer: 1,
          explanation: 'Canberra is the capital of Australia.',
          explanations: [
            'Sydney is the largest city, but it is not the capital.',
            'Canberra is the capital of Australia.',
            'Melbourne is a large city, but it is not the capital.',
            'Perth is the capital of Western Australia, not of the country.'
          ]
        }
      ]
    }, null, 2);

    appEl.innerHTML =
      '<div class="card"><h1>Question JSON format</h1>' +
      '<p>A question set is a <b>folder</b> under <code>questions/</code>. The app fetches ' +
      '<code>questions/index.json</code> at startup; it lists the set folders by name:</p>' +
      '<pre class="code">' + esc(indexExample) + '</pre>' +
      '<p>Each folder has its own <code>index.json</code> that names the set and the unit ' +
      'files that make it up:</p>' +
      '<pre class="code">' + esc(folderExample) + '</pre>' +
      '<p>Each unit file holds the questions. A set with one unit needs just one file. A set ' +
      'with several units gets a single card on the set list, with its units on the right; ' +
      'each unit is practised, reviewed and archived on its own, and the set as a whole has ' +
      'the same three options:</p>' +
      '<pre class="code">' + esc(unitExample) + '</pre>' +
      '<h2>Set folder index fields</h2><table><thead><tr>' +
        '<th scope="col">Field</th><th scope="col"></th>' +
      '<th scope="col">Meaning</th></tr></thead><tbody>' +
      '<tr><td><code>id</code></td><td>optional</td><td>Stable, unique set id. Progress ' +
        'and archiving are keyed by it; it defaults to the folder name.</td></tr>' +
      '<tr><td><code>title</code></td><td>required</td><td>Name shown on the set card.</td></tr>' +
      '<tr><td><code>description</code></td><td>optional</td><td>Short line under the title.</td></tr>' +
      '<tr><td><code>units</code></td><td>required</td><td>One or more bare unit file names ' +
        'in the same folder, in display order.</td></tr></tbody></table>' +
      '<h2>Unit fields</h2><table><thead><tr><th scope="col">Field</th>' +
      '<th scope="col"></th><th scope="col">Meaning</th>' +
      '</tr></thead><tbody>' +
      '<tr><td><code>id</code></td><td>required</td><td>Unique within the set.</td></tr>' +
      '<tr><td><code>title</code></td><td>required</td><td>Name shown on the unit row.</td></tr>' +
      '<tr><td><code>description</code></td><td>optional</td><td>Short line under the title.</td></tr>' +
      '<tr><td><code>questions</code></td><td>required</td><td>Non-empty array of question ' +
        'objects. Question ids must be unique across the whole set, because progress is ' +
        'keyed by set id plus question id.</td></tr></tbody></table>' +
      '<h2>Question fields</h2><table><thead><tr><th scope="col">Field</th>' +
      '<th scope="col"></th><th scope="col">Meaning</th>' +
      '</tr></thead><tbody>' +
      '<tr><td><code>id</code></td><td>required</td><td>Unique within the set. Stable ids ' +
        'keep progress attached when you edit the file.</td></tr>' +
      '<tr><td><code>question</code></td><td>required</td><td>The question stem.</td></tr>' +
      '<tr><td><code>choices</code></td><td>required</td><td>Two or more choice strings. ' +
        'Labels A, B, C … are generated from their order. The app appends a final ' +
        '<b>I don\'t know</b> choice, which is always graded wrong and is not part of ' +
        'the JSON.</td></tr>' +
      '<tr><td><code>answer</code></td><td>required</td><td>0-based index of the correct ' +
        'authored choice. The example answer <code>1</code> means the second choice. ' +
        'The automatic <b>I don\'t know</b> choice can never be the answer.</td></tr>' +
      '<tr><td><code>passage</code></td><td>optional</td><td>Context shown above the question. ' +
        'Blank lines separate paragraphs; lines starting with • become a list.</td></tr>' +
      '<tr><td><code>image</code></td><td>optional</td><td>Image shown between the passage ' +
        'and the stem. Bare paths resolve against <code>questions/</code>; absolute URLs ' +
        'and <code>data:</code> URIs also work.</td></tr>' +
      '<tr><td><code>imageAlt</code></td><td>optional</td><td>Alt text for the image; without ' +
        'it the image has no text alternative for screen readers.</td></tr>' +
      '<tr><td><code>imageCaption</code></td><td>optional</td><td>Caption shown under the ' +
        'image.</td></tr>' +
      '<tr><td><code>explanation</code></td><td>optional</td><td>Overall explanation shown ' +
        'after answering.</td></tr>' +
      '<tr><td><code>explanations</code></td><td>optional</td><td>One entry per authored ' +
        'choice (string or <code>null</code>); each non-empty entry is shown under that ' +
        'choice.</td></tr>' +
      '</tbody></table>' +
      '<p class="small muted">A broken unit file is skipped and reported in the banner with ' +
      'its folder and file name; the rest of the set still loads. Duplicate or missing set ' +
      'ids are reported too.</p></div>' +
      '<div class="card"><h2>The inbox and the overview</h2>' +
      '<p>The <code>inbox/</code> folder at the top of the repository, apart from ' +
      '<code>questions/</code>, holds questions asked of you, with no right answer. ' +
      '<code>inbox/index.json</code> lists its unit files like a set index (<code>title</code> ' +
      'and <code>id</code> may be left out); every answer counts as right and is written ' +
      'to <code>inbox/responses.json</code>.</p>' +
      '<table><thead><tr><th scope="col">Field</th><th scope="col"></th>' +
      '<th scope="col">Meaning</th></tr></thead><tbody>' +
      '<tr><td><code>type</code></td><td>optional</td><td><code>single</code>, ' +
        '<code>multiple</code>, <code>text</code> or <code>info</code>. Defaults to ' +
        '<code>single</code> with choices and <code>text</code> without.</td></tr>' +
      '<tr><td><code>choices</code></td><td>single, multiple</td><td>Two or more choice ' +
        'strings; there is no <code>answer</code>.</td></tr>' +
      '<tr><td><code>recommended</code></td><td>optional</td><td>The suggested choice ' +
        'index, or a list of them for <code>multiple</code>.</td></tr>' +
      '<tr><td><code>note</code></td><td>optional</td><td><code>false</code> hides the ' +
        'note field.</td></tr>' +
      '<tr><td><code>placeholder</code></td><td>optional</td><td>Hint text of the answer ' +
        'box.</td></tr>' +
      '<tr><td><code>images</code></td><td>optional</td><td>A list of paths or ' +
        '<code>{ src, alt, caption }</code>, after <code>image</code>.</td></tr>' +
      '<tr><td><code>passage</code>, <code>explanation</code></td><td>optional</td><td>Light ' +
        'markdown: headings, lists, quotes, code, bold, italic and links.</td></tr>' +
      '</tbody></table>' +
      '<p><code>inbox/overview.json</code> (optional) is the brief at the top of the ' +
      '<a href="#/overview">Overview</a> page, above every inbox question: ' +
      '<code>{ "title", "updated", "sections": [{ "title", "text", "items" }] }</code>, an ' +
      'item being a string or <code>{ "text", "done", "note" }</code>. The Sets page shows ' +
      'only a strip with the counts, which Settings can turn off. The full reference is in ' +
      '<code>questions/README.md</code>.</p></div>' +
      '<div class="card"><h2>Running it</h2>' +
      '<p>Start the trainer from the repository root:</p>' +
      '<pre class="code">./qt' + '\n' +
      'http://127.0.0.1:8765/app/</pre>' +
      '<p><code>qt</code> serves the repository and opens the app. It also writes progress ' +
      'to <code>progress/progress.json</code>; use <code>--no-open</code>, <code>--port</code>, ' +
      '<code>--host</code> or <code>--progress</code> to change that. The app reads ' +
      '<code>questions/index.json</code> with <code>fetch</code>, so opening ' +
      '<code>index.html</code> directly from disk does not work in browsers that block ' +
      '<code>file://</code> reads.</p>' +
      '<p>A plain static server still works (for example ' +
      '<code>python3 -m http.server 8765</code>): progress then stays in this browser only, ' +
      'and Settings says so. <b>Archive</b> moves a set off the active list and keeps a copy ' +
      'of its questions and progress; <b>Restore</b> brings it back, even if the source file ' +
      'no longer lists it.</p></div>';
  }

  /* ------------------------------------------------------------ shortcuts */
  /* The skip link must not rewrite the hash: the router reads it, so
   * href="#main" would leave the current page (and render the set list). It
   * scrolls to the top and lands focus on the main landmark instead. */
  (function () {
    var skip = document.querySelector('a.skip');
    if (!skip) return;
    skip.addEventListener('click', function (event) {
      var main = document.getElementById('main');
      if (!main) return;
      event.preventDefault();
      main.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    });
  })();

  var shortcutsOpener = null;

  function openShortcuts(opener) {
    var dialog = document.getElementById('shortcuts');
    if (!dialog || typeof dialog.showModal !== 'function' || dialog.open) return;
    shortcutsOpener = opener || document.activeElement;
    dialog.showModal();
    var close = document.getElementById('shortcuts-close');
    if (close) close.focus();
    else dialog.focus();
  }

  (function () {
    var dialog = document.getElementById('shortcuts');
    if (!dialog) return;
    dialog.addEventListener('click', function (event) {
      /* A click on the backdrop reports the dialog itself as the target, but so
       * does a click in the dialog's own padding; only a point outside the
       * dialog box is a backdrop click. */
      if (event.target !== dialog) return;
      var rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right ||
          event.clientY < rect.top || event.clientY > rect.bottom) {
        dialog.close();
      }
    });
    /* Covers the Close button and Esc alike; focus returns to what opened it. */
    dialog.addEventListener('close', function () {
      var opener = shortcutsOpener;
      shortcutsOpener = null;
      if (opener && opener !== document.body && opener !== document.documentElement &&
          typeof opener.focus === 'function' && document.contains(opener)) {
        opener.focus();
        return;
      }
      var main = document.getElementById('main');
      if (main) main.focus();
    });
  })();

  /* The Results screen: R retries the missed questions and P practises again,
   * the same as their buttons, so a keyboard-only session does not end on a
   * screen reachable only by mouse or Tab. Like the other shortcuts they never
   * fire while typing, with a modifier, in a dialog or on key repeat. */
  document.addEventListener('keydown', function (event) {
    if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
    var key = (event.key || '').toLowerCase();
    if (key !== 'r' && key !== 'p') return;
    if (parseHash().path !== '/practice' || !session ||
        session.index < session.questions.length) return;
    if (document.querySelector('dialog[open]')) return;
    var target = event.target || {};
    var tag = (target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea' ||
        target.isContentEditable) return;
    var button = document.getElementById(key === 'r' ? 'retry' : 'again');
    if (!button) return;
    event.preventDefault();
    button.click();
  });

  /* `?` opens the help from any route, but never while typing or editing. The
   * practice key handler ignores it, so it cannot choose a letter as well. */
  document.addEventListener('keydown', function (event) {
    if (event.key !== '?' || event.ctrlKey || event.metaKey || event.altKey) return;
    var target = event.target || {};
    var tag = (target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea' ||
        target.isContentEditable) return;
    var dialog = document.getElementById('shortcuts');
    if (dialog && dialog.open) return;
    event.preventDefault();
    openShortcuts(document.activeElement);
  });

  /* `/` jumps to the filter box on Sets and Browse (the search box on Search),
   * the usual search shortcut. Like `?` it never fires while typing, editing or in a dialog. */
  document.addEventListener('keydown', function (event) {
    if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
    var target = event.target || {};
    var tag = (target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea' ||
        target.isContentEditable) return;
    if (document.querySelector('dialog[open]')) return;
    var input = document.getElementById('set-filter') ||
      document.getElementById('browse-filter') ||
      document.getElementById('question-search');
    if (!input) return;
    event.preventDefault();
    input.focus();
    input.select();
  });

  /* ------------------------------------------------------------ keyboard */
  /* In the browser, ← → and J K step through the filtered list. */
  document.addEventListener('keydown', function (event) {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    if (parseHash().path !== '/browse' || !browseView) return;
    if (document.querySelector('dialog[open]')) return;
    var tag = (event.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
    var key = event.key;
    var step = key === 'ArrowLeft' || key === 'k' ? -1
      : key === 'ArrowRight' || key === 'j' ? 1 : 0;
    if (!step) return;
    event.preventDefault();
    stepBrowse(browseView, step);
  });

  function focusChoice(index) {
    var button = $('#choices .choice[data-i="' + index + '"]');
    if (button && !button.disabled) button.focus();
  }

  /* Arrow keys behave like a native radio group: they select as they move.
   * Crossed-out choices are skipped, because they cannot be chosen. */
  function moveChoice(from, step) {
    var count = C.choicesFor(session.questions[session.index]).length;
    for (var i = 1; i <= count; i++) {
      var next = ((from + step * i) % count + count) % count;
      if (session.excluded[next]) continue;
      selectChoice(next);
      focusChoice(next);
      return;
    }
  }

  function edgeChoice(fromEnd) {
    var count = C.choicesFor(session.questions[session.index]).length;
    for (var i = 0; i < count; i++) {
      var index = fromEnd ? count - 1 - i : i;
      if (session.excluded[index]) continue;
      selectChoice(index);
      focusChoice(index);
      return;
    }
  }

  /* The choice a key names: A–Z, or 1–9. Caps Lock still types a letter that
   * chooses; with Shift held a digit key reports its symbol (Shift+1 is "!"),
   * so digits are read from the physical key instead. */
  function choiceKeyIndex(event) {
    var key = (event.key || '').toUpperCase();
    if (key.length === 1 && key >= 'A' && key <= 'Z') return key.charCodeAt(0) - 65;
    var number = '123456789'.indexOf(key);
    if (number >= 0) return number;
    var digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code || '');
    return digit && event.shiftKey ? parseInt(digit[1], 10) - 1 : -1;
  }

  /* M flips the answer-sound setting without leaving the session. It is the
   * same saved setting as the Settings switch; switching it on chimes once,
   * like that switch, and the Muted pill shows while it is off. */
  function toggleSound() {
    state.settings.sound = !state.settings.sound;
    saveState();
    var pill = document.getElementById('sound-pill');
    if (pill) pill.hidden = state.settings.sound;
    var status = document.getElementById('sound-status');
    if (status) status.textContent = state.settings.sound ? 'Sound on' : 'Sound off';
    if (state.settings.sound) playVerdict({ correct: true, coin: 'new', streak: 0 });
  }

  function focusQuestionOrMain() {
    var stem = document.querySelector('#qcard .stem');
    if (stem) { stem.focus({ preventScroll: true }); return; }
    var main = document.getElementById('main');
    if (main) main.focus({ preventScroll: true });
  }

  document.addEventListener('keydown', function (event) {
    /* Browser and OS shortcuts such as Ctrl+A or Alt+B must never pick a
     * choice. Shift is ours: Shift with a choice key crosses that choice out. */
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (parseHash().path !== '/practice' || !session ||
        session.index >= session.questions.length) return;
    /* The help dialog is modal: its key events must not answer questions. */
    if (document.querySelector('dialog[open]')) return;
    var tag = (event.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'a') return;
    var cls = event.target.classList || { contains: function () { return false; } };

    /* Holding the key must not run through the whole session. */
    if (event.key === 'Delete') {
      if (event.shiftKey || event.repeat) return;
      event.preventDefault();
      deleteCurrentQuestion();
      return;
    }

    if (event.key === 'Enter' || event.key === ' ') {
      /* A focused choice: Enter checks/advances; Space selects natively. */
      if (cls.contains('choice')) {
        if (event.key === 'Enter') {
          event.preventDefault();
          action();
        }
        return;
      }
      /* The cross-out button and the action button handle their own activation. */
      if (cls.contains('elim') || event.target.id === 'action' || tag === 'button') return;
      if (session.checked || session.selected != null) {
        event.preventDefault();
        action();
      }
      return;
    }

    if (cls.contains('choice') && !session.checked) {
      var from = parseInt(event.target.getAttribute('data-i'), 10);
      if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
        event.preventDefault();
        moveChoice(from, 1);
        return;
      }
      if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
        event.preventDefault();
        moveChoice(from, -1);
        return;
      }
      if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        edgeChoice(event.key === 'End');
        return;
      }
    }

    var index = choiceKeyIndex(event);
    var count = C.choicesFor(session.questions[session.index]).length;
    /* M toggles sound, unless this question has a choice M (13+ choices),
     * where the letter keeps choosing. */
    if ((event.key === 'm' || event.key === 'M') && !event.shiftKey && index >= count) {
      if (event.repeat) return;
      event.preventDefault();
      toggleSound();
      return;
    }
    if (index >= 0 && index < count) {
      event.preventDefault();
      if (event.shiftKey) {
        toggleExcluded(index);
        return;
      }
      selectChoice(index);
      /* A letter shortcut also puts the keyboard in the group, so the arrow
       * keys and Tab continue from the chosen option. */
      if (session.selected === index) focusChoice(index);
    }
  });

  /* ------------------------------------------------------------ light markdown */
  /* Inbox passages, explanations and the overview take a little markdown:
   * #–### headings, - or * or • bullets, 1. numbered lists, > quotes, ```
   * code blocks, and **bold**, *italic*, `code`, [label](url) inline. Quiz
   * sets keep richTextHTML, so their passages render exactly as before. */
  function inlineHTML(value) {
    return C.inlineMarks(value).map(function (run) {
      if (run.kind === 'b') return '<strong>' + esc(run.text) + '</strong>';
      if (run.kind === 'i') return '<em>' + esc(run.text) + '</em>';
      if (run.kind === 'code') return '<code>' + esc(run.text) + '</code>';
      if (run.kind === 'a') {
        var outside = /^https?:/i.test(run.href);
        return '<a href="' + esc(run.href) + '"' +
          (outside ? ' target="_blank" rel="noopener noreferrer"' : '') + '>' +
          esc(run.text) + '</a>';
      }
      return esc(run.text);
    }).join('');
  }

  function markdownHTML(value) {
    if (!value) return '';
    var html = '';
    var list = null;
    var para = [];
    var quote = [];
    var code = null;
    function flushPara() {
      if (para.length) html += '<p>' + inlineHTML(para.join(' ')) + '</p>';
      para = [];
    }
    function flushList() {
      if (list) html += '</' + list + '>';
      list = null;
    }
    function flushQuote() {
      if (quote.length) html += '<blockquote>' + inlineHTML(quote.join(' ')) + '</blockquote>';
      quote = [];
    }
    function flushAll() { flushPara(); flushList(); flushQuote(); }
    value.split('\n').forEach(function (raw) {
      if (code !== null) {
        if (/^\s*```/.test(raw)) {
          html += '<pre><code>' + esc(code.join('\n')) + '</code></pre>';
          code = null;
        } else code.push(raw);
        return;
      }
      var line = raw.trim();
      if (/^```/.test(line)) { flushAll(); code = []; return; }
      if (!line) { flushAll(); return; }
      var heading = /^(#{1,3})\s+(.*)$/.exec(line);
      if (heading) {
        flushAll();
        html += '<h' + (heading[1].length + 2) + ' class="md-h">' + inlineHTML(heading[2]) +
          '</h' + (heading[1].length + 2) + '>';
        return;
      }
      var bullet = /^(?:[-*•‣▪])\s+(.*)$/.exec(line);
      var number = /^\d+[.)]\s+(.*)$/.exec(line);
      if (bullet || number) {
        flushPara(); flushQuote();
        var kind = bullet ? 'ul' : 'ol';
        if (list !== kind) { flushList(); html += '<' + kind + '>'; list = kind; }
        html += '<li>' + inlineHTML((bullet || number)[1]) + '</li>';
        return;
      }
      var quoted = /^>\s?(.*)$/.exec(line);
      if (quoted) { flushPara(); flushList(); quote.push(quoted[1]); return; }
      flushList(); flushQuote();
      para.push(line);
    });
    if (code !== null) html += '<pre><code>' + esc(code.join('\n')) + '</code></pre>';
    flushAll();
    return html;
  }

  /* ------------------------------------------------------------ overview */
  function overviewOn() {
    return state.settings.overview !== false;
  }

  function inboxHref(setId, questionId) {
    var params = new URLSearchParams();
    params.set('set', setId);
    if (questionId) params.set('q', questionId);
    return '#/inbox?' + params.toString();
  }

  function todayHeading() {
    try {
      return new Date().toLocaleDateString(undefined,
        { weekday: 'long', day: 'numeric', month: 'long' });
    } catch (err) {
      return fmtDate(Date.now());
    }
  }

  /* Everything the overview has to say, counted: for the strip on the Sets
   * page and the head of the Overview page. */
  function overviewCounts() {
    var counts = { answer: 0, read: 0, answered: 0, items: 0, sets: [] };
    INBOX_SETS.forEach(function (set) {
      var stats = C.inboxStats(set, INBOX_RESPONSES[set.id]);
      stats.waitingQuestions.forEach(function (question) {
        if (question.type === 'info') counts.read++;
        else counts.answer++;
      });
      counts.answered += stats.answered;
      if (stats.waiting) counts.sets.push({ set: set, waiting: stats.waiting });
    });
    (OVERVIEW ? OVERVIEW.sections : []).forEach(function (section) {
      section.items.forEach(function (item) { if (!item.done) counts.items++; });
    });
    return counts;
  }

  function overviewTitle() {
    return (OVERVIEW && OVERVIEW.title) || todayHeading();
  }

  /* Where "Answer" goes: the first inbox set with a question waiting. */
  function firstWaitingHref(counts) {
    return counts.sets.length ? inboxHref(counts.sets[0].set.id) : '';
  }

  /* The Sets page carries only a strip: the overview's title, what is
   * waiting, and the way in. Nothing to show, nothing drawn. */
  function overviewStripHTML() {
    if (!overviewOn() || (!OVERVIEW && !INBOX_SETS.length)) return '';
    var counts = overviewCounts();
    var chips = [];
    if (counts.answer) chips.push('<span class="ov-chip ov-chip-ask"><b>' + counts.answer +
      '</b> to answer</span>');
    if (counts.read) chips.push('<span class="ov-chip"><b>' + counts.read + '</b> to read</span>');
    (OVERVIEW ? OVERVIEW.sections : []).forEach(function (section) {
      var open = section.items.filter(function (item) { return !item.done; }).length;
      if (section.title && open) chips.push('<span class="ov-chip"><b>' + open + '</b> ' +
        esc(section.title.toLowerCase()) + '</span>');
    });
    if (!chips.length) chips.push('<span class="muted">Nothing waiting</span>');
    var answerHref = firstWaitingHref(counts);
    return '<section class="card ov-strip" aria-label="Overview">' +
      '<a class="ov-strip-main" href="#/overview">' +
        '<span class="ov-strip-title">' + esc(overviewTitle()) + '</span>' +
        '<span class="ov-chips">' + chips.join('') + '</span>' +
      '</a>' +
      '<span class="row ov-strip-actions">' +
        (counts.answer && answerHref ? '<a class="btn btn-primary btn-sm" href="' +
          esc(answerHref) + '">Answer ' + counts.answer + '</a>' : '') +
        '<a class="btn btn-sm" href="#/overview">Open overview</a>' +
      '</span></section>';
  }

  function overviewSectionHTML(section, i) {
    return '<section class="ov-section" style="--i:' + i + '">' +
      (section.title ? '<h2 class="section-label">' + esc(section.title) + '</h2>' : '') +
      (section.text ? '<div class="md">' + markdownHTML(section.text) + '</div>' : '') +
      (section.items.length ? '<ul class="ov-items">' + section.items.map(function (item) {
        return '<li class="' + (item.done ? 'done' : '') + '">' +
          '<span class="ov-mark" aria-hidden="true"></span>' +
          '<span class="ov-text">' + (item.done ? '<span class="sr-only">Done: </span>' : '') +
            inlineHTML(item.text) +
            (item.note ? '<span class="ov-note">' + inlineHTML(item.note) + '</span>' : '') +
          '</span></li>';
      }).join('') + '</ul>' : '') +
      '</section>';
  }

  function responseSummaryHTML(question, response) {
    if (!response) return '';
    var answer = [response.labels.join(', '), response.text].filter(Boolean).map(esc).join(' · ');
    return '<span class="ov-answer">' + (answer ||
      (question.type === 'info' ? 'Read' : 'Answered')) +
      (response.note ? ' <span class="muted">— ' + esc(response.note) + '</span>' : '') +
      '</span>';
  }

  /* One inbox set on the Overview page: a block per unit, every question in
   * it, waiting ones marked and answered ones with what you said. */
  function inboxSetBlocksHTML(set, first) {
    var responses = INBOX_RESPONSES[set.id] || {};
    return set.units.map(function (unit, k) {
      var questions = unit.questions;
      var waiting = questions.filter(function (question) { return !responses[question.id]; });
      if (!questions.length) return '';
      return '<section class="card ov-block" style="--i:' + (first + k) + '">' +
        '<div class="ov-block-head"><h2>' + esc(unit.title) +
          (INBOX_SETS.length > 1 ? ' <span class="muted small">· ' + esc(set.title) + '</span>' : '') +
          '</h2><span class="ov-count">' + (waiting.length
            ? waiting.length + ' waiting' : 'all done') + '</span></div>' +
        (unit.description ? '<p class="muted small">' + esc(unit.description) + '</p>' : '') +
        '<ul class="ov-qs">' + questions.map(function (question) {
          var response = responses[question.id];
          return '<li class="' + (response ? 'done' : 'waiting') + '">' +
            '<span class="ov-mark" aria-hidden="true"></span>' +
            '<span class="ov-q">' +
              '<a href="' + esc(inboxHref(set.id, question.id)) + '">' +
                (response ? '<span class="sr-only">Done: </span>' : '') +
                esc(question.question) + '</a>' +
              ' <span class="tag type-tag">' + TYPE_LABEL[question.type] + '</span>' +
              responseSummaryHTML(question, response) +
            '</span></li>';
        }).join('') + '</ul>' +
        (waiting.length ? '<p class="row"><a class="btn btn-primary btn-sm" href="' +
          esc(inboxHref(set.id, waiting[0].id)) + '">' +
          (waiting.every(function (q) { return q.type === 'info'; }) ? 'Read ' : 'Answer ') +
          waiting.length + '</a></p>' : '') +
        '</section>';
    }).join('');
  }

  /* #/overview: the whole overview file and every inbox question. */
  function renderOverview() {
    var title = overviewTitle();
    setPageTitle([title, 'Overview']);
    var counts = overviewCounts();
    var sections = OVERVIEW ? OVERVIEW.sections : [];
    var answerHref = firstWaitingHref(counts);
    var summary = [];
    if (counts.answer) summary.push(plural(counts.answer, 'question') + ' to answer');
    if (counts.read) summary.push(counts.read + ' to read');
    if (counts.answered) summary.push(counts.answered + ' done');

    var html = '<div class="overview-view">' +
      '<div class="prac-head">' +
        '<a class="btn btn-ghost btn-sm" href="#/">← Sets</a>' +
        '<h1 class="head-title">' + esc(title) + '</h1>' +
        '<div class="prac-tools">' +
          (OVERVIEW && OVERVIEW.updated
            ? '<span class="pill" title="When inbox/overview.json was written">Updated ' +
              esc(OVERVIEW.updated) + '</span>' : '') +
        '</div>' +
      '</div>';
    if (!overviewOn()) {
      html += '<div class="card"><p class="muted">The overview is turned off in ' +
        '<a href="#/settings">Settings</a>; this page still works.</p></div>';
    }
    if (sections.length) {
      html += '<section class="card overview" aria-label="Brief"><div class="ov-grid">' +
        sections.map(overviewSectionHTML).join('') + '</div></section>';
    }
    if (INBOX_SETS.length) {
      html += '<div class="ov-inbox-head"><h2>Inbox</h2>' +
        (summary.length ? '<span class="muted">' + summary.join(' · ') + '</span>' : '') +
        (counts.answer && answerHref ? '<a class="btn btn-primary btn-sm" href="' +
          esc(answerHref) + '">Answer all</a>' : '') + '</div>';
      var first = sections.length;
      html += '<div class="ov-blocks">' + INBOX_SETS.map(function (set) {
        var out = inboxSetBlocksHTML(set, first);
        first += set.units.length;
        return out;
      }).join('') + '</div>';
    }
    if (!sections.length && !INBOX_SETS.length) {
      html += '<div class="card"><h2>Nothing here</h2><p class="muted">Write ' +
        '<code>inbox/overview.json</code> or <code>inbox/index.json</code> with a unit of ' +
        'questions; the <a href="#/format">format page</a> ' +
        'shows how.</p></div>';
    }
    appEl.innerHTML = html + '</div>';
  }

  /* With the overview off, inbox sets are still reachable: one card each,
   * above the quiz sets. */
  function inboxCardsHTML() {
    if (!INBOX_SETS.length) return '';
    return '<section class="set-list inbox-list"><h2>Inbox</h2><div class="sets">' +
      INBOX_SETS.map(function (set) {
        var stats = C.inboxStats(set, INBOX_RESPONSES[set.id]);
        return '<article class="card inbox-card">' +
          '<div class="inbox-card-text"><h3>' + esc(set.title) + '</h3>' +
            (set.description ? '<p class="muted small">' + esc(set.description) + '</p>' : '') +
            '<p class="small">' + (stats.waiting ? '<b>' + stats.waiting + ' waiting</b> · ' : '') +
              plural(stats.answered, 'answer') + ' on file</p></div>' +
          '<div class="row">' +
            (stats.waiting ? '<a class="btn btn-primary btn-sm" href="' +
              esc(inboxHref(set.id)) + '">Answer</a>' : '') +
            (stats.answered ? '<a class="btn btn-sm" href="' +
              esc(inboxHref(set.id, C.questionsOf(set)[0].id)) + '">Your answers</a>' : '') +
          '</div></article>';
      }).join('') + '</div></section>';
  }

  /* ------------------------------------------------------------ inbox */
  /* One inbox set on screen at a time: the question index, the draft being
   * written, and whether the question on screen was just sent. */
  var inbox = null;

  function inboxBack() {
    return overviewOn() ? { href: '#/overview', label: 'Overview' } : { href: '#/', label: 'Sets' };
  }

  function inboxSet(setId) {
    if (!setId) return INBOX_SETS[0] || null;
    for (var i = 0; i < INBOX_SETS.length; i++) {
      if (INBOX_SETS[i].id === setId) return INBOX_SETS[i];
    }
    return null;
  }

  function draftFor(set, question) {
    var saved = (INBOX_RESPONSES[set.id] || {})[question.id];
    return {
      choices: saved ? saved.choices.slice() : [],
      text: saved ? saved.text : '',
      note: saved ? saved.note : ''
    };
  }

  function openInboxQuestion(index) {
    var question = C.questionsOf(inbox.set)[index];
    inbox.index = index;
    inbox.draft = draftFor(inbox.set, question);
    inbox.sent = false;
    inbox.error = '';
  }

  function renderInbox(params) {
    var set = inboxSet(params.get('set') || '');
    if (!set) {
      setPageTitle(['Inbox']);
      appEl.innerHTML = '<div class="card"><h1>No inbox</h1>' +
        '<p class="muted">There is no <code>inbox/index.json</code>, or it could not be ' +
        'read.</p>' +
        '<p><a class="btn" href="#/">← Sets</a></p></div>';
      return;
    }
    var questions = C.questionsOf(set);
    var wanted = params.get('q') || '';
    if (!inbox || inbox.set !== set) {
      inbox = { set: set, index: 0, draft: null, sent: false, error: '', done: false };
      openInboxQuestion(C.inboxStart(set, INBOX_RESPONSES[set.id], wanted));
    } else if (wanted && questions[inbox.index].id !== wanted) {
      inbox.done = false;
      openInboxQuestion(C.inboxStart(set, INBOX_RESPONSES[set.id], wanted));
    }
    if (inbox.done) { renderInboxDone(); return; }

    setPageTitle([set.title, 'Inbox']);
    appEl.innerHTML =
      '<div class="practice-view inbox-view" id="practice-view">' +
        '<div class="prac-head">' +
          '<a class="btn btn-ghost btn-sm" href="' + inboxBack().href + '">← ' +
            inboxBack().label + '</a>' +
          '<h1 class="head-title">' + esc(set.title) +
            ' <span class="muted small head-mode">· Answer</span></h1>' +
          '<div class="prac-tools">' +
            '<span class="pill" id="inbox-waiting"></span>' +
            '<span class="pill sound-pill" id="sound-pill"' +
              (state.settings.sound ? ' hidden' : '') + '>Muted</span>' +
          '</div>' +
        '</div>' +
        '<div class="dots" id="dots"></div>' +
        '<div class="card" id="qcard"></div>' +
      '</div>';
    showInboxQuestion(false);
  }

  function paintInboxStatus() {
    var set = inbox.set;
    var responses = INBOX_RESPONSES[set.id] || {};
    var stats = C.inboxStats(set, responses);
    var pill = document.getElementById('inbox-waiting');
    if (pill) pill.textContent = stats.waiting ? stats.waiting + ' waiting' : 'All answered';
    var dots = document.getElementById('dots');
    if (!dots) return;
    dots.innerHTML = C.questionsOf(set).map(function (question, i) {
      var answered = !!responses[question.id];
      var cls = answered ? 'correct' : (i === inbox.index ? 'current' : '');
      if (i === inbox.index) cls += ' here';
      return '<a class="dot ' + cls + '" href="' + esc(inboxHref(set.id, question.id)) +
        '" title="' + esc((i + 1) + ' · ' + (answered ? 'answered' : 'waiting') + ' · ' +
          question.question.slice(0, 60)) + '"' +
        (i === inbox.index ? ' aria-current="step"' : '') + '><span class="sr-only">Question ' +
        (i + 1) + (answered ? ', answered' : '') + '</span></a>';
    }).join('');
  }

  function inboxFiguresHTML(question) {
    return question.figures.map(function (figure) {
      var src = C.resolveImage(figure.src, INBOX_IMAGE_BASE);
      if (!src) return '';
      return '<figure class="q-figure">' +
        '<img class="q-figure-img" src="' + esc(src) + '" alt="' + esc(figure.alt) +
          '" loading="lazy" decoding="async">' +
        '<div class="figure-error">Image could not be loaded.</div>' +
        (figure.caption ? '<figcaption>' + esc(figure.caption) + '</figcaption>' : '') +
        '</figure>';
    }).join('');
  }

  var TYPE_LABEL = { single: 'Pick one', multiple: 'Pick any', text: 'Write', info: 'Read' };

  function inboxChoiceRow(question, i) {
    var picked = inbox.draft.choices.indexOf(i) >= 0;
    var cls = 'choice-row';
    if (inbox.sent) cls += picked ? ' is-correct' : ' dimmed';
    else cls += ' live' + (picked ? ' selected' : '');
    var recommended = question.recommended.indexOf(i) >= 0;
    return '<div class="' + cls + '">' +
      '<button type="button" class="choice" role="' +
        (question.type === 'multiple' ? 'checkbox' : 'radio') + '" aria-checked="' + picked +
        '" data-i="' + i + '"' + (inbox.sent ? ' disabled' : '') + '>' +
        '<span class="letter">' + letterFor(i) + '</span>' +
        '<span class="choice-text">' + esc(question.choices[i]) +
          (recommended ? ' <span class="rec-tag">Recommended</span>' : '') + '</span></button>' +
      '<span class="choice-flag" aria-hidden="true"></span></div>';
  }

  function showInboxQuestion(animate) {
    var set = inbox.set;
    var questions = C.questionsOf(set);
    var question = questions[inbox.index];
    var saved = (INBOX_RESPONSES[set.id] || {})[question.id];
    var unitTag = C.unitsOf(set).length > 1
      ? (C.unitOfQuestion(set, question.id) || {}).title || '' : '';
    var choosing = question.type === 'single' || question.type === 'multiple';
    var choices = choosing ? '<ul class="choices' + (question.type === 'multiple' ? ' multi' : '') +
      '" id="choices" role="' + (question.type === 'multiple' ? 'group' : 'radiogroup') +
      '" aria-label="Choices">' + question.choices.map(function (choice, i) {
        return '<li class="choice-item" style="--i:' + i + '">' +
          inboxChoiceRow(question, i) + '</li>';
      }).join('') + '</ul>' : '';
    var textField = question.type === 'text'
      ? '<label class="inbox-field"><span class="sr-only">Your answer</span>' +
        '<textarea id="inbox-text" rows="5" placeholder="' +
          esc(question.placeholder || 'Your answer') + '"' + (inbox.sent ? ' readonly' : '') +
          '>' + esc(inbox.draft.text) + '</textarea></label>'
      : '';
    var noteField = question.note
      ? '<label class="inbox-field inbox-note"><span class="sr-only">Note</span>' +
        '<input type="text" id="inbox-note" autocomplete="off" placeholder="' +
          esc(question.type === 'text' ? 'Note (optional)' : (question.placeholder ||
            'Note (optional)')) + '" value="' + esc(inbox.draft.note) + '"' +
          (inbox.sent ? ' readonly' : '') + '></label>'
      : '';
    var last = C.nextWaiting(set, INBOX_RESPONSES[set.id], inbox.index) < 0;
    var label = inbox.sent ? (last ? 'Finish' : 'Next question')
      : (question.type === 'info' ? (saved ? 'Read again' : 'Mark as read')
        : (saved ? 'Update answer' : 'Send answer'));

    var card = document.getElementById('qcard');
    card.className = 'card';
    card.innerHTML =
      '<div class="q-meta">' +
        '<span class="tag">' + esc(set.title) + '</span>' +
        (unitTag ? '<span class="tag units">' + esc(unitTag) + '</span>' : '') +
        '<span class="tag">' + (inbox.index + 1) + ' of ' + questions.length + '</span>' +
        '<span class="tag type-tag">' + TYPE_LABEL[question.type] + '</span>' +
        (saved && !inbox.sent ? '<span class="tag mastered">Answered</span>' : '') +
      '</div>' +
      (question.passage ? '<div class="stimulus md">' + markdownHTML(question.passage) + '</div>' : '') +
      inboxFiguresHTML(question) +
      '<div class="stem" tabindex="-1">' + esc(question.question) + '</div>' +
      choices + textField + noteField +
      '<div class="actions">' +
        '<button type="button" class="btn btn-primary" id="action">' + label + '</button>' +
        (inbox.sent ? '' : '<button type="button" class="btn btn-ghost btn-sm" id="inbox-skip">' +
          'Skip</button>') +
        '<span class="kbdhint">' + (choosing ? '<kbd>A</kbd>–<kbd>Z</kbd> choose · ' : '') +
          '<kbd>Enter</kbd> send / next' +
          (question.type === 'text' ? ' · <kbd>Ctrl</kbd>+<kbd>Enter</kbd> in the answer' : '') +
        '</span>' +
      '</div>' +
      '<div id="feedback" aria-live="polite">' + inboxFeedbackHTML(question) + '</div>';
    if (animate) card.classList.add('q-enter');
    var view = document.getElementById('practice-view');
    if (view) {
      if (inbox.sent) view.setAttribute('data-mood', 'right');
      else view.removeAttribute('data-mood');
    }
    paintInboxStatus();
    bindInboxCard(question);
    syncInboxAction(question);
  }

  function inboxFeedbackHTML(question) {
    if (inbox.error) {
      return '<div class="warnbox"><b>Not saved</b><p>' + esc(inbox.error) + '</p></div>';
    }
    if (!inbox.sent) return '';
    var where = PERSISTENCE_MODE === 'disk'
      ? 'Saved to <code>inbox/responses.json</code>.'
      : 'Saved in this browser only: start the app with <code>./qt</code> to write it to disk.';
    return '<div class="feedback correct">' +
      '<div class="verdict"><span class="icon" aria-hidden="true">✓</span>' +
        (question.type === 'info' ? 'Marked as read' : 'Answer recorded') + '</div>' +
      (question.explanation ? '<div class="explanation md">' +
        markdownHTML(question.explanation) + '</div>' : '') +
      '<div class="reward small muted">' + where + '</div>' +
      '</div>';
  }

  function bindInboxCard(question) {
    $$('#choices .choice').forEach(function (button) {
      button.addEventListener('click', function () {
        toggleInboxChoice(parseInt(button.getAttribute('data-i'), 10));
      });
    });
    var textArea = document.getElementById('inbox-text');
    if (textArea) textArea.addEventListener('input', function () {
      inbox.draft.text = textArea.value;
      syncInboxAction(question);
    });
    var note = document.getElementById('inbox-note');
    if (note) note.addEventListener('input', function () { inbox.draft.note = note.value; });
    document.getElementById('action').addEventListener('click', inboxAction);
    var skip = document.getElementById('inbox-skip');
    if (skip) skip.addEventListener('click', skipInboxQuestion);
  }

  function syncInboxAction(question) {
    var button = document.getElementById('action');
    if (button) button.disabled = !inbox.sent && !C.responseReady(question, inbox.draft);
  }

  function toggleInboxChoice(index) {
    if (inbox.sent) return;
    var question = C.questionsOf(inbox.set)[inbox.index];
    if (index < 0 || index >= question.choices.length) return;
    var picks = inbox.draft.choices;
    var at = picks.indexOf(index);
    if (question.type === 'single') inbox.draft.choices = at >= 0 ? [] : [index];
    else if (at >= 0) picks.splice(at, 1);
    else picks.push(index);
    $$('#choices .choice-row').forEach(function (row, i) {
      var on = inbox.draft.choices.indexOf(i) >= 0;
      row.className = 'choice-row live' + (on ? ' selected' : '');
      $('.choice', row).setAttribute('aria-checked', String(on));
    });
    syncInboxAction(question);
  }

  function inboxAction() {
    if (!inbox || inbox.busy) return;
    if (inbox.sent) nextInboxQuestion();
    else sendInboxAnswer();
  }

  async function sendInboxAnswer() {
    var set = inbox.set;
    var question = C.questionsOf(set)[inbox.index];
    if (!C.responseReady(question, inbox.draft)) return;
    var response = C.normalizeResponse(question, {
      choices: inbox.draft.choices,
      text: inbox.draft.text,
      note: inbox.draft.note,
      at: new Date().toISOString()
    });
    var current = inbox;
    current.busy = true;
    var error = await storeResponse(set, question.id, response);
    current.busy = false;
    if (inbox !== current) return;
    if (error) {
      inbox.error = error;
      showInboxQuestion(false);
      return;
    }
    INBOX_RESPONSES[set.id][question.id] = response;
    inbox.sent = true;
    inbox.error = '';
    showInboxQuestion(false);
    /* Every answer is a right one: the same pulse, sparks and chime as a
     * correct quiz answer. */
    flashCard({ correct: true, streak: 0 });
    playVerdict({ correct: true, coin: 'new', streak: 0 });
    burst(document.querySelector('#feedback .verdict .icon'), 16);
    var action = document.getElementById('action');
    if (action) action.focus({ preventScroll: true });
  }

  /* Disk when served by ./qt, this browser otherwise. Returns an error
   * message, or '' when the answer is stored. */
  async function storeResponse(set, questionId, response) {
    if (PERSISTENCE_MODE !== 'disk') {
      try {
        var local = readLocalResponses();
        local[set.id] = local[set.id] || {};
        local[set.id][questionId] = response;
        localStorage.setItem(INBOX_KEY, JSON.stringify(local));
        return '';
      } catch (err) {
        return 'Browser storage is full or blocked.';
      }
    }
    try {
      var reply = await fetch('../api/responses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: questionId, response: response })
      });
      if (reply.ok) return '';
      var detail = '';
      try { detail = (await reply.json()).error || ''; } catch (err) { detail = ''; }
      return 'The server answered ' + reply.status + (detail ? ': ' + detail : '') + '.';
    } catch (err) {
      return 'The server could not be reached. Is ./qt still running?';
    }
  }

  function skipInboxQuestion() {
    var questions = C.questionsOf(inbox.set);
    var next = C.nextWaiting(inbox.set, INBOX_RESPONSES[inbox.set.id], inbox.index);
    if (next < 0 || next === inbox.index) next = (inbox.index + 1) % questions.length;
    goInboxQuestion(next);
  }

  function nextInboxQuestion() {
    var next = C.nextWaiting(inbox.set, INBOX_RESPONSES[inbox.set.id], inbox.index);
    if (next < 0) {
      inbox.done = true;
      leaveCard(renderInboxDone);
      return;
    }
    goInboxQuestion(next);
  }

  /* Same exit as a quiz question: slide out, then the next one slides in.
   * The address follows, without a second render. */
  function goInboxQuestion(index) {
    leaveCard(function () {
      openInboxQuestion(index);
      history.replaceState(null, '',
        inboxHref(inbox.set.id, C.questionsOf(inbox.set)[index].id));
      lastRenderedHash = location.hash;
      showInboxQuestion(true);
      var stem = document.querySelector('#qcard .stem');
      if (stem) stem.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    });
  }

  function leaveCard(then) {
    var card = document.getElementById('qcard');
    if (reduceMotion() || !card) { then(); return; }
    var current = inbox;
    inbox.busy = true;
    card.classList.add('q-leave');
    setTimeout(function () {
      current.busy = false;
      if (inbox !== current || !card.isConnected) return;
      then();
    }, LEAVE_MS);
  }

  function renderInboxDone() {
    var set = inbox.set;
    var responses = INBOX_RESPONSES[set.id] || {};
    var stats = C.inboxStats(set, responses);
    setPageTitle(['Answered', set.title]);
    appEl.innerHTML = '<div class="card inbox-done q-enter">' +
      '<h1>All answered</h1>' +
      '<p class="muted">' + plural(stats.answered, 'answer') + ' in ' + esc(set.title) + '. ' +
        (PERSISTENCE_MODE === 'disk'
          ? 'They are in <code>inbox/responses.json</code>.'
          : 'They are saved in this browser.') + '</p>' +
      '<ol class="inbox-summary">' + C.questionsOf(set).map(function (question) {
        var response = responses[question.id];
        var answer = !response ? '<span class="muted">no answer</span>'
          : [response.labels.join(', '), response.text].filter(Boolean).map(esc).join(' · ') ||
            '<span class="muted">' + (question.type === 'info' ? 'read' : 'answered') + '</span>';
        return '<li><a href="' + esc(inboxHref(set.id, question.id)) + '">' +
          esc(question.question) + '</a><span class="inbox-answer">' + answer +
          (response && response.note ? ' <span class="muted">— ' + esc(response.note) +
            '</span>' : '') + '</span></li>';
      }).join('') + '</ol>' +
      '<p class="row"><a class="btn btn-primary" href="' + inboxBack().href + '">Back to ' +
        inboxBack().label.toLowerCase() + '</a></p></div>';
    inbox = null;
    var heading = $('#app h1');
    if (heading) heading.setAttribute('tabindex', '-1');
  }

  /* Letters and digits pick, Enter sends and moves on; in the answer box
   * Ctrl+Enter sends, and in the note Enter does. */
  document.addEventListener('keydown', function (event) {
    if (parseHash().path !== '/inbox' || !inbox || inbox.done) return;
    if (document.querySelector('dialog[open]')) return;
    if (event.metaKey || event.altKey) return;
    var tag = (event.target.tagName || '').toLowerCase();
    if (event.key === 'Enter') {
      if (tag === 'textarea' && !event.ctrlKey) return;
      if (tag === 'a' || (tag === 'button' && event.target.id !== 'action')) return;
      event.preventDefault();
      if (!event.repeat) inboxAction();
      return;
    }
    if (event.ctrlKey || event.shiftKey) return;
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    var question = C.questionsOf(inbox.set)[inbox.index];
    if (question.type !== 'single' && question.type !== 'multiple') return;
    var index = choiceKeyIndex(event);
    if (index < 0 || index >= question.choices.length) return;
    event.preventDefault();
    toggleInboxChoice(index);
  });

  /* ------------------------------------------------------------ boot */
  async function init() {
    applyTheme();
    appEl.innerHTML = '<div class="card"><p class="muted">Loading question sets…</p></div>';
    await loadBank();
    await initProgress();
    overlayLocalResponses();
    restoreStoredSession();
    window.addEventListener('hashchange', render);
    window.addEventListener('resize', syncTableHint);
    render();
  }

  init();
})();

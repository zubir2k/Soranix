'use strict';
/* Soranix — a classic-style desktop player for your Spotify account.
   Auth: Authorization Code + PKCE (no server secret). Audio: Spotify Web Playback SDK. */

if (location.hostname === 'localhost') location.replace(location.href.replace('//localhost', '//127.0.0.1'));

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const LS = {
  get(k, d) { try { const v = localStorage.getItem('spotamp.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem('spotamp.' + k, JSON.stringify(v)); },
  del(k) { localStorage.removeItem('spotamp.' + k); },
};
const REDIRECT = location.origin + location.pathname;
const API = 'https://api.spotify.com/v1';
const SCOPES = [
  'streaming', 'user-read-email', 'user-read-private',
  'user-read-playback-state', 'user-modify-playback-state', 'user-read-currently-playing',
  'playlist-read-private', 'playlist-read-collaborative',
  'user-library-read', 'user-library-modify', 'user-top-read', 'user-read-recently-played',
  'playlist-modify-public', 'playlist-modify-private', 'user-follow-read', 'user-read-playback-position', 'ugc-image-upload', 'user-follow-modify',
].join(' ');
const fmt = ms => {
  let s = Math.max(0, Math.floor((ms || 0) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; s %= 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
};
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ------------------------------------------------------------------ state */
const S = {
  me: null, player: null, deviceId: null, activated: false,
  track: null, paused: true, stopped: true, pos: 0, dur: 0, ts: 0, shuffle: false, repeat: 0,
  vol: LS.get('vol', 70), remaining: LS.get('remaining', false), visMode: LS.get('visMode', 0),
  seeking: false, msg: null, msgUntil: 0, marqX: 0, marqT: 0, marqBase: '',
  pl: LS.get('pl', []), plSel: new Set(), plAnchor: -1,
  // what's playing: the playlist window ('pl') or a list from the library ('lib', kept apart so
  // playing from the library doesn't fill the playlist window)
  src: LS.get('plSrc', 'pl'), lib: LS.get('plLib', []),
  playlists: [],
};
// the list that's playing right now (the playlist window, or the library list a song came from)
Object.defineProperty(S, 'now', { get: () => (S.src === 'lib' ? S.lib : S.pl), set: v => { if (S.src === 'lib') S.lib = v; else S.pl = v; } });
const saveNow = () => { LS.set('plSrc', S.src); LS.set('plLib', S.src === 'lib' ? S.lib : []); };
/* play a list from the library (or Discover, a menu...): it plays as it is, and the playlist
   window keeps your own songs */
function playList(tracks, i = 0) {
  S.src = 'lib'; S.lib = tracks.filter(t => t && t.type === 'track').map(t => ({ ...t }));
  RADIO.on = false; saveNow(); renderPL(false);
  return playIndex(Math.max(0, i));
}
/* play from the playlist window: from now on it's the list that plays */
function playFromPl(i) {
  if (S.src !== 'pl') { S.src = 'pl'; RADIO.on = false; saveNow(); }
  return playIndex(i);
}

/* ------------------------------------------------------------------ auth (PKCE) */
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function login() {
  const cid = ($('#cid').value.trim() || LS.get('clientId', '')).trim();
  if (!/^[0-9a-f]{32}$/i.test(cid)) return loginError('That does not look like a Client ID (32 letters/numbers).');
  LS.set('clientId', cid);
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(64)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  sessionStorage.setItem('spotamp.verifier', verifier);
  sessionStorage.setItem('spotamp.state', state);
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const url = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
    client_id: cid, response_type: 'code', redirect_uri: REDIRECT, scope: SCOPES,
    code_challenge_method: 'S256', code_challenge: challenge, state,
  });
  // desktop app: Spotify's login opens in a small pop-up window; when you're done it closes and
  // Soranix finishes connecting. In a browser the page itself goes to Spotify and comes back.
  if (window.desktop?.openLogin) { showMsg('LOG IN TO SPOTIFY IN THE POP-UP WINDOW', 4000); window.desktop.openLogin(url); }
  else location.href = url;
}
async function tokenRequest(params) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error_description || j.error || 'Token request failed (' + r.status + ')');
  const tok = { access: j.access_token, refresh: j.refresh_token || LS.get('token', {})?.refresh, exp: Date.now() + (j.expires_in - 60) * 1000 };
  LS.set('token', tok);
  return tok;
}
async function exchangeCode(code, state) {
  if (state !== sessionStorage.getItem('spotamp.state')) throw new Error('Login state mismatch, please try again.');
  await tokenRequest({
    grant_type: 'authorization_code', code, redirect_uri: REDIRECT,
    client_id: LS.get('clientId'), code_verifier: sessionStorage.getItem('spotamp.verifier'),
  });
}
let refreshing = null;
async function getToken() {
  const t = LS.get('token');
  if (!t) throw new Error('Not connected to Spotify');
  if (Date.now() < t.exp) return t.access;
  refreshing ??= tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: LS.get('clientId') })
    .finally(() => { refreshing = null; });
  try { return (await refreshing).access; } catch (e) { logout('Session expired, please connect again.'); throw e; }
}
function logout(reason) {
  const wasFree = typeof spfOn === 'function' && spfOn();
  LS.del('token'); LS.del('me'); LS.del('tokenPremium');
  if (wasFree) { LS.del('spFree'); SPF.on = false; window.desktop?.spw?.('logout'); window.desktop?.ytm?.('stop'); }
  try { S.player?.disconnect(); } catch {}
  S.player = null; S.deviceId = null; S.me = null; S.track = null;
  $('#acct').classList.remove('on');
  showLogin(reason);
}

/* ------------------------------------------------------------------ Web API */
/* ------------------------------------------------------------------ Spotify request queue
   Every request goes through one line: at most 3 at a time, a short gap between them, and
   "bulk" jobs (loading a whole playlist, copying songs) one at a time with a longer gap, so they
   never crowd out what you're clicking. When Spotify says "too many requests" it also says how
   long to wait (Retry-After): the whole line waits exactly that long. A long wait (or Spotify's
   "quota used up") pauses only that kind of request, e.g. the playlist list. */
const REQ = { active: 0, last: 0, pauseUntil: 0, keyPause: LS.get('reqPause', {}) };
/* the kind of request, with Spotify IDs left out: /artists/abc123/albums -> /artists/x/albums
   (Spotify's quotas are per kind, so one pause covers every artist) */
const reqKey = path => String(path).replace(API, '').split('?')[0].replace(/\/[0-9A-Za-z]{22}(?=\/|$)/g, '/x');
/* Safe limits: Spotify blocks some kinds of request for an hour or more once an app asks too
   often. Soranix counts those kinds and, past a safe number per half hour, uses another way
   (Search) before Spotify ever has to block. The counts survive restarts. */
const BUDGET = { '/artists/x/albums': 20, '/artists/x': 30, '/me/playlists': 6, '/playlists/x/items': 60 };
REQ.hist = LS.get('reqHist', {});
function countRecent(kind) {
  const h = REQ.hist[kind] || [], from = Date.now() - 30 * 60000;
  while (h.length && h[0] < from) h.shift();
  return h.length;
}
const overBudget = kind => BUDGET[kind] != null && countRecent(kind) >= BUDGET[kind];
function noteRequest(kind) {
  if (BUDGET[kind] == null) return;
  countRecent(kind); (REQ.hist[kind] ||= []).push(Date.now()); LS.set('reqHist', REQ.hist);
}
// drop pauses saved by older versions under a single artist's or playlist's ID
for (const k of Object.keys(REQ.keyPause)) if (reqKey(k) !== k || REQ.keyPause[k] < Date.now()) delete REQ.keyPause[k];
/* ms Spotify still wants us to wait before this kind of request (0 = go ahead) */
function pausedFor(pathOrKey) {
  const k = pathOrKey.startsWith('/') && !pathOrKey.includes('?') && REQ.keyPause[pathOrKey] != null ? pathOrKey : reqKey(pathOrKey);
  return Math.max(0, (REQ.keyPause[k] || 0) - Date.now(), REQ.pauseUntil - Date.now());
}
async function reqSlot(bulk) {
  for (;;) {
    const now = Date.now();
    if (REQ.pauseUntil > now) { await sleep(Math.min(REQ.pauseUntil - now, 1000)); continue; }
    const gap = (bulk ? 350 : 110) - (now - REQ.last);
    if (REQ.active < (bulk ? 1 : 3) && gap <= 0) { REQ.active++; REQ.last = now; return; }
    await sleep(Math.max(25, gap));
  }
}
async function api(path, { method = 'GET', body, bulk = false, cache = 0, webApi = false } = {}, attempt = 0) {
  // YouTube Music mode: Spotify is never asked for anything
  if (YT.on) throw Object.assign(new Error('not available with YouTube Music'), { status: 0, ytm: true });
  // Spotify Free mode: reads and edits go through the open.spotify.com web session (no Client ID)
  if (typeof spfOn === 'function' && spfOn()) return spfApi(path, { method, body, bulk, cache });
  // answers that rarely change are kept on this PC: no request while the saved one is fresh
  if (cache && method === 'GET' && attempt === 0) {
    const c = await DB.get('get:' + path);
    if (c && Date.now() - c.at < cache) return c.j;
  }
  // heavy reads: through the Spotify web session when it's there (no Web API request at all)
  if (method === 'GET' && attempt === 0 && SPW.on && !webApi) {
    try { const j = await spwRoute(path); if (j) { if (cache) saveAnswer(path, j); return j; } }
    catch (e) {
      SPW.fails++; console.log('[spw]', reqKey(path), e.message);
      if (/signed out|not signed in|429/.test(e.message)) { SPW.ok = false; SPW.checked = Date.now(); }   // (a minute on the Web API, then it looks again)
    }
  }
  if (method === 'GET' && /\/search\?.*\blimit=25\b/.test(path)) return searchInParts(path, cache);
  const key = reqKey(path);
  const held = (REQ.keyPause[key] || 0) - Date.now();
  if (held > 0) {   // Spotify told us to leave this kind of request alone for a while
    const e = new Error(`Spotify asked to wait ${Math.ceil(held / 60000)} min`); e.status = 429; e.waitMs = held; throw e;
  }
  const tok = await getToken();
  await reqSlot(bulk);
  noteRequest(key);
  let r;
  try {
    r = await fetch(path.startsWith('http') ? path : API + path, {
      method,
      headers: { Authorization: 'Bearer ' + tok, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } finally { REQ.active--; }
  if (r.status === 401 && attempt < 1) { const t = LS.get('token'); if (t) { t.exp = 0; LS.set('token', t); } return api(path, { method, body, bulk, cache }, attempt + 1); }
  if (r.status === 429) {
    const txt429 = await r.clone().text().catch(() => '');
    const quota = /QUOTA_EXCEEDED/.test(txt429);
    const ra = parseInt(r.headers.get('Retry-After'), 10);          // seconds, now readable
    const waitMs = (Number.isFinite(ra) && ra > 0 ? ra : quota ? 1800 : [2, 6, 15][Math.min(attempt, 2)]) * 1000;
    console.log('[api] 429', key, 'retry-after', Number.isFinite(ra) ? ra + 's' : '(none)', quota ? 'QUOTA_EXCEEDED' : '', 'attempt', attempt);
    if (quota || waitMs > 60000) {
      // long wait: pause just this kind of request (remembered across restarts), don't retry
      REQ.keyPause[key] = Date.now() + waitMs; LS.set('reqPause', REQ.keyPause);
      if (key === '/me/playlists') renderTree();
      const e = new Error(`Spotify asked to wait ${Math.ceil(waitMs / 60000)} min`); e.status = 429; e.waitMs = waitMs; throw e;
    }
    // short wait: everyone waits, then try again
    REQ.pauseUntil = Math.max(REQ.pauseUntil, Date.now() + waitMs);
    if (attempt < 3) return api(path, { method, body, bulk, cache }, attempt + 1);
  }
  const txt = r.status === 204 ? '' : await r.text();
  let j = null; try { j = txt ? JSON.parse(txt) : null; } catch {}
  if (!r.ok) {
    // Dev-mode apps may have a lower page-size cap: retry once with limit=10.
    if (r.status === 400 && /limit=50/.test(path) && attempt < 1) return api(path.replace('limit=50', 'limit=10'), { method, body, bulk, cache }, attempt + 1);
    const e = new Error(j?.error?.message || j?.error_description || 'HTTP ' + r.status); e.status = r.status; throw e;
  }
  if (REQ.keyPause[key]) { delete REQ.keyPause[key]; LS.set('reqPause', REQ.keyPause); }
  if (cache && method === 'GET' && j) saveAnswer(path, j);
  return j;
}

/* A search page of 25 results from Spotify's Web API, which gives apps like this only 10 at a
   time: 10 + 10 + 5, one after the other, and no further than there are results. (The Spotify web
   session gives all 25 in one request; this is only used without it.) */
async function searchInParts(path, cache) {
  const u = new URL(path.startsWith('http') ? path : API + path), name = u.searchParams.get('type') + 's';
  const from = +u.searchParams.get('offset') || 0, to = from + 25;
  let at = from, out = null, more = true, broke = false;
  while (more && at < to) {
    const n = Math.min(10, to - at);
    u.searchParams.set('limit', n); u.searchParams.set('offset', at);
    let part;
    // (a later part that fails: what's here already is shown, and More goes on from there)
    try { part = (await api(u.href, { webApi: true }))?.[name]; } catch (e) { if (!out) throw e; broke = true; break; }
    if (!part) break;
    if (out) out.items.push(...(part.items || [])); else out = { ...part, items: [...(part.items || [])], offset: from, limit: 25 };
    at += n; more = !!part.next;
  }
  if (!out) return { [name]: { items: [], total: 0, offset: from, limit: 25, next: null } };
  u.searchParams.set('limit', 25); u.searchParams.set('offset', at);
  out.next = more ? u.href : null;
  const j = { [name]: out };
  if (cache && !broke) saveAnswer(path, j);
  return j;
}

/* ------------------------------------------------------------------ playback (Web Playback SDK) */
function loadSDK() {
  if (typeof spfOn === 'function' && spfOn()) return spfStartPlayer();
  if (window.Spotify) return initPlayer();
  window.onSpotifyWebPlaybackSDKReady = initPlayer;
  const s = document.createElement('script');
  s.src = 'https://sdk.scdn.co/spotify-player.js';
  document.head.appendChild(s);
}
function initPlayer() {
  if (S.player) return;
  const p = new Spotify.Player({ name: 'Soranix', getOAuthToken: cb => getToken().then(cb).catch(() => {}), volume: S.vol / 100 });
  S.player = p;
  p.addListener('ready', ({ device_id }) => { S.deviceId = device_id; showMsg('SORANIX READY - PRESS PLAY', 2500); switchDone('Spotify'); mixResume(); });
  p.addListener('not_ready', () => { S.deviceId = null; showMsg('PLAYER WENT OFFLINE', 2500); });
  p.addListener('initialization_error', ({ message }) => playerError('This browser cannot play Spotify audio (' + message + '). Use Chrome, Edge or Firefox.'));
  p.addListener('authentication_error', ({ message }) => playerError('Spotify rejected the login: ' + message));
  p.addListener('account_error', () => playerError('Spotify says this account cannot stream here. A Premium account is required.'));
  // When Spotify refuses a song it jumps to the next one, which can chain through the whole
  // playlist. Two refusals within 15 seconds: stop and explain instead of skipping on.
  let errs = [];
  p.addListener('playback_error', ({ message }) => {
    console.log('[sdk] playback_error', message);
    const now = Date.now(); errs = errs.filter(t => now - t < 15000); errs.push(now);
    if (errs.length >= 2) {
      errs = [];
      p.pause().catch(() => {});
      showMsg('SPOTIFY REFUSED TO PLAY HERE - STOPPED', 6000);
      libStatus('Spotify refused to play songs in this player (DRM check failed), so playback was stopped instead of skipping through your list.');
    } else showMsg('PLAYBACK ERROR: ' + message.toUpperCase(), 3000);
  });
  p.addListener('autoplay_failed', () => { console.log('[sdk] autoplay_failed'); showMsg('CLICK PLAY TO START AUDIO', 3000); });
  p.addListener('player_state_changed', onState);
  p.connect();
}
function playerError(text) { showMsg(text.toUpperCase(), 6000); libStatus(text); }
function onState(s) {
  if (s && s.track_window?.current_track?.uri !== S.track?.uri) console.log('[track]', s.track_window?.current_track?.name);
  if (!s) { Object.assign(S, { track: null, paused: true, stopped: true, pos: 0, dur: 0 }); renderStatus(); renderPL(); return; }
  const t = s.track_window?.current_track;
  const changed = (S.track?.uri) !== (t?.uri);
  Object.assign(S, { track: t, paused: s.paused, pos: s.position, dur: s.duration, ts: performance.now(), shuffle: s.shuffle, repeat: s.repeat_mode });
  if (!s.paused) S.stopped = false;
  if (changed && S.track && S.sleepEnd) { S.sleepEnd = false; YT.endOfOurs = 0; S.player?.pause(); showMsg('SLEEP TIMER: GOOD NIGHT', 4000); }
  if (changed) { S.marqX = 0; renderPL(); markLibCurrent(); lyricsForCurrent(); eqSongChanged(t); queuePlayed(t); upNextSoon(); setTimeout(() => reportPlayer(), 1500); notePlayContext(s, t); }
  if (RADIO.on) radioTick(changed, s.paused);
  osMedia(changed);
  renderStatus();
}
setInterval(() => { S.player?.getCurrentState().then(s => s && onState(s)).catch(() => {}); }, 1000);
// Spotify Premium: poll real MSE bitrate & sample rate measured in eq-frame.js
setInterval(async () => {
  if (YT.on || (typeof spfOn === 'function' && spfOn()) || !S.track || S.paused || S.stopped || !window.desktop?.audioStats) return;
  const st = await window.desktop.audioStats().catch(() => null);
  if (!st) return;
  let dirty = false;
  if (st.kbps && st.kbps !== S.kbps) { S.kbps = st.kbps; dirty = true; }
  if (st.khz && st.khz !== S.khz) { S.khz = st.khz; dirty = true; }
  if (dirty) renderStatus();
}, 2000);
const curPos = () => (S.paused ? S.pos : Math.min(S.dur, S.pos + performance.now() - S.ts));

function ready() {
  if (YT.on) { if (!YT.ready) showMsg(YT.blocked ? 'SOUNDCLOUD IS BLOCKING THIS CONNECTION FOR NOW - TRY AGAIN LATER' : W().up + ' IS STILL STARTING - ONE MOMENT', 2500); return YT.ready; }
  if (typeof spfOn === 'function' && spfOn()) {
    if (!S.deviceId) { showMsg('PLAYER STILL STARTING - TRY AGAIN IN A SECOND', 2500); return false; }
    return true;
  }
  if (!LS.get('token')) { showMsg('CONNECT SPOTIFY FIRST', 2000); showWin('lib', true); return false; }
  if (!S.deviceId) { showMsg('PLAYER STILL STARTING - TRY AGAIN IN A SECOND', 2500); return false; }
  if (!S.activated) { S.activated = true; S.player.activateElement?.(); }
  return true;
}
async function playBody(body) {
  if (!ready()) return;
  if (typeof spfOn === 'function' && spfOn()) return spfPlayBody(body);
  try { await api(`/me/player/play?device_id=${S.deviceId}`, { method: 'PUT', body }); S.stopped = false; }
  catch (e) { showMsg('ERROR: ' + e.message.toUpperCase(), 3500); libStatus('Could not play: ' + e.message); }
}
/* The playlist window is the source of truth (like the classic players): we hand Spotify
   the exact songs around the chosen row, and jump to that row by position. */
const sameTrack = (x, t) => !!(x && t && (x.uri === t.uri || (x.id && x.id === t.id) || (t.linked_from?.uri && x.uri === t.linked_from.uri)));
function plIndexOfCurrent() {
  if (!S.track) return -1;
  // YouTube Music / Spotify Free / Local player: a song from your queue doesn't move the playlist, even if it's in it too
  if ((YT.on && YT.queuedId && S.track.id === YT.queuedId) || (typeof SPF !== 'undefined' && SPF.queuedId && S.track.id === SPF.queuedId) || (typeof LF_AUDIO !== 'undefined' && LF_AUDIO.queuedId && S.track.id === LF_AUDIO.queuedId)) return -1;
  if (sameTrack(S.now[S.plCur], S.track)) return S.plCur;
  return (S.plCur = S.now.findIndex(x => sameTrack(x, S.track)));
}
function playIndex(i) {
  console.log('[play] index', i, new Error().stack.split(String.fromCharCode(10)).slice(2, 4).join(' | '));
  const t = S.now[i]; if (!t) return;
  if (typeof spfOn === 'function' && spfOn()) return spfPlayIndex(i);
  if (typeof locOn === 'function' && locOn()) return lfPlayIndex(i);
  // a mixed playlist: a song from the other service is played there (Soranix switches over)
  if (svcOfRow(t) !== curRow()) return mixHandoff(i);
  if (YT.on) return ytPlayIndex(i);
  S.plCur = i;
  RADIO.resync = false;   // the list sent below includes everything added to the mix
  // only the Spotify songs around it (in a mixed playlist the others play on YouTube Music)
  let a = i, b = i;
  while (a > Math.max(0, i - 20) && svcOfRow(S.now[a - 1]) === 'sp') a--;
  while (b + 1 < S.now.length && b + 1 < a + 100 && svcOfRow(S.now[b + 1]) === 'sp') b++;
  return playBody({ uris: S.now.slice(a, b + 1).map(x => x.uri), offset: { position: i - a } });
}
const T = {
  play() {
    if (!ready()) return;
    if (S.track && S.paused) return S.player.resume();
    if (S.track && !S.paused) return S.player.seek(0);
    if (S.cue && resumeCuePlay()) return;   // (Settings > Resume where you left off)
    // (from a stop: the first song of the service you're on, never a switch to another service)
    const sel = S.plSel.size ? Math.min(...S.plSel) : 0;
    const first = S.pl.findIndex((t, i) => i >= sel && svcOfRow(t) === curRow());
    if (first >= 0) return playFromPl(first);
    if (S.pl.length) return showMsg(`NO ${YT.on ? W().up : 'SPOTIFY'} SONGS IN THE PLAYLIST - PRESS EJECT TO PICK SOMETHING`, 3000);
    showMsg('PLAYLIST EMPTY - PRESS EJECT TO ADD MUSIC', 2500);
  },
  pause() { if (ready() && S.track) S.player.togglePlay(); },
  async stop() { if (!ready() || !S.track) return; await S.player.pause(); await S.player.seek(0); S.stopped = true; S.pos = 0; renderStatus(); },
  next() {
    console.log('[cmd] next', new Error().stack.split(String.fromCharCode(10)).slice(2, 4).join(' | '));
    if (!ready()) return;
    if (YT.on || (typeof spfOn === 'function' && spfOn())) return S.player.nextTrack();   // YouTube Music / Spotify Free: queue first, then playlist
    const i = plIndexOfCurrent();
    if (i < 0 || S.shuffle || S.repeat === 2) return S.player.nextTrack();
    if (i + 1 < S.now.length) return playIndex(i + 1);
    if (S.repeat === 1) return playIndex(0);
  },
  prev() {
    if (!ready()) return;
    if (S.track && curPos() > 3000) return S.player.seek(0);
    const i = plIndexOfCurrent();
    if (i > 0 && !S.shuffle) return playIndex(i - 1);
    S.player.previousTrack();
  },
  eject() {
    if (typeof locOn === 'function' && locOn()) { showWin('lib', true); return lfAddFolder(); }
    showWin('lib', !isShown('lib') || document.activeElement === $('#q')); if (isShown('lib') && S.me) $('#q').focus();
  },
  async shuffle() {
    if (!ready()) return;
    const v = !S.shuffle;
    if (YT.on || (typeof spfOn === 'function' && spfOn())) { S.shuffle = v; renderStatus(); return showMsg('SHUFFLE: ' + (v ? 'ON' : 'OFF')); }
    try { await api(`/me/player/shuffle?state=${v}&device_id=${S.deviceId}`, { method: 'PUT' }); S.shuffle = v; renderStatus(); showMsg('SHUFFLE: ' + (v ? 'ON' : 'OFF')); }
    catch (e) { showMsg('START A SONG FIRST, THEN TOGGLE SHUFFLE', 2500); }
  },
  async repeat() {
    if (!ready()) return;
    const next = (S.repeat + 1) % 3, name = ['off', 'context', 'track'][next];
    if (YT.on || (typeof spfOn === 'function' && spfOn())) { S.repeat = next; renderStatus(); return showMsg('REPEAT: ' + ['OFF', 'ALL', 'ONE SONG'][next]); }
    try { await api(`/me/player/repeat?state=${name}&device_id=${S.deviceId}`, { method: 'PUT' }); S.repeat = next; renderStatus(); showMsg('REPEAT: ' + ['OFF', 'ALL', 'ONE SONG'][next]); }
    catch (e) { showMsg('START A SONG FIRST, THEN TOGGLE REPEAT', 2500); }
  },
};

/* ------------------------------------------------------------------ main window */
const ICON = {
  // drawn as thin outlines, like the classic light buttons
  prev: '<svg viewBox="0 0 12 10"><path d="M1.5 1v8M6.5 1.2v7.6L2.4 5zM11 1.2v7.6L6.9 5z"/></svg>',
  play: '<svg viewBox="0 0 12 10"><path d="M3 1v8l7-4z"/></svg>',
  pause: '<svg viewBox="0 0 12 10"><path d="M2.5 1h2.5v8H2.5zM7 1h2.5v8H7z"/></svg>',
  stop: '<svg viewBox="0 0 12 10"><path d="M2 1.5h8v7H2z"/></svg>',
  next: '<svg viewBox="0 0 12 10"><path d="M1 1.2v7.6L5.1 5zM5.5 1.2v7.6L9.6 5zM10.5 1v8"/></svg>',
  eject: '<svg viewBox="0 0 12 10"><path d="M6 1l4.5 4.5h-9zM1.5 7.5h9V9h-9z"/></svg>',
};
function setupMain() {
  for (const k of ['prev', 'play', 'pause', 'stop', 'next', 'eject']) {
    const b = $('#b-' + k); b.innerHTML = ICON[k]; b.onclick = () => T[k]();
  }
  $('#tog-shuf').onclick = () => T.shuffle();
  $('#tog-rep').onclick = () => T.repeat();
  $('#tog-pl').onclick = () => showWin('pl', !isShown('pl'));
  $('#tog-eqz').onclick = () => toggleEqWin();
  // the logo shows / hides the Spotify library window
  // the logo: in the desktop app, a switch between Spotify and YouTube Music; in a browser, the library
  $('#acct').onclick = () => (window.desktop?.ytm ? serviceSwitch() : showWin('lib', !isShown('lib')));
  $('#timecv').onclick = () => { S.remaining = !S.remaining; LS.set('remaining', S.remaining); };
  // single click: next mini visualizer style (bars / scope / off); double click: MilkDrop.
  // The single click waits a moment so a double click doesn't also change the style.
  const cycleVis = () => { S.visMode = (S.visMode + 1) % 3; LS.set('visMode', S.visMode); showMsg('VISUALIZER: ' + ['BARS', 'SCOPE', 'OFF'][S.visMode]); };
  let visClick = 0;
  $('#viscv').onclick = () => { clearTimeout(visClick); visClick = setTimeout(cycleVis, 260); };
  $('#viscv').ondblclick = () => { clearTimeout(visClick); toggleMilkdrop(); };
  setupClutter();

  setVol(S.vol, true);
  hDrag($('#vol'), f => setVol(Math.round(f * 100)));
  // the mouse wheel anywhere over the player (also in mini mode): volume up / down, 5% a notch
  // (2% with a touchpad's small steps); over the balance slider it moves the balance instead
  let wheelAcc = 0;
  $('#w-main').addEventListener('wheel', e => {
    if (e.ctrlKey) return;
    e.preventDefault();
    wheelAcc += e.deltaY;
    if (Math.abs(wheelAcc) < 30 && Math.abs(e.deltaY) < 30) return;   // (touchpads: small steps add up)
    const dir = wheelAcc < 0 ? 1 : -1, step = Math.abs(e.deltaY) >= 50 ? 5 : 2;
    wheelAcc = 0;
    if (e.target.closest('#bal')) {
      bal = Math.max(-100, Math.min(100, bal + dir * 10)); if (Math.abs(bal) < 10) bal = 0; setBal(bal);
      return showMsg('BALANCE: ' + (bal === 0 ? 'CENTER' : Math.abs(bal) + '% ' + (bal < 0 ? 'LEFT' : 'RIGHT')));
    }
    setVol(S.vol + dir * step);
  }, { passive: false });
  let bal = LS.get('bal', 0); setBal(bal);
  hDrag($('#bal'), f => {
    bal = Math.round(f * 200 - 100); if (Math.abs(bal) < 10) bal = 0; setBal(bal);
    showMsg('BALANCE: ' + (bal === 0 ? 'CENTER' : Math.abs(bal) + '% ' + (bal < 0 ? 'LEFT' : 'RIGHT')) + (window.desktop?.setBalance ? '' : ' (DESKTOP APP ONLY)'));
  });
  hDrag($('#seek'), f => {
    if (!S.track) return;
    S.seeking = true; S.seekFrac = f; placeH($('#seek'), f);
    showMsg('SEEK TO: ' + fmt(f * S.dur) + '/' + fmt(S.dur));
  }, f => {
    if (!S.seeking) return;
    S.seeking = false;
    if (S.track && S.player) { const ms = f * S.dur; S.player.seek(ms); S.pos = ms; S.ts = performance.now(); }
  });
  // the scrolling title: the playing song's details (right-click: the song menu)
  $('#marquee').onclick = () => showSongInfo();
}
/* custom horizontal sliders (volume, balance, position bar) */
const THUMB = { vol: [68, 14], bal: [30, 14], seek: [248, 29], mvol: [52, 0], mseek: [269, 0] };
// (a skin's balance is Winamp's full 38 px, and its position bar has no border)
const thumbOf = el => (SKIN.on && el.id === 'bal' ? [38, 14] : THUMB[el.id]);
function placeH(el, f) {
  const [w, t] = thumbOf(el);
  // (volume and balance are a line with no border now: the knob uses the whole width, so the
  // middle of the balance really is the middle)
  const edge = el.matches('.vol, .bal') || (SKIN.on && el.id === 'seek') ? 0 : 2;
  const v = Math.round(Math.max(0, Math.min(1, f)) * (w - edge - t)) + 'px';
  if (el.firstElementChild.style.left !== v) el.firstElementChild.style.left = v;
}
function hDrag(el, onMove, onEnd) {
  const frac = ev => {
    const r = el.getBoundingClientRect(), [w, t] = thumbOf(el), k = r.width / w;
    return Math.max(0, Math.min(1, (ev.clientX - r.left - (t / 2) * k) / ((w - t) * k)));
  };
  el.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    el.setPointerCapture(e.pointerId);
    onMove(frac(e));
    const mv = ev => onMove(frac(ev));
    const up = ev => { el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); onEnd?.(frac(ev)); };
    el.addEventListener('pointermove', mv); el.addEventListener('pointerup', up);
  });
}
function setVol(v, quiet, fromRemote) {
  S.vol = Math.max(0, Math.min(100, Math.round(v))); LS.set('vol', S.vol);
  placeH($('#vol'), S.vol / 100);
  $('#vol').style.setProperty('--h', Math.round(120 - S.vol * 1.2));
  const sh = ytVolHue(S.vol); if (sh != null) $('#vol').style.setProperty('--sh', sh);   // (YouTube Music / SoundCloud colours)
  skinSliders();
  if (!fromRemote) { S.volSetAt = Date.now(); S.player?.setVolume(S.vol / 100); }
  if (!quiet) showMsg('VOLUME: ' + S.vol + '%');
}
/* Follow volume changes made elsewhere: the Spotify app on this PC or a phone
   (Spotify Connect) changes this player's volume directly, so we read it back
   a few times a second and move the slider to match. */
setInterval(() => {
  // only while a song is loaded on this player: before that, the player reports 0 and that
  // would wrongly mute Soranix
  if (!S.player || !S.deviceId || !S.track || Date.now() - (S.volSetAt || 0) < 1000) return;
  S.player.getVolume().then(v => {
    if (typeof v !== 'number' || Date.now() - (S.volSetAt || 0) < 1000) return;
    const pct = Math.round(v * 100);
    if (pct !== S.vol) setVol(pct, false, true);
  }).catch(() => {});
}, 300);
function setBal(b) {
  LS.set('bal', b);
  window.desktop?.setBalance?.(b); // pans Soranix's sound in Windows
  placeH($('#bal'), (b + 100) / 200);
  $('#bal').style.setProperty('--h', Math.round(120 - Math.abs(b) * 1.2));
  skinSliders();
}
/* a text of Soranix's own in the language picked in Settings (i18n.js) */
const tr = s => window.I18n?.t(s) || s;
const byOwner = o => `${tr('by')} ${o || tr('someone else')}`;
// (the scrolling line is kept ready-made: made again when the language changes)
document.addEventListener('soranix-language-change', () => {
  renderStatus(); setupPixelText(); renderUpNext(); renderQueue();
  setPx($('#vz-name'), tr(VZ_STYLES[VZ.style][1].toUpperCase()));
});
function showMsg(text, ms = 1200) { S.msg = tr(text); S.msgUntil = performance.now() + ms; }
function renderStatus() {
  const st = $('#playstate');
  st.className = 'playstate ' + (!S.track || S.stopped ? 'stopped' : S.paused ? 'paused' : 'playing');
  $('#tog-shuf').classList.toggle('on', !!S.shuffle);
  $('#tog-rep').classList.toggle('on', S.repeat > 0);
  $('#tog-rep b').textContent = S.repeat === 2 ? '1' : '↻';
  const on = !!S.track && !S.stopped;
  const fallbackKbps = (!YT.on && !(typeof spfOn === 'function' && spfOn())) ? (S.me?.product === 'free' ? 128 : 256) : 0;
  const fallbackKhz = AUD.ctx?.sampleRate ? Math.round(AUD.ctx.sampleRate / 1000) : 44;
  const kbps = S.kbps || fallbackKbps, khz = S.khz || fallbackKhz;
  setPx($('#kbps'), on && kbps ? String(Math.round(kbps)) : '');
  setPx($('#khz'), on && khz ? String(Math.round(khz)) : '');
  $('#ind-stereo').classList.toggle('on', on);
  if (S.track) {
    const idx = S.now.findIndex(x => x.uri === S.track.uri || x.id === S.track.id);
    S.marqBase = `${idx >= 0 ? idx + 1 + '. ' : ''}${S.track.artists.map(a => a.name).join(', ')} - ${S.track.name} (${fmt(S.dur)})`;
  } else {
    S.marqBase = tr(YT.on ? `SORANIX - ${W().up} - PRESS EJECT TO PICK SOMETHING` : S.me ? 'SORANIX - PRESS EJECT OR PL TO PICK SOMETHING' : 'SORANIX - CONNECT YOUR SPOTIFY ACCOUNT IN THE LIBRARY WINDOW');
  }
}

/* 7-segment time display */
const SEG = { 0: 'abcdef', 1: 'bc', 2: 'abdeg', 3: 'abcdg', 4: 'bcfg', 5: 'acdfg', 6: 'acdefg', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg' };
function digit(c, x, d, lit) {
  const w = 9, h = 13, k = 2, y = 1, mid = y + (h - k) / 2;
  const R = { a: [x + 1, y, w - 2, k], d: [x + 1, y + h - k, w - 2, k], g: [x + 1, mid, w - 2, k], f: [x, y + 1, k, h / 2 - 1], b: [x + w - k, y + 1, k, h / 2 - 1], e: [x, mid + 1, k, h / 2 - 1], c: [x + w - k, mid + 1, k, h / 2 - 1] };
  for (const s in R) { c.fillStyle = lit && SEG[d]?.includes(s) ? '#00e000' : '#0b2a0b'; c.fillRect(...R[s]); }
}
let lastTimeKey = '';
function drawTime() {
  const cv = $('#timecv'), c = cv.getContext('2d');
  const has = !!S.track && !S.stopped;
  const blinkOff = has && S.paused && Math.floor(performance.now() / 500) % 2;
  const ms = S.remaining ? S.dur - curPos() : curPos();
  const sec = Math.max(0, Math.floor(ms / 1000)), m = Math.min(99, Math.floor(sec / 60)), s = sec % 60;
  const lit = has && !blinkOff;
  const key = `${m}:${s}:${lit}:${S.remaining}`;
  if (key === lastTimeKey) return; // nothing changed: no repaint
  lastTimeKey = key;
  if (skinTime(c, m, s, lit, S.remaining)) return;   // (a skin: its own digits)
  c.clearRect(0, 0, cv.width, cv.height);
  c.fillStyle = lit && S.remaining ? '#00e000' : '#0b2a0b'; c.fillRect(1, 7, 5, 2);
  const str = String(m).padStart(2, '0') + String(s).padStart(2, '0');
  [8, 20, 35, 47].forEach((x, i) => digit(c, x, str[i], lit));
  c.fillStyle = lit ? '#00e000' : '#0b2a0b'; c.fillRect(31, 4, 2, 2); c.fillRect(31, 10, 2, 2);
}

/* Visualizer. Spotify's audio is DRM-protected, so browsers never expose the waveform:
   this is a simulated analyzer that moves with play/pause. */
const vis = { bars: new Array(19).fill(0), peaks: new Array(19).fill(0), phase: [...Array(19)].map(() => Math.random() * 6.28) };
let visIdle = false;
// The player's analyser in the skin's own colours when it has them (viscolor.txt, 24 colours as
// in Winamp: 0 the background, 1 its dots, 2-17 the bars from the top row down, 18-22 the
// oscilloscope, brightest in the middle, 23 the peaks); otherwise Soranix's green / yellow / red
const visSkin = () => (SKIN.on && SKIN.vis?.length >= 24 ? SKIN.vis : null);
const OSC_ROW = [3, 3, 2, 2, 1, 1, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4];
function visBg(c, W, H) {
  const v = visSkin(); if (!v) return;
  c.fillStyle = v[0]; c.fillRect(0, 0, W, H);
  c.fillStyle = v[1]; for (let x = 0; x < W; x += 2) for (let y = 1; y < H; y += 2) c.fillRect(x, y, 1, 1);
}
function visBarColor(y, H) {   // (y counted up from the bottom row)
  const v = visSkin(); if (v) return v[2 + Math.min(15, Math.floor((H - 1 - y) * 16 / H))];
  const f = y / H; return f > 0.8 ? '#e02000' : f > 0.55 ? '#e0c000' : '#00c000';
}
const visPeakColor = () => visSkin()?.[23] || '#a8a8c8';
function visOscColor(row, H) {  // (row counted down from the top)
  // (Winamp's middle is row 7 of 16; this oscilloscope's is row 8, hence the row above)
  const v = visSkin(); return v ? v[18 + OSC_ROW[Math.max(0, Math.min(15, Math.floor(row * 16 / H) - 1))]] : '#00e000';
}
function drawVis() {
  const cv = $('#viscv'), c = cv.getContext('2d'), W = cv.width, H = cv.height;
  const playing = S.track && !S.paused && !S.stopped, t = performance.now() / 1000;
  // (the oscilloscope has no bars to fall: it's done as soon as the music stops)
  const settled = !playing && (S.visMode !== 0 || (vis.bars.every(b => b < 0.01) && vis.peaks.every(p => p < 0.02)));
  if (settled && visIdle) return; // already blank: no repaint
  visIdle = settled;
  c.clearRect(0, 0, W, H);
  if (S.visMode === 2) return;
  if (!settled) visBg(c, W, H);
  if (playing && audioLive()) return drawRealVis(c, W, H);
  if (S.visMode === 1) {
    for (let x = 0; x < W; x++) {
      const a = playing ? Math.sin(x * 0.35 + t * 9) * 0.45 + Math.sin(x * 0.11 - t * 5) * 0.35 + (Math.random() - 0.5) * 0.3 : 0;
      const y = Math.round(H / 2 + a * (H / 2 - 1));
      c.fillStyle = visOscColor(y, H); c.fillRect(x, y, 1, 1);
    }
    return;
  }
  const beat = Math.exp(-((t * 1000) % 500) / 110);
  for (let i = 0; i < 19; i++) {
    let target = 0;
    if (playing) {
      const bass = 1 - i / 22;
      target = (0.35 + 0.3 * Math.sin(t * (2 + i * 0.37) + vis.phase[i]) + 0.25 * Math.random()) * (0.55 + 0.45 * bass) + beat * bass * 0.5;
      target = Math.min(1, Math.max(0, target));
    }
    vis.bars[i] = target > vis.bars[i] ? target : Math.max(0, vis.bars[i] - 0.05);
    vis.peaks[i] = vis.bars[i] > vis.peaks[i] ? vis.bars[i] : Math.max(0, vis.peaks[i] - 0.012);
    const bh = Math.round(vis.bars[i] * H), x = i * 4;
    for (let y = 0; y < bh; y++) { c.fillStyle = visBarColor(y, H); c.fillRect(x, H - 1 - y, 3, 1); }
    if (vis.peaks[i] > 0.02) { c.fillStyle = visPeakColor(); c.fillRect(x, H - 1 - Math.round(vis.peaks[i] * (H - 1)), 3, 1); }
  }
}
function drawMarquee(now) {
  const box = $('#marquee'), span = $('#marqtext');
  if (S.msg && now < S.msgUntil) {
    if (span.dataset.mode !== 'msg' || span.dataset.txt !== S.msg) { span.dataset.mode = 'msg'; setPx(span, S.msg); span.style.transform = ''; }
    return;
  }
  const ub = updateBanner(now);
  if (ub) {
    if (span.dataset.mode !== 'msg' || span.dataset.txt !== ub) { span.dataset.mode = 'msg'; setPx(span, ub); span.style.transform = ''; }
    return;
  }
  const loop = S.marqBase + '  ***  ';
  if (span.dataset.mode !== 'scroll' || span.dataset.base !== loop) {
    span.dataset.mode = 'scroll'; span.dataset.base = loop; setPx(span, loop + loop); S.marqX = 0;
  }
  const half = span.offsetWidth / 2;
  if (half <= box.clientWidth) { if (span.dataset.txt !== S.marqBase) setPx(span, S.marqBase); span.dataset.base = ''; span.style.transform = ''; return; }
  if (now - S.marqT > 140) { S.marqT = now; S.marqX = (S.marqX + 2) % half; span.style.transform = `translateX(${-S.marqX}px)`; }
}
let lastFrame = 0;
/* nobody can see Soranix (minimized, in the tray): nothing is drawn. The desktop app says so
   (the browser doesn't: background throttling is off so playback keeps going). */
S.layerHidden = false;
const unseen = () => document.visibilityState === 'hidden' || S.layerHidden;
window.desktop?.onLayerShown?.(v => { S.layerHidden = !v; if (v) { lastTimeKey = ''; visIdle = false; VZ.idle = false; } });
/* While nothing moves (paused or stopped, the visualizer settled, no Visualizer window), and
   while nobody can see Soranix, the next look comes from a light timer instead of every screen
   refresh, so Chromium's drawing (and the graphics process) can rest. Playing is unchanged. */
const frameCalm = () => unseen() || (!(S.track && !S.paused && !S.stopped) && visIdle && !isShown('vz') && !S.seeking);
function frame(now) {
  if (frameCalm()) setTimeout(() => frame(performance.now()), unseen() ? 250 : 70);
  else requestAnimationFrame(frame);
  if (unseen()) return;                                       // minimized / in the tray: draw nothing
  if (now - lastFrame < 1000 / 30 - 2) return;                // ~30 frames a second is plenty
  lastFrame = now;
  drawTime(); drawVis(); drawMarquee(now); lyricsTick();
  if (isShown('vz')) vzDraw();
  if (MINI.on) drawMini(now);
  if (VL.on || VL.cur !== -2) visLyricsTick();
  if (typeof chatTick === 'function') chatTick();
  const sk = $('#seek');
  const empty = !S.track || !S.dur; if (sk.classList.contains('empty') !== empty) sk.classList.toggle('empty', empty);
  if (!S.seeking) placeH(sk, S.dur ? curPos() / S.dur : 0);
  const pc = S.track && !S.stopped ? fmt(curPos()) : ':';
  if ($('#plcur').dataset.txt !== pc) setPx($('#plcur'), pc);
}

/* ------------------------------------------------------------------ playlist window */
function setupPL() {
  const box = $('#pllist');
  box.onclick = e => {
    const r = e.target.closest('.plrow'); if (!r) return;
    const i = +r.dataset.i;
    if (e.shiftKey && S.plAnchor >= 0) { S.plSel.clear(); for (let k = Math.min(i, S.plAnchor); k <= Math.max(i, S.plAnchor); k++) S.plSel.add(k); }
    else if (e.ctrlKey || e.metaKey) { S.plSel.has(i) ? S.plSel.delete(i) : S.plSel.add(i); S.plAnchor = i; }
    else { S.plSel = new Set([i]); S.plAnchor = i; }
    // only flip the highlight; redrawing the rows here would swap the element under the
    // mouse between the two clicks, and the double-click would never register
    $$('.plrow', box).forEach(row => row.classList.toggle('sel', S.plSel.has(+row.dataset.i)));
    updPlTime();
  };
  box.ondblclick = e => { const r = e.target.closest('.plrow'); if (r) playFromPl(+r.dataset.i); };
  $('#pl-add').onclick = () => { showWin('lib', true); if (S.me) $('#q').focus(); };
  $('#pl-rem').onclick = plRemove;
  $('#pl-sel').onclick = () => { S.plSel = new Set(S.pl.map((_, i) => i)); renderPL(false); };
  $('#pl-misc').onclick = e => openMenu(e, [
    ['Clear playlist', () => { S.pl = []; S.plSel.clear(); renderPL(); }],
    ['Remove duplicates', () => { const seen = new Set(); S.pl = S.pl.filter(t => !seen.has(t.uri) && seen.add(t.uri)); S.plSel.clear(); renderPL(); }],
    ['Randomize order', () => { for (let i = S.pl.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [S.pl[i], S.pl[j]] = [S.pl[j], S.pl[i]]; } S.plSel.clear(); renderPL(); }],
    ['Reverse order', () => { S.pl.reverse(); S.plSel.clear(); renderPL(); }],
    ['Sort by title', () => { S.pl.sort((a, b) => a.name.localeCompare(b.name)); S.plSel.clear(); renderPL(); }],
    ['Sort by artist', () => { S.pl.sort((a, b) => a.artist.localeCompare(b.artist)); S.plSel.clear(); renderPL(); }],
    ['Sort by file name', () => { const fn = t => (t.path || '').split(/[\\/]/).filter(Boolean).pop() || t.name || ''; S.pl.sort((a, b) => fn(a).localeCompare(fn(b), undefined, { sensitivity: 'base', numeric: true })); S.plSel.clear(); renderPL(); }],
  ]);
  $('#pl-list').onclick = e => openMenu(e, [
    // (a skin has no picture for the My lists button: it's here too)
    ...(SKIN.on ? [['My playlists...', () => toggleMyLists()], '-'] : []),
    ['Open library...', () => showWin('lib', true)],
    ['Select none', () => { S.plSel.clear(); renderPL(false); }],
    ['Clear playlist', () => { S.pl = []; S.plSel.clear(); renderPL(); }],
  ]);
  $$('.mini span').forEach(s => { s.innerHTML = ICON[s.dataset.t]; s.onclick = () => T[s.dataset.t](); });
  renderPL();
}
function plRemove() {
  if (!S.plSel.size) return;
  S.pl = S.pl.filter((_, i) => !S.plSel.has(i)); S.plSel.clear(); renderPL();
}
function renderPL(save = true) {
  const box = $('#pllist');
  // the playing song is marked only while the window is what plays
  const cur = S.src === 'pl' ? S.track : null;
  if (!S.pl.length) {
    box.innerHTML = '<div class="plempty">Playlist is empty.<br>Press ADD or Eject to open your library.</div>';
  } else {
    box.innerHTML = S.pl.map((t, i) =>
      `<div class="plrow${S.plSel.has(i) ? ' sel' : ''}${cur && (t.uri === cur.uri || t.id === cur.id) ? ' cur' : ''}${' svc-' + svcOfRow(t)}" data-i="${i}">` +
      `<span class="t">${i + 1}. ${esc(t.artist)} - ${esc(t.name)}</span><span class="d">${fmt(t.dur)}</span></div>`).join('');
  }
  updPlTime();
  if (save) LS.set('pl', S.pl);
  renderStatus();
}
/* "selected time / total time" box under the playlist */
function updPlTime() {
  const total = S.pl.reduce((a, t) => a + (t.dur || 0), 0);
  const sel = [...S.plSel].reduce((a, i) => a + (S.pl[i]?.dur || 0), 0);
  setPx($('#pltime'), `${fmt(sel)}/${fmt(total)}`);
}
function plAdd(tracks, replace) {
  const clean = tracks.filter(t => t && t.type === 'track');
  if (replace) { S.pl = clean.map(t => ({ ...t })); S.plSel.clear(); RADIO.on = false; }
  else S.pl.push(...clean.map(t => ({ ...t, ctx: null })));
  if (!replace) S.pl.forEach(t => { if (t.ctx && !S.pl.every(x => x.ctx === t.ctx)) t.ctx = null; });
  renderPL();
  showWin('pl', true);
  return clean.length;
}

/* ------------------------------------------------------------------ mixed playlists
   Your own lists, kept on this PC, that can hold Spotify and YouTube Music songs together. Each
   song shows in its service's colour (Spotify green, YouTube Music red). Only one service runs
   at a time: when the next song is from the other one, Soranix switches over (about a second)
   and goes on playing there. Opening or editing a list costs no requests. */
const MIX = { lists: LS.get('mixLists', []), handing: false };
// (svcOfRow, the service of a row, is in ytm.js)
const mixSave = () => { LS.set('mixLists', MIX.lists); if (isShown('mx')) renderMyLists(); };
const mixById = id => MIX.lists.find(l => l.id === id);
const mixSong = t => ({ type: 'track', uri: t.uri, id: t.id, url: t.url, name: t.name, artist: t.artist, artists: t.artists, album: t.album, albumId: t.albumId, dur: t.dur, img: t.img, imgLarge: t.imgLarge, mvt: t.mvt, mix: true });
function mixTreeNodes() {
  return [['grp', 'Mixed playlists' + (MIX.lists.length ? ` (${MIX.lists.length})` : '')],
    ...MIX.lists.map(l => ['mix:' + l.id, l.name, 1]), ['mixnew', '+ New mixed playlist', 1]];
}
async function mixNew(tracks = [], suggest = 'My mix') {
  const name = await winPrompt('Name for the new mixed playlist:', suggest, { title: 'NEW MIXED PLAYLIST', ok: 'Create' });
  if (!name) return null;
  const l = { id: Date.now().toString(36), name, songs: tracks.filter(t => t?.type === 'track').map(mixSong) };
  MIX.lists.push(l); mixSave(); renderTree();
  showMsg(tracks.length ? `ADDED ${songs(l.songs.length).toUpperCase()} TO ${name.toUpperCase()}` : 'MIXED PLAYLIST CREATED', 2000);
  return l;
}
function mixAdd(l, tracks) {
  const have = new Set(l.songs.map(s => s.uri));
  const add = tracks.filter(t => t?.type === 'track' && !have.has(t.uri)).map(mixSong);
  l.songs.push(...add); mixSave();
  if (L.view?.mixId === l.id) mixOpen(l.id, false);
  showMsg(add.length ? `ADDED ${songs(add.length).toUpperCase()} TO ${l.name.toUpperCase()}` : 'ALREADY IN ' + l.name.toUpperCase(), 2000);
}
function mixMenu(tracks) {
  return [{ label: 'New mixed playlist...', fn: () => mixNew(tracks) }, ...(MIX.lists.length ? ['-'] : []),
    ...MIX.lists.map(l => ({ label: l.name, fn: () => mixAdd(l, tracks) }))];
}
function mixOpen(id, push = true) {
  const l = mixById(id); if (!l) return;
  const n = { sp: 0, yt: 0, sc: 0, nd: 0 }; l.songs.forEach(s => n[svcOfRow(s)]++);
  setView({ node: 'mix:' + id, mixId: id, kind: 'track', title: l.name, rows: l.songs.map(s => ({ ...s, mix: true })),
    sub: `${songs(l.songs.length)}: ${n.sp} on Spotify (green), ${n.yt} on YouTube Music (red), ${n.sc} on SoundCloud (orange)`,
    empty: 'Empty. Right-click any song > Add to mixed playlist.',
    actions: [['Rename', () => mixRename(l)], ['Delete', () => mixDelete(l)]] }, push);
}
async function mixRename(l) {
  const r = await winDialog({ title: 'RENAME', message: 'New name:', fields: [{ value: l.name, required: true }], ok: 'Rename' });
  if (!r) return; l.name = r[0]; mixSave(); renderTree(); mixOpen(l.id, false);
}
async function mixDelete(l) {
  if (!(await winConfirm(`Delete the mixed playlist "${l.name}"? This can't be undone.`, { title: 'DELETE', ok: 'Delete', danger: true }))) return;
  MIX.lists = MIX.lists.filter(x => x !== l); mixSave();
}
function mixRemove(l, tracks) {
  const gone = new Set(tracks.map(t => t.uri));
  l.songs = l.songs.filter(s => !gone.has(s.uri)); mixSave(); mixOpen(l.id, false);
}
function mixMove(l, t, d) {
  const i = l.songs.findIndex(s => s.uri === t.uri), j = i + d;
  if (i < 0 || j < 0 || j >= l.songs.length) return;
  [l.songs[i], l.songs[j]] = [l.songs[j], l.songs[i]]; mixSave(); mixOpen(l.id, false);
  L.sel = new Set([j]); renderView();
}
/* the next song is from the other service: switch over and play it there */
function mixHandoff(i) {
  if (MIX.handing) return; MIX.handing = true;
  const to = ROW_SVC[svcOfRow(S.now[i])];
  S.plCur = i; LS.set('pl', S.pl); saveNow();
  LS.set('mixResume', { i, uri: S.now[i].uri, at: Date.now() });
  showMsg(`NEXT SONG IS ON ${SVC_NAME[to].toUpperCase()} - SWITCHING...`, 3000);
  try { S.player?.pause?.(); } catch {}
  setTimeout(() => switchService(to), 30);
}
/* after the switch: the player is ready, play the song we switched for */
function mixResume() {
  linkResume();
  const r = LS.get('mixResume'); if (!r) return;
  LS.del('mixResume');
  if (Date.now() - r.at > 60000) return;
  const i = S.now[r.i]?.uri === r.uri ? r.i : S.now.findIndex(x => x.uri === r.uri);
  if (i >= 0) { MIX.wait = { uri: r.uri, from: r.at }; playIndex(i); }
}
// how long a switch for a mixed playlist took, until the next song really plays (in the log)
setInterval(() => {
  const w = MIX.wait; if (!w || !S.track || S.paused || S.track.uri !== w.uri || curPos() < 50) return;
  MIX.wait = null;
  console.log(`[mix] next song playing ${Date.now() - w.from} ms after the switch started (now ${YT.on ? W().name : 'Spotify'})`);
}, 100);
/* Spotify: its own list only holds the Spotify songs around the playing one; in the last moment
   of the last of those, hand over to the other service for the next song */
setInterval(() => {
  if (YT.on || MIX.handing || S.paused || !S.track || !S.dur || S.repeat === 2) return;
  const i = plIndexOfCurrent(); const n = i >= 0 ? S.now[i + 1] : null;
  // the YouTube Music / SoundCloud window got ready for a song that won't come next after all: close it
  if (MIX.warm && MIX.warm !== S.track.uri) { MIX.warm = null; webCall(MIX.warmSvc, 'stop').catch(() => {}); }
  if (!n || svcOfRow(n) === 'sp') return;
  const left = S.dur - curPos(), to = ROW_SVC[svcOfRow(n)];
  // 20 s before the end: the other service's window loads in the background and gets the next
  // song ready (silently), so switching over takes a moment instead of a few seconds
  if (left < 20000 && !MIX.warm && window.desktop?.[to]) {
    MIX.warm = S.track.uri; MIX.warmSvc = to;
    webCall(to, 'hello').then(() => webCall(to, 'cue', n.id, n.url)).catch(() => {});
  }
  // the switch starts just before the end, so it overlaps the song's last moment
  if (left < 900) { MIX.warm = null; mixHandoff(i + 1); }
}, 250);

/* ------------------------------------------------------------------ My playlists window
   The MY LISTS button (playlist window, next to LIST OPTS) opens your own lists: Spotify and
   YouTube Music songs together, each in its service's colour. Drag songs from the library onto
   a list (or onto the playlist window), save what's in the playlist window as a list, and play
   a list or add it to the playlist window. All kept on this PC: no requests. */
const MXV = { sel: null, song: -1 };
let DRAG = null;   // songs being dragged from the library / Discover
function toggleMyLists(on = !isShown('mx')) {
  showWin('mx', on); if (!on) return;
  const w = winEl('mx');
  if (!wasMoved('mx')) placeFree(w); else fitOnScreen(w);
  if (!mixById(MXV.sel)) MXV.sel = MIX.lists[0]?.id || null;
  renderMyLists();
}
function renderMyLists() {
  const box = $('#mx-lists'); if (!box) return;
  box.innerHTML = MIX.lists.length ? MIX.lists.map(l => {
    const n = { sp: 0, yt: 0, sc: 0, lf: 0, nd: 0, px: 0, rb: 0, pd: 0 }; l.songs.forEach(s => n[svcOfRow(s)]++);
    return `<div class="mx-list${l.id === MXV.sel ? ' sel' : ''}" data-id="${esc(l.id)}" title="${esc(l.name)}">` +
      `<span class="n">${esc(l.name)}</span><span class="c"><b class="svc-sp" title="Spotify songs">${n.sp}</b> <b class="svc-yt" title="YouTube Music songs">${n.yt}</b> <b class="svc-sc" title="SoundCloud songs">${n.sc}</b> <b class="svc-lf" title="Local songs">${n.lf}</b>${n.nd ? ` <b class="svc-nd" title="Navidrome songs">${n.nd}</b>` : ''}${n.px ? ` <b class="svc-px" title="Plex songs">${n.px}</b>` : ''}${n.rb ? ` <b class="svc-rb" title="Radio stations">${n.rb}</b>` : ''}${n.pd ? ` <b class="svc-pd" title="Pandora songs">${n.pd}</b>` : ''}</span></div>`;
  }).join('') : '<div class="mx-empty">No lists yet.<br>Press New, or Save playlist window.</div>';
  const l = mixById(MXV.sel);
  $('#mx-head').textContent = l ? `${l.name}  \u00B7  ${songs(l.songs.length)}` : '';
  $('#mx-songs').innerHTML = !l ? '<div class="mx-empty">Pick a list on the left.</div>'
    : !l.songs.length ? '<div class="mx-empty">Empty. Drag songs here from the library,<br>or right-click a song > Add to My playlists.</div>'
    : l.songs.map((s, i) => `<div class="mx-song svc-${svcOfRow(s)}${i === MXV.song ? ' sel' : ''}" data-i="${i}" title="${esc(s.artist)} - ${esc(s.name)}">` +
      `<span class="t">${i + 1}. ${esc(s.artist)} - ${esc(s.name)}</span><span class="d">${fmt(s.dur)}</span></div>`).join('');
  for (const id of ['mx-play', 'mx-add', 'mx-ren', 'mx-del']) $('#' + id).disabled = !l;
  const hasRemote = !!l?.songs.some(s => svcOfRow(s) !== 'lf');
  if ($('#mx-dlico')) { $('#mx-dlico').disabled = !hasRemote; $('#mx-dlico').style.display = l && !hasRemote && l.songs.length ? 'none' : ''; }
  if ($('#mx-dl')) $('#mx-dl').disabled = !hasRemote;
  $('#mx-save').disabled = !S.pl.length;
}
function mixToPlaylist(l, play, from = 0) {
  if (!l?.songs.length) return showMsg('THIS LIST IS EMPTY', 1500);
  const rows = l.songs.map(s => ({ ...s }));
  if (play) { plAdd(rows, true); playFromPl(from); } else { const n = plAdd(rows, false); showMsg(`ADDED ${songs(n).toUpperCase()} TO THE PLAYLIST WINDOW`, 2000); }
}
async function mixSavePlaylistWindow() {
  if (!S.pl.length) return;
  const l = await mixNew(S.pl);
  if (l) { MXV.sel = l.id; renderMyLists(); }
}
function setupMyLists() {
  $('#pl-my').onclick = () => toggleMyLists();
  // it was open: open it again (after switching between Spotify and YouTube Music, or a restart)
  if (LS.get('shown', {}).mx) { winEl('mx').classList.add('hidden'); setTimeout(() => toggleMyLists(true), 0); }
  $('#mx-new').onclick = async () => { const l = await mixNew(); if (l) { MXV.sel = l.id; MXV.song = -1; renderMyLists(); } };
  $('#mx-save').onclick = mixSavePlaylistWindow;
  $('#mx-play').onclick = () => mixToPlaylist(mixById(MXV.sel), true);
  $('#mx-add').onclick = () => mixToPlaylist(mixById(MXV.sel), false);
  $('#mx-ren').onclick = async () => { const l = mixById(MXV.sel); if (l) { await mixRename(l); renderMyLists(); } };
  $('#mx-del').onclick = async () => { const l = mixById(MXV.sel); if (l) { await mixDelete(l); MXV.sel = MIX.lists[0]?.id || null; renderMyLists(); } };
  $('#mx-lists').onclick = e => { const it = e.target.closest('.mx-list'); if (it) { MXV.sel = it.dataset.id; MXV.song = -1; renderMyLists(); } };
  $('#mx-lists').ondblclick = e => { const it = e.target.closest('.mx-list'); if (it) mixToPlaylist(mixById(it.dataset.id), true); };
  const songsBox = $('#mx-songs');
  songsBox.onclick = e => { const r = e.target.closest('.mx-song'); if (r) { MXV.song = +r.dataset.i; renderMyLists(); } };
  songsBox.ondblclick = e => { const r = e.target.closest('.mx-song'); if (r) mixToPlaylist(mixById(MXV.sel), true, +r.dataset.i); };
  songsBox.addEventListener('contextmenu', e => {
    const r = e.target.closest('.mx-song'), l = mixById(MXV.sel); if (!r || !l) return;
    e.preventDefault();
    const i = +r.dataset.i, s = l.songs[i];
    openMenu(e, [
      ['Play from here', () => mixToPlaylist(l, true, i)],
      ['Move up', () => { if (i > 0) { [l.songs[i - 1], l.songs[i]] = [l.songs[i], l.songs[i - 1]]; MXV.song = i - 1; mixSave(); renderMyLists(); } }],
      ['Move down', () => { if (i + 1 < l.songs.length) { [l.songs[i + 1], l.songs[i]] = [l.songs[i], l.songs[i + 1]]; MXV.song = i + 1; mixSave(); renderMyLists(); } }],
      '-',
      ['Remove from this list', () => { l.songs.splice(i, 1); MXV.song = -1; mixSave(); renderMyLists(); }],
    ]);
  });
  // drag songs from the library (table rows, Discover covers) onto a list, its songs or the playlist window
  const pickDrag = e => {
    // (a song in Up Next or the Queue window)
    const ur = e.target.closest('#upn-list .upn-row, #qu-list .upn-row');
    if (ur) { const t = (ur.closest('#qu-list') ? QU.items : UPN.items)[+ur.dataset.i]; return t?.uri && !t.episode ? [{ type: 'track', ...t }] : null; }
    const tr = e.target.closest('#grid tbody tr[data-i]'), card = e.target.closest('#cards .ytcard');
    const i = +(tr || card)?.dataset.i; if (Number.isNaN(i)) return null;
    const v = L.view; if (!v) return null;
    const picked = tr && L.sel.has(i) ? [...L.sel].sort((a, b) => a - b).map(k => v.rows[k]) : [v.rows[i]];
    return picked.filter(r => r?.type === 'track');
  };
  document.addEventListener('dragstart', e => {
    DRAG = pickDrag(e);
    if (!DRAG?.length) { DRAG = null; return; }
    e.dataTransfer.setData('text/plain', DRAG.map(t => `${t.artist} - ${t.name}`).join('\n'));
    e.dataTransfer.effectAllowed = 'copy';
  });
  document.addEventListener('dragend', () => { DRAG = null; $$('.drop-on').forEach(x => x.classList.remove('drop-on')); });
  const dropZone = (el, onDrop) => {
    el.addEventListener('dragover', e => { if (!DRAG) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; el.classList.add('drop-on'); });
    el.addEventListener('dragleave', () => el.classList.remove('drop-on'));
    el.addEventListener('drop', e => { if (!DRAG) return; e.preventDefault(); el.classList.remove('drop-on'); const t = DRAG; DRAG = null; onDrop(t, e); });
  };
  // a song dropped on one of your own playlists in the library list goes there (Spotify: one
  // request); a song from another service is refused
  const treePl = e => {
    const n = e.target.closest('#tree .node[data-id^="pl:"], #tree .node[data-id^="ytpl:"]'); if (!n) return null;
    const id = n.dataset.id;
    if (id.startsWith('pl:')) { const p = plById(id.slice(3)); return p && S.me && (p.ownerId === S.me.id || p.collab) ? { n, p, svc: 'sp' } : null; }
    const p = YT.on && YT.signedIn && YT.playlists.find(x => 'ytpl:' + x.id === id);
    return p && (!W().edit || p.own) ? { n, p, svc: W().row } : null;
  };
  const tree = $('#tree');
  const treeOff = () => $$('#tree .drop-on').forEach(x => x.classList.toggle('drop-on', false));
  tree.addEventListener('dragover', e => {
    treeOff();
    const hit = DRAG && treePl(e); if (!hit) return;
    e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; hit.n.classList.add('drop-on');
  });
  tree.addEventListener('dragleave', e => { if (!tree.contains(e.relatedTarget)) treeOff(); });
  tree.addEventListener('drop', e => {
    const hit = DRAG && treePl(e); if (!hit) return;
    e.preventDefault(); treeOff();
    const t = DRAG; DRAG = null;
    const ok = t.filter(x => svcOfRow(x) === hit.svc);
    const name = { sp: 'SPOTIFY', yt: 'YOUTUBE MUSIC', sc: 'SOUNDCLOUD' };
    if (!ok.length) return showMsg('THAT SONG IS FROM ' + name[svcOfRow(t[0])] + ': IT CAN ONLY GO IN A ' + name[svcOfRow(t[0])] + ' PLAYLIST', 3500);
    if (hit.svc === 'sp') addToPlaylist(ok, hit.p); else webAddToPlaylist(ok, hit.p);
  });
  dropZone($('#pllist'), t => { const n = plAdd(t, false); showMsg(`ADDED ${songs(n).toUpperCase()} TO THE PLAYLIST WINDOW`, 1800); });
  dropZone(songsBox, async t => { let l = mixById(MXV.sel); if (!l) { l = await mixNew(t); if (l) { MXV.sel = l.id; renderMyLists(); } return; } mixAdd(l, t); renderMyLists(); });
  dropZone($('#mx-lists'), (t, e) => { const it = e.target.closest('.mx-list'); const l = it ? mixById(it.dataset.id) : mixById(MXV.sel); if (l) { mixAdd(l, t); MXV.sel = l.id; renderMyLists(); } });
}

/* ------------------------------------------------------------------ library window */
const L = { node: null, view: null, history: [], sel: new Set(), anchor: -1, tab: 'track', q: '' };
const mapTrack = (t, x = {}) => t && t.uri && !t.is_local && t.type !== 'episode' ? {
  type: 'track', uri: t.uri, id: t.id, name: t.name,
  artist: (t.artists || []).map(a => a.name).join(', '), artistId: t.artists?.[0]?.id,
  artists: (t.artists || []).map(a => ({ id: a.id, name: a.name })),
  album: t.album?.name || x.album || '', albumId: t.album?.id || x.albumId, dur: t.duration_ms, ctx: x.ctx || null,
  img: t.album?.images?.at(-1)?.url || x.img,
  imgLarge: (t.album?.images?.[1] || t.album?.images?.[0])?.url || x.imgLarge,   // (for cover grids)
} : null;
const mapArtist = a => a && { type: 'artist', uri: a.uri, id: a.id, name: a.name, genres: (a.genres || []).join(', '), img: a.images?.at(-1)?.url };
const mapAlbum = a => a && { type: 'album', uri: a.uri, id: a.id, name: a.name, artist: (a.artists || []).map(x => x.name).join(', '), year: (a.release_date || '').slice(0, 4), count: a.total_tracks, img: a.images?.at(-1)?.url, imgMid: (a.images?.[1] || a.images?.[0])?.url };
const mapPlaylist = p => p && { type: 'playlist', uri: p.uri, id: p.id, snapshot: p.snapshot_id, name: p.name, owner: p.owner?.display_name || p.owner?.id || '', ownerId: p.owner?.id, collab: p.collaborative, public: p.public, count: p.items?.total ?? p.tracks?.total ?? '', img: p.images?.at(-1)?.url, imgLarge: p.images?.[0]?.url };
const COLS = {
  track: [['#', 'num', (r, i) => i + 1], ['Title', '', r => r.name], ['Artist', '', r => r.artist], ['Album', '', r => r.album], ['Time', 'dur', r => r.dur ? fmt(r.dur) : '']],
  artist: [['Artist', '', r => r.name], ['Genres', '', r => r.genres]],
  album: [['Album', '', r => r.name], ['Artist', '', r => r.artist], ['Year', 'dur', r => r.year], ['Tracks', 'dur', r => r.count]],
  playlist: [['Playlist', '', r => r.name], ['Owner', '', r => r.owner], ['Tracks', 'dur', r => r.count]],
  show: [['Podcast', '', r => r.name], ['Publisher', '', r => r.owner], ['Episodes', 'dur', r => r.count]],
};

function setupLib() {
  $('#redir').textContent = REDIRECT;
  // empty until you've connected once (then your own Client ID is remembered)
  $('#cid').value = LS.get('clientId', '');
  $('#b-login').onclick = login;
  $('#cid').onkeydown = e => { if (e.key === 'Enter') login(); };
  // Liked Songs / a playlist open: search inside it; anywhere else: search all of Spotify
  $('#b-search').onclick = () => doSearch();
  $('#q').onkeydown = e => {
    if (e.key === 'Enter') { const lk = parseMusicLink($('#q').value); if (lk && /^\s*(https?:\/\/|spotify:)/i.test($('#q').value)) { $('#q').value = ''; playLink(lk); } else doSearch(); }
    else if (e.key === 'Escape' && listSearchable(L.view)) { $('#q').value = ''; filterView(''); }
  };
  let typing = 0;
  $('#q').addEventListener('input', () => {   // inside a list, results update as you type
    if (!listSearchable(L.view)) return;
    clearTimeout(typing); typing = setTimeout(() => filterView($('#q').value), 250);
  });
  $('#lib-back').onclick = libBack;
  $('#lib-play').onclick = () => libSend(true);
  $('#lib-enq').onclick = () => libSend(false);
  $('#lib-more').onclick = loadMore;
  $('#lib-newmix').onclick = () => openDiscover(true);
  const grid = $('#grid tbody');
  grid.onclick = e => {
    const tr = e.target.closest('tr[data-i]'); if (!tr) return;
    const i = +tr.dataset.i;
    if (e.shiftKey && L.anchor >= 0) { L.sel.clear(); for (let k = Math.min(i, L.anchor); k <= Math.max(i, L.anchor); k++) L.sel.add(k); }
    else if (e.ctrlKey || e.metaKey) { L.sel.has(i) ? L.sel.delete(i) : L.sel.add(i); L.anchor = i; }
    else { L.sel = new Set([i]); L.anchor = i; }
    $$('#grid tbody tr[data-i]').forEach(r => r.classList.toggle('sel', L.sel.has(+r.dataset.i)));
  };
  grid.ondblclick = e => { const tr = e.target.closest('tr[data-i]'); if (tr) activateRow(+tr.dataset.i); };
  // double-click a playlist (or Liked Songs / Liked music) in the sidebar: plays it from the start.
  // The first click already opened it, so its songs come from that (no extra requests). (Told
  // from two clicks on the same item: opening redraws the sidebar, so the browser's own
  // double-click never fires there.)
  let lastTreeClick = { id: '', at: 0 };
  $('#tree').onclick = e => {
    const n = e.target.closest('.node[data-id]'); if (!n) return;
    const id = n.dataset.id, now = performance.now();
    const twice = lastTreeClick.id === id && now - lastTreeClick.at < 450;
    lastTreeClick = twice ? { id: '', at: 0 } : { id, at: now };
    if (twice) return treePlay(id);
    openNode(id);
  };
  async function treePlay(id) {
    if (!/^(pl:|ytpl:)|^(liked|ytliked)$/.test(id)) return;
    getSelection()?.removeAllRanges();
    const p = id.startsWith('pl:') && !YT.on ? plById(id.slice(3)) : null;
    if (p && !(S.me && (p.ownerId === S.me.id || p.collab))) { showMsg('PLAYING ' + p.name.toUpperCase(), 2000); return playBody({ context_uri: p.uri }); }   // (someone else's: all of it, not just the 100 listed)
    for (let i = 0; i < 150 && (L.view?.node !== id || L.view.loading); i++) await new Promise(r => setTimeout(r, 100));
    if (L.view?.node !== id) return;
    if (!L.view.rows.length && !L.view.ctx) return libStatus('This playlist has no songs to play.');
    L.sel = new Set();
    libSend(true);
  }
}
function showLogin(reason) {
  $('#login').style.display = ''; $('#libmain').style.display = 'none';
  if (location.protocol === 'file:') loginError('Open this through start.bat (it serves the app at http://127.0.0.1:8888). Spotify login does not work from a file.');
  else loginError(reason || '');
  showWin('lib', true);
}
function loginError(t) { $('#loginerr').textContent = t || ''; }
function libStatus(t) { $('#libstatus').textContent = t || ''; }

async function onConnected() {
  const savedMe = LS.get('me');
  try { S.me = savedMe && Date.now() - savedMe.at < DAY ? savedMe.me : await api('/me'); LS.set('me', { at: savedMe?.me === S.me ? savedMe.at : Date.now(), me: S.me }); }
  catch (e) {
    if (savedMe && (!e.status || e.status === 429 || e.status >= 500)) { S.me = savedMe.me; }
    else {
    // Spotify busy or no internet: keep the login and try again shortly, don't log out
    if (!e.status || e.status === 429 || e.status >= 500) {
      showMsg('SPOTIFY IS BUSY - RETRYING IN 30 SECONDS', 5000);
      setTimeout(onConnected, 30000);
      return;
    }
    const hint = e.status === 403 ? '\nIn your Spotify dashboard app, open User Management and add the email of the Spotify account you log in with.' : '';
    return logout('Spotify refused access: ' + e.message + hint);
    }
  }
  $('#login').style.display = 'none'; $('#libmain').style.display = '';
  $('#acct').classList.add('on'); $('#acct').title = 'Connected as ' + (S.me.display_name || S.me.id);
  showMsg('WELCOME ' + (S.me.display_name || S.me.id).toUpperCase(), 2500);
  renderStatus();
  loadSDK();
  renderTreeHead(); renderTree();
  // show the playlists remembered from last time right away, then refresh from Spotify
  if (!S.playlists.length) { S.playlists = LS.get('playlistsCache', []); renderTree(); }
  const cachedAt = LS.get('playlistsCacheAt', 0);
  try { if (!S.playlists.length || Date.now() - cachedAt > PL_REFRESH) await syncPlaylists(true); }
  catch (e) {
    libStatus('Spotify is busy, showing your saved playlist list. Soranix will try again later.');
  }
  renderTree();
  if (!L.node) openNode('discover');   // opens with Discover new music (its kept mix: no requests)
  // keep the playlist list in step with Spotify: changes made in the Spotify app (or on a
  // phone) show up within half a minute, or as soon as you come back to Soranix
  // refresh the playlist list every 30 minutes (or press the refresh button in the library)
  // (skipped while you're away: nothing playing and no clicks or keys for 20 minutes;
  //  it catches up as soon as you're back)
  const stale = () => Date.now() - LS.get('playlistsCacheAt', 0) > PL_REFRESH - 5000;
  setInterval(() => { if (!S.paused) S.activeAt = Date.now(); if (stale() && !away()) syncPlaylists().catch(() => {}); }, 60000);
  const back = () => { const was = away(); S.activeAt = Date.now(); if (was && stale()) syncPlaylists().catch(() => {}); };
  addEventListener('pointerdown', back, true); addEventListener('keydown', back, true);
  setInterval(renderTree, 60000); // keeps "updated N min ago" current
  setTimeout(cleanSaved, 60000);   // tidy up saved copies (once a day)
}
/* Fetch the full playlist list from Spotify and update the sidebar if anything changed
   (new, deleted, renamed, new cover, track count). Keeps the order Spotify uses. */
let syncing = null;
const PL_REFRESH = 30 * 60000;
function syncPlaylists(first = false, full = false) {
  if (!S.me) return Promise.resolve();
  if (pausedFor('/me/playlists') > 0) return Promise.resolve(); // Spotify asked us to wait
  // close to the point where Spotify would block the list: keep showing the saved one
  if (overBudget('/me/playlists')) { console.log('[playlists] safe limit reached, using the saved list'); return Promise.resolve(); }
  return (syncing ??= (async () => {
    // (cover links are compared without the server name: Spotify sends the same picture from different servers)
    const sig = list => list.map(p => [p.id, p.snapshot, p.name, p.count, (p.img || '').replace(/^https?:\/\/[^/]+/, ''), p.public, p.collab].join('|')).join('\n');
    // Ask for the first page only. If it matches the saved list and the count is the same,
    // the rest is very likely unchanged too, so it isn't asked for (a full check still runs
    // at least every 6 hours, and whenever you press refresh).
    const j1 = await api('/me/playlists?limit=50');
    let fresh = j1.items.filter(Boolean).map(mapPlaylist);
    const fullDue = full || Date.now() - LS.get('plFullAt', 0) > 6 * 3600000;
    // (Spotify's total also counts entries it can't show, so compare with the total it gave last time)
    const same = !fullDue && j1.total === LS.get('plTotal', -1) && sig(fresh) === sig(S.playlists.slice(0, fresh.length));
    if (same) fresh = fresh.concat(S.playlists.slice(fresh.length).map(p => ({ ...p })));
    else {
      let url = j1.next, n = 1;
      while (url && n++ < 20) { const j = await api(url, { bulk: true }); fresh.push(...j.items.filter(Boolean).map(mapPlaylist)); url = j.next; }
      LS.set('plFullAt', Date.now()); LS.set('plTotal', j1.total);
    }
    LS.set('playlistsCacheAt', Date.now());
    if (first || sig(fresh) !== sig(S.playlists)) {
      const old = new Map(S.playlists.map(p => [p.id, p]));
      // keep details only Soranix knows (like an edited description) for playlists that still exist
      S.playlists = fresh.map(p => (old.has(p.id) ? Object.assign(old.get(p.id), p) : p));
      savePlaylistList();
      renderTree();
      // the playlist you're looking at was deleted somewhere else
      if (L.view?.node?.startsWith('pl:') && !S.playlists.some(p => 'pl:' + p.id === L.view.node)) openNode('liked');
    }
  })().finally(() => { syncing = null; }));
}
/* library header: + (new playlist) and filter chips, like a modern player's sidebar */
const CHIPS = [['playlists', 'Playlists'], ['podcasts', 'Podcasts'], ['albums', 'Albums'], ['artists', 'Artists']];
const LIBX = { filter: null, albums: null, artists: null, shows: null, err: {} };
function renderTreeHead() {
  if (typeof locOn === 'function' && locOn()) return lfTreeHead();
  if (YT.on) return ytTreeHead();
  $('#treehead').innerHTML =
    `<div class="th-top"><span class="th-title">${typeof spfOn === 'function' && spfOn() ? 'Spotify Free' : 'Spotify Premium'}</span>${thToggles()}` +
    `<button class="btn sm th-plus" id="th-refresh" title="Refresh your playlists from Spotify">\u27F3</button>` +
    `<button class="btn sm th-plus" id="th-new" title="Create playlist">+</button></div>` +
    `<div class="chips">${LIBX.filter ? `<button class="btn sm chip x" data-chip="" title="Show everything">×</button>` : ''}` +
    CHIPS.filter(([k]) => !LIBX.filter || LIBX.filter === k)
      .map(([k, n]) => `<button class="btn sm chip${LIBX.filter === k ? ' on' : ''}" data-chip="${k}">${n}</button>`).join('') +
    (LIBX.filter === 'playlists' ? `<button class="btn sm chip sub${LIBX.byYou ? ' on' : ''}" id="chip-byyou">By you</button>` : '') +
    (LIBX.filter === 'playlists' && LIBX.byYou ? `<button class="btn sm chip sub${LS.get('plSort', '') ? ' on' : ''}" id="chip-sort" title="Click to change the order">\u21C5 ${(PL_SORTS.find(([k]) => k === LS.get('plSort', '')) || PL_SORTS[0])[1]}</button>` : '') + '</div>';
  $$('#treehead .chip[data-chip]').forEach(b => b.onclick = () => { LIBX.byYou = false; setFilter(b.dataset.chip && b.dataset.chip !== LIBX.filter ? b.dataset.chip : null); });
  const by = $('#chip-byyou');
  if (by) by.onclick = () => { LIBX.byYou = !LIBX.byYou; renderTreeHead(); renderTree(); };
  const so = $('#chip-sort');
  if (so) so.onclick = () => {
    const i = PL_SORTS.findIndex(([k]) => k === LS.get('plSort', ''));
    const next = PL_SORTS[(i + 1) % PL_SORTS.length][0];
    LS.set('plSort', next); renderTreeHead(); renderTree();
    if (next) seedPlayCounts();
  };
  $('#th-new').onclick = createPlaylist;
  $('#th-refresh').onclick = refreshPlaylistsNow;
  thTogglesWire();
}
/* Up Next and Discord: on/off buttons at the end of the library's header (they used to sit on the
   player, where a classic skin has no picture for them) */
const DC_ICON = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M20.32 4.37a19.8 19.8 0 0 0-4.89-1.52c-.21.38-.45.87-.61 1.25a18.3 18.3 0 0 0-5.49 0c-.16-.38-.4-.87-.62-1.25a19.7 19.7 0 0 0-4.88 1.52C.53 9.05-.32 13.58.1 18.06a19.9 19.9 0 0 0 6.07 3.06c.49-.67.93-1.38 1.3-2.12-.71-.27-1.4-.6-2.04-.98.17-.13.34-.26.5-.4 3.93 1.8 8.18 1.8 12.06 0 .16.14.33.27.5.4-.65.38-1.33.71-2.04.98.37.74.81 1.45 1.3 2.12a19.8 19.8 0 0 0 6.07-3.06c.5-5.18-.84-9.67-3.55-13.69zM8.02 15.33c-1.18 0-2.16-1.09-2.16-2.42s.96-2.42 2.16-2.42 2.18 1.1 2.16 2.42c0 1.33-.96 2.42-2.16 2.42zm7.98 0c-1.18 0-2.16-1.09-2.16-2.42s.95-2.42 2.16-2.42 2.18 1.1 2.16 2.42c0 1.33-.95 2.42-2.16 2.42z"/></svg>';
function thToggles() {
  return `<button class="btn sm th-tog${isShown('eq') ? ' on' : ''}" id="tog-eq" title="Up Next (the play queue)"><i></i>UP</button>` +
    `<button class="btn sm th-tog${DCA.on && !dcOff() ? ' on' : ''}" id="tog-dc"${dcOff() ? ' disabled' : ''} title="${dcOff() ? 'Discord activity is not available with Spotify Free' : "Discord: show what you're listening to"}"><i></i>${DC_ICON}</button>` +
    // Spotify only: the crown switches Spotify Premium (lit) and Spotify Free
    (YT.on || !window.desktop?.spw ? '' : `<button class="btn sm th-tog${spPremium() ? ' on' : ''}" id="tog-sp" title="${spPremium() ? 'Spotify Premium: click for Spotify Free (no Premium needed)' : 'Spotify Free: click for Spotify Premium'}"><i></i>${CROWN_ICON}</button>`);
}
const spPremium = () => !(typeof spfOn === 'function' && spfOn());
const CROWN_ICON = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M2 7l5 4 5-7 5 7 5-4-2 11H4L2 7zm2 13h16v2H4v-2z"/></svg>';
function thTogglesWire() {
  $('#tog-eq').onclick = () => showWin('eq', !isShown('eq'));
  $('#tog-dc').onclick = () => toggleDiscord();
  if ($('#tog-sp')) $('#tog-sp').onclick = async () => {
    const free = spPremium();   // (Premium now: going to Free)
    const r = await winDialog({ title: 'SPOTIFY', ok: 'Switch',
      message: free ? 'Switch to Spotify Free? No Premium needed: the sound comes from YouTube Music.'
                    : 'Switch to Spotify Premium? It plays through your Spotify Client ID.',
      note: 'Soranix restarts its player, and you may need to sign in again.' });
    if (r) setSpotifyFreeMode(free);
  };
}
const LIBKEY = { albums: 'albums', artists: 'artists', podcasts: 'shows' };
async function setFilter(f) {
  LIBX.filter = f; renderTreeHead(); renderTree();
  const load = { albums: loadSavedAlbums, artists: loadFollowed, podcasts: loadShows }[f];
  if (load && LIBX[LIBKEY[f]] == null) { await load(); renderTree(); }
}
async function loadAll(url, pick, map, key) {
  const out = []; let n = 0;
  try {
    while (url && n++ < 10) { const j = pick(await api(url)); out.push(...(j.items || []).map(map).filter(Boolean)); url = j.next; }
    LIBX.err[key] = null;
  } catch (e) { LIBX.err[key] = e; }
  return out;
}
/* saved albums, followed artists and podcasts are kept on this PC for 6 hours
   (the refresh button or your own changes fetch them again sooner) */
const LIB_KEEP = 6 * 3600000;
async function loadLib(key, url, pick, map) {
  const c = await DB.get('lib:' + key);
  if (c && Date.now() - c.at < LIB_KEEP) { LIBX.err[key] = null; return c.rows; }
  const rows = await loadAll(url, pick, map, key);
  if (!LIBX.err[key]) DB.set('lib:' + key, { at: Date.now(), rows });
  return rows;
}
const loadSavedAlbums = async () => { LIBX.albums = await loadLib('albums', '/me/albums?limit=50', j => j, it => mapAlbum(it.album)); };
const loadFollowed = async () => { LIBX.artists = await loadLib('artists', '/me/following?type=artist&limit=50', j => j.artists, mapArtist); };
const loadShows = async () => { LIBX.shows = await loadLib('shows', '/me/shows?limit=50', j => j, it => mapShow(it.show)); };
const mapShow = s => s && { type: 'show', uri: s.uri, id: s.id, name: s.name, owner: s.publisher || '', img: s.images?.at(-1)?.url, imgLarge: (s.images?.[1] || s.images?.[0])?.url, count: s.total_episodes ?? '' };
const mapEpisode = (e, show) => e && e.uri ? { type: 'track', uri: e.uri, id: e.id, name: e.name, artist: show?.name || e.show?.name || '', album: e.release_date || '', dur: e.duration_ms, episode: true } : null;
async function createPlaylist() {
  if (!S.me) return;
  const name = await winPrompt('Name for the new playlist:', 'My Soranix playlist', { title: 'CREATE PLAYLIST', ok: 'Create' });
  if (!name) return;
  act('Create playlist', async () => {
    const p = mapPlaylist(await api('/me/playlists', { method: 'POST', body: { name, public: false, description: 'Made with Soranix' } }));
    S.playlists.unshift(p); renderTree(); openPlaylist(p); showMsg('CREATED ' + name.toUpperCase(), 2000); setTimeout(() => syncPlaylists().catch(() => {}), 3000);
  });
}
function filteredNodes() {
  const f = LIBX.filter;
  const list = (key, items, prefix) => {
    const e = LIBX.err[key];
    if (e) return [[e.status === 403 ? 'reconnect' : 'retry:' + key, e.status === 403 ? 'Click to give Soranix permission' : 'Could not load (click to retry)']];
    if (items == null) return [['none', 'Loading...']];
    if (!items.length) return [['none', 'Nothing saved yet']];
    return items.map(x => [prefix + x.id, x.name, 0]);
  };
  const count = a => (a?.length ? ` (${a.length})` : '');
  if (f === 'playlists') {
    const pls = LIBX.byYou ? S.playlists.filter(p => p.ownerId === S.me?.id) : S.playlists;
    return [['grp', (LIBX.byYou ? 'Made by you' : 'Playlists') + count(pls)],
      ...(pls.length ? pinFirst(LIBX.byYou ? sortByListening(pls) : pls).map(p => ['pl:' + p.id, pinLabel(p)]) : [['none', LIBX.byYou ? 'No playlists made by you yet' : 'No playlists yet']])];
  }
  if (f === 'albums') return [['grp', 'Saved albums' + count(LIBX.albums)], ...list('albums', LIBX.albums, 'al:')];
  if (f === 'artists') return [['grp', 'Artists you follow' + count(LIBX.artists)], ...list('artists', LIBX.artists, 'ar:')];
  if (f === 'podcasts') return [['grp', 'Your podcasts' + count(LIBX.shows)], ...list('shows', LIBX.shows, 'sh:')];
  return null;
}
function renderTree() {
  if (typeof locOn === 'function' && locOn()) return lfRenderTree();
  if (YT.on) return ytRenderTree();
  const nodes = filteredNodes() || [
    ['grp', 'Find music'], ['search', 'Search Spotify'], ['discover', 'Discover new music'], ['pdiscover', 'Discover podcasts'],
    ['grp', 'Your library'], ['liked', 'Liked Songs'], ['recent', 'Recently Played'], ['toptracks', 'Your Top Songs'], ['topartists', 'Your Top Artists'], ['savedalbums', 'Saved Albums'],
    ['grp', 'Playlists' + (S.playlists.length ? ` (${S.playlists.length})` : '')],
    ...pinFirst(S.playlists).map(p => ['pl:' + p.id, pinLabel(p), 1]),
    ['plrefresh', playlistsStatus(), 1],
    ['grp', 'Account'], ['logout', 'Log out' + (S.me ? ' (' + (S.me.display_name || S.me.id) + ')' : '')],
  ];
  $('#tree').innerHTML = nodes.map(([id, label, lvl]) => id === 'grp'
    ? `<div class="node grp">${esc(label)}</div>` : id === 'none' ? `<div class="node grp dim">${esc(label)}</div>`
    : `<div class="node${L.node === id ? ' sel' : ''}" data-id="${esc(id)}" style="--lvl:${lvl || 0}" title="${esc(label)}">${esc(label)}</div>`).join('');
}

/* views */
function setView(v, push = true) {
  if (!v.tabs && !v.filter && $('#q')) $('#q').value = ''; // new list: start with an empty search box
  if (push && L.view) { L.history.push(L.view); L.fwd = []; }
  if (L.history.length > 30) L.history.shift();
  L.view = v; L.sel.clear(); L.anchor = -1;
  if (v.node) { L.node = v.node; renderTree(); }
  renderView();
}
function renderView() {
  const v = L.view;
  $('#lib-back').disabled = !L.history.length;
  // (a view can bring its own filter buttons: YouTube Music's All / Songs / Videos...)
  $('#tabs').innerHTML = v.tabs ? v.tabs.map(([k, label]) => `<button class="btn sm${(v.tabKey ?? L.tab) === k ? ' on' : ''}" data-tab="${k}">${label}</button>`).join('') : '';
  $$('#tabs button').forEach(b => b.onclick = () => {
    if (v.onTab) { v.tabKey = b.dataset.tab; return v.onTab(b.dataset.tab); }
    L.tab = b.dataset.tab; runSearch(L.q, false);
  });
  $('#viewhead').innerHTML = (v.img ? `<img src="${esc(v.img)}" alt="">` : '') +
    `<div>${esc(v.title || '')}${v.sub ? `<div class="sub">${esc(v.sub)}</div>` : ''}</div>` +
    (v.actions || []).map((a, i) => `<button class="btn sm" data-a="${i}">${esc(a[0])}</button>`).join('') +
    // download every song of this list into a folder named after it (import-dl.js; hidden for local-only lists)
    (window.desktop?.dl && !(typeof locOn === 'function' && locOn()) && v.kind !== 'cards' && v.rows?.some(r => r?.type === 'track' && svcOfRow(r) !== 'lf') ? `<button class="np-dl lib-dl" id="lib-dl" title="Download all the songs in this list into a folder named after it">&#x2913;</button>` : '') +
    `<button class="btn sm yellow lyr-btn" id="lyr-open" title="Cover art and lyrics for the playing song">Now Playing</button>`;
  $$('#viewhead button[data-a]').forEach(b => b.onclick = () => v.actions[+b.dataset.a][1]());
  $('#lyr-open').onclick = () => toggleLyrics();
  if ($('#lib-dl')) $('#lib-dl').onclick = () => downloadView();
  // a grid of covers instead of the table (YouTube Music's Discover)
  const cardsMode = v.kind === 'cards';
  if (!cardsMode) $('#lib-newmix').style.display = 'none';
  $('#grid').style.display = cardsMode ? 'none' : '';
  let cards = $('#cards');
  if (!cards) { cards = document.createElement('div'); cards.id = 'cards'; cards.className = 'ytcards'; $('.tablewrap').appendChild(cards); }
  cards.style.display = cardsMode ? '' : 'none';
  if (cardsMode) {
    cards.innerHTML = v.loading ? '<div class="cards-msg">Loading...</div>' : !v.rows.length ? `<div class="cards-msg">${esc(v.empty || 'Nothing here.')}</div>`
      : v.rows.map((r, i) => {
        const wide = r.type === 'track' && r.mvt && r.mvt !== 'MUSIC_VIDEO_TYPE_ATV';   // videos: 16:9
        const sub = r.type === 'track' ? r.artist : r.artist || r.owner || r.genres || '';
        return `<div class="ytcard${wide ? ' wide' : ''}" data-i="${i}"${r.type === 'track' ? ' draggable="true"' : ''} title="${esc(r.name)}${sub ? ' - ' + esc(sub) : ''}">` +
          `<div class="art">${r.imgLarge || r.img ? `<img src="${esc(r.imgLarge || r.img)}" alt="" loading="lazy">` : ''}</div>` +
          `<div class="t">${esc(r.name)}</div><div class="s">${esc(sub)}</div></div>`;
      }).join('');
    cards.onclick = e => {
      const c = e.target.closest('.ytcard'); if (!c) return;
      const idx = +c.dataset.i;
      if (v.onCard && v.rows[idx]) return v.onCard(v.rows[idx]);
      (YT.on ? ytCardClick : activateRow)(idx);
    };
    if (cards.dataset.tab !== String(v.tabKey) || cards.dataset.node !== v.node) cards.scrollTop = 0;   // (More keeps your place)
    cards.dataset.tab = String(v.tabKey); cards.dataset.node = v.node;
    $('#lib-more').disabled = !v.canMore?.();
    // Spotify's Discover: New mix sits next to More
    $('#lib-newmix').style.display = v.newMix ? '' : 'none';
    $('#lib-newmix').disabled = !!v.loading;
    $('#q').placeholder = 'Search songs, artists, albums, playlists...'; $('#b-search').textContent = 'Search';
    libStatus(v.loading ? '' : `${v.rows.length} item${v.rows.length === 1 ? '' : 's'}`);
    return;
  }
  const cols = COLS[v.kind] || COLS.track;
  $('#grid thead').innerHTML = '<tr>' + cols.map(([h, cls], i) => `<th class="${cls}">${h}${i < cols.length - 1 ? '<span class="colrz" title="Drag to resize"></span>' : ''}</th>`).join('') + '</tr>';
  applyColWidths(v.kind);
  const body = $('#grid tbody');
  if (v.loading) body.innerHTML = `<tr class="msg"><td colspan="${cols.length}">Loading...</td></tr>`;
  else if (!v.rows.length) body.innerHTML = `<tr class="msg"><td colspan="${cols.length}">${esc(v.empty || 'Nothing here.')}</td></tr>`;
  // (songs of a mixed playlist: green for Spotify, red for YouTube Music)
  else body.innerHTML = v.rows.map((r, i) => `<tr data-i="${i}"${r.type === 'track' ? ' draggable="true"' : ''} class="${r.uri && S.track?.uri === r.uri ? 'cur' : ''}${r.mix ? ' svc-' + svcOfRow(r) : ''}">` +
    cols.map(([, cls, f]) => `<td class="${cls}" title="${esc(f(r, i))}">` +
      // each song's cover next to its number (the address comes with the list: no extra requests)
      (cls === 'num' && r.img && rowArt() ? `<img class="rowart" src="${esc(r.img)}" alt="" loading="lazy">` : '') +
      `${esc(f(r, i))}</td>`).join('') + '</tr>').join('');
  $('#lib-more').disabled = v.canMore ? !v.canMore() : !v.next;   // (YouTube Music / SoundCloud search pages itself)
  $('#q').placeholder = listSearchable(v) ? `Search in ${v.title}...` : 'Search songs, artists, albums, playlists...';
  $('#b-search').textContent = listSearchable(v) ? 'Find' : 'Search';
  libStatus(v.loading ? '' : v.filter != null && v.filter !== ''
    ? `${v.rows.length} of ${v.all.length} songs match "${v.filter}"  (Esc clears)`
    : `${v.rows.length} item${v.rows.length === 1 ? '' : 's'}${v.next ? ' (more available)' : ''}${v.savedAt ? '  \u00B7  saved copy, ' + ago(v.savedAt) : ''}`);
}
function markLibCurrent() {
  if (!L.view) return;
  $$('#grid tbody tr[data-i]').forEach(tr => tr.classList.toggle('cur', L.view.rows[+tr.dataset.i]?.uri === S.track?.uri));
}
async function loadPaged(v, url, map, pick = j => j) {
  setView({ ...v, rows: [], loading: true, map, pick });
  const view = L.view;
  try {
    const j = pick(await api(url, { cache: v.cache }));
    view.rows = (j.items || []).map((it, i) => map(it, (j.offset || 0) + i)).filter(Boolean); view.next = j.next;
  } catch (e) { view.rows = []; view.empty = 'Error: ' + e.message; }
  view.loading = false;
  if (L.view === view) renderView();
}
/* Liked Songs: shown from the saved copy when it's under 30 minutes old (the whole list, or its
   first page), so opening it, also right after Soranix (re)starts, costs no request. Liking or
   unliking a song in Soranix updates the whole copy and drops the first-page one. */
/* Settings > Song covers in the library lists: on by default (they cost no requests) */
const rowArt = () => LS.get('rowArt', true);
function setRowArt(on) {
  LS.set('rowArt', on);
  document.documentElement.classList.toggle('no-rowart', !on);
  if (L.view) renderView();
  showMsg(on ? 'SONG COVERS: ON' : 'SONG COVERS: OFF', 1500);
}
if (!rowArt()) document.documentElement.classList.add('no-rowart');
async function openLiked() {
  const base = { node: 'liked', kind: 'track', title: 'Liked Songs' }, map = it => mapTrack(it.track), pick = j => j;
  const full = await DB.get('liked'), first = await DB.get('liked1'), fresh = c => c?.rows?.length && Date.now() - c.at < PL_REFRESH;
  if (fresh(full)) return setView({ ...base, rows: full.rows.slice(), next: null, map, pick, savedAt: full.at });
  if (fresh(first)) return setView({ ...base, rows: first.rows.slice(), next: first.next, map, pick, savedAt: first.at });
  await loadPaged(base, '/me/tracks?limit=50', map);
  const v = L.view;
  if (v?.node === 'liked' && v.rows.length) DB.set('liked1', { at: Date.now(), rows: v.rows, next: v.next || null });
}
async function loadMore() {
  if (L.view?.onMore) return L.view.onMore();   // YouTube Music's Discover: more of the selected section
  const v = L.view; if (!v?.next) return;
  $('#lib-more').disabled = true;
  try { const j = v.pick(await api(v.next, { cache: v.cache })); const add = (j.items || []).map((it, i) => v.map(it, (j.offset || 0) + i)).filter(Boolean);
    // (search: Spotify sometimes sends a result again on the next page)
    const seen = new Set(v.search ? v.rows.map(r => r.uri) : []);
    v.rows.push(...add.filter(r => !v.search || !r.uri || (!seen.has(r.uri) && seen.add(r.uri)))); v.next = j.next; if (v.node?.startsWith('pl:')) savePlaylistPart(v); }
  catch (e) { libStatus('Error: ' + e.message); }
  if (L.view === v) renderView();
}

async function openNode(id) {
  if (id === 'mixnew') { const l = await mixNew(); if (l) mixOpen(l.id); return; }
  if (id.startsWith('mix:')) { L.node = id; renderTree(); return mixOpen(id.slice(4)); }
  if (typeof locOn === 'function' && locOn()) return lfOpenNode(id);
  if (YT.on) return ytOpenNode(id);
  if (id === 'logout') { if (await winConfirm('Log out of Spotify in Soranix?', { title: 'LOG OUT', ok: 'Log out' })) logout('Logged out.'); return; }
  L.node = id; renderTree();
  if (id === 'search') {
    $('#q').focus();
    return setView({ node: id, kind: 'track', title: 'Search Spotify', sub: 'Type in the box above and press Enter.', rows: [], empty: 'Search for any song, artist, album or playlist.' });
  }
  if (id === 'liked') return openLiked();
  if (id === 'recent') return loadPaged({ node: id, kind: 'track', title: 'Recently Played' }, '/me/player/recently-played?limit=50', it => mapTrack(it.track));
  if (id === 'savedalbums') return loadPaged({ node: id, kind: 'album', title: 'Saved Albums' }, '/me/albums?limit=50', it => mapAlbum(it.album));
  if (id.startsWith('toptracks')) return openTop('tracks', id.split(':')[1] || 'medium_term');
  if (id.startsWith('topartists')) return openTop('artists', id.split(':')[1] || 'medium_term');
  if (id === 'discover') return openDiscover();
  if (id === 'pdiscover') return openPodDiscover();
  if (id === 'plrefresh') return refreshPlaylistsNow();
  if (id === 'reconnect') { if (await askReconnect()) login(); return; }
  if (id.startsWith('retry:')) { const k = id.slice(6); LIBX[k] = null; return setFilter(k === 'shows' ? 'podcasts' : k); }
  if (id.startsWith('al:')) return openAlbum(LIBX.albums.find(a => a.id === id.slice(3)), id);
  if (id.startsWith('ar:')) return openArtist(LIBX.artists.find(a => a.id === id.slice(3)), id);
  if (id.startsWith('sh:')) return openShow(LIBX.shows.find(a => a.id === id.slice(3)), id);
  if (id.startsWith('pl:')) return openPlaylist(S.playlists.find(p => p.id === id.slice(3)) || { id: id.slice(3), name: 'Playlist' });
}
function openTop(type, range) {
  const node = type === 'tracks' ? 'toptracks' : 'topartists';
  const names = { short_term: 'last 4 weeks', medium_term: 'last 6 months', long_term: 'all time' };
  return loadPaged({
    node, kind: type === 'tracks' ? 'track' : 'artist', title: 'Your Top ' + (type === 'tracks' ? 'Songs' : 'Artists'), sub: names[range], cache: DAY,
    actions: Object.entries(names).map(([k, n]) => [n, () => openTop(type, k)]),
  }, `/me/top/${type}?limit=50&time_range=${range}`, type === 'tracks' ? t => mapTrack(t) : mapArtist);
}
function openShow(sh, node) {
  return loadPaged({ node, kind: 'track', title: sh.name, sub: sh.owner, img: sh.img },
    `/shows/${sh.id}/episodes?limit=50`, e => mapEpisode(e, sh));
}
/* Playlists made by someone else (or by Spotify): Spotify's Web API won't list their songs, so
   they come from Spotify's public embed page (main.js), up to 100 songs, without album or cover.
   Kept on this PC while Spotify's version stamp is the same (a day when there's none). */
async function embedTracks(p) {
  const key = 'emb:' + p.id, c = await DB.get(key);
  const snap = plById(p.id)?.snapshot || p.snapshot || '';
  if (c && (snap ? c.snapshot === snap : Date.now() - c.at < DAY)) return c;
  const j = await window.desktop?.spotifyEmbed?.(p.id).catch(() => null);
  if (!j || j.error) { console.log('[embed]', p.id, j?.error); return c || null; }
  const rows = j.tracks.map((t, i) => {
    const artists = t.artist.split(/,\s+/).filter(Boolean).map(name => ({ id: undefined, name }));
    return { type: 'track', uri: t.uri, id: t.uri.split(':')[2], name: t.name, artist: t.artist, artistId: undefined, artists,
      album: '', dur: t.dur, ctx: p.uri, pos: i, embed: true };
  });
  const v = { snapshot: snap, at: Date.now(), rows };
  if (rows.length) DB.set(key, v);
  return v;
}
async function openPlaylist(p) {
  const mine = S.me && (p.ownerId === S.me.id || p.collab);
  if (!mine && await spwReady()) return openOwnPlaylist(p);
  if (!mine) {
    const base = { node: 'pl:' + p.id, kind: 'track', title: p.name, sub: byOwner(p.owner), img: p.img, ctx: p.uri };
    const none = "Spotify didn't share this playlist's songs (a private playlist can't be listed). You can still press Play to hear it.";
    if (!window.desktop?.spotifyEmbed) return setView({ ...base, rows: [], empty: none });
    setView({ ...base, rows: [], loading: true });
    const view = L.view;
    const e = await embedTracks(p);
    if (L.view !== view) return;
    view.loading = false;
    if (e?.rows.length) {
      view.rows = e.rows.slice();
      if (p.count > e.rows.length) view.sub += ` · first ${e.rows.length} of ${p.count} songs (Spotify shows up to 100 of someone else's playlist; Play plays all of it)`;
    } else view.empty = none;
    return renderView();
  }
  return openOwnPlaylist(p);
}
async function openOwnPlaylist(p) {
  const node = 'pl:' + p.id;
  const mapItem = (it, pos) => { const r = mapTrack(it.item || it.track, { ctx: p.uri }); if (r) { r.pos = pos; if (it.uid) r.uid = it.uid; } return r; };
  const base = { node, kind: 'track', title: p.name, sub: byOwner(p.owner), img: p.img, ctx: p.uri };
  const c = await DB.get(node);
  if (c && p.snapshot && c.snapshot === p.snapshot) {
    // nothing changed on Spotify since we saved it: no requests at all (More continues where the saved part ends)
    return setView({ ...base, rows: c.rows.slice(), next: c.next || null, map: mapItem, pick: j => j, savedAt: c.at });
  }
  // Only the first page is downloaded; more pages come when you ask for them (More, or searching
  // inside the playlist), and every page you've seen is saved with Spotify's version stamp.
  await loadPaged(base, `/playlists/${p.id}/items?limit=50`, mapItem);
  const v = L.view; if (v?.node !== node || !v.rows.length) return;
  savePlaylistPart(v);
}
/* save what's loaded of a playlist (all of it, or the first pages plus where to continue) */
function savePlaylistPart(v) {
  const p = plById(v.node.slice(3)); if (!p?.snapshot || v.filter) return;
  DB.set(v.node, { snapshot: p.snapshot, at: Date.now(), rows: v.all || v.rows, next: v.next || null });
}
async function openArtist(a, node) {
  setView({
    node, kind: 'album', title: a.name, sub: a.genres || 'Albums and singles', img: a.img, rows: [], loading: true,
    actions: [['Search their songs', () => { $('#q').value = `artist:"${a.name}"`; L.tab = 'track'; runSearch($('#q').value); }]],
  });
  const view = L.view;
  try {
    const d = await artistReleases(a);
    view.rows = d.rows.slice();
    if (d.viaSearch) view.sub = 'Albums and singles (found through Search while Spotify limits artist pages)';
    if (!view.rows.length) view.empty = 'No albums found.';
  } catch (e) { view.rows = []; view.empty = 'Error: ' + e.message; }
  view.loading = false;
  if (L.view === view) renderView();
}
/* An artist's profile (name, picture, link), kept on this PC for a week. When Spotify limits
   artist pages, the same profile is found through Search by the artist's name. */
async function artistProfile(id) {
  const c = await DB.get('artist:' + id);
  if (c && Date.now() - c.at < 7 * 864e5) return c.a;
  const viaSearch = async () => {
    const name = knownArtistName(id);
    if (!name) throw new Error('Spotify is limiting artist pages right now. Try again later.');
    const j = await api(`/search?q=${encodeURIComponent(`artist:"${name}"`)}&type=artist&limit=10`);
    const hit = (j?.artists?.items || []).find(x => x.id === id);
    if (!hit) throw new Error('Spotify is limiting artist pages right now. Try again later.');
    return hit;
  };
  let a;
  if (pausedFor('/artists/' + id) > 0 || overBudget('/artists/x')) a = await viaSearch();
  else { try { a = await api('/artists/' + id); } catch (e) { if (e.status === 429) a = await viaSearch(); else throw e; } }
  const keep = { id: a.id, name: a.name, uri: a.uri, images: a.images, genres: a.genres };
  DB.set('artist:' + id, { at: Date.now(), a: keep });
  return keep;
}
/* the artist's name from anything already on screen or saved, so it can be searched */
function knownArtistName(id) {
  const uri = 'spotify:artist:' + id;
  for (const list of [[S.track], S.pl, S.lib, L.view?.rows, LIBX.artists, UPN.items, QU.items]) {
    for (const r of list || []) {
      if (!r) continue;
      if (r.type === 'artist' && r.id === id) return r.name;
      const hit = (r.artists || []).find(x => x.id === id || x.uri === uri);
      if (hit) return hit.name;
    }
  }
  return null;
}
async function isFollowing(a) {
  const list = LIBX.artists || (await DB.get('lib:artists'))?.rows;
  if (list && list.length < 500) return list.some(x => x.id === a.id);
  const c = await DB.get('follow:' + a.id);   // asked before (kept a day)
  if (c && Date.now() - c.at < 864e5) return c.on;
  const on = await isLiked([a.uri]);
  if (on != null) DB.set('follow:' + a.id, { at: Date.now(), on });
  return on;
}
/* An artist's albums and singles, shared by the library and the artist window and kept on this
   PC for 3 days. If Spotify has paused its artist-albums list (it has a quota), the same
   releases are found through Search instead, which Spotify counts separately. */
async function artistReleases(a) {
  const key = 'disc:' + a.id;
  const c = await DB.get(key);
  if (c && (c.until ? Date.now() < c.until : Date.now() - c.at < 7 * 864e5)) return c;
  const viaSearch = async () => {
    const rows = [], seen = new Set();
    for (const off of [0, 10, 20]) {
      const j = await api(`/search?q=${encodeURIComponent(`artist:"${a.name}"`)}&type=album&limit=10&offset=${off}`, { bulk: off > 0 });
      const items = j?.albums?.items || [];
      items.filter(x => x && x.artists?.some(r => r.id === a.id) && !seen.has(x.id) && seen.add(x.id)).forEach(x => rows.push(mapAlbum(x)));
      if (items.length < 10) break;
    }
    rows.sort((x, y) => (y.year || '').localeCompare(x.year || ''));
    // kept only until Spotify's pause ends, then the full list is fetched
    const d = { at: Date.now(), until: Date.now() + Math.max(pausedFor(`/artists/${a.id}/albums`), 10 * 60000), rows, total: rows.length, viaSearch: true };
    DB.set(key, d);
    return d;
  };
  // blocked, or close to the point where Spotify would block: use Search instead
  if (pausedFor(`/artists/${a.id}/albums`) > 0 || overBudget('/artists/x/albums')) return viaSearch();
  try {
    const rows = []; let total = 0, n = 0;
    let url = `/artists/${a.id}/albums?include_groups=album,single,compilation&limit=50`;
    while (url && n++ < 2) { const j = await api(url, { bulk: n > 1 }); total = j.total ?? total; rows.push(...(j.items || []).map(mapAlbum).filter(Boolean)); url = j.next; }
    const d = { at: Date.now(), rows, total: total || rows.length };
    DB.set(key, d);
    return d;
  } catch (e) {
    if (e.status === 429) return viaSearch();
    throw e;
  }
}
function openAlbum(a, node) {
  // an album's songs never change after release: downloaded once, then kept
  return loadPaged({ node, kind: 'track', title: a.name, sub: [a.artist, a.year].filter(Boolean).join(' - '), img: a.img, ctx: a.uri, cache: 90 * DAY },
    `/albums/${a.id}/tracks?limit=50`, t => mapTrack(t, { album: a.name, albumId: a.id, ctx: a.uri, img: a.img }));
}
// 25 results at a time; More adds the next 25
function runSearch(q, push = true) {
  q = (q || '').trim(); if (!q) return;
  L.q = q; L.node = 'search'; renderTree();
  const types = { track: 'Songs', artist: 'Artists', album: 'Albums', playlist: 'Playlists', show: 'Podcasts' };
  if (!types[L.tab]) L.tab = 'track';
  const map = { track: t => mapTrack(t), artist: mapArtist, album: mapAlbum, playlist: mapPlaylist, show: mapShow }[L.tab];
  if (!push && L.view) L.view = null;
  return loadPaged({
    kind: L.tab, title: `Search: ${q}`, sub: types[L.tab], tabs: Object.entries(types), cache: DAY, search: true,
  }, `/search?q=${encodeURIComponent(q)}&type=${L.tab}&limit=25${L.tab === 'show' ? '&market=from_token' : ''}`, map, j => j[L.tab + 's'] || { items: [] });
}
/* Discover new music: shown as a grid of covers. The last mix is kept, so opening it again (and
   at start, where it opens first) costs no requests; New mix makes a fresh one (4 searches). */
async function openDiscover(fresh = false) {
  const base = { node: 'discover', kind: 'cards', newMix: true, empty: 'Nothing found this time. Press New mix.' };
  const kept = !fresh && await DB.get('discoverMix');
  if (kept?.rows?.length) { setView({ ...base, title: kept.title, sub: kept.sub, rows: kept.rows.slice(), savedAt: kept.at }); return discoverMore(L.view, kept.more); }
  setView({ ...base, title: 'Discover new music', rows: [], loading: true });
  const view = L.view;
  const known = new Set(); let genres = [];
  // your top artists barely change: keep them for a day instead of asking every mix
  let top = await DB.get('topArtists');
  if (!top || Date.now() - top.at > 24 * 3600000) {
    try {
      const j = await api('/me/top/artists?limit=50&time_range=medium_term');
      top = { at: Date.now(), ids: j.items.map(a => a.id), genres: j.items.flatMap(a => a.genres || []) };
      DB.set('topArtists', top);
    } catch {}
  }
  if (top) { top.ids.forEach(id => known.add(id)); genres = top.genres.slice(); }
  const fallback = !genres.length;
  if (fallback) genres = ['indie', 'alternative', 'hip hop', 'electronic', 'r&b', 'soul', 'house', 'jazz', 'rock', 'afrobeats', 'lo-fi', 'funk'];
  const g = genres[Math.floor(Math.random() * genres.length)];
  const off = Math.floor(Math.random() * 60);
  const search = q => Promise.all([0, 10].map(o => api(`/search?q=${encodeURIComponent(q)}&type=track&limit=10&offset=${off + o}`).catch(() => null)));
  let q = `genre:"${g}"`;
  let pages = await search(q);
  let rows = pages.flatMap(p => p?.tracks?.items || []);
  if (!rows.length) { q = g; rows = (await search(g)).flatMap(p => p?.tracks?.items || []); }
  const seen = new Set();
  view.rows = rows.filter(t => t && !(t.artists || []).some(a => known.has(a.id)) && !seen.has(t.id) && seen.add(t.id)).map(t => mapTrack(t)).filter(Boolean);
  view.title = 'Discover: ' + g;
  view.sub = (fallback ? 'A random genre' : 'A genre from artists you like') + ', with your top artists filtered out.';
  const more = { q, next: off + 20, done: !rows.length };
  if (view.rows.length) DB.set('discoverMix', { at: Date.now(), title: view.title, sub: view.sub, rows: view.rows, more });
  view.loading = false;
  discoverMore(view, more);
  if (L.view === view) renderView();
}
/* Discover's More: the next 20 songs of the same search (2 requests, 10 songs each: Spotify's
   limit for apps like this), only when pressed. They're added to the kept mix, so they come
   back at the next start without asking again. Spotify's search goes up to 1,000 results. */
/* Discover podcasts: podcasts on Spotify as a grid of covers, a topic at a time (the buttons above).
   Spotify no longer lets apps browse its podcast categories, so each topic is a podcast search: 10
   podcasts per request, kept for 3 days (opening a topic again costs nothing); More adds the next 10.
   A podcast opens to its episodes. */
const POD_TOPICS = [['podcast', 'Popular'], ['comedy', 'Comedy'], ['true crime', 'True crime'], ['news', 'News'], ['sports', 'Sports'],
  ['business', 'Business'], ['health', 'Health'], ['technology', 'Technology'], ['culture', 'Society & culture'], ['history', 'History'],
  ['education', 'Education'], ['music', 'Music']];
async function openPodDiscover(topic = LS.get('podTopic', 'podcast'), push = true) {
  if (!POD_TOPICS.some(t => t[0] === topic)) topic = 'podcast';
  LS.set('podTopic', topic);
  const view = { node: 'pdiscover', kind: 'cards', title: 'Discover podcasts', sub: 'Podcasts on Spotify: ' + POD_TOPICS.find(t => t[0] === topic)[1],
    rows: [], loading: true, tabs: POD_TOPICS, tabKey: topic, onTab: k => openPodDiscover(k, false), empty: 'No podcasts found here right now.' };
  setView(view, push);
  const more = { next: 0, done: false, busy: false };
  const load = async () => {
    const j = await api(`/search?q=${encodeURIComponent(topic)}&type=show&market=from_token&limit=10&offset=${more.next}`, { cache: 3 * DAY });
    const items = (j?.shows?.items || []).filter(Boolean);
    more.next += 10;
    if (!j?.shows?.next || !items.length) more.done = true;
    const seen = new Set(view.rows.map(r => r.id));
    view.rows.push(...items.map(mapShow).filter(s => s && !seen.has(s.id) && seen.add(s.id)));
  };
  try { await load(); } catch (e) { view.empty = 'Could not load podcasts: ' + e.message; }
  view.loading = false;
  view.canMore = () => !more.done && !more.busy && more.next < 200;
  view.onMore = async () => {
    if (!view.canMore()) return;
    more.busy = true; renderView(); libStatus('Loading more podcasts...');
    try { await load(); libStatus(''); } catch (e) { libStatus('Could not load more: ' + e.message); }
    more.busy = false;
    if (L.view === view) renderView();
  };
  if (L.view === view) renderView();
}
function discoverMore(view, more) {
  if (!more?.q) return;
  view.canMore = () => !more.done && !more.busy && more.next < 1000;
  view.onMore = async () => {
    if (!view.canMore()) return;
    more.busy = true; renderView(); libStatus('Loading more...');
    try {
      const top = await DB.get('topArtists'), known = new Set(top?.ids || []);
      const pages = await Promise.all([0, 10].map(o => api(`/search?q=${encodeURIComponent(more.q)}&type=track&limit=10&offset=${more.next + o}`).catch(() => null)));
      const found = pages.flatMap(p => p?.tracks?.items || []);
      more.next += 20;
      const seen = new Set(view.rows.map(r => r.id)), before = view.rows.length;
      view.rows.push(...found.filter(t => t && !(t.artists || []).some(a => known.has(a.id)) && !seen.has(t.id) && seen.add(t.id)).map(t => mapTrack(t)).filter(Boolean));
      if (!found.length) more.done = true;
      if (view.rows.length > before) DB.set('discoverMix', { at: Date.now(), title: view.title, sub: view.sub, rows: view.rows, more: { q: more.q, next: more.next, done: more.done } });
    } catch (e) { libStatus('Could not load more: ' + e.message); }
    more.busy = false;
    if (L.view === view) renderView();
  };
}
function activateRow(i) {
  const r = L.view.rows[i];
  if (YT.on && r.type !== 'track') return ytOpenItem(r);   // a YouTube Music album, artist or playlist
  if (r.type === 'track') {
    // a song from Search: play it, then a mix of similar music instead of the other results
    if (!YT.on && L.view.tabs && L.view.title?.startsWith('Search') && radioEnabled()) return playWithRadio(r);
    const tracks = L.view.rows.filter(x => x.type === 'track');
    playList(tracks, tracks.indexOf(r));
  } else if (r.type === 'artist') openArtist(r);
  else if (r.type === 'album') openAlbum(r);
  else if (r.type === 'playlist') openPlaylist(r);
  else if (r.type === 'show') openShow(r, L.node);
}
async function tracksOf(r) {
  if (r.type === 'track') return [r];
  const all = []; let url, map;
  if (r.type === 'album') { url = `/albums/${r.id}/tracks?limit=50`; map = t => mapTrack(t, { album: r.name, ctx: r.uri }); }
  else if (r.type === 'playlist' && S.me && (r.ownerId === S.me.id || r.collab)) {
    // saved copy still matches Spotify's version stamp: no requests needed
    const snap = plById(r.id)?.snapshot || r.snapshot, c = await DB.get('pl:' + r.id);
    if (c && snap && c.snapshot === snap && !c.next) return c.rows.slice();
    url = `/playlists/${r.id}/items?limit=50`; map = (it, pos) => { const t = mapTrack(it.item || it.track, { ctx: r.uri }); if (t) { t.pos = pos; if (it.uid) t.uid = it.uid; } return t; };
  }
  else if (r.type === 'playlist' && !(await spwReady())) { const e = await embedTracks(r); return e ? e.rows.slice() : []; }   // (someone else's: up to 100)
  else return [];
  let n = 0;
  while (url && n++ < 20) { const j = await api(url, { bulk: n > 1, cache: r.type === 'album' ? 90 * DAY : 0 }); all.push(...j.items.map((it, i) => map(it, (j.offset || 0) + i)).filter(Boolean)); url = j.next; }
  const snap = r.type === 'playlist' && (plById(r.id)?.snapshot || r.snapshot);
  if (!url && snap) DB.set('pl:' + r.id, { snapshot: snap, at: Date.now(), rows: all });
  return all;
}
async function libSend(replace) {
  const v = L.view; if (!v) return;
  const picked = L.sel.size ? [...L.sel].sort((a, b) => a - b).map(i => v.rows[i]) : v.rows;
  if (YT.on && picked.some(r => r.type !== 'track')) return ytOpenItem(picked.find(r => r.type !== 'track'));
  if (!picked.length) {
    if (replace && v.ctx) { showMsg('PLAYING ' + v.title.toUpperCase(), 2000); return playBody({ context_uri: v.ctx }); }
    return libStatus('Nothing to send.');
  }
  const containers = picked.filter(r => r.type !== 'track');
  if (containers.some(r => r.type === 'artist')) {
    if (picked.length === 1) return openArtist(picked[0]);
    return libStatus('Open an artist to pick their albums.');
  }
  if (replace && picked.length === 1 && picked[0].type === 'playlist' && !(picked[0].ownerId === S.me?.id || picked[0].collab)) {
    return playBody({ context_uri: picked[0].uri });
  }
  libStatus('Loading songs...');
  let tracks = [];
  try { for (const r of picked) tracks.push(...await tracksOf(r)); } catch (e) { return libStatus('Error: ' + e.message); }
  if (!tracks.length) return libStatus('No songs Spotify lets this app list there. Try Play instead.');
  const startAt = replace && L.sel.size === 1 && picked[0].type === 'track' ? v.rows.filter(x => x.type === 'track').indexOf(picked[0]) : 0;
  if (replace && L.sel.size === 1 && picked[0].type === 'track') tracks = v.rows.filter(x => x.type === 'track');
  if (replace) { libStatus(`Playing ${songs(tracks.length)}.`); return playList(tracks, startAt); }
  const n = plAdd(tracks, false);
  libStatus(`Added ${n} song${n === 1 ? '' : 's'} to the playlist window.`);
}

/* ------------------------------------------------------------------ windows */
const WINS = ['main', 'eq', 'pl', 'lib', 'lyr', 'art', 'md', 'qu', 'mx', 'eqz', 'vz', 'chat'];
let zTop = 10;
const winEl = k => $(`.win[data-win="${k}"]`);
const isShown = k => !winEl(k).classList.contains('hidden');
function showWin(k, on) {
  winEl(k).classList.toggle('hidden', !on);
  if (k === 'md' && !on) mdFullscreen(null);
  if (on && !(k === 'md' && MD.fullscreen)) bringOnScreen(winEl(k));
  const vis = LS.get('shown', { eq: false, pl: false, lib: true }); vis[k] = on; LS.set('shown', vis);
  $('#tog-eq')?.classList.toggle('on', isShown('eq')); $('#tog-pl').classList.toggle('on', isShown('pl')); $('#tog-eqz').classList.toggle('on', isShown('eqz')); $('#np-chat')?.classList.toggle('on', isShown('chat'));
  if (on) focusWin(winEl(k));
  reportPlayer();
}
function focusWin(el) {
  if (MINI.on && el.dataset.win !== 'main') toggleMini(false); // another window was opened: full player again
  $$('.win').forEach(w => w.classList.toggle('active', w === el)); el.style.zIndex = ++zTop;
}
function setZoom(z) {
  const old = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--z')) || 1;
  const k = z / old, m = winEl('main'), ax = m.offsetLeft, ay = m.offsetTop;
  // every window keeps its place relative to the player, scaled like the classic windows, so
  // windows docked to each other stay docked
  for (const key of WINS) {
    const w = winEl(key);
    if (key === 'md' && MD.fullscreen) continue;
    w.style.left = Math.round(ax + (w.offsetLeft - ax) * k) + 'px';
    w.style.top = Math.round(ay + (w.offsetTop - ay) * k) + 'px';
  }
  document.documentElement.style.setProperty('--z', z); LS.set('zoom', z);
  savePos(); keepVisible(); updateClutter();
}
/* a size as a percent of Normal on this monitor (Size > Custom) */
const zoomPct = z => Math.round(z * (window.devicePixelRatio || 1) / pxUnit() * 100);
/* Screen pixels per "pixel" of Normal: 1 on ordinary screens, 2 on Retina / HiDPI (so Normal is the
   same apparent size as on a regular screen, not half of it). Fractional scales (125%, 150%) stay at 1. */
const pxUnit = () => Math.max(1, Math.floor(window.devicePixelRatio || 1));
/* Size that maps one drawn pixel to exactly N units of screen pixels (crisp, no blur) on this monitor. */
const crispZoom = n => +(n * pxUnit() / (window.devicePixelRatio || 1)).toFixed(4);
/* the desktop app's first-run size: Normal on Retina / HiDPI, Double on ordinary screens */
const defaultZoom = () => crispZoom(pxUnit() > 1 ? 1 : 2);
/* Monitors' usable areas in page coordinates. In the desktop app the page spans every
   monitor; in a browser it's just the page. */
function displays() {
  return S.displays?.length ? S.displays : [{
    id: 0, primary: true, scaleFactor: devicePixelRatio,
    x: 0, y: 0, w: innerWidth, h: innerHeight, fx: 0, fy: 0, fw: innerWidth, fh: innerHeight,
  }];
}
const primaryDisplay = () => displays().find(d => d.primary) || displays()[0];
const displayBounds = d => ({ x: d.fx, y: d.fy, width: d.fw, height: d.fh });
const displayOf = el => {
  const cx = el.offsetLeft + Math.min(el.offsetWidth / 2, 60), cy = el.offsetTop + 8;
  const at = displays().find(d => cx >= d.x && cx < d.x + d.w && cy >= d.y && cy < d.y + d.h);
  if (at) return at;
  // that spot is off every screen (a window hanging over an edge): the screen showing most of it
  let best = null, most = 0;
  for (const d of displays()) {
    const w = Math.min(el.offsetLeft + el.offsetWidth, d.x + d.w) - Math.max(el.offsetLeft, d.x), h = Math.min(el.offsetTop + el.offsetHeight, d.y + d.h) - Math.max(el.offsetTop, d.y);
    if (w > 0 && h > 0 && w * h > most) { most = w * h; best = d; }
  }
  return best;
};
/* After a monitor is unplugged or rearranged, bring back any window whose title bar
   is no longer on a screen. */
function keepVisible() {
  let n = 0;
  for (const k of WINS) {
    const el = winEl(k);
    if (k === 'md' && MD.fullscreen) continue;
    if (el.classList.contains('hidden') || titleOnScreen(el)) continue;
    centreOnScreen(el); n++;
  }
  if (n) savePos();
}
/* Can you still grab the window? A window may hang off a screen's edge or lie across two
   monitors, however far you like, as long as a bit of its title bar (not just the buttons on it)
   shows on some screen. */
const GRAB = 24;   // pixels of title bar that have to show
function grabParts(el) {
  // the title bar's free stretches, between its buttons, measured from the window's left edge
  const x0 = el.getBoundingClientRect().left, t = $('.title', el)?.getBoundingClientRect();
  if (!t?.width) return [[0, el.offsetWidth]];
  const parts = []; let at = t.left - x0;
  const btns = $$('.title .tbtn', el).map(b => b.getBoundingClientRect()).filter(b => b.width).sort((a, b) => a.left - b.left);
  for (const b of btns) { parts.push([at, b.left - x0]); at = Math.max(at, b.right - x0); }
  parts.push([at, t.right - x0]);
  const free = parts.filter(([a, b]) => b - a >= GRAB);
  return free.length ? free : [[0, el.offsetWidth]];
}
function titleOnScreen(el) {
  const x = el.offsetLeft, y = el.offsetTop, H = Math.min(el.offsetHeight, 14), parts = grabParts(el);
  return displays().some(d => y >= d.y && y + H <= d.y + d.h &&
    parts.some(([a, b]) => Math.min(x + b, d.x + d.w) - Math.max(x + a, d.x) >= GRAB));
}
/* Dropped too far out to grab again: moved back just far enough, not to the middle.
   Windows moved together (docked to the player) go back together. */
function pullBack(el, group = [el]) {
  if (titleOnScreen(el)) return;
  const x = el.offsetLeft, y = el.offsetTop, H = Math.min(el.offsetHeight, 14);
  let best = null;
  for (const d of displays()) for (const [a, b] of grabParts(el)) {
    const nx = Math.min(Math.max(x, Math.ceil(d.x + GRAB - b)), Math.floor(d.x + d.w - GRAB - a)), ny = Math.min(Math.max(y, d.y), d.y + d.h - H);
    const far = Math.hypot(nx - x, ny - y);
    if (!best || far < best.far) best = { far, dx: nx - x, dy: ny - y };
  }
  if (best) for (const g of group) { g.style.left = g.offsetLeft + best.dx + 'px'; g.style.top = g.offsetTop + best.dy + 'px'; }
}
/* Put a window in the middle of the player's monitor (the main monitor if the player is lost),
   never in the middle of the whole desktop, which spans every monitor. */
function centreOnScreen(el) {
  const main = winEl('main');
  const d = (el !== main && titleOnScreen(main) && displayOf(main)) || primaryDisplay();
  el.style.left = Math.round(d.x + Math.max(0, (d.w - el.offsetWidth) / 2)) + 'px';
  el.style.top = Math.round(d.y + Math.max(0, (d.h - el.offsetHeight) / 2)) + 'px';
}
/* A window being opened where you couldn't grab it: centre it instead. */
function bringOnScreen(el) {
  if (titleOnScreen(el)) return;
  centreOnScreen(el); savePos();
}
function layoutDefault() {
  const m = winEl('main'), e = winEl('eq'), p = winEl('pl'), l = winEl('lib');
  const d = primaryDisplay(), X = d.x + 16, Y = d.y + 16;
  const place = (el, x, y) => { el.style.left = x + 'px'; el.style.top = y + 'px'; };
  place(m, X, Y);
  place(e, X, Y + m.offsetHeight);
  place(p, X, Y + m.offsetHeight + (isShown('eq') ? e.offsetHeight : 0));
  place(l, Math.min(X + m.offsetWidth + 16, Math.max(X, d.x + d.w - l.offsetWidth - 16)), Y);
  placeLyrics();
  savePos();
}
/* Tell the desktop shell where the main player window is, so its taskbar / Alt-Tab window can
   sit under it and show its picture (just the player, never the EQ, playlist or others). */
function reportPlayer(dragging = false) {
  if (!window.desktop?.playerRect) return;
  const els = [winEl('main')];
  const rs = els.map(el => el.getBoundingClientRect());
  const L = Math.min(...rs.map(r => r.left)), T = Math.min(...rs.map(r => r.top));
  const R = Math.max(...rs.map(r => r.right)), B = Math.max(...rs.map(r => r.bottom));
  window.desktop.playerRect({ x: L, y: T, w: R - L, h: B - T, dragging });
}
/* Desktop app: tell the shell which parts of the screen Soranix actually covers (its visible
   windows, open menus and pop-ups), so the see-through layer is shaped like the windows and
   screenshot tools / window pickers see what's behind everywhere else. */
let lastShape = '';
function reportShape() {
  if (!window.desktop?.layerShape) return;
  const full = MD.fullscreen;
  const popupRects = () => $$('.menu, .svcfly, .dlg-back.dlg-float, .dlg-back:not(.dlg-float) > .dlg');
  const rectOfElement = el => {
    const r = el.getBoundingClientRect(), M = 10; // room for the soft shadow
    const x = Math.max(0, Math.floor(r.left) - M), y = Math.max(0, Math.floor(r.top) - M);
    return { x, y, width: Math.min(innerWidth, Math.ceil(r.right) + M) - x, height: Math.min(innerHeight, Math.ceil(r.bottom) + M) - y };
  };
  let rects;
  if (full) {
    rects = full.displayIds.map(id => displays().find(d => d.id === id)).filter(Boolean).map(displayBounds);
    rects.push(...popupRects().map(rectOfElement));
  } else {
    rects = [...$$('.win:not(.hidden)'), ...popupRects()].map(rectOfElement);
  }
  rects = rects.filter(r => r.width > 0 && r.height > 0);
  const key = JSON.stringify([!!full, rects]);
  if (key !== lastShape) { lastShape = key; window.desktop.layerShape(rects, !!full); }
}
// cheap check a few times a second (windows move, menus open, dialogs appear, sizes change)
if (window.desktop) setInterval(() => { if (!S.layerHidden) reportShape(); }, 150);
function savePos() {
  LS.set('pos', Object.fromEntries(WINS.map(k => {
    const el = winEl(k), saved = k === 'md' && MD.fullscreen?.saved;
    return [k, saved ? [parseFloat(saved.left) || 0, parseFloat(saved.top) || 0] : [el.offsetLeft, el.offsetTop]];
  })));
  reportPlayer();
}
// the music service of this start, once chosen (windows reopened at start wait for it)
S.svcChosen = new Promise(r => { S.svcChosenNow = r; });
function setupWindows() {
  // (the monitor list arrives a moment after start: anything placed at start waits for it, or it
  // would land on the main monitor, the only one known until then)
  S.displaysReady = Promise.resolve();
  if (window.desktop?.getDisplays) {
    const updateDisplays = d => {
      S.displays = d;
      $('#md-dual').hidden = !mdCanSpan();
      if (MD.fullscreen) { mdFitFullscreen(); closeMenus(); }
      keepVisible(); reportPlayer(); reportShape();
    };
    S.displaysReady = window.desktop.getDisplays().then(updateDisplays).catch(() => {});
    window.desktop.onDisplays(updateDisplays);
    setTimeout(() => reportPlayer(), 800);
  }
  // desktop app: classic 1x size by default (the size you use); browser: fit the window
  // desktop app: crisp double size (every drawn pixel = 2x2 screen pixels, like the classic
  // player's double-size mode). One-time switch for anyone still on the older smooth size.
  if (window.desktop && !LS.get('crispV1')) { LS.set('crispV1', true); LS.set('zoom', defaultZoom()); LS.del('pos'); }
  const z = LS.get('zoom', window.desktop ? defaultZoom() : innerHeight >= 980 ? 2 : innerHeight >= 760 ? 1.5 : 1);
  document.documentElement.style.setProperty('--z', z);
  const vis = LS.get('shown', { eq: false, pl: false, lib: true });
  for (const k of ['eq', 'pl', 'lib']) winEl(k).classList.toggle('hidden', !vis[k]);
  $('#tog-pl').classList.toggle('on', isShown('pl'));
  const pos = LS.get('pos');
  if (pos) WINS.forEach(k => { const el = winEl(k); if (!pos[k]) return k === 'lyr' && requestAnimationFrame(placeLyrics); el.style.left = pos[k][0] + 'px'; el.style.top = pos[k][1] + 'px'; });
  else requestAnimationFrame(layoutDefault);
  focusWin(winEl('main'));
  setupResizing();
  restoreShades();
  if (LS.get('onTop', false)) window.desktop?.setOnTop?.(true);

  $$('.win').forEach(w => {
    w.addEventListener('pointerdown', () => focusWin(w));
    const title = $('.title', w);
    // double-click any title bar: roll the window up into just its title bar (and back)
    title.addEventListener('dblclick', e => { if (!e.target.closest('.tbtn')) toggleShade(w); });
    title.addEventListener('pointerdown', e => {
      if (e.target.closest('.tbtn') || e.button !== 0) return;
      e.preventDefault();
      const sx = e.clientX - w.offsetLeft, sy = e.clientY - w.offsetTop;
      // Dragging the main player by its title bar takes every window docked to it along
      // (touching edge to edge, directly or through another docked window), like the classic
      // player. Any other window moves on its own, which also undocks it.
      const group = w.dataset.win === 'main' ? dockedGroup(w) : [w];
      const offs = group.map(g => [g, g.offsetLeft - w.offsetLeft, g.offsetTop - w.offsetTop]);
      const bx0 = Math.min(...offs.map(o => o[1])), by0 = Math.min(...offs.map(o => o[2]));
      const BW = Math.max(...offs.map(([g, dx]) => dx + g.offsetWidth)) - bx0;
      const BH = Math.max(...offs.map(([g, , dy]) => dy + g.offsetHeight)) - by0;
      const others = $$('.win').filter(o => !group.includes(o) && !o.classList.contains('hidden'));
      const move = ev => {
        // snap the whole group's outline (just the window itself when it moves alone)
        let x = ev.clientX - sx + bx0, y = ev.clientY - sy + by0;
        const W = BW, H = BH, SN = 10;
        const xs = [], ys = [];
        // snap to the edges of every monitor, not just the main one
        for (const d of displays()) { xs.push(d.x, d.x + d.w - W); ys.push(d.y, d.y + d.h - H); }
        others.forEach(o => { const ox = o.offsetLeft, oy = o.offsetTop, ow = o.offsetWidth, oh = o.offsetHeight; xs.push(ox, ox + ow, ox - W, ox + ow - W); ys.push(oy, oy + oh, oy - H, oy + oh - H); });
        for (const c of xs) if (Math.abs(x - c) < SN) { x = c; break; }
        for (const c of ys) if (Math.abs(y - c) < SN) { y = c; break; }
        const mx = Math.round(x - bx0), my = Math.round(Math.max(0, y) - by0);
        for (const [g, dx, dy] of offs) { g.style.left = mx + dx + 'px'; g.style.top = my + dy + 'px'; }
        if (group.includes(winEl('main'))) reportPlayer(true);
        reportShape();
      };
      const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); group.forEach(g => markMoved(g.dataset.win)); pullBack(w, group); savePos(); keepVisible(); reportShape(); };
      addEventListener('pointermove', move); addEventListener('pointerup', up);
    });
    $$('.tbtn', w).forEach(b => b.addEventListener('click', e => {
      const act = b.dataset.act, k = w.dataset.win;
      if (act === 'shade') toggleShade(w);
      else if (act === 'mini') toggleMini();
      else if (act === 'menu') mainMenu(e);
      else if (act === 'minimize') { if (window.desktop) window.desktop.minimize(); else w.classList.toggle('shaded'); }
      else if (act === 'close') {
        if (k !== 'main') showWin(k, false);
        else if (window.desktop) (window.desktop.close || window.desktop.quit)(); // to the tray (Settings > Close to tray), or quit
        else ['eq', 'pl', 'lib'].forEach(x => showWin(x, false));
      }
    }));
  });
  document.addEventListener('pointerdown', e => { if (!e.target.closest('.menu')) closeMenus(); });
  document.addEventListener('contextmenu', e => { if (!e.target.closest('input')) e.preventDefault(); });
  addEventListener('blur', () => closeMenus());
}

/* ------------------------------------------------------------------ classic popup menus
   item: '-' | [label, fn] | { label, fn, key, sub: [...] | () => [...], disabled, check } */
let MENU = null; // { stack: [{ el, items }] }
const normItem = it => it === '-' ? it : Array.isArray(it) ? { label: it[0], fn: it[1] } : it;
function closeMenus(depth = 0) {
  if (!MENU) return;
  MENU.stack.splice(depth).forEach(m => m.el.remove());
  if (!depth) MENU = null;
  reportShape();
}
function openMenu(e, items) {
  e.stopPropagation?.(); e.preventDefault?.();
  closeMenus();
  MENU = { stack: [] };
  if (YT.on) items = ytMenuItems(items);
  showMenuLevel(items, e.clientX, e.clientY, 0);
}
function showMenuLevel(items, x, y, depth, parentRect) {
  items = items.map(normItem);
  const el = document.createElement('div');
  el.className = 'menu';
  el.innerHTML = items.map((it, i) => it === '-' ? '<hr>' :
    `<div class="mi${it.disabled ? ' dis' : ''}${it.sub ? ' has-sub' : ''}" data-i="${i}">` +
    `<span class="ck">${it.check ? '✓' : ''}</span><span class="lb">${esc(window.I18n?.t(it.label) || it.label)}</span>` +
    `<span class="ky">${esc(it.key || '')}</span><span class="ar">${it.sub ? '▶' : ''}</span></div>`).join('');
  $('#desktop').appendChild(el);
  el.style.display = 'block';
  const area = mdMenuBounds(parentRect?.left ?? x, parentRect?.top ?? y);
  // taller than the screen (a long list of playlists): it scrolls by itself while the mouse is
  // near its top or bottom edge (the arrows), and with the mouse wheel
  if (el.offsetHeight > area.height - 4) menuScroller(el, depth, area.height - 4);
  const W = el.offsetWidth, H = el.offsetHeight;
  if (parentRect) {
    x = parentRect.right - 3; y = parentRect.top - 3;
    if (x + W > area.x + area.width) x = parentRect.left - W + 3;
  }
  el.style.left = Math.max(area.x + 2, Math.min(x, area.x + area.width - W - 2)) + 'px';
  el.style.top = Math.max(area.y + 2, Math.min(y, area.y + area.height - H - 2)) + 'px';
  MENU.stack[depth] = { el, items };
  reportShape();
  let hoverTimer = 0;
  el.addEventListener('mouseover', ev => {
    const d = ev.target.closest('.mi'); if (!d) return;
    $$('.mi.hot', el).forEach(n => n !== d && n.classList.remove('hot'));
    d.classList.add('hot');
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => {
      closeMenus(depth + 1); MENU && (MENU.stack.length = depth + 1);
      const it = items[+d.dataset.i];
      if (it.sub && !it.disabled) openSub(it, d, depth);
    }, 120);
  });
  el.addEventListener('click', ev => {
    const d = ev.target.closest('.mi'); if (!d) return;
    const it = items[+d.dataset.i];
    if (it.disabled) return;
    if (it.sub) { closeMenus(depth + 1); MENU.stack.length = depth + 1; openSub(it, d, depth); return; }
    closeMenus(); it.fn?.();
  });
}
function menuScroller(el, depth, maxH) {
  el.classList.add('scrolls');
  el.style.maxHeight = maxH + 'px';
  el.insertAdjacentHTML('afterbegin', '<div class="ms up">▲</div>');
  el.insertAdjacentHTML('beforeend', '<div class="ms dn">▼</div>');
  const ZONE = 40, FAST = 14; // px from the edge where it starts scrolling, px per frame at the edge
  let speed = 0, raf = 0;
  const arrows = () => {
    $('.ms.up', el).classList.toggle('off', el.scrollTop <= 0);
    $('.ms.dn', el).classList.toggle('off', el.scrollTop >= el.scrollHeight - el.clientHeight - 1);
  };
  const moved = () => { arrows(); if (MENU && MENU.stack.length > depth + 1) { closeMenus(depth + 1); MENU.stack.length = depth + 1; } };
  const step = () => {
    raf = 0;
    if (!speed || !el.isConnected) return;
    const before = el.scrollTop;
    el.scrollTop += speed;
    if (el.scrollTop !== before) moved();
    raf = requestAnimationFrame(step);
  };
  el.addEventListener('mousemove', e => {
    const r = el.getBoundingClientRect(), y = e.clientY - r.top;
    // faster the closer to the edge
    speed = y < ZONE ? -Math.ceil(FAST * (ZONE - y) / ZONE) : y > r.height - ZONE ? Math.ceil(FAST * (y - (r.height - ZONE)) / ZONE) : 0;
    if (speed && !raf) raf = requestAnimationFrame(step);
  });
  el.addEventListener('mouseleave', () => { speed = 0; });
  el.addEventListener('wheel', e => { e.preventDefault(); el.scrollTop += e.deltaY; moved(); }, { passive: false });
  arrows();
}
async function openSub(it, d, depth) {
  let sub = typeof it.sub === 'function' ? await it.sub() : it.sub;
  if (!MENU || !d.isConnected) return;
  if (!sub.length) sub = [{ label: '(empty)', disabled: true }];
  showMenuLevel(sub, 0, 0, depth + 1, d.getBoundingClientRect());
}
function menuKey(e) {
  if (!MENU) return false;
  if (e.key === 'Escape') { closeMenus(); return true; }
  const top = MENU.stack[MENU.stack.length - 1];
  const want = (e.altKey ? 'Alt ' : '') + (e.key.length === 1 ? e.key.toUpperCase() : e.key === 'Delete' ? 'Del' : e.key);
  const i = top.items.findIndex(it => it !== '-' && it.key && it.key.replace('+', ' ') === want && !it.disabled);
  if (i < 0) return true;
  const it = top.items[i];
  if (it.sub) { const d = $(`.mi[data-i="${i}"]`, top.el); closeMenus(MENU.stack.length); openSub(it, d, MENU.stack.length - 1); }
  else { closeMenus(); it.fn?.(); }
  return true;
}

/* ------------------------------------------------------------------ song actions (right-click) */
const NEED_SCOPE = 'Soranix needs one more permission from Spotify for this. Reconnect now? (You will come right back.)';
async function act(label, fn) {
  try { await fn(); }
  catch (e) {
    if (e.status === 403 && /scope/i.test(e.message)) { if (await askReconnect()) login(); return; }
    showMsg('ERROR: ' + e.message.toUpperCase(), 3000); libStatus(label + ' failed: ' + e.message);
  }
}
const idOf = uri => (uri || '').split(':').pop();
async function chunked(list, n, fn) { for (let i = 0; i < list.length; i += n) await fn(list.slice(i, i + n)); }
const songs = n => `${n} song${n === 1 ? '' : 's'}`;

function addToQueue(tracks) {
  return act('Add to queue', async () => {
    if (!ready()) return;
    for (const t of tracks) {
      // YouTube Music / Spotify Free: Soranix plays the queue itself, Spotify isn't asked
      if (!YT.on && !(typeof spfOn === 'function' && spfOn())) await api(`/me/player/queue?uri=${encodeURIComponent(t.uri)}&device_id=${S.deviceId}`, { method: 'POST' });
      QU.items.push({ type: 'track', uri: t.uri, id: t.id, name: t.name, artist: t.artist, album: t.album, albumId: t.albumId, artists: t.artists, dur: t.dur, img: t.img || t.imgMid, imgLarge: t.imgLarge, mvt: t.mvt, added: Date.now() });
    }
    saveQueue(); renderQueue();
    showMsg('QUEUED: ' + (tracks.length === 1 ? tracks[0].name.toUpperCase() : songs(tracks.length).toUpperCase()), 2000);
    upNextSoon(800);
  });
}
function addToPlaylist(tracks, p) {
  return act('Add to playlist', async () => {
    await chunked(tracks.map(t => t.uri), 100, uris => api(`/playlists/${p.id}/items`, { method: 'POST', body: { uris }, bulk: tracks.length > 100 }));
    DB.del('pl:' + p.id); // its saved copy is out of date now
    showMsg(`ADDED ${songs(tracks.length).toUpperCase()} TO ${p.name.toUpperCase()}`, 2500);
    if (L.view?.node === 'pl:' + p.id) openNode(L.view.node);
  });
}
async function newPlaylistWith(tracks) {
  const name = await winPrompt(`Name for the new playlist (${songs(tracks.length)} will be added):`,
    tracks.length === 1 ? tracks[0].name + ' mix' : 'Soranix mix', { title: 'CREATE PLAYLIST', ok: 'Create' });
  if (!name) return;
  return act('New playlist', async () => {
    const p = mapPlaylist(await api('/me/playlists', { method: 'POST', body: { name, public: false, description: 'Made with Soranix' } }));
    S.playlists.unshift(p); savePlaylistList(); renderTree();
    await addToPlaylist(tracks, p);
  });
}
async function removeFromSpotifyPlaylist(tracks, p) {
  if (!await winConfirm(`Remove ${songs(tracks.length)} from "${p.name}" on Spotify?`, { title: 'REMOVE SONGS', ok: 'Remove', danger: true })) return;
  return act('Remove from playlist', async () => {
    const free = typeof spfOn === 'function' && spfOn();
    await chunked(tracks.map(t => (free && t.uid ? { uri: t.uri, uid: t.uid } : { uri: t.uri })), 100, items => api(`/playlists/${p.id}/items`, { method: 'DELETE', body: { items }, bulk: tracks.length > 100 }));
    DB.del('pl:' + p.id);
    const goneUid = new Set(tracks.map(t => t.uid).filter(Boolean));
    const goneUri = new Set(tracks.filter(t => !t.uid).map(t => t.uri));
    if (L.view?.node === 'pl:' + p.id) { L.view.rows = L.view.rows.filter(r => !(r.uid && goneUid.size ? goneUid.has(r.uid) : goneUri.has(r.uri) || goneUid.has(r.uid))); L.sel.clear(); renderView(); }
    showMsg('REMOVED FROM ' + p.name.toUpperCase(), 2000);
  });
}
function setLiked(tracks, like) {
  return act(like ? 'Save to Liked Songs' : 'Remove from Liked Songs', async () => {
    await chunked(tracks.map(t => t.uri), 40, uris => api(`/me/library?uris=${encodeURIComponent(uris.join(','))}`, { method: like ? 'PUT' : 'DELETE' }));
    // keep the saved Liked Songs list up to date instead of throwing it away
    DB.del('liked1');
    const lk = await DB.get('liked');
    if (lk?.rows) {
      const uris = new Set(tracks.map(t => t.uri));
      const rows = like ? [...tracks.filter(t => t.type === 'track' && !lk.rows.some(r => r.uri === t.uri)).map(t => ({ ...t })), ...lk.rows] : lk.rows.filter(r => !uris.has(r.uri));
      DB.set('liked', { at: lk.at, rows });
    }
    if (tracks.some(t => /^spotify:album:/.test(t.uri))) { DB.del('lib:albums'); LIBX.albums = null; }
    if (tracks.some(t => /^spotify:show:/.test(t.uri))) { DB.del('lib:shows'); LIBX.shows = null; }
    showMsg(like ? 'SAVED TO LIKED SONGS' : 'REMOVED FROM LIKED SONGS', 2000);
    if (!like && L.view?.node === 'liked') { const gone = new Set(tracks.map(t => t.uri)); L.view.rows = L.view.rows.filter(r => !gone.has(r.uri)); L.sel.clear(); renderView(); }
    if (like && L.view?.node === 'liked') {
      const add = tracks.filter(t => t.type === 'track' && !L.view.rows.some(r => r.uri === t.uri)).map(t => ({ ...t }));
      if (add.length) { L.view.rows = [...add, ...L.view.rows]; renderView(); }
    }
  });
}
async function isLiked(uris) {
  // songs: answer from the saved Liked Songs list when it's recent (no request)
  if (uris.length && uris.every(u => /^spotify:track:/.test(u))) {
    const lk = await DB.get('liked');
    if (lk?.rows && Date.now() - lk.at < DAY) { const have = new Set(lk.rows.map(r => r.uri)); return uris.every(u => have.has(u)); }
  }
  try { const r = await api(`/me/library/contains?uris=${encodeURIComponent(uris.slice(0, 40).join(','))}`); return Array.isArray(r) ? r.every(Boolean) : null; }
  catch { return null; }
}
function goArtist(id) { return openArtistInfo(id); }
/* Go to album: Spotify asks for the album; My music (local) opens it from its Albums; Navidrome,
   Plex and YouTube Music open it by the album id their songs carry (YouTube Music: asked for when
   a song saved before didn't keep it). SoundCloud songs don't say which album they're on, so the
   menu leaves the item out there; YouTube Music videos aren't on an album, so it's greyed out. */
function canGoAlbum(t) {
  if (!t || t.episode) return false;
  const svc = svcOfRow(t);
  if (svc === 'lf') return locOn() && !!lfFindAlbum(t);
  if (svc === 'nd' || svc === 'px') return YT.on && YT.svc === svc && !!t.albumId;
  if (svc === 'yt') return YT.on && YT.svc === 'ytm' && !!(t.albumId || t.album);
  return svc === 'sp' && !YT.on;
}
function goAlbum(t) {
  const svc = svcOfRow(t);
  if (svc === 'lf') return lfGoAlbum(t);
  if (svc === 'nd' || svc === 'px') {
    showWin('lib', true);
    return ytOpenItem({ type: 'album', id: t.albumId, name: t.album || 'Album', artist: t.artist || '', img: t.img, imgLarge: t.imgLarge });
  }
  if (svc === 'yt') return act('Go to album', async () => {
    const id = t.albumId || (await ytCall('song', t.id))?.albumId;
    if (!id) return showMsg('NO ALBUM FOR THIS SONG', 2000);
    showWin('lib', true);
    return ytOpenItem({ type: 'album', id, name: t.album || 'Album', artist: t.artist || '', img: t.img, imgLarge: t.imgLarge });
  });
  return act('Go to album', async () => {
    let id = t.albumId;
    if (!id) id = (await api('/tracks/' + (t.id || idOf(t.uri)))).album.id;
    const a = await api('/albums/' + id); showWin('lib', true); openAlbum(mapAlbum(a));
  });
}
function copyText(text, what) {
  LINK_SELF = String(text).trim();
  navigator.clipboard.writeText(text).then(() => showMsg(what + ' COPIED', 1500),
    () => winDialog({ title: 'COPY', message: 'Copy this:', fields: [{ value: text }], ok: 'Close', cancel: null }));
}
function setSleep(min) {
  clearTimeout(S.sleepTimer); S.sleepTimer = 0; S.sleepEnd = false; S.sleepAt = 0;
  if (min === 'end') { S.sleepEnd = true; showMsg('SLEEP TIMER: END OF THIS SONG', 2000); }
  else if (min) {
    S.sleepAt = Date.now() + min * 60000;
    S.sleepTimer = setTimeout(() => { S.player?.pause(); S.sleepAt = 0; showMsg('SLEEP TIMER: GOOD NIGHT', 4000); }, min * 60000);
    showMsg(`SLEEP TIMER: ${min} MINUTES`, 2000);
  } else showMsg('SLEEP TIMER: OFF', 1500);
}
function sleepMenu() {
  const left = S.sleepAt ? Math.ceil((S.sleepAt - Date.now()) / 60000) : 0;
  return [
    ...[5, 15, 30, 45, 60].map(m => ({ label: m + ' minutes', fn: () => setSleep(m), check: S.sleepAt && left <= m && left > m - (m === 5 ? 5 : m === 15 ? 10 : 15) })),
    { label: '1 hour 30', fn: () => setSleep(90) },
    { label: 'End of this song', fn: () => setSleep('end'), check: S.sleepEnd },
    '-',
    { label: S.sleepAt ? `Turn off (${left} min left)` : 'Turn off', fn: () => setSleep(0), disabled: !S.sleepAt && !S.sleepEnd },
  ];
}
/* the menu itself. src: { from: 'pl' | 'lib' | 'now', indices?, playlist? } */
async function songMenu(e, tracks, src) {
  e.preventDefault(); e.stopPropagation();
  if (!tracks.length) return;
  const one = tracks.length === 1 ? tracks[0] : null;
  const pos = { clientX: e.clientX, clientY: e.clientY };
  const ownPl = src.playlist && S.me && (src.playlist.ownerId === S.me.id || src.playlist.collab) ? src.playlist : null;
  const mine = S.playlists.filter(p => S.me && (p.ownerId === S.me.id || p.collab));
  const likeItem = { label: 'Save to Liked Songs', key: 'L', fn: () => setLiked(tracks, true) };
  const artists = one?.artists?.length ? one.artists : one?.artistId ? [{ id: one.artistId, name: one.artist }] : [];
  const items = [
    { label: tracks.length > 1 ? `Play ${songs(tracks.length)}` : 'Play', key: 'Enter', fn: () => {
      if (src.from === 'pl') return playFromPl(src.indices[0]);
      playList(tracks, 0);
    } },
    { label: 'Add to queue', key: 'Q', fn: () => addToQueue(tracks) },
    src.from !== 'pl' && { label: 'Add to Soranix playlist', key: 'E', fn: () => { const n = plAdd(tracks, false); showMsg(`ADDED ${songs(n).toUpperCase()} TO PLAYLIST`); } },
    { label: 'Add to My playlists', key: 'M', sub: () => mixMenu(tracks) },
    one && svcOfRow(one) === 'lf' && { label: 'Show in folder', fn: () => window.desktop?.lf?.('show-in-folder', one.id), _svc: true },
    src.from === 'lib' && L.view?.mixId && { label: 'Remove from this mixed playlist', key: 'Del', fn: () => mixRemove(mixById(L.view.mixId), tracks) },
    src.from === 'lib' && L.view?.mixId && one && { label: 'Move up', fn: () => mixMove(mixById(L.view.mixId), one, -1) },
    src.from === 'lib' && L.view?.mixId && one && { label: 'Move down', fn: () => mixMove(mixById(L.view.mixId), one, 1) },
    '-',
    { label: 'Add to playlist', key: 'P', sub: () => [
      { label: 'New playlist...', fn: () => newPlaylistWith(tracks) }, '-',
      ...mine.map(p => ({ label: p.name, fn: () => addToPlaylist(tracks, p) })),
    ] },
    ownPl && { label: 'Remove from this playlist', key: 'Del', fn: () => removeFromSpotifyPlaylist(tracks, ownPl) },
    src.from === 'pl' && { label: 'Remove from Soranix playlist', key: 'Del', fn: plRemove },
    likeItem,
    // YouTube Music / SoundCloud: their own Liked music / Likes and your playlists there
    ...(YT.on ? webSongMenuItems(tracks, src) : []),
    '-',
    { label: 'Sleep timer', key: 'T', sub: sleepMenu },
    '-',
    artists.length > 1
      ? { label: 'Go to artist', key: 'Alt+A', sub: artists.map(a => ({ label: a.name, fn: () => (YT.on ? openWebArtist({ name: a.name }) : goArtist(a.id)) })) }
      : { label: 'Go to artist', key: 'Alt+A', disabled: YT.on ? !artists[0]?.name : !artists[0]?.id, fn: () => (YT.on ? openWebArtist({ name: artists[0].name }) : goArtist(artists[0].id)) },
    // (marked web in My music, Navidrome, Plex and YouTube Music, which can open albums too)
    { label: 'Go to album', key: 'A', web: YT.on && ['lf', 'nd', 'px', 'ytm'].includes(YT.svc), disabled: !canGoAlbum(one), fn: () => goAlbum(one) },
    '-',
    // a link to each song's own page, on its own service (Spotify, YouTube Music, SoundCloud)
    { label: 'Share', key: 'S', web: true, disabled: !tracks.length, sub: () => [
      { label: tracks.length > 1 ? `Copy ${tracks.length} song links` : 'Copy song link', fn: () => copySongLinks(tracks) },
      one && svcOfRow(one) === 'sp' && { label: 'Copy Spotify URI', fn: () => copyText(one.uri, 'URI') },
      { label: tracks.length > 1 ? 'Copy "Artist - Title" (all)' : 'Copy "Artist - Title"', fn: () => copyText(tracks.map(t => `${t.artist} - ${t.name}`).join('\n'), 'TITLE') },
    ].filter(Boolean) },
    // save as audio files (import-dl.js; hidden when only local songs are selected)
    window.desktop?.dl && tracks.some(t => svcOfRow(t) !== 'lf') && { label: tracks.length > 1 ? `Download ${songs(tracks.length)}...` : 'Download...', fn: () => downloadSongs(tracks.filter(t => svcOfRow(t) !== 'lf'), src.playlist?.name || (L.view?.mixId ? L.view.title : '')) },
  ].filter(Boolean);
  openMenu(pos, items);
  // open instantly, then flip the Like item once Spotify answers
  const menu = MENU;
  if (S.me && tracks.every(t => svcOfRow(t) === 'sp') && (await isLiked(tracks.map(t => t.uri))) === true && MENU === menu) {
    likeItem.label = 'Remove from Liked Songs'; likeItem.fn = () => setLiked(tracks, false);
    const lb = $(`.mi[data-i="${items.indexOf(likeItem)}"] .lb`, MENU.stack[0].el);
    if (lb) lb.textContent = likeItem.label;
  }
}
function containerMenu(e, r) {
  if (YT.on) return openMenu(e, webContainerMenu(r));   // (YouTube Music / SoundCloud: ytm.js)
  const items = [
    { label: 'Open', key: 'Enter', fn: () => activateRow(L.view.rows.indexOf(r)) },
    r.type !== 'artist' && { label: 'Play', fn: () => { L.sel = new Set([L.view.rows.indexOf(r)]); libSend(true); } },
    r.type !== 'artist' && { label: 'Add to Soranix playlist', key: 'E', fn: () => { L.sel = new Set([L.view.rows.indexOf(r)]); libSend(false); } },
    '-',
    { label: 'Share', key: 'S', sub: [
      { label: 'Copy link', fn: () => copyText(`https://open.spotify.com/${r.type}/${r.id}`, 'LINK') },
      { label: 'Copy Spotify URI', fn: () => copyText(r.uri, 'URI') },
    ] },
  ].filter(Boolean);
  openMenu(e, items);
}
/* the song that is playing right now, as a track row */
function nowTrack() {
  const t = S.track; if (!t) return null;
  return {
    type: 'track', uri: t.uri, id: t.id || idOf(t.uri), name: t.name,
    artist: t.artists.map(a => a.name).join(', '), artists: t.artists.map(a => ({ id: idOf(a.uri), name: a.name })),
    albumId: idOf(t.album?.uri), album: t.album?.name || '', dur: S.dur,
  };
}
function setupContextMenus() {
  $('#pllist').addEventListener('contextmenu', e => {
    const r = e.target.closest('.plrow'); if (!r) return;
    const i = +r.dataset.i;
    if (!S.plSel.has(i)) { S.plSel = new Set([i]); S.plAnchor = i; renderPL(false); }
    const idx = [...S.plSel].sort((a, b) => a - b);
    songMenu(e, idx.map(k => S.pl[k]), { from: 'pl', indices: idx });
  });
  $('#grid tbody').addEventListener('contextmenu', e => {
    const tr = e.target.closest('tr[data-i]'); if (!tr) return;
    const i = +tr.dataset.i;
    if (!L.sel.has(i)) { L.sel = new Set([i]); L.anchor = i; $$('#grid tbody tr[data-i]').forEach(x => x.classList.toggle('sel', L.sel.has(+x.dataset.i))); }
    const rows = [...L.sel].sort((a, b) => a - b).map(k => L.view.rows[k]);
    const tracks = rows.filter(x => x.type === 'track');
    // (YouTube Music / SoundCloud playlists: their own menu, as albums and artists, in containerMenu)
    if (!tracks.length) return rows[0].type === 'playlist' && !YT.on ? playlistMenu(e, rows[0]) : containerMenu(e, rows[0]);
    const pl = L.view.node?.startsWith('pl:') ? S.playlists.find(p => 'pl:' + p.id === L.view.node) : null;
    songMenu(e, tracks, { from: 'lib', playlist: pl });
  });
  const nowMenu = e => { const t = nowTrack(); if (t) songMenu(e, [t], { from: 'now' }); else e.preventDefault(); };
  $('#marquee').addEventListener('contextmenu', nowMenu);
  $('#lcd').addEventListener('contextmenu', nowMenu);
}
function mainMenu(e) {
  openMenu(e, [
    ['Library window   (L)', () => showWin('lib', true)],
    ['Playlist window', () => showWin('pl', !isShown('pl'))],
    ['Up Next window', () => showWin('eq', !isShown('eq'))],
    ['Queue window', () => toggleQueueWin()],
    ['Visualizer window', () => toggleVizWin()],
    ['Equalizer window   (Alt+G)', () => toggleEqWin()],
    ['Now Playing window', () => toggleLyrics()],
    ...(YT.on && !(typeof locOn === 'function' && locOn()) ? [['Song comments', () => typeof toggleChatWin === 'function' && toggleChatWin()]] : []),
    '-',
    ['Open file(s)...', () => typeof lfOpenFiles === 'function' && lfOpenFiles()],
    ['Add folder...', () => typeof lfAddFolder === 'function' && lfAddFolder()],
    // (also the library header's Discord button)
    ...(!(typeof locOn === 'function' && locOn()) ? [{ label: 'Discord: show what I am listening to', check: DCA.on && !dcOff(), disabled: dcOff(), fn: () => toggleDiscord() }] : []),
    '-',
    { label: 'Size', sub: () => {
      const cur = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--z')) || 1;
      const items = [['Normal', 1], ['Medium', 2], ['Large', 3]].map(([n, k]) => ({
        label: n, check: Math.abs(cur - crispZoom(k)) < 0.01, fn: () => { setZoom(crispZoom(k)); showMsg('SIZE: ' + n.toUpperCase()); },
      }));
      // Custom: the size you dragged the player's corner to (picking it again goes back to it)
      const custom = LS.get('zoomCustom'), isCustom = !items.some(i => i.check);
      const cz = isCustom ? cur : custom;
      if (cz) items.push({ label: `Custom (${zoomPct(cz)}%)`, check: isCustom, fn: () => { setZoom(cz); showMsg(`SIZE: CUSTOM ${zoomPct(cz)}%`); } });
      return items;
    } },
    { label: 'Mini mode   (Ctrl+M)', check: MINI.on, fn: () => toggleMini() },
    { label: 'Skins (classic Winamp skins)', sub: skinItems },
    { label: 'Settings   (Ctrl+P)', sub: settingsItems },
    '-',
    ['Time: elapsed / remaining', () => { S.remaining = !S.remaining; LS.set('remaining', S.remaining); }],
    ...(!(typeof locOn === 'function' && locOn()) ? [['Log out of Spotify', () => openNode('logout')]] : []),
    ['About Soranix', () => showAbout()],
  ]);
}

/* The O on the player's side bar: Options, as the classic player had it (the service and account
   settings in place of Preferences, then skins, the time, the window and the play order) */
function setTimeMode(rem) { S.remaining = rem; LS.set('remaining', rem); showMsg(rem ? 'TIME: REMAINING' : 'TIME: ELAPSED', 1200); }
function toggleDouble() { const dbl = isDouble(); setZoom(crispZoom(dbl ? 1 : 2)); showMsg(dbl ? 'DOUBLESIZE: OFF' : 'DOUBLESIZE: ON'); }
function optionsMenu(e) {
  const items = settingsItems();
  openMenu(e, [
    ...items.slice(0, items.indexOf('-')),
    { label: 'Skins', sub: skinItems },
    '-',
    { label: 'Time elapsed   (Ctrl+T toggles)', check: !S.remaining, fn: () => setTimeMode(false) },
    { label: 'Time remaining   (Ctrl+T toggles)', check: !!S.remaining, fn: () => setTimeMode(true) },
    '-',
    { label: 'Always on top', check: LS.get('onTop', false), disabled: !window.desktop?.setOnTop, fn: () => setOnTop(!LS.get('onTop', false)) },
    { label: 'Double size   (Ctrl+D)', check: isDouble(), fn: toggleDouble },
    '-',
    { label: 'Repeat   (Ctrl+R)', check: S.repeat > 0, fn: () => T.repeat() },
    { label: 'Shuffle   (Ctrl+S)', check: !!S.shuffle, fn: () => T.shuffle() },
  ]);
}

function settingsItems() {
  const languages = window.I18n?.languages || [{ code: 'en', name: 'English' }];
  const currentLanguageName = languages.find(x => x.code === window.I18n?.language)?.name || 'English';
  return [
    { label: 'Language: ' + currentLanguageName, sub: async () => { await window.I18n?.ready; return (window.I18n?.languages || [{ code: 'en', name: 'English' }]).map(x => ({ label: x.name, check: window.I18n?.language === x.code, fn: async () => { await window.I18n?.setLanguage(x.code); closeMenus(); showMsg(window.I18n?.t('Language changed to ' + x.name) || ('Language changed to ' + x.name), 1800); } })); } },
    { label: 'Music service: ' + (YT.on ? W().name : 'Spotify'), sub: serviceMenu },
    { label: 'Discord activity...', fn: discordSettings },
    { label: 'Last.fm' + (lfOn() ? ' (scrobbling)' : ''), sub: lastfmItems },
    { label: 'Spotify mode: ' + (typeof spfOn === 'function' && spfOn() ? 'Free (YouTube Music audio)' : 'Premium (Client ID)'), disabled: !window.desktop?.spw || YT.on, sub: () => [
      { label: 'Spotify Free (no Premium, no Client ID — sound from YouTube Music)', check: typeof spfOn === 'function' && spfOn(), fn: () => setSpotifyFreeMode(true) },
      { label: 'Spotify Premium (your Client ID)', check: !(typeof spfOn === 'function' && spfOn()), fn: () => setSpotifyFreeMode(false) },
    ] },
    { label: 'Spotify web session' + (SPW.on ? (SPW.ok ? ' (fewer requests)' : '') : ': off'), disabled: !window.desktop?.spw || YT.on || (typeof spfOn === 'function' && spfOn()), sub: () => [
      { label: 'On: read playlists, artists, albums and search through Spotify\'s own web player (no Web API limits)', check: SPW.on, fn: () => setSpw(true) },
      { label: 'Off: Web API only', check: !SPW.on, fn: () => setSpw(false) },
      '-',
      { label: SPW.ok ? 'Signed in (with your Spotify login)' : 'Sign in to the web player...', disabled: !SPW.on || SPW.ok, fn: () => { window.desktop.spw('show'); SPW.checked = 0; } },
    ] },
    { label: 'Hardware acceleration: ' + (!GPUS ? '?' : GPUS.active ? 'on' : 'off') + (GPUS && GPUS.next !== GPUS.active ? ' (changes at restart)' : ''), disabled: !window.desktop?.gpu, sub: gpuItems },
    '-',
    { label: 'Close to tray (X keeps Soranix playing; right-click its icon to quit)', check: !!TRAYS?.tray, disabled: !window.desktop?.tray, fn: () => setTray({ tray: !TRAYS?.tray }) },
    { label: 'Open Soranix when ' + OS_NAME + ' starts' + (TRAYS?.tray ? ' (waits in the tray)' : ''), check: !!TRAYS?.startup, disabled: !window.desktop?.tray, fn: () => setTray({ startup: !TRAYS?.startup }) },
    { label: 'Links (play Spotify, YouTube Music and SoundCloud links)', sub: linkItems },
    { label: 'Always on top', check: LS.get('onTop', false), disabled: !window.desktop?.setOnTop, fn: () => setOnTop(!LS.get('onTop', false)) },
    { label: 'Song on the taskbar button (its name, and how far it has played)', check: LS.get('taskbarSong', false), disabled: !window.desktop?.taskbarSong, fn: () => setSongExtra('taskbarSong', !LS.get('taskbarSong', false), LS.get('taskbarSong', false) ? 'TASKBAR: PLAIN SORANIX' : 'TASKBAR: SONG AND PROGRESS') },
    { label: 'Song popup (cover and name in the screen corner when the song changes)', check: LS.get('songPopup', false), disabled: !window.desktop?.songPopup, fn: () => setSongExtra('songPopup', !LS.get('songPopup', false), LS.get('songPopup', false) ? 'SONG POPUP: OFF' : 'SONG POPUP: ON') },
    { label: 'Resume where you left off (Play picks up the last song at the same second)', check: LS.get('resume', false), fn: () => { const on = !LS.get('resume', false); LS.set('resume', on); if (!on) { LS.del('resumeAt'); S.cue = null; } else resumeTick(true); showMsg(on ? 'RESUME: ON' : 'RESUME: OFF', 2000); } },
    { label: 'Sound output' + (LS.get('audioOut', '') ? ': ' + LS.get('audioOut', '') : ': system default'), disabled: !window.desktop?.audioOut, sub: audioOutItems },
    { label: 'Cast to Chromecast' + (typeof CAST !== 'undefined' && CAST.on ? ': ' + CAST.name : ''), disabled: !window.desktop?.cast || typeof castMenuItems !== 'function', sub: () => castMenuItems() },
    { label: 'Startup sound' + (LS.get('startSound', false) && LS.get('startSoundName', '') ? ': ' + LS.get('startSoundName', '') : ': off'), disabled: !window.desktop?.startupSound, sub: startupSoundItems },
    { label: `Global hotkeys (${keyName(GK.got.toggle) || 'Ctrl+Alt+Space'}, Ctrl+Alt+arrows), also in games`, check: LS.get('globalKeys', false), disabled: !window.desktop?.globalKeys, fn: () => setGlobalKeys(!LS.get('globalKeys', false)) },
    { label: 'Song covers in the library lists', check: rowArt(), fn: () => setRowArt(!rowArt()) },
    { label: 'Lyrics on the MilkDrop visualizer', check: VL.on, fn: () => setVisLyrics(!VL.on) },
    ...(YT.on ? [{ label: 'Comments on the MilkDrop visualizer', check: typeof CHAT !== 'undefined' && CHAT.mdOn, fn: () => typeof setMdComments === 'function' && setMdComments(!CHAT.mdOn) }] : []),
    { label: 'Lower music while someone talks (Discord, TeamSpeak...)', disabled: !window.desktop?.setDuck, sub: () =>
      [['Off', 0], ['A little (50%)', 50], ['A lot (80%)', 80], ['Silent', 100]].map(([n, v]) => ({ label: n, check: LS.get('duck', 0) === v, fn: () => setDuck(v) })) },
    { label: 'After a searched song, play similar music', check: radioEnabled(), fn: () => { LS.set('songRadio', !radioEnabled()); showMsg(radioEnabled() ? 'SEARCHED SONGS: SIMILAR MUSIC PLAYS NEXT' : 'SEARCHED SONGS: THE OTHER RESULTS PLAY NEXT', 2500); } },
    '-',
    { label: 'Reset windows to default (positions and sizes)', fn: resetWindows },
    { label: 'Reset table column widths', fn: resetColumns },
    { label: 'Reset library sidebar width', fn: () => { LS.del('treeW'); $('.treecol').style.width = ''; showMsg('SIDEBAR WIDTH RESET'); } },
    '-',
    { label: 'Reset everything above', fn: () => { resetWindows(); resetColumns(); LS.del('treeW'); $('.treecol').style.width = ''; } },
    '-',
    { label: 'Clear saved playlists and songs (cache)', fn: clearCache },
    '-',
    { label: "What's new in this version", disabled: !APP_VERSION, fn: () => showWhatsNew(true) },
    UPD_MANAGED ? { label: 'Updates come from the package manager' + (APP_VERSION ? ` (you have ${APP_VERSION})` : ''), disabled: true } :
    { label: 'Check for updates' + (APP_VERSION ? ` (you have ${APP_VERSION})` : ''), disabled: !window.desktop?.checkUpdate, fn: () => { showMsg('CHECKING FOR UPDATES...', 1500); window.desktop.checkUpdate(); } },
  ];
}

/* ------------------------------------------------------------------ keyboard */
function setupKeys() {
  addEventListener('keydown', e => {
    // Choose your music is up: no service yet, so the keys only press its buttons (Enter, Space)
    if ($('.svc-dlg')) return;
    if (menuKey(e)) { e.preventDefault(); return; }
    const k = e.key.toLowerCase();
    const ctrl = e.ctrlKey && !e.metaKey;
    // Ctrl+K / Ctrl+L / Ctrl+F only move you to the search box, so they work even while typing
    if (ctrl && !e.altKey && !e.shiftKey && (k === 'k' || k === 'l' || k === 'f')) { focusSearch(k === 'f' ? 'list' : 'spotify'); e.preventDefault(); return; }
    // typing in a box (search, playlist name, Client ID...): every other key belongs to the box
    if (e.target.matches('input:not([type=range]):not([type=checkbox]):not([type=radio]), textarea, select, [contenteditable=""], [contenteditable="true"]')) return;
    if (ctrl && !e.altKey) {
      const act = {
        arrowright: () => T.next(), arrowleft: () => T.prev(),
        arrowup: () => { setVol(S.vol + 5); showMsg('VOLUME: ' + S.vol + '%', 1000); },
        arrowdown: () => (e.shiftKey ? toggleMute() : (setVol(S.vol - 5), showMsg('VOLUME: ' + S.vol + '%', 1000))),
        s: () => T.shuffle(), r: () => T.repeat(),
        t: () => setTimeMode(!S.remaining), d: () => toggleDouble(),
        n: () => { if (S.me) createPlaylist(); else showMsg('CONNECT SPOTIFY FIRST', 2000); },
        p: () => openSettingsMenu(),
        m: () => toggleMini(),
      }[k];
      // Ctrl+Shift is only used for mute; Ctrl+A in the playlist window is handled below
      if (act && (!e.shiftKey || k === 'arrowdown')) { act(); e.preventDefault(); return; }
    }
    if (e.altKey && !e.ctrlKey && (k === 'arrowleft' || k === 'arrowright')) { (k === 'arrowleft' ? libBack : libForward)(); e.preventDefault(); return; }
    if (k === ' ' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      // Space: play / pause (and never "clicks" the button that happens to have focus)
      if (S.track) T.pause(); else T.play();
      e.preventDefault(); return;
    }
    const plFocused = document.activeElement === $('#pllist');
    if (plFocused && (k === 'delete' || k === 'backspace')) { plRemove(); e.preventDefault(); return; }
    if (plFocused && k === 'a' && (e.ctrlKey || e.metaKey)) { S.plSel = new Set(S.pl.map((_, i) => i)); renderPL(false); e.preventDefault(); return; }
    if (plFocused && k === 'enter' && S.plSel.size) { playFromPl(Math.min(...S.plSel)); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // F in MilkDrop (its window in front, or fullscreen): the preset that shows is a favorite / not
    if (k === 'f' && !e.shiftKey && MD.vis && isShown('md') && (MD.fullscreen || winEl('md').classList.contains('active'))) { mdFav(); e.preventDefault(); return; }
    const map = { z: T.prev, x: T.play, c: T.pause, v: T.stop, b: T.next, s: T.shuffle, r: T.repeat, l: T.eject };
    if (map[k]) { map[k](); e.preventDefault(); return; }
    if (k === 'arrowleft' || k === 'arrowright') {
      if (S.track && S.player) { const ms = Math.max(0, Math.min(S.dur, curPos() + (k === 'arrowleft' ? -5000 : 5000))); S.player.seek(ms); S.pos = ms; S.ts = performance.now(); showMsg('SEEK: ' + fmt(ms)); }
      e.preventDefault();
    }
    if (k === 'arrowup' || k === 'arrowdown') {
      setVol(S.vol + (k === 'arrowup' ? 5 : -5)); e.preventDefault();
    }
  });
}

/* ------------------------------------------------------------------ boot */
/* The windows stay invisible until they're in their places and in the right colours. Until then
   Chromium keeps showing the previous picture, so restarting the player (switching between
   Spotify and YouTube Music) doesn't flash windows at their default spots for a moment. */
function reveal() {
  const show = () => document.documentElement.classList.add('ready');
  // a skin is being put on: wait for it (at most 2.5 s), so its windows don't flash unskinned
  if (SKIN.ready) Promise.race([SKIN.ready, sleep(2500)]).then(show); else show();
}
setTimeout(reveal, 3000);   // whatever happens, never stay invisible
async function boot() {
  setupPixelText(); setupWindows(); setupMain(); setupUpNext(); setupPL(); setupLib(); setupKeys(); setupContextMenus(); setupLyrics(); setupNowPlaying(); setupPlaylistMenus(); setupArtistWindow(); setupMilkdrop(); setupQueueWin(); setupVisualizer(); setupEq(); setupReorder(); setupMini(); setupMyLists();
  renderStatus();
  skinStart();   // the skin you wear (main menu > Skins): before Choose your music, so it wears it too
  songExtrasStart();   // Settings > Song on the taskbar button / Song popup
  startupSound();      // Settings > Startup sound
  requestAnimationFrame(frame);
  const p = new URLSearchParams(location.search);
  // Spotify or YouTube Music (coming back from Spotify's login page: Spotify, of course)
  // (Choose your music opens on the player's monitor: the monitors must be known first)
  await Promise.race([S.displaysReady, sleep(1500)]);
  const svc = p.has('code') || p.has('error') ? 'spotify' : await chooseService();
  setTimeout(S.svcChosenNow, 0);
  linkSetup();   // paste / drag / copied links, spotify: links
  if (svc === 'spotify') setTimeout(() => spwReady(), 4000);   // the Spotify web session starts in the background   // (YouTube Music / SoundCloud: once ytStart below has begun)
  // (each start shows the windows after its first, instant part: theme, library, account)
  if (svc === 'lf') {
    window.desktop?.ytm?.('stop'); window.desktop?.sc?.('stop'); window.desktop?.spw?.('stop');
    S._wantLf = true;
    const started = typeof lfStart === 'function' ? lfStart() : Promise.resolve();
    reveal(); return started;
  }
  if (WEB[svc]) { const started = ytStart(svc); reveal(); return started; }
  if (!LS.get('spFree', false)) window.desktop?.ytm?.('stop');
  window.desktop?.sc?.('stop');
  if (p.has('code') || p.has('error')) {
    reveal();
    history.replaceState(null, '', REDIRECT);
    if (p.get('error')) { showLogin('Spotify login was cancelled or failed: ' + p.get('error')); return; }
    try { await exchangeCode(p.get('code'), p.get('state')); }
    catch (e) { showLogin(e.message); return; }
  }
  if (LS.get('token') || LS.get('spFree', false)) { const connected = onConnected(); reveal(); await connected; } else { showLogin(); reveal(); }
}

/* ------------------------------------------------------------------ lyrics window
   Spotify's API has no lyrics, so they come from LRCLIB (lrclib.net), a free, open lyrics
   database. Only the song title, artist, album and length are sent to it. */
const AR_RE = /[؀-ۿݐ-ݿࢠ-ࣿﭐ-﷿ﹰ-﻿]/;
const LYR = { cache: new Map(), key: null, lines: null, plain: null, cur: -1, offset: LS.get('lyrOffset2', 0) };
// lyrics follow the song's own timing; the Earlier / Later counter shifts them (0.0s = no shift)
const LYR_BASE = 0;
function placeLyrics() {
  const l = winEl('lib'), y = winEl('lyr');
  const d = displayOf(l) || primaryDisplay();
  let x = l.offsetLeft + l.offsetWidth + 8;
  if (x + y.offsetWidth > d.x + d.w) x = Math.max(d.x, d.x + d.w - y.offsetWidth - 8);
  y.style.left = x + 'px'; y.style.top = l.offsetTop + 'px';
  if (l.offsetHeight && !LS.get('sizes', {}).lyr) y.style.height = l.offsetHeight + 'px';
  savePos();
}
function toggleLyrics(on = !isShown('lyr')) {
  showWin('lyr', on);
  if (on) {
    const l = winEl('lib'), y = winEl('lyr');
    if (l.offsetHeight && !LS.get('sizes', {}).lyr) y.style.height = l.offsetHeight + 'px';
    // beside the library until you drag it somewhere yourself; always fully on screen
    if (!wasMoved('lyr')) { placeLyrics(); if (!inside(rectOf(y), displayOf(y) || primaryDisplay())) placeFree(y); }
    else fitOnScreen(y);
    if (NP.video && YT.on) ytVideoMode(false);
    NP.cover = NP.lyrics = true; NP.video = false; applyNpMode(); // opens with cover art and lyrics
    LYR.key = null; lyricsForCurrent();
  }
}
const cleanTitle = n => n.replace(/\s*[-–]\s*(\d{4}\s*)?(remaster|remastered|live|mono|stereo|radio edit|single version|edit)\b.*$/i, '')
  .replace(/\s*[\(\[](feat|ft|with)\.?\s[^\)\]]*[\)\]]/ig, '').trim();
function parseLRC(text) {
  const out = [];
  for (const raw of (text || '').split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (!stamps.length) continue;
    const words = raw.replace(/\[[^\]]*\]/g, '').trim();
    for (const m of stamps) out.push({ t: (+m[1] * 60 + +m[2]) * 1000, text: words });
  }
  return out.sort((a, b) => a.t - b.t);
}
async function fetchLyrics(info) {
  const base = 'https://lrclib.net/api/';
  try {
    const r = await fetch(base + 'get?' + new URLSearchParams({
      track_name: info.name, artist_name: info.artist, album_name: info.album, duration: Math.round(info.dur / 1000),
    }));
    if (r.ok) { const j = await r.json(); if (j.syncedLyrics || j.plainLyrics || j.instrumental) return j; }
  } catch {}
  const find = async p => {
    let r = await fetch(base + 'search?' + new URLSearchParams(p));
    // LRCLIB busy ("too many requests"): asked once more after the wait it gives (at most 5 s)
    if (r.status === 429) {
      await new Promise(ok => setTimeout(ok, Math.min(5, Number(r.headers.get('retry-after')) || 2) * 1000));
      r = await fetch(base + 'search?' + new URLSearchParams(p));
    }
    if (!r.ok) throw new Error('Lyrics service error ' + r.status);
    return (await r.json()).filter(x => x.syncedLyrics || x.plainLyrics || x.instrumental);
  };
  let list = await find({ track_name: cleanTitle(info.name), artist_name: info.artist });
  // a YouTube video played as a song: also searched by its words alone (the uploader often isn't
  // the artist), and its length may differ from the song's (an intro, an ending)
  if (info.video && !list.length) list = await find({ q: `${info.artist} ${cleanTitle(info.name)}`.trim() });
  const sec = info.dur / 1000;
  list.sort((a, b) => (Math.abs(a.duration - sec) - Math.abs(b.duration - sec)) || (!!b.syncedLyrics - !!a.syncedLyrics));
  return list.find(x => Math.abs(x.duration - sec) < (info.video ? 60 : 8)) || null;
}
/* The lyrics for a song, for the lyrics window and MilkDrop alike: one lookup per song (a lookup
   already running is shared, the answer is kept in LYR.cache). Lyrics you picked with Search come
   first (kept on this PC after the first time, so a pick costs one request ever). A lookup that
   fails (no connection) throws and isn't kept, so it can be asked again. */
const LYR_PENDING = new Map();
function lyrLookup(t, info) {
  const key = t.uri;
  if (LYR.cache.has(key)) return Promise.resolve(LYR.cache.get(key));
  const smart = lyrSmartOn(), pk = key + (smart ? ' smart' : '');
  if (LYR_PENDING.has(pk)) return LYR_PENDING.get(pk);
  const p = (async () => {
    const pick = LS.get('lyrPicks', {})[key];
    if (pick) {
      let j = (await DB.get('lyrpick:' + pick.id))?.v || null;
      if (!j) {
        j = await fetch('https://lrclib.net/api/get/' + pick.id).then(r => (r.ok ? r.json() : null)).catch(() => null);
        if (j) DB.set('lyrpick:' + pick.id, { at: Date.now(), v: j });
      }
      if (j) { j = { ...j, picked: true }; LYR.cache.set(key, j); return j; }
    }
    // a song from your own files: its own lyrics (.lrc next to it, or in its tags) first
    const loc = svcOfRow(t) === 'lf' && typeof lfLyrics === 'function' ? await lfLyrics(t) : null;
    // (a Navidrome or Plex song: the server's own timed lyrics first)
    const j = loc || await withNdLyrics(t, () => withPxLyrics(t, () => (smart ? smartLyrics(t, info) : YT.on && !(typeof locOn === 'function' && locOn()) ? ytLyrics(t, info) : fetchLyrics(info))));
    // (Smart lyrics switched while this ran: its answer is for the other setting, not kept)
    if (smart === lyrSmartOn()) LYR.cache.set(key, j);
    return j;
  })().finally(() => LYR_PENDING.delete(pk));
  LYR_PENDING.set(pk, p);
  return p;
}
async function lyricsForCurrent() {
  if (!isShown('lyr')) return;
  const t = S.track;
  const box = $('#lyr-text');
  renderNowInfo();
  if (!t) { LYR.key = null; box.innerHTML = '<div class="lyr-msg">Play a song and its lyrics show up here.</div>'; return; }
  const key = t.uri;
  if (LYR.key === key) return;
  LYR.key = key; LYR.lines = null; LYR.plain = null; LYR.raw = null; LYR.cur = -1; LYR.picked = false;
  if (LYR.sync) lyrSyncMode(false);
  lsnStop();
  const info = { name: t.name, artist: t.artists?.[0]?.name || '', album: t.album?.name || '', dur: S.dur || t.duration_ms || 0 };
  box.innerHTML = '<div class="lyr-msg">Looking for lyrics...</div>';
  let j;
  try { j = await lyrLookup(t, info); }
  catch (e) { if (LYR.key === key) { box.innerHTML = `<div class="lyr-msg">Could not reach the lyrics service.<br>${esc(e.message)}</div>`; LYR.key = null; } return; }
  if (LYR.key !== key) return;
  LYR.picked = !!j?.picked;
  lyrUseOffset(key, j, info);
  // where these lyrics came from (YouTube Music mode tries lyrics timed to the exact song first)
  const smart = j?.smart ? ' (smart)' : '';
  $('.lyr-src').textContent = j?.limusic ? 'lyrics: synced to this song' + smart : j?.picked ? 'lyrics: lrclib.net (your pick)' : j?.source === 'netease' ? 'lyrics: netease' + smart : j?.source === 'navidrome' || j?.source === 'plex' ? 'lyrics: your server' : j ? 'lyrics: lrclib.net' + smart : 'lyrics: none found';
  $('.lyr-src').title = j?.limusic ? 'Lyrics timed to this exact song on YouTube Music'
    : j?.picked ? 'From LRCLIB (lrclib.net), picked by you with Search'
    : j?.source === 'navidrome' ? 'From your Navidrome server (lyrics in the song file or an .lrc file next to it)'
    : j?.source === 'plex' ? 'From your Plex server (lyrics stream)'
    : j?.smart ? `From ${j.smart.src || 'LRCLIB'}: "${j.trackName}" by ${j.artistName}, the best of ${j.smart.n} results (LRCLIB + NetEase) for ${j.smart.as}` : j ? 'From LRCLIB (lrclib.net)' : 'No lyrics were found for this song';
  if (!j) { box.innerHTML = '<div class="lyr-msg">No lyrics found for this song.<br>Press <b>Search</b> below to look for them yourself.</div>'; return; }
  if (j.instrumental) { box.innerHTML = '<div class="lyr-msg">♪ Instrumental ♪</div>'; return; }
  LYR.raw = j.limusic || parseLRC(j.syncedLyrics);
  const synced = lyrScaled(LYR.raw, LYR.timing || { scale: 1 });
  if (synced.length) {
    LYR.lines = synced;
    lsnBegin(key, j);
    box.innerHTML = `<div class="lyr-line intro" data-i="-1"><span>\u25CF \u25CF \u25CF</span></div>` +
      synced.map((l, i) => {
        // Every line fills word by word in sung order, so a line that wraps onto two rows
        // finishes the first row before starting the second. Arabic words fill right to left,
        // Latin words left to right; lines containing Arabic are laid out right to left.
        if (!l.text.trim()) return `<div class="lyr-line" data-i="${i}"><span>\u266A</span></div>`;
        const ar = AR_RE.test(l.text);
        const parts = l.text.split(/(\s+)/), total = l.text.replace(/\s+/g, '').length || 1;
        let done = 0;
        const html = parts.map(w => {
          if (!w.trim()) return w;
          const a = done / total; done += w.length;
          return `<span class="w${AR_RE.test(w) ? ' ar' : ''}" data-a="${a.toFixed(4)}" data-b="${(done / total).toFixed(4)}">${esc(w)}</span>`;
        }).join('');
        return `<div class="lyr-line words${ar ? ' rtl' : ''}" data-i="${i}"><span${ar ? ' dir="rtl"' : ''}>${html}</span></div>`;
      }).join('');
    pixelizeLyrics(box);
    padLyrics();
  } else {
    LYR.plain = j.plainLyrics;
    box.innerHTML = `<div class="lyr-plain">${esc(j.plainLyrics)}</div><div class="lyr-msg small">These lyrics are not time-synced.</div>`;
  }
  box.scrollTop = 0;
  $('#lyr-mode').textContent = synced.length ? 'SYNCED' : 'TEXT';
}
/* half-height padding above and below so the first and last lines can sit in the middle */
function padLyrics() {
  // Clear the old padding before measuring: a box can't shrink below its padding, so padding
  // sized for the tall lyrics-only view would otherwise push the window's bottom bar off
  // when switching back to cover + lyrics.
  const box = $('#lyr-text');
  box.style.paddingTop = box.style.paddingBottom = '0px';
  const h = Math.round(box.clientHeight / 2) - 14;
  box.style.paddingTop = box.style.paddingBottom = Math.max(20, h) + 'px';
}
function lyricsTick() {
  if (!LYR.lines || !isShown('lyr')) return;
  const L2 = LYR.lines, pos = curPos() + LYR_BASE + LYR.offset;
  let i = -1;
  for (let k = 0; k < L2.length && L2[k].t <= pos; k++) i = k;
  const box = $('#lyr-text');
  // karaoke fill: how far we are between this line and the next one
  // A line is usually sung faster than the gap before the next line (pauses, instrumental
  // breaks), so the fill runs at a singing pace (~85 ms per letter, at least 1.2 s) instead of
  // stretching across the whole gap, which made words light up late.
  const start = i < 0 ? 0 : L2[i].t;
  const gapEnd = i + 1 < L2.length ? L2[i + 1].t : Math.max(start + 4000, S.dur);
  const sung = i < 0 ? Infinity : Math.max(1200, L2[i].text.replace(/\s+/g, '').length * 85);
  // (Limusic's lyrics say when each line ends; otherwise it's estimated)
  const end = i >= 0 && L2[i].end > start ? L2[i].end : Math.min(gapEnd, start + sung);
  const frac = Math.max(0, Math.min(1, (pos - start) / Math.max(1, end - start)));
  if (i !== LYR.cur) {
    LYR.cur = i;
    $$('.lyr-line', box).forEach(el => {
      const k = +el.dataset.i;
      el.classList.toggle('on', k === i);
      el.classList.toggle('past', k < i);
      el.classList.toggle('next', k === i + 1);
    });
    LYR.onEl = $(`.lyr-line[data-i="${i}"]`, box);
    if (LYR.onEl && LYR.follow !== false) box.scrollTo({ top: LYR.onEl.offsetTop - box.clientHeight / 2 + LYR.onEl.offsetHeight / 2, behavior: 'smooth' });
  }
  if (!LYR.onEl) return;
  if (LYR.onEl.classList.contains('words')) {
    for (const w of LYR.onEl.querySelectorAll('.w')) {
      const a = +w.dataset.a, b = +w.dataset.b;
      w.style.setProperty('--p', (Math.max(0, Math.min(1, (frac - a) / Math.max(0.0001, b - a))) * 100).toFixed(1) + '%');
    }
  } else LYR.onEl.style.setProperty('--p', (frac * 100).toFixed(1) + '%');
}
addEventListener('resize', () => { if (LYR.lines) { padLyrics(); LYR.cur = -2; } });
function setupLyrics() {
  const box = $('#lyr-text');
  box.addEventListener('click', e => {
    const l = e.target.closest('.lyr-line'); if (!l || !LYR.lines || !S.track) return;
    const i = +l.dataset.i;
    if (LYR.sync) return lyrTap(i);
    if (!S.player) return;
    const ms = i < 0 ? 0 : Math.max(0, LYR.lines[i].t - LYR_BASE - LYR.offset);
    S.player.seek(ms); S.pos = ms; S.ts = performance.now(); showMsg('SEEK: ' + fmt(ms));
  });
  // scrolling by hand pauses auto-follow for a few seconds
  let t = 0;
  box.addEventListener('wheel', () => { LYR.follow = false; clearTimeout(t); t = setTimeout(() => { LYR.follow = true; LYR.cur = -2; }, 4000); }, { passive: true });
  const off = d => {
    LYR.offset = Math.round((LYR.offset + d) / 100) * 100; LYR.cur = -2; // steps of exactly 0.1s
    // Smart lyrics or lyrics you picked: the correction belongs to this song and is kept for it;
    // otherwise one shift for all
    lsnStop();
    if (lyrPerSong() && LYR.key) { lyrSaveSongOffset(LYR.key, LYR.offset); LYR.offAuto = false; }
    else LS.set('lyrOffset2', LYR.offset);
    lyrOffLabel();
  };
  $('#lyr-sync').onclick = () => lyrSyncMode(!LYR.sync);
  $('#lyr-early').onclick = () => off(-100);
  $('#lyr-late').onclick = () => off(100);
  // mouse wheel over the timing: up = +0.1s, down = -0.1s (one step per notch, touchpads add up)
  let wAcc = 0;
  $('#lyr-off').addEventListener('wheel', e => {
    e.preventDefault(); e.stopPropagation();
    const d = e.deltaMode ? e.deltaY * 40 : e.deltaY;
    if (Math.abs(d) >= 50) { wAcc = 0; return off(d < 0 ? 100 : -100); } // a mouse notch
    wAcc += d; if (Math.abs(wAcc) < 50) return;                          // touchpad: add up
    off(wAcc < 0 ? 100 : -100); wAcc = 0;
  }, { passive: false });
  lyrOffLabel();
  $('#lyr-retry').onclick = () => searchLyrics();
  // Theme: a list of the themes to pick from (Skin only while a skin is on)
  $('#lyr-theme').onclick = e => {
    const r = e.currentTarget.getBoundingClientRect();
    openMenu({ clientX: r.left, clientY: r.bottom }, LYR_THEMES.filter(([k]) => k !== 'skin' || SKIN.on)
      .map(([k, n]) => ({ label: n, check: LS.get('lyrTheme', 'green') === k, fn: () => setLyricsTheme(k) })));
  };
  setLyricsTheme(LS.get('lyrTheme', 'green'), true);
}
/* Search (lyrics window): a SEARCH LYRICS window with the song and artist (filled in from what
   plays, video titles already cleaned) and LRCLIB's matches listed right under them (synced and
   the closest length first; pointing at one shows its first lines). It searches as it opens;
   change the words and press Search (or Enter) to look again. Clicking a result shows it at once
   and keeps it for that song (Soranix uses it from then on); "Automatic lyrics" forgets the pick.
   One LRCLIB search per press, no Spotify requests. */
/* Smart lyrics (toggle in the Search window; Spotify, YouTube Music and SoundCloud).
   1. What plays is read like a person would read it:
      - brackets and dashes that hold version details are taken off the title and remembered:
        "Nothing Special (Acoustic, Milwaukee, 6-26-03)" -> song "Nothing Special", version
        acoustic + live (a place and a date mean a concert); "Song - Live at Wembley", "Song
        [Remastered 2011]", "(feat. X)", "(Official Video)" the same way;
      - every name the artist line holds is a candidate: "Scott Lucas (Local H)" -> Scott Lucas,
        and the band Local H; "A & B", "A, B", "A feat. B", "A x B" -> A and B; "X - Topic",
        "XVEVO", "X Official" -> X;
      - a YouTube video becomes its audio track's title, or the song read from the video title;
        SoundCloud "Artist - Song" uploads are split.
   2. YouTube Music: lyrics timed to exactly what plays (Limusic) win.
   3. Otherwise LRCLIB is searched (the song with each artist name, then by words) and every
      result is scored by the words it shares with the song and an artist name (accents,
      brackets, "the" and punctuation ignored), synced over plain, the same version (live /
      acoustic / remix...) over another one, and the closest length. The best is taken.
   4. Timing (lyrTiming): same length -> as it is; a music video longer than its song -> the
      lyrics start later by the difference (intro); a live / acoustic... version playing with the
      lyrics of another version -> stretched to its length (x1.12 = 12% slower). Earlier /
      Later while Smart lyrics is on is kept for that song (the 500 newest).
   Results are kept on this PC for 30 days (a miss for a day). No Spotify requests. */
const lyrSmartOn = () => !!LS.get('lyrSmart', false);
function setLyrSmart(on) {
  LS.set('lyrSmart', !!on);
  showMsg(on ? 'SMART LYRICS: ON' : 'SMART LYRICS: OFF', 1800);
  LYR.cache.clear(); LYR.key = null; VL.key = null; lyricsForCurrent();
}
const LYR_VERSION = /\b(live|acoustic|unplugged|demo|remix|mix|edit|version|instrumental|karaoke|session|sessions|remaster(ed)?|mono|stereo|radio|extended|bonus|take|rehearsal|cover|orchestral|piano|stripped|reprise|sped up|slowed|nightcore|official|video|audio|lyrics?|visuali[sz]er|hd|hq|4k|mv|explicit|clean|feat|ft|featuring|with|from|bbc|kexp|tiny desk)\b|\b\d{1,2}[-./]\d{1,2}[-./]\d{2,4}\b|\b(19|20)\d{2}\b/i;
const LYR_KINDS = ['live', 'acoustic', 'unplugged', 'demo', 'remix', 'instrumental', 'karaoke', 'orchestral', 'piano', 'stripped', 'reprise', 'sped up', 'slowed', 'nightcore', 'extended'];
const lyrWords = x => String(x || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(w => w && w !== 'the' && w !== 'a');
const lyrNorm = x => lyrWords(String(x || '').replace(/\s*[\(\[][^\)\]]*[\)\]]/g, ' ')).join(' ');
// "Nothing Special (Acoustic, Milwaukee, 6-26-03)" -> { title: "Nothing Special", kinds: ["acoustic", "live"] }
function lyrSplitTitle(raw) {
  let title = String(raw || '');
  const extra = [];
  // bracket groups and dash tails that hold version details
  title = title.replace(/\s*[\(\[\uFF08\u3010]([^\)\]\uFF09\u3011]*)[\)\]\uFF09\u3011]/g, (m, inner) => (extra.push(inner), ' '));
  title = title.replace(/\s+[-\u2013\u2014]\s+([^-\u2013\u2014]+)$/, (m, tail) => (LYR_VERSION.test(tail) ? (extra.push(tail), '') : m));
  title = title.replace(/\s+(feat|ft|featuring)\.?\s.*$/i, '').replace(/\s+/g, ' ').trim() || String(raw || '').trim();
  const info = extra.join(' ').toLowerCase();
  const kinds = LYR_KINDS.filter(k => new RegExp('\\b' + k + '\\b').test(info));
  // a place or a date in the brackets means a concert recording
  if (!kinds.includes('live') && /\b\d{1,2}[-./]\d{1,2}[-./]\d{2,4}\b|\b(at|in)\s+[A-Z]/i.test(extra.join(' '))) kinds.push('live');
  if (!kinds.includes('live') && extra.some(e => !LYR_VERSION.test(e) && /^[A-Z][\w .'-]+(,\s*[A-Z][\w .'-]+)*$/.test(e.trim()) && kinds.length)) kinds.push('live');
  return { title, kinds };
}
// "Scott Lucas (Local H)" -> ["Scott Lucas", "Local H"]; "A & B feat. C" -> ["A", "B", "C"]
function lyrArtists(raw) {
  const out = [];
  const add = x => { x = String(x || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').replace(/\s+(official|music|tv|channel)$/i, '').trim(); if (x && !out.some(o => o.toLowerCase() === x.toLowerCase())) out.push(x); };
  const s = String(raw || '');
  const inner = [...s.matchAll(/[\(\[]([^\)\]]+)[\)\]]/g)].map(m => m[1]);
  const outer = s.replace(/\s*[\(\[][^\)\]]*[\)\]]/g, ' ').trim();
  for (const part of [outer, ...inner]) for (const name of part.split(/\s*(?:,|&|\band\b|\bx\b|\+|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b|\bvs\.?)\s*/i)) add(name);
  add(outer);
  return out.slice(0, 4);
}
// what plays, as a song: its title, every artist name it may go by, its version, and whether it's a video
function lyrAsSong(t, info) {
  let name = info.name || '', artist = info.artist || '', album = info.album || '', video = false, playId = null;
  const more = (t.artists || []).slice(1).map(a => a.name);
  if (YT.on && YT.svc === 'ytm') {
    const row = S.now.find(x => x.id === t.id) || QU.items.find(x => x.id === t.id) || t;
    playId = YT.st?.id || t.id;
    video = /OMV|UGC/.test(YT.st?.mvType || '') || (!YT.st?.mvType && isVideoRow(row));
    const audio = YT.audioOf?.[row.id];
    if (audio?.title) { name = audio.title; artist = audio.artists?.[0] || artist; album = audio.album || ''; }
    else if (isVideoRow(row) || / [-\u2013\u2014] |[\u300c\u300e|]/.test(name)) { const v = videoSong(name, artist); if (v.artist && v.artist !== artist) more.unshift(artist); name = v.name; artist = v.artist; album = ''; }
  } else if (YT.on && YT.svc === 'sc') {
    if (/ [-\u2013\u2014] |[\u300c\u300e|]/.test(name)) { const v = videoSong(name, artist); if (v.artist !== artist) more.push(artist); name = v.name; artist = v.artist; }
  }
  const { title, kinds } = lyrSplitTitle(name);
  const albumKinds = lyrSplitTitle(album).kinds;
  return { name: title, raw: name, artists: lyrArtists([artist, ...more].join(', ')), artist: lyrArtists(artist)[0] || artist,
    album, kinds: [...new Set([...kinds, ...albumKinds])], dur: info.dur || 0, video, playId };
}
// how alike two names are, by the words they share (0..1)
function lyrAlike(a, b) {
  const A = lyrWords(a), B = lyrWords(b);
  if (!A.length || !B.length) return 0;
  if (A.join(' ') === B.join(' ')) return 1;
  const sb = new Set(B), shared = A.filter(w => sb.has(w)).length;
  return shared / Math.max(A.length, B.length);
}
function lyrScore(x, want, byWords) {
  const title = lyrAlike(lyrSplitTitle(x.trackName).title, want.name);
  if (title < 0.6) return -1;
  const artist = Math.max(0, ...want.artists.map(n => lyrAlike(x.artistName, n)), ...lyrArtists(x.artistName).flatMap(an => want.artists.map(n => lyrAlike(an, n))));
  if (artist < 0.5 && !(byWords && title === 1 && !want.artists.length)) return -1;
  // the same version (live, acoustic...) counts; a different one counts against it
  const kinds = lyrSplitTitle(x.trackName).kinds.concat(lyrSplitTitle(x.albumName).kinds);
  const same = want.kinds.filter(k => kinds.includes(k)).length, other = kinds.filter(k => !want.kinds.includes(k)).length;
  const version = same * 10 - other * 8;
  const kind = x.syncedLyrics ? 15 : x.instrumental ? 2 : 6;
  const diff = want.dur ? Math.abs(x.duration - want.dur / 1000) : 0;
  // the same length (within 2 s) means the same recording, so its timing fits: that counts most;
  // (a video or another version may differ in length a lot: counted much more loosely)
  const len = !want.dur ? 5 : diff <= 2 ? 25 : Math.max(0, 15 - diff / (want.video || want.kinds.length ? 6 : 1));
  return title * 40 + artist * 30 + version + kind + len;
}
// NetEase's LRC: credit lines ("作词 : ...", "Composer: ...") at the start are left out
function neClean(lrc) {
  return String(lrc || '').split('\n').filter(l => !/^\s*(\[[^\]]*\])+\s*(作词|作曲|编曲|制作人?|监制|混音|母带|和声|录音|吉他|贝斯|鼓|弦乐|出品|发行|OP|SP|词|曲|Lyricist|Composer|Arranger|Producer|Written by|Lyrics by|Music by)\s*[:：]/i.test(l)).join('\n');
}
async function neCandidates(want) {
  if (!window.desktop?.netease) return [];
  const found = await window.desktop.netease('search', `${want.name} ${want.artists[0] || ''}`.trim()).catch(() => []);
  if (!Array.isArray(found)) return [];
  // score without the lyrics first (title, artist, length), then fetch lyrics for the best two only
  const as = found.map(x => ({ id: 'ne:' + x.id, neId: x.id, trackName: x.name, artistName: x.artists.join(', '), albumName: x.album, duration: x.dur / 1000, syncedLyrics: '[00:00.00]', source: 'netease' }));
  const top = as.map(x => ({ x, sc: lyrScore(x, want, true) })).filter(c => c.sc > 0).sort((a, b) => b.sc - a.sc).slice(0, 2);
  const out = [];
  for (const { x } of top) {
    const l = await window.desktop.netease('lyric', x.neId).catch(() => null);
    if (!l || l.error) continue;
    const lrc = neClean(l.lrc);
    const synced = /\[\d+:\d+(\.\d+)?\]\s*\S/.test(lrc) && parseLRC(lrc).filter(z => z.text.trim()).length >= 4;
    if (l.pure) out.push({ ...x, syncedLyrics: '', plainLyrics: '', instrumental: true });
    else if (synced) out.push({ ...x, syncedLyrics: lrc, plainLyrics: lrc.replace(/\[[^\]]*\]/g, '').trim(), instrumental: false });
  }
  return out;
}
async function smartLyrics(t, info) {
  const want = lyrAsSong(t, info);
  const key = 'lyrsmart4:' + (want.playId || t.uri || t.id);
  const c = await DB.get(key);
  if (c && Date.now() - c.at < (c.v ? 30 * DAY : DAY)) return c.v;
  let v = null;
  const as = `${want.name} by ${want.artists.join(' / ')}${want.kinds.length ? ' (' + want.kinds.join(', ') + ')' : ''}`;
  if (want.playId && window.desktop?.limusicLyrics) {
    const lm = await window.desktop.limusicLyrics(want.playId).catch(() => null);
    if (lm?.lines?.some(l => l.text.trim())) v = { limusic: lm.lines, via: lm.origin, smart: { n: 1, as, src: 'Limusic' } };
  }
  if (!v && want.name) {
    // LRCLIB and NetEase at the same time; every result scored the same way
    const get = async q => { const r = await fetch('https://lrclib.net/api/search?' + new URLSearchParams(q)); if (!r.ok) throw new Error('Lyrics service error ' + r.status); return r.json(); };
    const lrclib = (async () => {
      const tries = [
        ...want.artists.slice(0, 3).map(a => [{ track_name: want.name, artist_name: a }, false]),
        [{ q: `${want.artists[0] || ''} ${want.name}`.trim() }, true],
        [{ q: want.name }, true],
      ];
      const all = [], seen = new Set();
      for (const [q, byWords] of tries) {
        const list = (await get(q).catch(() => [])).filter(x => (x.syncedLyrics || x.plainLyrics || x.instrumental) && !seen.has(x.id));
        list.forEach(x => { seen.add(x.id); all.push({ x: { ...x, source: 'lrclib' }, byWords }); });
        // a synced match of exactly this length: no need to ask again
        if (all.some(c => c.x.syncedLyrics && lyrScore(c.x, want, c.byWords) > 0 && (!want.dur || Math.abs(c.x.duration - want.dur / 1000) <= 2))) break;
      }
      return all;
    })();
    const ne = neCandidates(want).catch(() => []);
    const cands = [...(await lrclib), ...(await ne).map(x => ({ x, byWords: true }))];
    let best = null;
    for (const { x, byWords } of cands) { const sc = lyrScore(x, want, byWords); if (sc > (best?.sc ?? 0)) best = { x, sc }; }
    if (best) {
      const got = lyrSplitTitle(best.x.trackName).kinds.concat(lyrSplitTitle(best.x.albumName).kinds);
      v = { ...best.x, smart: { n: cands.length, as, score: Math.round(best.sc), kinds: want.kinds, got, src: best.x.source === 'netease' ? 'NetEase' : 'LRCLIB' }, video: want.video };
    }
  }
  DB.set(key, { at: Date.now(), v });
  return v;
}
// how these lyrics line up with what plays: { introMs, scale } (Smart lyrics only)
function lyrTiming(j, dur) {
  const none = { introMs: 0, scale: 1 };
  if (!lyrSmartOn() || !j?.smart || j.limusic || !j.duration || !dur) return none;
  const play = dur / 1000, d = play - j.duration;
  if (Math.abs(d) <= 3) return none;
  // a music video longer than the song: an intro before it starts
  if (j.video && !j.smart.kinds?.length && d > 3 && d <= 60) return { introMs: Math.round(d * 10) * 100, scale: 1 };
  // another version plays than the lyrics are for (live / acoustic... vs the studio one): stretched
  // to its length; the same version of another length is left as it is (an ending, a fade)
  const other = (j.smart.kinds || []).some(k => !(j.smart.got || []).includes(k));
  const r = play / j.duration;
  return other && r >= 0.7 && r <= 1.45 ? { introMs: 0, scale: +r.toFixed(3) } : none;
}
const lyrScaled = (lines, tm) => (tm.scale === 1 ? lines : lines.map(l => ({ ...l, t: Math.round(l.t * tm.scale), ...(l.end ? { end: Math.round(l.end * tm.scale) } : {}) })));
// the 0.0s counter for this song: your correction for it, else the smart guess (Smart lyrics on),
// or the one shift for every song (off)
const lyrSongOffsets = () => LS.get('lyrSongOff', {});
// timing kept per song: with Smart lyrics on, and always for lyrics you picked with Search
const lyrPerSong = () => lyrSmartOn() || !!LYR.picked;
// (heard = set by listening to the song; your own corrections have no mark and always win)
function lyrSaveSongOffset(key, ms, scale, heard) {
  const o = lyrSongOffsets(); o[key] = { ms, at: Date.now(), ...(scale ?? o[key]?.scale ? { scale: scale ?? o[key].scale } : {}), ...(heard ? { heard: true } : {}) };
  LS.set('lyrSongOff', Object.fromEntries(Object.entries(o).sort((a, b) => b[1].at - a[1].at).slice(0, 500)));
}
function lyrUseOffset(key, j, info) {
  LYR.offAuto = false;
  LYR.timing = lyrTiming(j, info.dur);
  const mine = lyrSmartOn() || j?.picked ? lyrSongOffsets()[key] : null;
  if (mine?.scale) LYR.timing = { introMs: 0, scale: mine.scale, tapped: true };
  if (mine) { LYR.offset = mine.ms; LYR.offAuto = mine.heard ? 'heard' : false; }
  else if (!lyrSmartOn()) LYR.offset = LS.get('lyrOffset2', 0);
  else { LYR.offset = -LYR.timing.introMs; LYR.offAuto = LYR.timing.introMs > 0; }
  LYR.cur = -2;
  lyrOffLabel();
}
function lyrOffLabel() {
  const el = $('#lyr-off'); if (!el) return;
  const sc = LYR.timing?.scale && LYR.timing.scale !== 1 ? ` \u00D7${LYR.timing.scale.toFixed(2)}` : '';
  el.textContent = (LYR.offset > 0 ? '+' : '') + (LYR.offset / 1000).toFixed(1) + 's' + (LYR.offAuto ? ' A' : '') + sc;
  el.classList.toggle('listening', LSN.on && LSN.key === LYR.key);
  el.title = (LSN.on && LSN.key === LYR.key ? 'Listening to the song to line the lyrics up with the singing...\n' : '') +
    (LYR.offAuto === 'heard' ? 'Set by Smart lyrics by listening to the song (kept for it). The arrows or the wheel correct it.'
    : LYR.offAuto ? 'Set by Smart lyrics: this video seems to have an intro. Use the arrows to correct it (kept for this song).'
    : lyrPerSong() && LYR.key && lyrSongOffsets()[LYR.key] ? `Your timing for this song (${LYR.picked ? 'kept with the lyrics you picked' : 'Smart lyrics keeps it'})`
    : lyrPerSong() ? 'Timing for this song (the arrows set it for this song only)' : 'Timing for all songs (the arrows shift every song)') +
    '\nScroll the mouse wheel here: up +0.1s, down -0.1s' +
    (sc ? (LYR.timing.tapped ? `\nSpeed ${sc.trim()}: from your two taps (Sync).` : `\nStretched ${sc.trim()}: these lyrics are for a version of another length, so they're spread over this one.`) : '');
}
/* Sync (lyrics window, Smart lyrics on): tap to sync. Press Sync, then click the line that is
   being sung right now: the timing snaps to it (one tap = the shift). Click a second line later
   in the song and the speed is worked out too (two taps = shift + stretch, for a live or other
   version). Both are kept for this song. Esc or Sync again ends it. */
function lyrSyncMode(on) {
  if (on && !lyrPerSong()) { showMsg('TURN ON SMART LYRICS (SEARCH WINDOW) TO SYNC SONGS ONE BY ONE', 3000); return; }
  if (on && !LYR.raw?.length) { showMsg('NO SYNCED LYRICS TO LINE UP', 2000); return; }
  LYR.sync = on ? { taps: [] } : null;
  $('#lyr-sync').classList.toggle('on', !!on);
  $('#w-lyr').classList.toggle('lyr-syncing', !!on);
  if (on) showMsg('SYNC: CLICK THE LINE BEING SUNG RIGHT NOW', 4000);
}
function lyrTap(i) {
  if (i < 0 || !LYR.raw?.[i] || !LYR.key) return;
  lsnStop();
  const now = curPos(), T = LYR.raw[i].t;
  const taps = LYR.sync.taps.filter(t => t.i !== i);
  taps.push({ i, T, at: now });
  LYR.sync.taps = taps.slice(-2);
  let scale = LYR.timing?.scale || 1;
  const [a, b] = LYR.sync.taps;
  // two lines far enough apart: their distance gives the speed
  if (b && Math.abs(b.T - a.T) >= 8000 && Math.abs(b.at - a.at) >= 5000) {
    const sc = (b.at - a.at) / (b.T - a.T);
    if (sc >= 0.7 && sc <= 1.45) scale = +sc.toFixed(3);
  }
  // this line shows now: (T x scale) = position + offset
  const ms = Math.round(T * scale - now);
  LYR.timing = { introMs: 0, scale, tapped: scale !== 1 };
  LYR.offset = ms; LYR.offAuto = false;
  lyrSaveSongOffset(LYR.key, ms, scale !== 1 ? scale : 1);
  // the lines again with the speed
  LYR.lines = lyrScaled(LYR.raw, LYR.timing);
  if (VL.key === LYR.key) VL.lines = LYR.lines;
  LYR.cur = -2;
  lyrOffLabel();
  if (LYR.sync.taps.length >= 2 && scale !== 1) { showMsg(`SYNCED: SHIFT ${(ms / 1000).toFixed(1)}s, SPEED \u00D7${scale.toFixed(2)}`, 3000); lyrSyncMode(false); }
  else showMsg(`SYNCED: SHIFT ${(ms / 1000).toFixed(1)}s - CLICK A LATER LINE TOO FOR THE SPEED (OR SYNC TO FINISH)`, 4000);
}
/* Listen to line up (Smart lyrics): while a song with synced lyrics plays, the system sound the
   visualizers already hear is checked for singing, and the lyrics are slid to where the singing is.
   Singing: how loud the voice band (250-3500 Hz) is, against the song's own loudness over the
   seconds around it. The LRC says when lines are sung and where the gaps are; the shift (up to 8 s
   either way) whose lines best match what's heard wins, but only after 40 s of sound, when it
   clearly beats every other shift, three checks (15 s) in a row. Then it's applied ("A") and kept
   for the song, so it's listened to only once. A song it can't be sure about is left as it is.
   Your own corrections (arrows, wheel, Sync) stop it and always win. Nothing leaves the PC.
   (Tested on recorded songs: the stereo "karaoke" trick, middle minus sides, did worse than this:
   today's mixes spread the voice's echoes and doubles to the sides.) */
const LSN = { on: false, key: null, iv: 0, an: null, fm: null, smp: [], next: 0, hist: [], center: 0 };
function lsnNodes() {
  if (LSN.an) return true;
  if (!AUD.ok || !AUD.ctx || !AUD.src) return false;
  const c = AUD.ctx;
  LSN.an = c.createAnalyser(); LSN.an.fftSize = 2048; LSN.an.smoothingTimeConstant = 0;
  AUD.src.connect(LSN.an);
  LSN.fm = new Float32Array(LSN.an.frequencyBinCount);
  const hz = c.sampleRate / 2048;
  LSN.lo = Math.round(250 / hz); LSN.hi = Math.round(3500 / hz);
  return true;
}
function lsnBegin(key, j) {
  lsnStop();
  // only Smart lyrics, not lyrics already timed to this exact song, and never over a kept timing
  if (!lyrSmartOn() || j?.limusic || lyrSongOffsets()[key] || !window.desktop) return;
  LSN.key = key; LSN.smp = []; LSN.next = 800; LSN.hist = []; LSN.center = LYR.offset; LSN.on = true;
  LSN.iv = setInterval(lsnSample, 50);
  lyrOffLabel();
}
function lsnStop() {
  if (!LSN.on) return;
  LSN.on = false; clearInterval(LSN.iv);
  lyrOffLabel();
}
function lsnBand(a) {
  let p = 0;
  for (let k = LSN.lo; k <= LSN.hi; k++) p += Math.pow(10, a[k] / 10);
  return 10 * Math.log10(p + 1e-12);
}
function lsnSample() {
  if (!lyrSmartOn() || S.track?.uri !== LSN.key || LYR.key !== LSN.key || !LYR.lines?.length) return lsnStop();
  if (S.paused || S.stopped || !lsnNodes() || !audioLive()) return;
  LSN.an.getFloatFrequencyData(LSN.fm);
  const m = lsnBand(LSN.fm);
  if (!(m > -95)) return; // silence: nothing to hear
  LSN.smp.push({ p: curPos(), m });
  // checked every 5 s of sound, from 40 s on
  if (LSN.smp.length >= LSN.next) {
    LSN.next += 100;
    const r = lsnSolve(LSN.smp, LYR.lines, LSN.center);
    if (r) lsnJudge(r);
  }
  // about 3 minutes of sound without a clear answer: left as it is
  if (LSN.on && LSN.smp.length > 3600) lsnStop();
}
/* the singing heard over time vs the lines of the lyrics shifted by o: correlation for every o */
function lsnSolve(smp, lines, center, span = 8000) {
  const n = smp.length; if (n < 300) return null;
  // loudness changing slowly (a quiet verse, a loud chorus) isn't singing starting or stopping:
  // each moment against the 6 s around it
  const W = 60, hp = smp.map((_, i) => { let s = 0, c = 0; for (let k = Math.max(0, i - W); k <= Math.min(n - 1, i + W); k += 4) { s += smp[k].m; c++; } return smp[i].m - s / c; });
  const mean = hp.reduce((a, b) => a + b, 0) / n, sd = Math.sqrt(hp.reduce((a, b) => a + (b - mean) ** 2, 0) / n) || 1;
  const v = hp.map(x => Math.max(-3, Math.min(3, (x - mean) / sd)));
  // when singing is expected, on a 50 ms grid of the lyrics' time (a line: from its start for
  // about as long as its letters take to sing, never into the next line)
  const STEP = 50, endT = lines[lines.length - 1].t + 6000, E = new Uint8Array(Math.ceil(endT / STEP) + 1);
  lines.forEach((l, i) => {
    const letters = l.text.replace(/\s+/g, '').length; if (!letters || /^[♪\s]*$/.test(l.text)) return;
    const next = i + 1 < lines.length ? lines[i + 1].t : l.t + 6000;
    const b = Math.min(next - 150, l.t + Math.max(1500, letters * 80 + 800), l.end || Infinity);
    for (let k = Math.max(0, Math.round(l.t / STEP)); k < Math.min(E.length, Math.round(b / STEP)); k++) E[k] = 1;
  });
  const curve = [];
  for (let o = center - span; o <= center + span; o += STEP) {
    let sv = 0, ss = 0, svs = 0, svv = 0, c = 0;
    for (let i = 0; i < n; i++) {
      const k = Math.round((smp[i].p + o) / STEP); if (k < 0 || k >= E.length) continue;
      const e = E[k]; sv += v[i]; ss += e; svs += v[i] * e; svv += v[i] * v[i]; c++;
    }
    if (c < 200 || !ss || ss === c) { curve.push({ o, r: 0 }); continue; }
    const mv = sv / c, ms = ss / c;
    const r = (svs / c - mv * ms) / (Math.sqrt(Math.max(1e-9, svv / c - mv * mv)) * Math.sqrt(ms * (1 - ms)));
    curve.push({ o, r });
  }
  const best = curve.reduce((a, b) => (b.r > a.r ? b : a));
  const other = curve.filter(x => Math.abs(x.o - best.o) >= 800).reduce((a, b) => (b.r > a ? b.r : a), -1);
  return { o: best.o, r: best.r, other, n, edge: Math.abs(best.o - center) >= span - 500 };
}
/* sure: 40 s of sound or more, a clear match (and clearly the best shift), not at the end of the
   range (= the real one may be further away), and the same answer (within 0.3 s) three checks running */
function lsnJudge(x) {
  const sure = x.n >= 800 && !x.edge && x.r >= 0.15 && x.r - x.other >= 0.06;
  LSN.hist = sure ? [...LSN.hist, x.o].slice(-3) : [];
  if (LSN.hist.length < 3 || Math.max(...LSN.hist) - Math.min(...LSN.hist) > 300) return;
  const ms = Math.round(LSN.hist.reduce((a, b) => a + b) / 3 / 100) * 100;
  const key = LSN.key;
  lsnStop();
  const was = LYR.offset;
  LYR.offset = ms; LYR.offAuto = 'heard'; LYR.cur = -2;
  lyrSaveSongOffset(key, ms, LYR.timing?.scale !== 1 ? LYR.timing?.scale : undefined, true);
  lyrOffLabel();
  showMsg(Math.abs(ms - was) >= 200 ? `LYRICS LINED UP BY LISTENING: ${ms > 0 ? '+' : ''}${(ms / 1000).toFixed(1)}s` : 'LYRICS TIMING CHECKED BY LISTENING: RIGHT ON', 2500);
}
function lyrPick(key, x) {
  const p = LS.get('lyrPicks', {});
  // a timing made for other lyrics doesn't fit these: it starts over (the same pick keeps it)
  if (p[key]?.id !== x.id) { const o = lyrSongOffsets(); delete o[key]; LS.set('lyrSongOff', o); }
  p[key] = { id: x.id, at: Date.now() };
  DB.set('lyrpick:' + x.id, { at: Date.now(), v: x });
  // (the 300 newest picks are kept)
  LS.set('lyrPicks', Object.fromEntries(Object.entries(p).sort((a, b) => b[1].at - a[1].at).slice(0, 300)));
  if (S.track?.uri === key) { LYR.cache.set(key, { ...x, picked: true }); LYR.key = null; VL.key = null; lyricsForCurrent(); }
}
function lyrUnpick(key) {
  const p = LS.get('lyrPicks', {}); delete p[key]; LS.set('lyrPicks', p);
  { const o = lyrSongOffsets(); delete o[key]; LS.set('lyrSongOff', o); } // its timing went with it
  if (S.track?.uri === key) { LYR.cache.delete(key); LYR.key = null; VL.key = null; lyricsForCurrent(); }
}
async function lyrSearch(song, who) {
  const get = async q => { const r = await fetch('https://lrclib.net/api/search?' + new URLSearchParams(q)); if (!r.ok) throw new Error('lyrics service error ' + r.status); return r.json(); };
  let list = await get(who ? { track_name: song, artist_name: who } : { q: song });
  if (who && !list.length) list = await get({ q: `${who} ${song}` });
  list = (list || []).filter(x => x.syncedLyrics || x.plainLyrics || x.instrumental);
  const sec = (S.dur || 0) / 1000;
  return list.sort((a, b) => (!!b.syncedLyrics - !!a.syncedLyrics) || (Math.abs(a.duration - sec) - Math.abs(b.duration - sec))).slice(0, 30);
}
function searchLyrics() {
  const t = S.track;
  if (!t) return showMsg('PLAY A SONG FIRST', 1500);
  if ($('.dlg-back .lyrs-dlg')) return $('.lyrs-dlg input').focus();
  const key = t.uri;
  let name = t.name || '', artist = t.artists?.[0]?.name || '';
  { const w = lyrAsSong(t, { name, artist, album: t.album?.name || '', dur: S.dur || 0 }); name = w.name; artist = w.artist; }
  closeMenus();
  const back = document.createElement('div');
  back.className = 'dlg-back';
  const d = (isShown('main') && displayOf(winEl('main'))) || primaryDisplay();
  Object.assign(back.style, { inset: 'auto', left: d.x + 'px', top: d.y + 'px', width: d.w + 'px', height: d.h + 'px' });
  back.innerHTML =
    `<div class="win dlg wide active lyrs-dlg" role="dialog" aria-label="Search lyrics">` +
    `<div class="title"><span class="ridge"></span><span class="tname">SEARCH LYRICS</span><span class="ridge"></span><span class="tbtn" data-x title="Close">&times;</span></div>` +
    `<div class="dlg-body">` +
    `<div class="lyrs-for">For: ${esc(t.name || '')}${t.artists?.[0]?.name ? ' - ' + esc(t.artists[0].name) : ''}</div>` +
    `<div class="lyrs-q"><label class="dlg-f"><span>Song</span><input data-song value="${esc(name)}" spellcheck="false" autocomplete="off"></label>` +
    `<label class="dlg-f"><span>Artist</span><input data-who value="${esc(artist)}" placeholder="optional" spellcheck="false" autocomplete="off"></label>` +
    `<button class="btn yellow" data-go>Search</button></div>` +
    `<div class="lyrs-list" role="listbox"></div>` +
    `<div class="dlg-btns"><button class="btn lyrs-smart${lyrSmartOn() ? ' on' : ''}" data-smart title="Smart lyrics: for every song, Soranix searches the lyrics itself, picks the best match and sets the timing (videos with an intro get shifted; your corrections are kept per song)"><i></i>Smart lyrics</button>` +
    `<span class="lyrs-gap"></span><button class="btn" data-up title="Upload lyrics for this song to LRCLIB (lrclib.net) for everyone: paste them or open an .lrc file">Upload lyrics</button><button class="btn" data-auto title="Forget your pick for this song and use the lyrics Soranix finds by itself">Automatic lyrics</button><button class="btn" data-c>Close</button></div>` +
    `</div></div>`;
  $('#desktop').appendChild(back);
  const active = floatDlg(back);
  const list = $('.lyrs-list', back), song = $('[data-song]', back), who = $('[data-who]', back), auto = $('[data-auto]', back);
  const close = () => { back.remove(); removeEventListener('keydown', keys, true); };
  const keys = e => {
    if (!active()) return;   // (another window is in front: its keys are its own)
    e.stopPropagation();   // (the player's own keys stay out while this is the active window)
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); go(); }
    else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && list.querySelector('.lyrs-row')) {
      e.preventDefault();
      const rows = [...list.querySelectorAll('.lyrs-row')], i = rows.indexOf(document.activeElement);
      (rows[e.key === 'ArrowDown' ? Math.min(rows.length - 1, i + 1) : Math.max(0, i - 1)] || rows[0])?.focus();
    }
  };
  addEventListener('keydown', keys, true);
  auto.disabled = !LS.get('lyrPicks', {})[key];
  let n = 0;
  const go = async () => {
    const q = song.value.trim(), w = who.value.trim();
    if (!q) { song.focus(); song.classList.add('need'); return; }
    song.classList.remove('need');
    const my = ++n;
    list.innerHTML = '<div class="lyrs-msg">Searching LRCLIB...</div>';
    let res;
    try { res = await lyrSearch(q, w); }
    catch (e) { if (my === n) list.innerHTML = `<div class="lyrs-msg">Could not reach the lyrics service.<br>${esc(e.message)}</div>`; return; }
    if (my !== n || !back.isConnected) return;
    if (!res.length) { list.innerHTML = `<div class="lyrs-msg">No lyrics found for "${esc(q)}"${w ? ' by ' + esc(w) : ''}.<br>Try fewer words, or leave the artist empty.</div>`; return; }
    const cur = LS.get('lyrPicks', {})[key]?.id;
    list.innerHTML = res.map((x, i) => {
      const kind = x.syncedLyrics ? 'synced' : x.instrumental ? 'instrumental' : 'plain';
      const peek = String(x.plainLyrics || (x.syncedLyrics || '').replace(/\[[^\]]*\]\s*/g, '') || '').split('\n').filter(l => l.trim()).slice(0, 4).join('\n');
      return `<button class="lyrs-row${x.id === cur ? ' on' : ''}" data-i="${i}" title="${esc(peek)}">` +
        `<span class="lyrs-t">${esc(x.trackName)}</span><span class="lyrs-a">${esc(x.artistName)}${x.albumName && !/^(null|undefined|-)$/i.test(x.albumName) && x.albumName !== x.trackName ? ' \u00B7 ' + esc(x.albumName) : ''}</span>` +
        `<span class="lyrs-d">${fmt(x.duration * 1000)}</span><span class="lyrs-k ${kind}">${kind}</span></button>`;
    }).join('');
    list.onclick = e => {
      const r = e.target.closest('.lyrs-row'); if (!r) return;
      lyrPick(key, res[+r.dataset.i]);
      showMsg('LYRICS SAVED FOR THIS SONG', 1500);
      close();
    };
  };
  $('[data-go]', back).onclick = go;
  $('[data-smart]', back).onclick = e => { setLyrSmart(!lyrSmartOn()); e.currentTarget.classList.toggle('on', lyrSmartOn()); };
  auto.onclick = () => { lyrUnpick(key); showMsg('AUTOMATIC LYRICS AGAIN', 1500); close(); };
  $('[data-up]', back).onclick = () => { close(); uploadLyrics(); };
  $('[data-c]', back).onclick = close;
  $('[data-x]', back).onclick = close;
  back.addEventListener('pointerdown', e => { if (e.target === back) close(); });
  song.focus(); song.select();
  go();
}
/* Upload lyrics (Search lyrics > Upload lyrics): lyrics for the playing song go to LRCLIB, the
   free lyrics database Soranix reads from, so everyone gets them. Paste them, open an .lrc /
   .txt file (or drop it on the window), or take the lyrics showing now (with your Sync timing).
   Synced lines look like [01:23.45] text; anything else is sent as plain lyrics. LRCLIB matches
   lyrics to a song by its title, artist, album and length, so those come from the playing song.
   Uploads are public and can't be edited or deleted, so it asks first. */
function lrcUpParse(text) {
  text = String(text || '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const tags = {}, lines = [], plainRows = [];
  for (const raw of text.split('\n')) {
    const tag = raw.match(/^\s*\[([a-z#]+):(.*)\]\s*$/i);
    if (tag) { tags[tag[1].toLowerCase()] = tag[2].trim(); continue; }
    const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    const words = raw.replace(/\[\d+:\d+(?:\.\d+)?\]/g, '').replace(/<\d+:\d+(?:\.\d+)?>/g, '').replace(/\s+/g, ' ').trim();
    if (stamps.length) for (const m of stamps) lines.push({ t: (+m[1] * 60 + +m[2]) * 1000, text: words });
    plainRows.push(words);
  }
  if (!lines.length) return { tags, synced: '', plain: plainRows.join('\n').replace(/\n{3,}/g, '\n\n').trim() };
  // [offset:+500] moves every line 0.5 s earlier
  const off = parseInt(tags.offset, 10) || 0;
  lines.forEach(l => { l.t = Math.max(0, l.t - off); });
  lines.sort((a, b) => a.t - b.t);
  return {
    tags,
    synced: lines.map(l => (lrcStamp(l.t) + ' ' + l.text).trimEnd()).join('\n'),
    plain: lines.map(l => l.text).join('\n').replace(/^\n+|\n+$/g, '').replace(/\n{3,}/g, '\n\n'),
  };
}
// 83450 ms -> [01:23.45]
function lrcStamp(ms) {
  const cs = Math.round(Math.max(0, ms) / 10);
  return `[${String(Math.floor(cs / 6000)).padStart(2, '0')}:${((cs % 6000) / 100).toFixed(2).padStart(5, '0')}]`;
}
function uploadLyrics() {
  const t = S.track;
  if (!t) return showMsg('PLAY A SONG FIRST', 1500);
  if (!window.desktop?.lrclibPublish) return showMsg('UPLOADING LYRICS NEEDS THE DESKTOP APP', 2500);
  if ($('.dlg-back .lyru-dlg')) return $('.lyru-dlg textarea').focus();
  const w = lyrAsSong(t, { name: t.name || '', artist: t.artists?.[0]?.name || '', album: t.album?.name || '', dur: S.dur || 0 });
  const durS = Math.round((w.dur || S.dur || 0) / 1000);
  // the lyrics showing now, as LRC, with your timing (Sync / the shift buttons) built in
  const showing = LYR.key === t.uri && LYR.lines?.length
    ? LYR.lines.map(l => (lrcStamp(l.t - LYR_BASE - LYR.offset) + ' ' + l.text).trimEnd()).join('\n')
    : LYR.key === t.uri && LYR.plain ? String(LYR.plain) : '';
  closeMenus();
  const back = document.createElement('div');
  back.className = 'dlg-back';
  const d = (isShown('main') && displayOf(winEl('main'))) || primaryDisplay();
  Object.assign(back.style, { inset: 'auto', left: d.x + 'px', top: d.y + 'px', width: d.w + 'px', height: d.h + 'px' });
  back.innerHTML =
    `<div class="win dlg wide active lyru-dlg" role="dialog" aria-label="Upload lyrics">` +
    `<div class="title"><span class="ridge"></span><span class="tname">UPLOAD LYRICS</span><span class="ridge"></span><span class="tbtn" data-x title="Close">&times;</span></div>` +
    `<div class="dlg-body">` +
    `<div class="dlg-note">For LRCLIB (lrclib.net), the free lyrics database Soranix uses. Uploads are public for everyone and can't be edited or deleted afterwards.</div>` +
    `<div class="lyru-meta"><label class="dlg-f"><span>Song</span><input data-k="trackName" value="${esc(w.name)}" spellcheck="false"></label>` +
    `<label class="dlg-f"><span>Artist</span><input data-k="artistName" value="${esc(w.artist)}" spellcheck="false"></label>` +
    `<label class="dlg-f"><span>Album</span><input data-k="albumName" value="${esc(w.album || '')}" spellcheck="false"></label>` +
    `<label class="dlg-f lyru-len"><span>Length</span><input data-len value="${durS ? fmt(durS * 1000) : ''}" title="The song's length (minutes:seconds). LRCLIB matches lyrics to songs by it, so it must be right within 2 seconds." spellcheck="false"></label></div>` +
    `<label class="dlg-f"><span>Lyrics <i class="lyru-kind"></i></span><textarea class="lyru-text" spellcheck="false" placeholder="Paste the lyrics here, or open an .lrc file.&#10;&#10;Synced lyrics: one line each, like&#10;[00:12.30] First line&#10;[00:15.80] Second line&#10;&#10;Without times they are uploaded as plain lyrics."></textarea></label>` +
    `<div class="lyru-tools"><button class="btn" data-file>Open .lrc file...</button>` +
    `<button class="btn" data-now ${showing ? '' : 'disabled'} title="${showing ? 'The lyrics showing for this song now, with your timing (Sync and the shift buttons) built in' : 'No lyrics are showing for this song'}">Use the lyrics showing now</button>` +
    `<input type="file" data-pick accept=".lrc,.txt,text/plain" hidden></div>` +
    `<div class="dlg-note lyru-msg"></div>` +
    `<div class="dlg-btns"><button class="btn yellow" data-go>Upload</button><button class="btn" data-c>Cancel</button></div>` +
    `</div></div>`;
  $('#desktop').appendChild(back);
  const active = floatDlg(back);
  const ta = $('.lyru-text', back), kind = $('.lyru-kind', back), msg = $('.lyru-msg', back), goBtn = $('[data-go]', back), len = $('[data-len]', back);
  const field = k => $(`[data-k="${k}"]`, back);
  let busy = false;
  const close = () => { if (busy) return; back.remove(); removeEventListener('keydown', keys, true); };
  const keys = e => { if (!active()) return; e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); close(); } };
  addEventListener('keydown', keys, true);
  const lenSec = () => { const m = len.value.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$|^(\d+)$/); return !m ? 0 : m[4] ? +m[4] : (+m[1] || 0) * 3600 + +m[2] * 60 + +m[3]; };
  const refresh = () => {
    const p = lrcUpParse(ta.value);
    kind.textContent = p.synced ? '(synced: ' + p.synced.split('\n').length + ' timed lines)' : p.plain ? '(plain, no times)' : '';
    // an .lrc [length:] far from the song's own length: probably another version of the song
    const L = (p.tags.length || '').match(/(\d+):(\d+)/), fileLen = L ? +L[1] * 60 + +L[2] : 0;
    msg.textContent = fileLen && lenSec() && Math.abs(fileLen - lenSec()) > 3
      ? `Note: the file says the song is ${fmt(fileLen * 1000)} long, the playing song is ${fmt(lenSec() * 1000)}. Make sure the timing fits this version.` : '';
    msg.classList.remove('bad');
  };
  ta.oninput = refresh;
  const useText = (text, from) => {
    ta.value = String(text || '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    // an .lrc file's own title / artist / album fill only the boxes that are empty
    const tg = lrcUpParse(ta.value).tags;
    for (const [k, tk] of [['trackName', 'ti'], ['artistName', 'ar'], ['albumName', 'al']]) if (tg[tk] && !field(k).value.trim()) field(k).value = tg[tk];
    refresh();
    if (from) showMsg('LYRICS FROM ' + from.toUpperCase(), 1500);
  };
  const readFile = async f => {
    if (f.size > 512 * 1024) { msg.textContent = 'That file is too big for lyrics.'; msg.classList.add('bad'); return; }
    useText(await f.text(), f.name);
  };
  $('[data-file]', back).onclick = () => $('[data-pick]', back).click();
  $('[data-pick]', back).onchange = e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) readFile(f); };
  // or drop an .lrc file on the window
  back.addEventListener('dragover', e => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); e.stopPropagation(); } });
  back.addEventListener('drop', e => {
    const f = [...(e.dataTransfer?.files || [])].find(f => /\.(lrc|txt)$/i.test(f.name)); if (!f) return;
    e.preventDefault(); e.stopPropagation(); readFile(f);
  });
  $('[data-now]', back).onclick = () => useText(showing, 'the lyrics window');
  len.oninput = refresh;
  goBtn.onclick = async () => {
    const meta = { trackName: field('trackName').value.trim(), artistName: field('artistName').value.trim(), albumName: field('albumName').value.trim(), duration: lenSec() };
    const bad = el => { el.classList.add('need'); el.focus(); };
    for (const el of [field('trackName'), field('artistName'), field('albumName'), len]) el.classList.remove('need');
    for (const k of ['trackName', 'artistName', 'albumName']) if (!meta[k]) return bad(field(k));
    if (!meta.duration) return bad(len);
    const p = lrcUpParse(ta.value);
    if (!p.synced && !p.plain) { msg.textContent = 'Paste lyrics or open an .lrc file first.'; msg.classList.add('bad'); return ta.focus(); }
    if (!await winConfirm(`Upload ${p.synced ? 'synced' : 'plain'} lyrics for "${meta.trackName}" by ${meta.artistName} (${meta.albumName}, ${fmt(meta.duration * 1000)}) to LRCLIB?\n\nThey become public for everyone and can't be edited or deleted afterwards.`, { title: 'UPLOAD LYRICS', ok: 'Upload' })) return;
    busy = true; goBtn.disabled = true; back.classList.add('busy');
    msg.classList.remove('bad');
    msg.textContent = "Uploading... (LRCLIB's anti-spam check first: about 10 seconds)";
    try {
      await window.desktop.lrclibPublish({ ...meta, plainLyrics: p.plain, syncedLyrics: p.synced });
      busy = false;
      showMsg('LYRICS UPLOADED TO LRCLIB - THANK YOU', 3000);
      close();
    } catch (e) {
      busy = false; goBtn.disabled = false; back.classList.remove('busy');
      msg.textContent = 'Could not upload: ' + String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
      msg.classList.add('bad');
    }
  };
  $('[data-c]', back).onclick = close;
  $('[data-x]', back).onclick = close;
  if (showing) useText(showing); else refresh();
  ta.focus();
}
/* lyrics themes: Default (the original green; saved as 'green'), Player (the player's own LCD display and pixel font),
   Sunset, and Skin (the classic skin's playlist colours; offered while a skin is on, and Green
   stands in for it without one). Switching re-draws the saved lyrics, so it costs no requests. */
const LYR_THEMES = [['green', 'Default'], ['player', 'Player'], ['sunset', 'Sunset'], ['neon', 'Neon'], ['paper', 'Paper'], ['ocean', 'Ocean'],
  ['amber', 'Amber'], ['karaoke', 'Karaoke'], ['clean', 'Clean'], ['fire', 'Fire'], ['skin', 'Skin']];
function setLyricsTheme(k, quiet = false) {
  if (!LYR_THEMES.some(([x]) => x === k)) k = 'green';
  LS.set('lyrTheme', k);
  const b = $('.lyr-body'), shown = k === 'skin' && !SKIN.on ? 'green' : k;
  for (const [x] of LYR_THEMES) b.classList.toggle('lyrth-' + x, x === shown);
  $('#lyr-theme').title = 'Lyrics theme: ' + LYR_THEMES.find(([x]) => x === k)[1] + ' (click to pick another)';
  if (!quiet) {
    showMsg('LYRICS THEME: ' + LYR_THEMES.find(([x]) => x === k)[1].toUpperCase(), 1500);
    if (LYR.lines) { LYR.key = null; lyricsForCurrent(); }
  }
}
/* Player theme: words the pixel font has are drawn in it (others keep the normal font) */
function pixelizeLyrics(box) {
  if (LS.get('lyrTheme', 'green') !== 'player') return;
  for (const el of $$('.lyr-line .w, .lyr-line:not(.words) > span', box)) {
    if (el.children.length) continue;
    const svg = pxSVG(el.textContent);
    if (svg) el.innerHTML = svg;
  }
}


/* ------------------------------------------------------------------ now playing: cover art + lyrics
   Two toggles that show / hide each part. The window opens with both on; turning both off
   closes it. */
const NP = { cover: true, lyrics: true, video: false };
// the picture area shows the cover art, or (YouTube Music) the video
const npArt = () => NP.cover || NP.video;
function npMode() { return npArt() && NP.lyrics ? 'both' : npArt() ? 'cover' : 'lyrics'; }
function npToggle(part) {
  NP[part] = !NP[part];
  if (part === 'video') NP.cover = !NP.video;   // the video takes the cover's place; video off: the cover art comes back
  if (part === 'cover' && NP.cover) NP.video = false;
  if (!npArt() && !NP.lyrics) {
    NP.cover = NP.lyrics = true; NP.video = false; applyNpMode();
    if (YT.on) ytVideoMode(false);
    return toggleLyrics(false);
  }
  applyNpMode();
  if (YT.on && (part === 'video' || part === 'cover')) ytVideoMode(NP.video);
}
function applyNpMode() {
  const b = $('.lyr-body');
  b.classList.remove('mode-both', 'mode-cover', 'mode-lyrics');
  b.classList.add('mode-' + npMode());
  $('#np-cover').classList.toggle('on', NP.cover);
  $('#np-lyr').classList.toggle('on', NP.lyrics);
  $('#np-video').classList.toggle('on', NP.video);
  b.classList.toggle('show-video', NP.video);
  if (LYR.lines) { padLyrics(); LYR.cur = -2; }
}
function renderNowInfo() {
  const t = S.track;
  $('#np-title').textContent = t ? t.name : 'Nothing playing';
  $('#np-artist').innerHTML = t
    ? t.artists.map(a => `<a class="art-name-link" data-id="${esc(idOf(a.uri))}" data-name="${esc(a.name)}" title="About ${esc(a.name)}">${esc(a.name)}</a>`).join(', ')
    : 'Pick a song and press play';
  const imgs = t?.album?.images || [];
  // biggest cover available (the SDK gives sizes as width/height or as SMALL/LARGE)
  const score = i => i.width || i.height || ({ LARGE: 640, UNKNOWN: 300, SMALL: 64 }[i.size] ?? 0);
  const url = imgs.reduce((m, i) => (!m || score(i) > score(m) ? i : m), null)?.url;
  const img = $('#np-img');
  if (url) { if (img.getAttribute('src') !== url) img.src = url; img.style.display = ''; $('#np-art').classList.remove('empty'); }
  else { img.removeAttribute('src'); img.style.display = 'none'; $('#np-art').classList.add('empty'); }
  $('#np-art').title = t?.album?.name || '';
}
function setupNowPlaying() {
  // it was open: open it again (after switching between Spotify and YouTube Music, or a restart)
  if (LS.get('shown', {}).lyr) { winEl('lyr').classList.add('hidden'); setTimeout(() => toggleLyrics(true), 0); }
  $('#np-cover').onclick = () => npToggle('cover');
  $('#np-lyr').onclick = () => npToggle('lyrics');
  $('#np-video').onclick = () => npToggle('video');
  $('#np-art').onclick = () => { if (!YT.on && S.track?.album?.uri) { showWin('lib', true); goAlbum({ albumId: idOf(S.track.album.uri), id: idOf(S.track.uri), uri: S.track.uri }); } };
  applyNpMode();
  renderNowInfo();
}

/* ------------------------------------------------------------------ playlist right-click menu */
const PINS = new Set(LS.get('pins', []));
const pinFirst = list => [...list.filter(p => PINS.has(p.id)), ...list.filter(p => !PINS.has(p.id))];
const pinLabel = p => (PINS.has(p.id) ? '\u{1F4CC} ' : '') + p.name;
const plById = id => S.playlists.find(p => p.id === id);
function togglePin(p) {
  PINS.has(p.id) ? PINS.delete(p.id) : PINS.add(p.id);
  LS.set('pins', [...PINS]); renderTree();
  showMsg((PINS.has(p.id) ? 'PINNED: ' : 'UNPINNED: ') + p.name.toUpperCase(), 1500);
}
function updatePlaylistLocal(p, changes) {
  Object.assign(p, changes);
  const mine = plById(p.id); if (mine && mine !== p) Object.assign(mine, changes);
  savePlaylistList();
  renderTree();
  if (L.view?.node === 'pl:' + p.id) { L.view.title = p.name; renderView(); }
}
async function editPlaylist(p) {
  const r = await winDialog({ title: 'EDIT DETAILS', ok: 'Save',
    image: { url: p.imgLarge || p.img },
    note: 'Click the picture to choose a new cover (JPEG, PNG or WebP). Make sure you have the right to use the picture you upload.',
    fields: [
      { label: 'Name', value: p.name, required: true },
      { label: 'Description', value: p.description || '', placeholder: 'Add an optional description' },
    ] });
  if (!r) return;
  const [name, description] = r;
  act('Edit details', async () => {
    if (name !== p.name || description !== (p.description || '')) {
      await api('/playlists/' + p.id, { method: 'PUT', body: { name, description } });
      updatePlaylistLocal(p, { name, description });
    }
    if (r.image) {
      showMsg('UPLOADING COVER...', 4000);
      await uploadCover(p.id, r.image.b64);
      updatePlaylistLocal(p, { img: r.image.url, imgLarge: r.image.url });
    }
    showMsg(r.image ? 'PLAYLIST UPDATED - NEW COVER CAN TAKE A MINUTE TO SHOW ON SPOTIFY' : 'PLAYLIST UPDATED', 3000);
  });
}
function setPlaylistFlags(p, flags) {
  act('Change playlist', async () => {
    await api('/playlists/' + p.id, { method: 'PUT', body: flags });
    updatePlaylistLocal(p, { public: flags.public ?? p.public, collab: flags.collaborative ?? p.collab });
    showMsg(flags.collaborative === true ? 'NOW COLLABORATIVE' : flags.collaborative === false ? 'NO LONGER COLLABORATIVE'
      : flags.public ? 'PLAYLIST IS NOW PUBLIC' : 'PLAYLIST IS NOW PRIVATE', 2000);
  });
}
async function removePlaylist(p, mine) {
  const q = mine
    ? `Delete "${p.name}"?\n\nIt will be removed from your Spotify library. (Spotify keeps deleted playlists recoverable for a while at spotify.com/account/recover-playlists.)`
    : `Remove "${p.name}" from Your Library?`;
  if (!await winConfirm(q, { title: mine ? 'DELETE PLAYLIST' : 'REMOVE PLAYLIST', ok: mine ? 'Delete' : 'Remove', danger: true })) return;
  act(mine ? 'Delete playlist' : 'Remove from library', async () => {
    await api(`/me/library?uris=${encodeURIComponent(p.uri)}`, { method: 'DELETE' });
    S.playlists = S.playlists.filter(x => x.id !== p.id); savePlaylistList(); DB.del('pl:' + p.id);
    PINS.delete(p.id); LS.set('pins', [...PINS]);
    renderTree();
    if (L.view?.node === 'pl:' + p.id) openNode('liked');
    showMsg((mine ? 'DELETED: ' : 'REMOVED: ') + p.name.toUpperCase(), 2000);
  });
}
function followPlaylist(p) {
  act('Add to library', async () => {
    await api(`/me/library?uris=${encodeURIComponent(p.uri)}`, { method: 'PUT' });
    if (!plById(p.id)) S.playlists.push({ ...p });
    renderTree(); showMsg('ADDED TO YOUR LIBRARY: ' + p.name.toUpperCase(), 2000);
  });
}
async function playlistTracks(p) {
  try { return await tracksOf(p); } catch (e) { libStatus('Could not load songs: ' + e.message); return []; }
}
function playlistMenu(e, p) {
  e.preventDefault?.(); e.stopPropagation?.();
  const mine = !!S.me && p.ownerId === S.me.id;
  const canList = mine || !!p.collab || !!window.desktop?.spotifyEmbed;   // (someone else's: its first 100 songs)
  const inLib = !!plById(p.id);
  const noList = "Spotify only lets apps read songs from playlists you made or collaborate on";
  const items = [
    { label: 'Play', key: 'Enter', fn: async () => {
      if (!mine && !p.collab) return playBody({ context_uri: p.uri });   // (someone else's: all of it, not just the 100 listed)
      const t = await playlistTracks(p); if (t.length) playList(t, 0);
    } },
    { label: 'Add to queue', key: 'Q', disabled: !canList, fn: async () => { const t = await playlistTracks(p); if (t.length) addToQueue(t); } },
    { label: 'Add to Soranix playlist', key: 'E', disabled: !canList, fn: async () => { const t = await playlistTracks(p); const n = plAdd(t, false); showMsg(`ADDED ${songs(n).toUpperCase()}`); } },
    '-',
    mine && { label: 'Edit details', fn: () => editPlaylist(p) },
    inLib
      ? { label: mine ? 'Delete' : 'Remove from Your Library', key: 'Del', fn: () => removePlaylist(p, mine) }
      : { label: 'Add to Your Library', fn: () => followPlaylist(p) },
    '-',
    { label: 'Create playlist', fn: createPlaylist },
    '-',
    mine && { label: p.public ? 'Make private' : 'Make public', fn: () => setPlaylistFlags(p, { public: !p.public }) },
    mine && (p.collab
      ? { label: 'Stop collaborating', fn: () => setPlaylistFlags(p, { collaborative: false }) }
      : { label: 'Make collaborative', fn: () => setPlaylistFlags(p, { collaborative: true, public: false }) }),
    { label: 'Add to other playlist', key: 'P', disabled: !canList, sub: () => [
      { label: 'New playlist...', fn: async () => { const t = await playlistTracks(p); if (t.length) newPlaylistWith(t); } }, '-',
      ...S.playlists.filter(x => x.id !== p.id && S.me && (x.ownerId === S.me.id || x.collab))
        .map(x => ({ label: x.name, fn: async () => { const t = await playlistTracks(p); if (t.length) addToPlaylist(t, x); } })),
    ] },
    { label: PINS.has(p.id) ? 'Unpin playlist' : 'Pin playlist', fn: () => togglePin(p) },
    window.desktop?.dl && { label: 'Download...', disabled: !canList, fn: async () => { const t = await playlistTracks(p); if (t.length) downloadSongs(t, p.name); } },
    '-',
    { label: 'Share', key: 'S', sub: [
      { label: 'Copy playlist link', fn: () => copyText('https://open.spotify.com/playlist/' + p.id, 'LINK') },
      { label: 'Copy Spotify URI', fn: () => copyText(p.uri, 'URI') },
    ] },
  ].filter(Boolean);
  if (!canList) libStatus(noList + '. Play still works.');
  openMenu(e, items);
}
function setupPlaylistMenus() {
  $('#tree').addEventListener('contextmenu', e => {
    const n = e.target.closest('.node[data-id^="pl:"]'); if (!n) return;
    const p = plById(n.dataset.id.slice(3)); if (p) playlistMenu(e, p);
  });
}

/* ------------------------------------------------------------------ in-app dialogs (instead of browser pop-ups)
   winDialog resolves true/false for a question, or the list of field values (null if cancelled). */
/* A pop-up as a normal window: it opens where it always did (in the middle of the player's
   monitor), moves by its title bar, comes to the front when you click it and goes behind when
   you click another window, and the rest of Soranix stays usable while it's open. Its keys
   (Enter, Esc...) only count while it's the active window. Returns "is it active?". */
function floatDlg(back) {
  const dlg = $('.dlg', back);
  const r = dlg.getBoundingClientRect(), dr = $('#desktop').getBoundingClientRect();
  back.classList.add('dlg-float');
  Object.assign(back.style, { left: Math.round(r.left - dr.left) + 'px', top: Math.round(r.top - dr.top) + 'px', width: '', height: '' });
  const raise = () => { $$('.win').forEach(w => w.classList.toggle('active', w === dlg)); back.style.zIndex = ++zTop; };
  raise();
  back.addEventListener('pointerdown', raise, true);
  $('.title', dlg).addEventListener('pointerdown', e => {
    if (e.target.closest('.tbtn') || e.button !== 0) return;
    e.preventDefault();
    const sx = e.clientX - back.offsetLeft, sy = e.clientY - back.offsetTop;
    const mv = ev => { back.style.left = Math.round(ev.clientX - sx) + 'px'; back.style.top = Math.round(Math.max(0, ev.clientY - sy)) + 'px'; reportShape(); };
    const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); };
    addEventListener('pointermove', mv); addEventListener('pointerup', up);
  });
  return () => back.isConnected && dlg.classList.contains('active');
}
function winDialog({ title = 'SORANIX', message = '', fields = [], ok = 'OK', cancel = 'Cancel', danger = false, image = null, note = '', wide = false, cover = '' }) {
  return new Promise(resolve => {
    closeMenus();
    const back = document.createElement('div');
    back.className = 'dlg-back';
    // centered on the monitor the player is on (not across all monitors, which puts it on the
    // seam between two screens)
    const d = (isShown('main') && displayOf(winEl('main'))) || primaryDisplay();
    Object.assign(back.style, { inset: 'auto', left: d.x + 'px', top: d.y + 'px', width: d.w + 'px', height: d.h + 'px' });
    back.innerHTML =
      `<div class="win dlg active${image || wide ? ' wide' : ''}" role="dialog" aria-label="${esc(title)}">` +
      `<div class="title"><span class="ridge"></span><span class="tname">${esc(title)}</span><span class="ridge"></span><span class="tbtn" data-x title="Close">&times;</span></div>` +
      `<div class="dlg-body">` +
      (cover ? `<img class="dlg-cover" src="${esc(cover)}" alt="">` : '') +
      (message ? `<div class="dlg-msg">${esc(message).replace(/\n/g, '<br>')}</div>` : '') +
      (image ? `<div class="dlg-row"><div class="dlg-img" data-pick title="Choose a photo">` +
        `${image.url ? `<img src="${esc(image.url)}" alt="">` : '<img alt="" style="display:none">'}` +
        `<span class="dlg-imgtxt">\u270E Choose photo</span></div><div class="dlg-fields">` : '') +
      fields.map((f, i) => `<label class="dlg-f">${f.label ? `<span>${esc(f.label)}</span>` : ''}` +
        `<input data-i="${i}"${f.type ? ` type="${esc(f.type)}"` : ''} value="${esc(f.value || '')}" placeholder="${esc(f.placeholder || '')}" spellcheck="false" autocomplete="off"></label>`).join('') +
      (image ? `</div></div><input type="file" accept="image/jpeg,image/png,image/webp,image/gif" data-file hidden>` : '') +
      (note ? `<div class="dlg-note">${esc(note)}</div>` : '') +
      `<div class="dlg-btns">${cancel ? `<button class="btn" data-c>${esc(cancel)}</button>` : ''}` +
      `<button class="btn ${danger ? 'danger' : 'yellow'}" data-ok>${esc(ok)}</button></div></div></div>`;
    $('#desktop').appendChild(back);
    const active = floatDlg(back);
    const no = fields.length ? null : false;
    const inputs = $$('input[data-i]', back);
    let picked = null;
    if (image) {
      const file = $('[data-file]', back), img = $('.dlg-img img', back), txt = $('.dlg-imgtxt', back);
      $('[data-pick]', back).onclick = () => file.click();
      file.onchange = async () => {
        const f = file.files[0]; if (!f) return;
        txt.textContent = 'Preparing...';
        try { picked = await makeCoverJpeg(f); img.src = picked.url; img.style.display = ''; txt.textContent = '\u270E Change photo'; }
        catch (e) { picked = null; txt.textContent = e.message; }
      };
    }
    const done = v => { back.remove(); reportShape(); removeEventListener('keydown', key, true); resolve(v); };
    const submit = () => {
      if (!fields.length) return done(true);
      const vals = inputs.map(x => x.value);
      const miss = fields.findIndex((f, i) => f.required && !vals[i].trim());
      if (miss >= 0) { inputs[miss].focus(); inputs[miss].classList.add('need'); return; }
      const out = vals.map(v => v.trim());
      if (image) out.image = picked;
      done(out);
    };
    const key = e => {
      if (!active()) return;   // (another window is in front: its keys are its own)
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); done(no); }
      else if (e.key === 'Enter') { e.preventDefault(); submit(); }
    };
    addEventListener('keydown', key, true);
    $('[data-ok]', back).onclick = submit;
    $('[data-c]', back)?.addEventListener('click', () => done(no));
    $('[data-x]', back).onclick = () => done(no);
    back.addEventListener('pointerdown', e => { if (e.target === back) { const d = $('.dlg', back); d.classList.remove('shake'); void d.offsetWidth; d.classList.add('shake'); } });
    if (inputs[0]) { inputs[0].focus(); inputs[0].select(); } else $('[data-ok]', back).focus();
    reportShape();
  });
}
const winConfirm = (message, o = {}) => winDialog({ message, ...o });
const winAlert = (message, o = {}) => winDialog({ message, cancel: null, ...o });
async function winPrompt(message, value = '', o = {}) {
  const r = await winDialog({ message, fields: [{ value, required: true }], ...o });
  return r ? r[0] : null;
}
const askReconnect = () => winConfirm(NEED_SCOPE, { title: 'PERMISSION NEEDED', ok: 'Reconnect' });

/* ------------------------------------------------------------------ playlist cover upload
   Spotify takes a square JPEG, base64-encoded, at most 256 KB. We crop the middle square,
   scale it down and lower the quality until it fits. */
async function makeCoverJpeg(file) {
  if (!/^image\//.test(file.type)) throw new Error('Pick a picture file');
  let bmp;
  try { bmp = await createImageBitmap(file); } catch { throw new Error("Can't read that picture"); }
  const side = Math.min(bmp.width, bmp.height);
  for (const size of [640, 512, 400, 300]) {
    const cv = document.createElement('canvas');
    cv.width = cv.height = Math.min(size, side);
    const c = cv.getContext('2d');
    c.fillStyle = '#000'; c.fillRect(0, 0, cv.width, cv.height);
    c.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, cv.width, cv.height);
    for (const q of [0.92, 0.85, 0.75, 0.65, 0.55]) {
      const url = cv.toDataURL('image/jpeg', q);
      const b64 = url.slice(url.indexOf(',') + 1);
      if (b64.length <= 250000) return { url, b64 };
    }
  }
  throw new Error('Picture too large');
}
async function uploadCover(id, b64) {
  const r = await fetch(`${API}/playlists/${id}/images`, {
    method: 'PUT', headers: { Authorization: 'Bearer ' + await getToken(), 'Content-Type': 'image/jpeg' }, body: b64,
  });
  if (!r.ok) {
    let msg = 'HTTP ' + r.status;
    try { const j = await r.json(); msg = j?.error?.message || msg; } catch {}
    if (r.status === 401 || r.status === 403) msg += ' (scope)';
    const e = new Error(msg); e.status = 403; throw e;
  }
}

/* ------------------------------------------------------------------ artist window
   Spotify's API gives the name, photo, genres and releases. Follower counts, monthly
   listeners, bios and social links aren't available to apps, so the "About" part comes from
   MusicBrainz (an open music database: type, origin, years active, official links) and
   Wikipedia (bio). Only the artist's name / Spotify id is sent to them. */
const ART = { cur: null, cache: new Map(), placed: false };
const MUSIC_RE = /\b(musician|singer|rapper|band|group|producer|dj|composer|songwriter|duo|trio|vocalist|trackmaker|idol|artist|guitarist|pianist|orchestra)\b/i;
const LINK_KINDS = [
  [/instagram\.com/, 'Instagram'], [/(^|\.)(twitter|x)\.com/, 'X'], [/youtube\.com|youtu\.be/, 'YouTube'],
  [/tiktok\.com/, 'TikTok'], [/soundcloud\.com/, 'SoundCloud'], [/bandcamp\.com/, 'Bandcamp'], [/facebook\.com/, 'Facebook'],
  [/music\.apple\.com|itunes\.apple\.com/, 'Apple Music'], [/twitch\.tv/, 'Twitch'], [/patreon\.com/, 'Patreon'],
  [/genius\.com/, 'Genius'], [/discogs\.com/, 'Discogs'], [/last\.fm/, 'Last.fm'], [/wikipedia\.org/, 'Wikipedia'],
];
async function mbGet(path, tries = 2) {
  const r = await fetch('https://musicbrainz.org/ws/2/' + path + (path.includes('?') ? '&' : '?') + 'fmt=json');
  if (r.status === 503 && tries > 1) { await sleep(2500); return mbGet(path, tries - 1); } // busy / rate limited
  if (!r.ok) throw new Error('MusicBrainz ' + r.status);
  return r.json();
}
async function externalArtist(a) {
  if (ART.cache.has(a.id)) return ART.cache.get(a.id);
  const saved = await DB.get('ext:' + a.id);   // bio and links, kept for a week
  if (saved && Date.now() - saved.at < 7 * 864e5) { ART.cache.set(a.id, saved.out); return saved.out; }
  const out = await externalArtistFetch(a);
  if (out.mb || out.wiki) DB.set('ext:' + a.id, { at: Date.now(), out });
  return out;
}
async function externalArtistFetch(a) {
  const out = { mb: null, links: [], wiki: null };
  try {
    let mbid = null;
    // (a Spotify artist is found by its Spotify link; a YouTube Music / SoundCloud one by its name)
    if (a.spotify !== false) {
      try {
        const u = await mbGet('url?resource=' + encodeURIComponent('https://open.spotify.com/artist/' + a.id) + '&inc=artist-rels');
        mbid = (u.relations || []).find(r => r.artist)?.artist?.id || null;
      } catch {}
      await sleep(1100); // MusicBrainz asks for at most one request per second
    }
    if (!mbid) {
      const q = await mbGet('artist?query=' + encodeURIComponent(`artist:"${a.name}"`) + '&limit=5');
      mbid = (q.artists || []).find(x => x.score >= 95 && x.name.toLowerCase() === a.name.toLowerCase())?.id || null;
      if (mbid) await sleep(1100);
    }
    if (mbid) out.mb = await mbGet(`artist/${mbid}?inc=url-rels`);
  } catch {}
  for (const r of out.mb?.relations || []) {
    const url = r.url?.resource; if (!url) continue;
    const kind = LINK_KINDS.find(([re]) => re.test(url))?.[1] || (r.type === 'official homepage' ? 'Website' : null);
    if (kind && !out.links.some(l => l.kind === kind)) out.links.push({ kind, url });
  }
  try {
    const urls = (out.mb?.relations || []).map(r => r.url?.resource || '');
    let title = null, lang = 'en', trusted = false;
    const wp = urls.find(u => /\.wikipedia\.org\/wiki\//.test(u));
    const wd = urls.find(u => /wikidata\.org\/wiki\/Q\d+/.test(u));
    if (wp) { const m = wp.match(/\/\/([\w-]+)\.wikipedia\.org\/wiki\/(.+)$/); lang = m[1]; title = decodeURIComponent(m[2]); trusted = true; }
    else if (wd) {
      const qid = wd.match(/Q\d+/)[0];
      const j = await (await fetch(`https://www.wikidata.org/wiki/Special:EntityData/${qid}.json`)).json();
      const sl = j.entities?.[qid]?.sitelinks || {};
      const pick = sl.enwiki || sl.jawiki || Object.values(sl).find(x => /^[a-z_]+wiki$/.test(x.site) && !/^(commons|species|meta|wikidata)wiki$/.test(x.site));
      if (pick) { title = pick.title; lang = pick.site.replace(/wiki$/, '').replace(/_/g, '-'); trusted = true; }
    }
    if (!title) title = a.name;
    const r = await fetch(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`);
    if (r.ok) {
      const j = await r.json();
      if (j.type !== 'disambiguation' && j.extract && (trusted || MUSIC_RE.test((j.description || '') + ' ' + j.extract.slice(0, 300)))) {
        const ow = j.originalimage?.width || 0, thumb = j.thumbnail?.source || '';
        const img = ow > 800 && /\/\d+px-/.test(thumb) ? thumb.replace(/\/\d+px-/, '/800px-') : j.originalimage?.source || thumb;   // (800 px: the original can be huge)
        out.wiki = { text: j.extract, url: j.content_urls?.desktop?.page, lang, img: img || '' };
        if (!out.links.some(l => l.kind === 'Wikipedia') && out.wiki.url) out.links.push({ kind: 'Wikipedia', url: out.wiki.url });
      }
    }
  } catch {}
  ART.cache.set(a.id, out);
  return out;
}
function placeArtistWin() { placeFree(winEl('art')); }
async function openArtistInfo(id) {
  if (!id) return;
  showWin('art', true);
  LS.set('artLast', id);   // reopened with this artist after a switch or a restart
  // until you drag it somewhere yourself, open it in a free spot next to the other windows
  if (!wasMoved('art')) placeArtistWin(); else fitOnScreen(winEl('art'));
  ART.cur = id;
  const body = $('#art-body');
  body.innerHTML = '<div class="art-msg">Loading artist...</div>';
  body.scrollTop = 0;
  let a;
  try { a = await artistProfile(id); }
  catch (e) { if (ART.cur === id) body.innerHTML = `<div class="art-msg">Could not load this artist.<br>${esc(e.message)}</div>`; return; }
  if (ART.cur !== id) return;
  $('#art-title').textContent = 'SORANIX ARTIST: ' + a.name.toUpperCase();
  const img = a.images?.[0]?.url;
  body.innerHTML =
    `<div class="art-hero"${img ? ` style="background-image:url('${esc(img)}')"` : ''}><div class="art-shade"></div>` +
    `<div class="art-hname">${esc(a.name)}</div></div>` +
    `<div class="art-actions">` +
    `<button class="btn yellow" id="art-play">▶ Play</button>` +
    `<button class="btn" id="art-follow" disabled>Follow</button>` +
    `<button class="btn" id="art-albums">Albums in library</button>` +
    `<button class="btn" id="art-link" title="Copy artist link">Share</button></div>` +
    ((a.genres || []).length ? `<div class="art-genres">${a.genres.map(g => `<span>${esc(g)}</span>`).join('')}</div>` : '') +
    `<div class="art-sec"><div class="art-h">About</div><div id="art-about" class="art-about"><span class="dim">Looking up info...</span></div></div>` +
    `<div class="art-sec"><div class="art-h">Artist details</div><ul id="art-facts" class="art-facts"><li class="dim">Loading...</li></ul></div>` +
    `<div class="art-sec" id="art-links-sec" hidden><div class="art-h">Links</div><div id="art-links" class="art-links"></div></div>` +
    `<div class="art-sec"><div class="art-h">Discography</div><div id="art-disc" class="art-disc"><span class="dim">Loading...</span></div></div>` +
    `<div class="art-src">Info: Spotify, MusicBrainz, Wikipedia</div>`;
  $('#art-play').onclick = () => playBody({ context_uri: a.uri });
  $('#art-albums').onclick = () => { showWin('lib', true); openArtist(mapArtist(a)); };
  $('#art-link').onclick = () => copyText('https://open.spotify.com/artist/' + a.id, 'LINK');

  // follow state
  // (read from your saved list of followed artists when there is one: no request)
  isFollowing(a).then(f => {
    if (ART.cur !== id) return;
    const b = $('#art-follow'); let on = f === true;
    const draw = () => { b.textContent = on ? '✓ Following' : '+ Follow'; b.classList.toggle('on', on); b.disabled = false; };
    draw();
    b.onclick = () => act(on ? 'Unfollow' : 'Follow', async () => {
      await api(`/me/library?uris=${encodeURIComponent(a.uri)}`, { method: on ? 'DELETE' : 'PUT' });
      on = !on; draw(); showMsg((on ? 'FOLLOWING ' : 'UNFOLLOWED ') + a.name.toUpperCase(), 1800);
      // update the saved list in place instead of downloading it again
      DB.set('follow:' + a.id, { at: Date.now(), on });
      const list = LIBX.artists || (await DB.get('lib:artists'))?.rows;
      if (list) {
        const next = on ? [mapArtist(a), ...list.filter(x => x.id !== a.id)] : list.filter(x => x.id !== a.id);
        if (LIBX.artists) LIBX.artists = next;
        DB.set('lib:artists', { at: Date.now(), rows: next });
        if (LIBX.filter === 'artists') renderTree();
      }
    });
  });

  // discography from Spotify
  const facts = [];
  let rel = [];
  try {
    const d = await artistReleases(a);   // same saved copy the library uses
    rel = d.rows; const total = d.total;
    if (ART.cur !== id) return;
    const years = rel.map(r => +r.year).filter(Boolean);
    if (rel.length) facts.push(`Has released music since ${Math.min(...years)}, with ${total || rel.length} albums, EPs and singles on Spotify.`);
    const albums = rel.filter(r => r.count > 6).length;
    if (albums) facts.push(`${albums} full-length album${albums === 1 ? '' : 's'}, latest in ${Math.max(...years)}.`);
    $('#art-disc').innerHTML = rel.length ? rel.map((r, i) =>
      `<div class="art-rel" data-i="${i}" title="${esc(r.name)}">${(r.imgMid || r.img) ? `<img src="${esc(r.imgMid || r.img)}" alt="" loading="lazy">` : '<div class="noimg">♪</div>'}` +
      `<div class="t">${esc(r.name)}</div><div class="y">${esc(r.year)} · ${r.count > 6 ? 'Album' : r.count > 1 ? 'EP' : 'Single'}</div></div>`).join('')
      : '<span class="dim">No releases found.</span>';
    $$('.art-rel', $('#art-disc')).forEach(el => el.onclick = () => { showWin('lib', true); openAlbum(rel[+el.dataset.i]); });
  } catch (e) { $('#art-disc').innerHTML = `<span class="dim">Could not load releases: ${esc(e.message)}</span>`; }
  const renderFacts = (more = []) => {
    const all = [...more, ...facts];
    $('#art-facts').innerHTML = all.length ? all.map(f => `<li>${esc(f)}</li>`).join('') : '<li class="dim">No details found.</li>';
  };
  renderFacts();

  // about + links from MusicBrainz / Wikipedia (slower, fills in when ready)
  const ext = await externalArtist(a);
  if (ART.cur !== id) return;
  $('#art-about').innerHTML = ext.wiki
    ? `${esc(ext.wiki.text)}${ext.wiki.url ? ` <a href="${esc(ext.wiki.url)}" target="_blank" rel="noopener">Read more on Wikipedia ↗</a>` : ''}`
    : '<span class="dim">No bio found for this artist.</span>';
  const mb = ext.mb, more = [];
  if (mb) {
    const kind = mb.type === 'Group' ? 'Group' : mb.type === 'Person' ? 'Solo artist' : mb.type;
    const from = mb.area?.name || mb['begin-area']?.name;
    if (kind || from) more.push([kind, from && 'from ' + from].filter(Boolean).join(' ') + '.');
    const b = mb['life-span']?.begin?.slice(0, 4), e = mb['life-span']?.ended ? mb['life-span']?.end?.slice(0, 4) : null;
    if (b) more.push(mb.type === 'Person' ? `Born ${mb['life-span'].begin}.` : `Active since ${b}${e ? `, until ${e}` : ''}.`);
    if (mb.disambiguation) more.push(mb.disambiguation.charAt(0).toUpperCase() + mb.disambiguation.slice(1) + '.');
  }
  renderFacts(more);
  if (ext.links.length) {
    $('#art-links-sec').hidden = false;
    $('#art-links').innerHTML = ext.links.map(l => `<a class="btn sm" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.kind)} ↗</a>`).join('');
  }
}
function setupArtistWindow() {
  // it was open: open it again on the same artist (its details are kept for a week: no requests)
  // (once it's known which service plays: a YouTube Music / SoundCloud artist is shown by name)
  if (LS.get('shown', {}).art) {
    winEl('art').classList.add('hidden');
    S.svcChosen.then(() => { if (YT.on) { const w = LS.get('artLastWeb'); if (w?.name) openWebArtist(w); } else if (LS.get('artLast')) openArtistInfo(LS.get('artLast')); });
  }
  $('#np-artist').addEventListener('click', e => { const a = e.target.closest('.art-name-link'); if (!a) return; YT.on ? openWebArtist({ name: a.dataset.name }) : openArtistInfo(a.dataset.id); });
}

/* ------------------------------------------------------------------ smart placement for pop-up windows
   (Artist, Now Playing): open next to the player in a spot that is free and fully on screen,
   unless you've already dragged that window somewhere yourself. */
function markMoved(k) { if (k) { const m = LS.get('moved', {}); m[k] = true; LS.set('moved', m); } }
function wasMoved(k) { return !!LS.get('moved', {})[k]; }
function rectOf(el) { return { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight }; }
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inside = (a, d) => a.x >= d.x && a.y >= d.y && a.x + a.w <= d.x + d.w && a.y + a.h <= d.y + d.h;
function fitOnScreen(el) {
  if (titleOnScreen(el)) return;   // left hanging over an edge on purpose: it opens there again
  const d = displayOf(el) || primaryDisplay();
  const r = rectOf(el);
  const x = Math.min(Math.max(r.x, d.x), Math.max(d.x, d.x + d.w - r.w));
  const y = Math.min(Math.max(r.y, d.y), Math.max(d.y, d.y + d.h - r.h));
  if (x !== r.x || y !== r.y) { el.style.left = x + 'px'; el.style.top = y + 'px'; savePos(); }
}
function placeFree(el) {
  const others = WINS.map(winEl).filter(o => o !== el && !o.classList.contains('hidden')).map(rectOf);
  const W = el.offsetWidth, H = el.offsetHeight, GAP = 6;
  const home = displayOf(winEl('main')) || primaryDisplay();
  const ds = [home, ...displays().filter(d => d !== home)];
  // try right of / below / left of each visible window, on the player's screen first
  const spots = [];
  for (const o of others) spots.push([o.x + o.w + GAP, o.y], [o.x, o.y + o.h + GAP], [o.x - W - GAP, o.y]);
  for (const d of ds) {
    for (const [x, y] of spots) {
      const r = { x, y, w: W, h: H };
      if (inside(r, d) && !others.some(o => overlaps(r, o))) { el.style.left = x + 'px'; el.style.top = y + 'px'; savePos(); return; }
    }
  }
  // no free spot: centre it on the player's screen, fully visible
  el.style.left = Math.round(home.x + Math.max(0, (home.w - W) / 2)) + 'px';
  el.style.top = Math.round(home.y + Math.max(0, (home.h - H) / 2)) + 'px';
  savePos();
}

/* ------------------------------------------------------------------ pixel font
   A small hand-drawn 5-pixel-high font (Soranix's own), drawn as crisp squares so labels
   look like classic pixel art. Lowercase is shown as small capitals. Text with characters it
   doesn't have (Japanese, Arabic, emoji...) falls back to the normal font. */
const PXF = (() => {
  const g = {
    A: '.#.|#.#|###|#.#|#.#', B: '##.|#.#|##.|#.#|##.', C: '.##|#..|#..|#..|.##', D: '##.|#.#|#.#|#.#|##.',
    E: '###|#..|##.|#..|###', F: '###|#..|##.|#..|#..', G: '.##|#..|#.#|#.#|.##', H: '#.#|#.#|###|#.#|#.#',
    I: '###|.#.|.#.|.#.|###', J: '..#|..#|..#|#.#|.#.', K: '#.#|#.#|##.|#.#|#.#', L: '#..|#..|#..|#..|###',
    M: '#...#|##.##|#.#.#|#...#|#...#', N: '#..#|##.#|#.##|#..#|#..#', O: '.#.|#.#|#.#|#.#|.#.',
    P: '##.|#.#|##.|#..|#..', Q: '.#.|#.#|#.#|#.#|.##', R: '##.|#.#|##.|#.#|#.#', S: '.##|#..|.#.|..#|##.',
    T: '###|.#.|.#.|.#.|.#.', U: '#.#|#.#|#.#|#.#|###', V: '#.#|#.#|#.#|#.#|.#.', W: '#...#|#...#|#.#.#|##.##|#...#',
    X: '#.#|#.#|.#.|#.#|#.#', Y: '#.#|#.#|.#.|.#.|.#.', Z: '###|..#|.#.|#..|###',
    0: '###|#.#|#.#|#.#|###', 1: '.#.|##.|.#.|.#.|###', 2: '##.|..#|.#.|#..|###', 3: '##.|..#|.#.|..#|##.',
    4: '#.#|#.#|###|..#|..#', 5: '###|#..|##.|..#|##.', 6: '.##|#..|###|#.#|###', 7: '###|..#|.#.|.#.|.#.',
    8: '###|#.#|###|#.#|###', 9: '###|#.#|###|..#|##.',
    ' ': '..|..|..|..|..', '.': '.|.|.|.|#', ',': '.|.|.|#|#', ':': '.|#|.|#|.', ';': '.|#|.|#|#',
    '-': '...|...|###|...|...', '+': '...|.#.|###|.#.|...', '=': '...|###|...|###|...', '_': '...|...|...|...|###',
    '/': '..#|..#|.#.|#..|#..', '\\': '#..|#..|.#.|..#|..#', '(': '.#|#.|#.|#.|.#', ')': '#.|.#|.#|.#|#.',
    '[': '##|#.|#.|#.|##', ']': '##|.#|.#|.#|##', '*': '...|#.#|.#.|#.#|...', "'": '#|#|.|.|.', '"': '#.#|#.#|...|...|...',
    '\u2013': '...|...|###|...|...', '\u2026': '.....|.....|.....|.....|#.#.#', '!': '#|#|#|.|#', '?': '##.|..#|.#.|...|.#.', '&': '.#.|#.#|.#.|#.#|.##', '%': '#.#|..#|.#.|#..|#.#',
    '#': '#.#|###|#.#|###|#.#', '<': '..#|.#.|#..|.#.|..#', '>': '#..|.#.|..#|.#.|#..', '@': '###|#.#|#.#|#..|.##',
    'Å': '.#.|...|###|#.#|###', 'Ä': '#.#|...|###|#.#|###', 'Ö': '#.#|...|###|#.#|###', 'É': '..#|##.|#..|##.|###',
    '~': '....|.#.#|#.#.|....|....', '|': '#|#|#|#|#', '$': '.##|##.|.#.|.##|##.',
  };
  const out = {};
  for (const [ch, rows] of Object.entries(g)) out[ch] = rows.split('|');
  return out;
})();
/* SVG for text in the pixel font, or null if a character isn't in it. */
function pxSVG(text, bold = false) {
  let x = 0, d = '';
  for (const raw of String(text)) {
    const glyph = PXF[raw.toUpperCase()];
    if (!glyph) return null;
    const w = glyph[0].length;
    glyph.forEach((row, y) => {
      for (let c = 0; c < w; c++) if (row[c] === '#') d += `M${x + c} ${y}h${bold ? 2 : 1}v1h-${bold ? 2 : 1}z`;
    });
    x += w + (bold ? 2 : 1);
  }
  const W = Math.max(1, x - 1);
  return `<svg class="pxs" width="${W}" height="5" viewBox="0 0 ${W} 5" shape-rendering="crispEdges" aria-hidden="true"><path fill="currentColor" d="${d}"/></svg>`;
}
/* Put text into an element using the pixel font (falls back to normal text). */
function setPx(el, text, bold = el?.dataset?.pxBold === '1') {
  if (!el) return;
  text = String(text ?? '');
  el.dataset.txt = text;
  el.setAttribute('aria-label', text);
  const svg = text === '' ? '' : pxSVG(text, bold);
  if (svg === null) { el.classList.add('pxfallback'); el.textContent = text; }
  else { el.classList.remove('pxfallback'); el.innerHTML = svg; }
}
/* Static labels marked data-px in the page. */
function setupPixelText() {
  $$('[data-px]').forEach(el => setPx(el, tr(el.dataset.px || el.textContent)));
}

/* ------------------------------------------------------------------ resizable windows, columns, sidebar
   Library, Now Playing, Artist: drag the right edge, bottom edge or bottom-right corner.
   Playlist: drag its bottom-right corner (classic style). Main and EQ keep their fixed classic
   size (use Size in the menu). Sizes are remembered; Settings > Reset puts everything back. */
const RESIZABLE = { lib: [480, 300], lyr: [260, 280], art: [340, 320], md: [320, 240], chat: [260, 180] };
function applySizes() {
  const sz = LS.get('sizes', {});
  for (const k of Object.keys(RESIZABLE)) {
    const el = winEl(k);
    if (sz[k]) { el.style.width = sz[k][0] + 'px'; el.style.height = sz[k][1] + 'px'; }
  }
  if (sz.pl) { $('#w-pl .zoom').style.width = sz.pl[0] + 'px'; $('#pllist').style.height = sz.pl[1] + 'px'; }
  if (sz.qu) { $('#w-qu .zoom').style.width = sz.qu[0] + 'px'; $('#qu-list').style.height = sz.qu[1] + 'px'; }
  if (sz.eq) { $('#w-eq .zoom').style.width = sz.eq[0] + 'px'; $('#upn-list').style.height = sz.eq[1] + 'px'; }
  if (sz.vz) { $('#w-vz .zoom').style.width = sz.vz[0] + 'px'; $('#vz-cv').style.height = sz.vz[1] + 'px'; }
  const tw = LS.get('treeW'); if (tw) $('.treecol').style.width = tw + 'px';
}
function saveSize(k, w, h) { const sz = LS.get('sizes', {}); sz[k] = [Math.round(w), Math.round(h)]; LS.set('sizes', sz); markMoved(k); }
function dragResize(handle, onMove, onDone) {
  handle.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    handle.setPointerCapture(e.pointerId);
    const sx = e.clientX, sy = e.clientY;
    const move = ev => onMove(ev.clientX - sx, ev.clientY - sy);
    const up = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); onDone?.(); savePos(); };
    onMove.start?.();
    handle.addEventListener('pointermove', move); handle.addEventListener('pointerup', up);
  });
}
/* Snap a dragged resize edge to the edges of the other windows (and the monitor edges),
   with the same 10px magnetism dragging a window already has, so bottoms and sides line
   up exactly instead of a few pixels off. w/h are the proposed outer size of el; only the
   edges being dragged (dir) snap. Returns the adjusted [w, h]. */
function snapResize(el, w, h, dir, minW, minH) {
  const SN = 10, x = el.offsetLeft, y = el.offsetTop;
  const others = $$('.win').filter(o => o !== el && !o.classList.contains('hidden'));
  if (dir.includes('r')) {
    const cands = [...others.flatMap(o => [o.offsetLeft, o.offsetLeft + o.offsetWidth]), ...displays().map(d => d.x + d.w)];
    for (const c of cands) if (Math.abs(x + w - c) < SN && c - x >= minW) { w = c - x; break; }
  }
  if (dir.includes('b')) {
    const cands = [...others.flatMap(o => [o.offsetTop, o.offsetTop + o.offsetHeight]), ...displays().map(d => d.y + d.h)];
    for (const c of cands) if (Math.abs(y + h - c) < SN && c - y >= minH) { h = c - y; break; }
  }
  return [w, h];
}
function setupResizing() {
  for (const [k, [minW, minH]] of Object.entries(RESIZABLE)) {
    const el = winEl(k);
    for (const dir of ['r', 'b', 'rb']) {
      const h = document.createElement('div');
      h.className = 'rz rz-' + dir; el.appendChild(h);
      let w0, h0;
      const mv = (dx, dy) => {
        const [w, h] = snapResize(el, Math.max(minW, w0 + dx), Math.max(minH, h0 + dy), dir, minW, minH);
        if (dir.includes('r')) el.style.width = w + 'px';
        if (dir.includes('b')) el.style.height = h + 'px';
        if (k === 'lyr' && LYR.lines) padLyrics();
      };
      mv.start = () => { w0 = el.offsetWidth; h0 = el.offsetHeight; };
      dragResize(h, mv, () => { saveSize(k, el.offsetWidth, el.offsetHeight); if (k === 'lyr') LYR.cur = -2; });
    }
  }
  // the classic grips size in drawn pixels (the window is zoomed); convert to the outer
  // size, snap that, and convert back, so their edges magnetise like the other windows'
  const snapGrip = (el, w, h, w0, h0, ow0, oh0, k, minW, minH) => {
    const [ow, oh] = snapResize(el, ow0 + (w - w0) * k, oh0 + (h - h0) * k, 'rb',
      ow0 + (minW - w0) * k, oh0 + (minH - h0) * k);
    return [Math.round(w0 + (ow - ow0) / k), Math.round(h0 + (oh - oh0) / k)];
  };
  // playlist: classic grip in the bottom-right corner; sizes in drawn pixels (the window is zoomed)
  const z = $('#w-pl .zoom'), list = $('#pllist');
  const grip = document.createElement('div'); grip.className = 'plgrip'; grip.title = 'Drag to resize'; z.appendChild(grip);
  let pw0, ph0, pow0, poh0;
  const pmv = (dx, dy) => {
    const k = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--z')) || 1;
    const [w, h] = snapGrip(winEl('pl'), Math.max(275, pw0 + dx / k), Math.max(58, ph0 + dy / k),
      pw0, ph0, pow0, poh0, k, 275, 58);
    z.style.width = w + 'px';
    list.style.height = h + 'px';
  };
  pmv.start = () => { pw0 = z.offsetWidth; ph0 = list.offsetHeight; pow0 = winEl('pl').offsetWidth; poh0 = winEl('pl').offsetHeight; };
  dragResize(grip, pmv, () => saveSize('pl', z.offsetWidth, list.offsetHeight));
  // the player: the same grip in its corner scales Soranix (like Size in the menu, but any size):
  // every window grows with it and keeps its place next to the player, so docked windows stay
  // docked. Let go near Normal / Medium / Large / 4x and it snaps to that crisp size.
  const mz = $('#w-main .zoom');
  const mgrip = document.createElement('div'); mgrip.className = 'plgrip maingrip'; mgrip.title = 'Drag to resize the player'; mz.appendChild(mgrip);
  const zNow = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--z')) || 1;
  let zb = null;
  const zApply = z => {
    const k = z / zb.z;
    for (const [w, l, t] of zb.wins) { w.style.left = Math.round(zb.ax + (l - zb.ax) * k) + 'px'; w.style.top = Math.round(zb.ay + (t - zb.ay) * k) + 'px'; }
    document.documentElement.style.setProperty('--z', z);
  };
  const mmv = (dx, dy) => {
    const r = Math.max((zb.w + dx) / zb.w, (zb.h + dy) / zb.h);
    zb.cur = Math.min(crispZoom(5), Math.max(crispZoom(1), +(zb.z * r).toFixed(4)));
    zApply(zb.cur);
  };
  mmv.start = () => {
    const m = winEl('main');
    zb = { z: zNow(), ax: m.offsetLeft, ay: m.offsetTop, w: mz.offsetWidth * zNow(), h: mz.offsetHeight * zNow(),
      wins: WINS.map(k => winEl(k)).filter(Boolean).map(w => [w, parseFloat(w.style.left) || w.offsetLeft, parseFloat(w.style.top) || w.offsetTop]) };
    zb.cur = zb.z;
  };
  dragResize(mgrip, mmv, () => {
    if (!zb) return;
    const near = [1, 2, 3, 4, 5].map(crispZoom).find(c => Math.abs(zb.cur - c) / c < 0.04);
    if (near) zApply(near);
    const z = near || zb.cur;
    LS.set('zoom', z); zb = null;
    if (![1, 2, 3].some(k => Math.abs(z - crispZoom(k)) < 0.01)) LS.set('zoomCustom', z);   // (Size > Custom in the menu)
    keepVisible(); updateClutter(); reportPlayer();
    showMsg(near ? 'SIZE: ' + ({ 1: 'NORMAL', 2: 'MEDIUM', 3: 'LARGE', 4: '4X', 5: '5X' })[Math.round(near * (window.devicePixelRatio || 1) / pxUnit())] : 'SIZE: CUSTOM ' + zoomPct(z) + '%', 1200);
  });
  // queue and Up Next: same classic grip
  for (const [win, sel] of [['qu', '#qu-list'], ['eq', '#upn-list']]) {
    const qz = $(`#w-${win} .zoom`), ql = $(sel);
    const qg = document.createElement('div'); qg.className = 'plgrip'; qg.title = 'Drag to resize'; qz.appendChild(qg);
    let qw0, qh0, qow0, qoh0;
    const qmv = (dx, dy) => {
      const k = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--z')) || 1;
      const [w, h] = snapGrip(winEl(win), Math.max(275, qw0 + dx / k), Math.max(33, qh0 + dy / k),
        qw0, qh0, qow0, qoh0, k, 275, 33);
      qz.style.width = w + 'px';
      ql.style.height = h + 'px';
    };
    qmv.start = () => { qw0 = qz.offsetWidth; qh0 = ql.offsetHeight; qow0 = winEl(win).offsetWidth; qoh0 = winEl(win).offsetHeight; };
    dragResize(qg, qmv, () => saveSize(win, qz.offsetWidth, ql.offsetHeight));
  }
  // Visualizer: same grip, any size
  {
    const vz = $('#w-vz .zoom'), vc = $('#vz-cv');
    const vg = document.createElement('div'); vg.className = 'plgrip'; vg.title = 'Drag to resize'; vz.appendChild(vg);
    let vw0, vh0, vow0, voh0;
    const vmv = (dx, dy) => {
      const k = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--z')) || 1;
      const [w, h] = snapGrip(winEl('vz'), Math.max(200, vw0 + dx / k), Math.max(40, vh0 + dy / k),
        vw0, vh0, vow0, voh0, k, 200, 40);
      vz.style.width = w + 'px';
      vc.style.height = h + 'px';
    };
    vmv.start = () => { vw0 = vz.offsetWidth; vh0 = vc.offsetHeight; vow0 = winEl('vz').offsetWidth; voh0 = winEl('vz').offsetHeight; };
    dragResize(vg, vmv, () => saveSize('vz', vz.offsetWidth, vc.offsetHeight));
  }
  // library sidebar divider
  const split = $('#libsplit'), tree = $('.treecol');
  let tw0;
  const smv = dx => { tree.style.width = Math.min(420, Math.max(140, tw0 + dx)) + 'px'; };
  smv.start = () => { tw0 = tree.offsetWidth; };
  dragResize(split, smv, () => LS.set('treeW', tree.offsetWidth));
  applySizes();
}
function resetWindows() {
  LS.del('sizes'); LS.del('moved'); LS.del('pos');
  for (const k of Object.keys(RESIZABLE)) { winEl(k).style.width = ''; winEl(k).style.height = ''; }
  $('#w-pl .zoom').style.width = ''; $('#pllist').style.height = '';
  $('#w-qu .zoom').style.width = ''; $('#qu-list').style.height = '';
  $('#w-eq .zoom').style.width = ''; $('#upn-list').style.height = '';
  layoutDefault();
  if (isShown('lyr')) placeLyrics();
  if (isShown('art')) placeArtistWin();
  if (LYR.lines) { padLyrics(); LYR.cur = -2; }
  showMsg('WINDOWS RESET TO DEFAULT', 2000);
}
/* table columns: drag the little grip at the right edge of a column header */
function applyColWidths(kind) {
  const ths = $$('#grid thead th');
  let saved = LS.get('cols', {})[kind];
  // the number column also holds a cover: widths saved before that borrow the room from the title
  if (kind === 'track' && saved?.length > 1 && rowArt()) { saved = saved.slice(); const d = Math.max(0, 64 - saved[0]); saved[0] += d; saved[1] = Math.max(80, saved[1] - d); }
  const table = $('#grid');
  if (saved && saved.length === ths.length) {
    ths.forEach((th, i) => { th.style.width = saved[i] + 'px'; });
    table.style.width = saved.reduce((a, b) => a + b, 0) + 'px';
  } else { ths.forEach(th => { th.style.width = ''; }); table.style.width = ''; }
  ths.forEach((th, i) => {
    const g = th.querySelector('.colrz'); if (!g) return;
    let widths;
    const mv = dx => {
      widths[i] = Math.max(30, widths.start[i] + dx);
      ths.forEach((t, j) => { t.style.width = widths[j] + 'px'; });
      table.style.width = widths.reduce((a, b) => a + b, 0) + 'px';
    };
    mv.start = () => { widths = ths.map(t => t.offsetWidth); widths.start = widths.slice(); };
    dragResize(g, mv, () => {
      const all = LS.get('cols', {}); all[kind] = widths.slice(0, ths.length); LS.set('cols', all);
    });
  });
}
function resetColumns() { LS.del('cols'); if (L.view) renderView(); showMsg('COLUMN WIDTHS RESET', 1500); }

/* ------------------------------------------------------------------ docking
   Windows count as docked when they touch edge to edge (a pixel or two of slack) and overlap
   along that edge. The group is every window reachable from the start window that way. */
function touching(a, b, slack = 2) {
  const A = rectOf(a), B = rectOf(b);
  const overlapY = Math.min(A.y + A.h, B.y + B.h) - Math.max(A.y, B.y) > slack;
  const overlapX = Math.min(A.x + A.w, B.x + B.w) - Math.max(A.x, B.x) > slack;
  const nearX = Math.abs(A.x + A.w - B.x) <= slack || Math.abs(B.x + B.w - A.x) <= slack;
  const nearY = Math.abs(A.y + A.h - B.y) <= slack || Math.abs(B.y + B.h - A.y) <= slack;
  return (nearX && overlapY) || (nearY && overlapX);
}
function dockedGroup(start) {
  const all = $$('.win').filter(o => !o.classList.contains('hidden'));
  const group = [start];
  for (let i = 0; i < group.length; i++)
    for (const o of all) if (!group.includes(o) && touching(group[i], o)) group.push(o);
  return group;
}

/* ------------------------------------------------------------------ About box */
/* About Soranix: tabs like the classic About box. Soranix (what it is, tips), Credits, Keyboard
   shortcuts, and Version history (every release's notes, from versions.js; pick a version, or
   search all of them). */
const ABOUT_TEXT = [
  'A classic-style desktop music player for Spotify, YouTube Music and SoundCloud.',
  '',
  'UNOFFICIAL SOFTWARE',
  'Soranix is an unofficial, fan-made project for personal use. It is not made, endorsed or supported by Spotify, YouTube or SoundCloud. "Spotify" is a trademark of Spotify AB.',
  '',
  'WHAT YOU NEED',
  '- Spotify: a Spotify Premium account (needed for playback through Spotify\'s Web Playback SDK), and your own Spotify developer app (Client ID), since Spotify only allows a handful of users per app in development mode',
  '- YouTube Music and SoundCloud: just sign in (both are still tests)',
  '',
  'TIPS',
  '- Drag a window next to another to dock it; dragging the main player\'s title bar moves everything docked to it',
  '- The logo button (bottom right) switches between Spotify, YouTube Music and SoundCloud',
  '- Right-click songs and playlists for more options',
  '- Click the time display to switch elapsed / remaining; click the visualizer to change its style',
  '- Library, Now Playing, Artist and Playlist windows can be resized; columns too',
  '- Main menu > Skins: classic Winamp skins (.wsz)',
  '- More MilkDrop presets: right-click MilkDrop > MilkDrop presets > Get more presets (or drop a Butterchurn .json preset on Soranix)',
  '- Menu > Settings resets window positions, sizes and column widths',
  '',
  'GOOD TO KNOW',
  '- Balance really pans Soranix\'s sound (left / right) through Windows',
  '- Up Next (the UP button in the library) shows what plays next: double-click a song to jump to it',
  '- Spotify limits how many requests an app may make, so Soranix keeps copies of your playlists and lists on this PC and asks Spotify as rarely as it can. If Spotify asks to wait, saved copies keep working',
  '- Updates: Soranix checks for new versions and asks before installing (Settings > Check for updates)',
  '- Windows media controls, media keys and the taskbar preview buttons control Soranix too',
  '- Your login and settings are stored only on this PC. Troubleshooting log: %APPDATA%\\Soranix\\soranix.log',
].join('\n');
const ABOUT_CREDITS = [
  'MUSIC',
  'Spotify: Spotify Web API and Web Playback SDK',
  'YouTube Music and SoundCloud: played through their own web players',
  '',
  'LYRICS',
  'LRCLIB (lrclib.net), and NetEase for Smart lyrics',
  '',
  'MORE',
  'Artist info: MusicBrainz and Wikipedia',
  'Download songs: yt-dlp (Unlicense) and ffmpeg (GPL), fetched on first use from their GitHub releases',
  'Similar music: Deezer (related artists)',
  'Visualizer: Butterchurn and its preset collection (MilkDrop presets by their many authors)',
  'Skins: the classic Winamp 2 skin format (.wsz); many at the Winamp Skin Museum (skins.webamp.org)',
  'Desktop app: Electron (castLabs build with Widevine)',
  '',
  'CONTRIBUTORS',
  'nowimhere3: MilkDrop fullscreen across two screens',
  '',
  'github.com/mixooo/Soranix',
].join('\n');
// [keys, what they do]; a string alone is a heading
const ABOUT_KEYS = [
  'Playing',
  ['Space', 'Play / pause'],
  ['Z  X  C  V  B', 'Previous, play, pause, stop, next (the classic keys)'],
  ['Ctrl+Right / Ctrl+Left', 'Next / previous song'],
  ['Right / Left', 'Seek 5 seconds forward / back'],
  ['Up / Down', 'Volume up / down (or the mouse wheel over the player)'],
  ['Ctrl+Up / Ctrl+Down', 'Volume up / down'],
  ['Ctrl+Shift+Down', 'Mute'],
  ['S or Ctrl+S', 'Shuffle'],
  ['R or Ctrl+R', 'Repeat'],
  ['L', 'Eject: open your library'],
  ['Ctrl+V', 'Play a copied Spotify, YouTube Music or SoundCloud link'],
  'Windows and search',
  ['Ctrl+K or Ctrl+L', 'Search the music service'],
  ['Ctrl+F', 'Search inside the open playlist or list'],
  ['Alt+Left / Alt+Right', 'Library: back / forward'],
  ['Ctrl+N', 'New playlist'],
  ['Ctrl+P', 'Settings'],
  ['Ctrl+M', 'Mini mode (and back to the full player)'],
  ['Alt+G', 'Equalizer window'],
  ['Esc', 'Close a menu or pop-up; leave MilkDrop fullscreen'],
  ['Double-click a title bar', 'Roll the window up into its title bar (shade) and back'],
  'Playlist window',
  ['Enter', 'Play the selected song'],
  ['Del', 'Remove the selected songs'],
  ['Ctrl+A', 'Select all'],
  'MilkDrop',
  ['Double-click the picture', 'Fullscreen / back'],
  'Global hotkeys (Settings > Global hotkeys, also work in games)',
  ['Ctrl+Alt+Space', 'Play / pause (or Ctrl+Alt+P / Ctrl+Alt+Home if Space is taken)'],
  ['Ctrl+Alt+Right / Ctrl+Alt+Left', 'Next / previous song'],
  ['Ctrl+Alt+Up / Ctrl+Alt+Down', 'Volume up / down'],
  'While you type in a box, keys go to the box (Ctrl+K / L / F just jump to search)',
];
// release notes (a little Markdown) as HTML; `mark` highlights a search word
function aboutNotes(md, mark) {
  const hi = s => !mark ? s : s.replace(new RegExp('(' + mark.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi'), '<mark>$1</mark>');
  const inline = s => hi(esc(s)).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  let html = '', list = false, fence = false;
  for (const raw of String(md || '').split('\n')) {
    const l = raw.trimEnd();
    if (/^\s*```/.test(l)) { fence = !fence; continue; }
    if (fence || /^\s*>\s*\[!/.test(l) || /^\s*\|/.test(l)) continue;
    const li = l.match(/^\s*[-*]\s+(.*)/);
    if (li) { if (!list) { html += '<ul>'; list = true; } html += `<li>${inline(li[1])}</li>`; continue; }
    if (list) { html += '</ul>'; list = false; }
    const h = l.match(/^#{1,4}\s+(.*)/), b = l.match(/^\*\*(.+)\*\*$/);
    if (h || b) html += `<h4>${inline((h || b)[1])}</h4>`;
    else if (l.trim()) html += `<p>${inline(l.replace(/^\s*>\s?/, ''))}</p>`;
  }
  return html + (list ? '</ul>' : '');
}
async function showAbout(tab = 'about') {
  const ver = APP_VERSION || (await window.desktop?.appVersion?.().catch(() => '')) || '';
  $('.dlg-back .about-dlg')?.closest('.dlg-back')?.remove();
  closeMenus();
  const back = document.createElement('div');
  back.className = 'dlg-back';
  const d = (isShown('main') && displayOf(winEl('main'))) || primaryDisplay();
  Object.assign(back.style, { inset: 'auto', left: d.x + 'px', top: d.y + 'px', width: d.w + 'px', height: d.h + 'px' });
  const vers = typeof VERSIONS !== 'undefined' ? VERSIONS : [];
  const day = s => new Date(s + 'T12:00:00').toLocaleDateString(window.I18n?.language || navigator.language || 'en', { month: 'short', day: 'numeric', year: 'numeric' });
  const textBox = t => t.split('\n').map(l => /^[A-Z][A-Z ]+$/.test(l) ? `<h4>${esc(l)}</h4>` : l ? `<p>${esc(l)}</p>` : '').join('');
  back.innerHTML =
    `<div class="win dlg wide active about-dlg" role="dialog" aria-label="About Soranix">` +
    `<div class="title"><span class="ridge"></span><span class="tname">ABOUT SORANIX</span><span class="ridge"></span><span class="tbtn" data-x title="Close">&times;</span></div>` +
    `<div class="dlg-body">` +
    `<div class="about-tabs" role="tablist">${[['about', 'Soranix'], ['credits', 'Credits'], ['keys', 'Keyboard shortcuts'], ['history', 'Version history']]
      .map(([k, n]) => `<button class="about-tab" role="tab" data-tab="${k}">${n}</button>`).join('')}</div>` +
    `<div class="about-page" data-page="about"><div class="about-ver">SORANIX ${esc(ver)}</div><div class="about-box">${textBox(ABOUT_TEXT)}</div></div>` +
    `<div class="about-page" data-page="credits"><div class="about-box">${textBox(ABOUT_CREDITS)}</div></div>` +
    `<div class="about-page" data-page="keys"><div class="about-box about-keys"><table>${ABOUT_KEYS.map(k => typeof k === 'string'
      ? `<tr class="kh"><td colspan="2">${esc(k)}</td></tr>` : `<tr><td>${esc(k[0])}</td><td>${esc(k[1])}</td></tr>`).join('')}</table></div></div>` +
    `<div class="about-page" data-page="history">` +
    `<div class="about-hbar"><select data-v>${vers.map((x, i) => `<option value="${i}">Soranix ${esc(x.v)}${x.v === ver ? ' (this one)' : ''}</option>`).join('')}</select>` +
    `<span class="about-date"></span><span class="lyrs-gap"></span><input data-find placeholder="Search..." spellcheck="false"><button class="btn" data-findgo>Search</button></div>` +
    `<div class="about-box about-notes"></div></div>` +
    `<div class="dlg-btns"><button class="btn" data-gh title="All releases on GitHub">Releases on GitHub</button><span class="lyrs-gap"></span><button class="btn" data-c>Close</button></div>` +
    `</div></div>`;
  $('#desktop').appendChild(back);
  const active = floatDlg(back);
  const close = () => { back.remove(); removeEventListener('keydown', keys, true); };
  const keys = e => { if (!active()) return; if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
  addEventListener('keydown', keys, true);
  const show = k => {
    for (const b of $$('.about-tab', back)) b.classList.toggle('on', b.dataset.tab === k);
    for (const p of $$('.about-page', back)) p.hidden = p.dataset.page !== k;
  };
  for (const b of $$('.about-tab', back)) b.onclick = () => show(b.dataset.tab);
  // version history: the version picked, its date and notes (a search word highlighted)
  const sel = $('[data-v]', back), notes = $('.about-notes', back), find = $('[data-find]', back);
  let term = '';
  const pick = i => {
    const x = vers[i]; if (!x) { notes.innerHTML = '<p>No version history in this copy.</p>'; return; }
    sel.value = String(i);
    $('.about-date', back).textContent = 'Released: ' + day(x.date);
    notes.innerHTML = aboutNotes(x.notes, term); notes.scrollTop = 0;
    notes.querySelector('mark')?.scrollIntoView({ block: 'center' });
  };
  sel.onchange = () => pick(+sel.value);
  // Search: the next version (after the one showing, going back in time) that mentions the words
  const search = () => {
    term = find.value.trim();
    if (!term) return pick(+sel.value);
    const n = vers.length, from = +sel.value, low = term.toLowerCase();
    for (let s = 1; s <= n; s++) {
      const i = (from + s) % n;
      if ((vers[i].notes + ' ' + vers[i].v).toLowerCase().includes(low)) return pick(i);
    }
    showMsg('NOT IN THE VERSION HISTORY: ' + term.toUpperCase(), 2000);
  };
  $('[data-findgo]', back).onclick = search;
  find.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); search(); } };
  $('[data-gh]', back).onclick = () => window.open('https://github.com/mixooo/Soranix/releases', '_blank');
  $('[data-c]', back).onclick = close;
  $('[data-x]', back).onclick = close;
  pick(Math.max(0, vers.findIndex(x => x.v === ver)));
  show(tab);
}

/* ------------------------------------------------------------------ real sound for the visualizers
   The desktop app listens only to Soranix's own sound, never to other apps: this page (Spotify's
   player and SoundCloud play here) and, while YouTube Music plays, the hidden YouTube Music
   window (see capture-target in main.js). Both go into one analyser, locally. If nothing can be
   heard, the visualizers fall back to the simulated beat. */
const AUD = { ctx: null, src: null, mix: null, an: null, freq: null, time: null, start: null, ok: false, heardAt: 0, srcs: {}, busy: {} };
// listen to one of Soranix's windows: 'page' or 'ytm'
async function audioListen(which) {
  if (AUD.srcs[which] || AUD.busy[which]) return !!AUD.srcs[which];
  AUD.busy[which] = true;
  try {
    // the sound as it is: in stereo and without the voice-call filters (echo cancelling, noise
    // suppression and automatic loudness, on by default, bend music out of shape)
    const raw = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 };
    const ask = async audio => { await window.desktop.captureTarget?.(which); return navigator.mediaDevices.getDisplayMedia({ video: true, audio }); };
    const stream = await ask(raw).catch(() => ask(true));
    for (const t of stream.getAudioTracks()) await t.applyConstraints(raw).catch(() => {});
    stream.getVideoTracks().forEach(t => t.stop()); // only the sound is used
    const tracks = stream.getAudioTracks();
    if (!tracks.length) throw new Error('no sound track');
    const src = AUD.ctx.createMediaStreamSource(new MediaStream(tracks));
    src.connect(AUD.mix); // analysed only, never played back
    AUD.srcs[which] = src;
    // the window closed (YouTube Music's is closed when not needed): listened to again when it's back
    tracks[0].addEventListener('ended', () => { if (AUD.srcs[which] === src) { src.disconnect(); delete AUD.srcs[which]; } });
    console.log('[audio] listening to Soranix sound only:', which);
  } catch (e) { console.log(`[audio] could not listen to ${which}:`, e.message); }
  AUD.busy[which] = false;
  return !!AUD.srcs[which];
}
// The first call starts listening; a call while that one is still going (MilkDrop reopened at
// startup) waits for the same answer, instead of getting "no" and the simulated beat for good.
function startAudioCapture() { return AUD.start ||= audioStart(); }
async function audioStart() {
  if (!window.desktop?.captureTarget || !navigator.mediaDevices?.getDisplayMedia) return false;
  AUD.ctx = new AudioContext();
  // every window's sound goes into one node (AUD.src), which the analyser, MilkDrop and the lyrics listener use
  AUD.mix = AUD.ctx.createGain();
  AUD.an = AUD.ctx.createAnalyser(); AUD.an.fftSize = 2048; AUD.an.smoothingTimeConstant = 0.55;
  AUD.mix.connect(AUD.an);
  AUD.freq = new Uint8Array(AUD.an.frequencyBinCount); AUD.time = new Uint8Array(AUD.an.fftSize);
  AUD.ok = await audioListen('page');
  if (AUD.ok) AUD.src = AUD.mix;
  // YouTube Music plays in its own window: listened to as well while it's the service
  setInterval(() => { if (AUD.ok && YT.on && YT.svc === 'ytm' && !AUD.srcs.ytm) audioListen('ytm'); }, 3000);
  return AUD.ok;
}
/* true while the capture actually hears something (checked a few times a second) */
function audioLive() {
  if (!AUD.ok) return false;
  AUD.an.getByteTimeDomainData(AUD.time);
  let peak = 0;
  for (let i = 0; i < AUD.time.length; i += 8) peak = Math.max(peak, Math.abs(AUD.time[i] - 128));
  if (peak > 2) AUD.heardAt = performance.now();
  return performance.now() - AUD.heardAt < 1500;
}
function drawRealVis(c, W, H) {
  if (S.visMode === 2) return;
  if (S.visMode === 1) {
    for (let x = 0; x < W; x++) {
      const v = (AUD.time[Math.floor(x / W * AUD.time.length)] - 128) / 128, y = Math.round(H / 2 + v * (H / 2 - 1));
      c.fillStyle = visOscColor(y, H); c.fillRect(x, y, 1, 1);
    }
    return;
  }
  AUD.an.getByteFrequencyData(AUD.freq);
  const N = 19, bins = AUD.freq.length, lo = 2, hi = Math.floor(bins * 0.7);
  for (let i = 0; i < N; i++) {
    // log-spaced bands, bass on the left like the classic analyser
    const a = Math.floor(lo * Math.pow(hi / lo, i / N)), b = Math.max(a + 1, Math.floor(lo * Math.pow(hi / lo, (i + 1) / N)));
    let m = 0; for (let k = a; k < b; k++) m = Math.max(m, AUD.freq[k]);
    const target = Math.min(1, m / 230);
    vis.bars[i] = target > vis.bars[i] ? target : Math.max(0, vis.bars[i] - 0.06);
    vis.peaks[i] = vis.bars[i] > vis.peaks[i] ? vis.bars[i] : Math.max(0, vis.peaks[i] - 0.012);
    const bh = Math.round(vis.bars[i] * H), x = i * 4;
    for (let y = 0; y < bh; y++) { c.fillStyle = visBarColor(y, H); c.fillRect(x, H - 1 - y, 3, 1); }
    if (vis.peaks[i] > 0.02) { c.fillStyle = visPeakColor(); c.fillRect(x, H - 1 - Math.round(vis.peaks[i] * (H - 1)), 3, 1); }
  }
}
if (window.desktop) setTimeout(() => startAudioCapture(), 1500);

/* ------------------------------------------------------------------ MilkDrop (Butterchurn)
   Butterchurn is an open-source WebGL remake of MilkDrop that runs the original presets. */
const MD = {
  vis: null, presets: null, names: [], idx: 0, auto: LS.get('mdAuto', true), autoAt: 0,
  raf: 0, size: '', maxTexture: 0, fake: null, fullscreen: null, spanPair: null, hintTimer: 0,
  builtin: null, mine: new Set(), onlyMine: LS.get('mdOnlyMine', false), onlyFavs: LS.get('mdOnlyFavs', false),   // (presets: Soranix's own / yours, see mdNames)
};
function loadScript(src) {
  return new Promise((res, rej) => {
    if ([...document.scripts].some(s => s.src.endsWith(src))) return res();
    const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = () => rej(new Error('could not load ' + src));
    document.head.appendChild(s);
  });
}
/* Without real sound, feed MilkDrop a silent made-up beat so it still moves with the music. */
function fakeAudio(ctx) {
  const buf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate), d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  const noise = ctx.createBufferSource(); noise.buffer = buf; noise.loop = true;
  const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 900;
  const g = ctx.createGain(); g.gain.value = 0;
  noise.connect(lp); lp.connect(g); noise.start();
  setInterval(() => {
    const playing = S.track && !S.paused && !S.stopped, t = performance.now() / 1000;
    const beat = Math.exp(-((t * 1000) % 500) / 120);
    g.gain.setTargetAtTime(playing ? 0.25 + beat * 0.75 : 0, ctx.currentTime, 0.02);
  }, 30);
  return g;
}
/* ---- More MilkDrop presets: your own, in the Presets folder (%APPDATA%/Soranix/Presets).
   Get presets downloads them from Butterchurn's preset collection (butterchurn-presets on npm, MIT,
   through the jsDelivr CDN; Soranix ships 245 of its presets, the collection has about 1,750); or
   load a Butterchurn .json preset file, or drop one on Soranix. Classic .milk files need converting
   to .json first. */
const MD_PACK = 'butterchurn-presets@2.4.7';
const MD_CDN = `https://cdn.jsdelivr.net/npm/${MD_PACK}/presets/converted/`;
/* Butterchurn runs a preset's equations as JavaScript, so every preset that didn't come with
   Soranix is rebuilt before it's used: only numbers in its settings, its shaders as text (they run
   on the graphics card, not as JavaScript), and its equations checked word by word: MilkDrop math
   only (a.<variable>, numbers, operators, Math and Butterchurn's own functions, called right away),
   with every [index] made a number, so an equation can't reach anything but the visualizer's own
   numbers. All 1,752 of the collection's presets that pass compute the same as before. */
const MD_MATH = new Set(['sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'abs', 'floor', 'ceil', 'round', 'min', 'max', 'exp', 'log', 'sqrt', 'pow', 'sign', 'trunc']);
const MD_FUNS = new Set(['div', 'sqrt', 'sqr', 'pow', 'mod', 'above', 'below', 'equal', 'bnot', 'band', 'bor', 'bitand', 'bitor', 'sigmoid', 'sign', 'rand', 'randint', 'log10']);
const MD_WORDS = new Set(['var', 'for', 'do', 'while', 'if', 'else']);
const mdBadName = n => /^__/.test(n) || n in Object.prototype || n === 'prototype';
function mdCleanEq(src, where) {
  if (src == null || src === '') return '';
  if (typeof src !== 'string' || src.length > 200000) throw new Error(where + ': not text');
  const re = /\s+|(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)|([A-Za-z_$][\w$]*)|("[A-Za-z_$][\w$]*"|'[A-Za-z_$][\w$]*')|(>>>=?|>>=?|<<=?|===?|!==?|&&|\|\||\+\+|--|[-+*\/%&|^]=?|[<>]=?|[!~?:;,.(){}\[\]=])/y;
  const toks = [];
  for (let m; re.lastIndex < src.length;) {
    const at = re.lastIndex;
    if (!(m = re.exec(src))) throw new Error(`${where}: "${src.slice(at, at + 12)}" isn't MilkDrop math`);
    if (m[1]) toks.push({ t: 'num', v: m[1] });
    else if (m[2]) toks.push({ t: 'id', v: m[2] });
    else if (m[3]) toks.push({ t: 'str', v: '"' + m[3].slice(1, -1) + '"' });   // (a['x'] from .milk files: written a["x"])
    else if (m[4]) toks.push({ t: 'op', v: m[4] });
  }
  const out = [], stack = [], at = i => toks[i] || {};
  // the .milk converter writes some if-branches as (function(){ ...; return x; })(): allowed in
  // exactly that shape, run on the spot (its body is checked like the rest)
  let depth = 0, callNext = false;
  const iife = [];
  for (let i = 0; i < toks.length; i++) {
    const k = toks[i], p = at(i - 1), n = at(i + 1);
    if (callNext && !(k.v === '(' && n.v === ')')) throw new Error(where + ': a function not run on the spot');
    if (k.t === 'num') { out.push(k.v); continue; }
    if (k.t === 'str') {
      // only a["name"] (how the converter writes a.var / a.in / a.const)
      if (!(p.v === '[' && at(i - 2).v === 'a' && n.v === ']') || mdBadName(k.v.slice(1, -1))) throw new Error(where + ': text in an equation');
      out.push(k.v); continue;
    }
    if (k.t === 'id') {
      if (p.v === '.') {
        const owner = at(i - 2).v;
        if (owner === 'a') { if (mdBadName(k.v)) throw new Error(`${where}: a.${k.v} isn't allowed`); out.push(k.v); continue; }
        if (owner === 'Math' && MD_MATH.has(k.v) && n.v === '(') { out.push(k.v); continue; }
        throw new Error(`${where}: .${k.v} isn't allowed`);
      }
      if (k.v === 'a') { if (n.v !== '.' && n.v !== '[') throw new Error(where + ': a used on its own'); out.push(k.v); continue; }
      if (k.v === 'Math') { if (n.v !== '.') throw new Error(where + ': Math used on its own'); out.push(k.v); continue; }
      if (MD_FUNS.has(k.v)) { if (n.v !== '(') throw new Error(`${where}: ${k.v} used without calling it`); out.push(k.v); continue; }
      if (MD_WORDS.has(k.v)) { out.push(k.v); continue; }
      if (k.v === 'function') {
        if (!(p.v === '(' && n.v === '(' && at(i + 2).v === ')' && at(i + 3).v === '{')) throw new Error(where + ': functions only as (function(){...})()');
        iife.push(depth); out.push(k.v); continue;
      }
      if (k.v === 'return') { if (!iife.length) throw new Error(where + ': return outside (function(){...})()'); out.push(k.v); continue; }
      // loop counters: b-e (the collection's presets), mdparser_idx1 / mdparser_count1... (.milk files converted here)
      if (/^([b-e]|mdparser_(?:idx|count)\d+)$/.test(k.v) && !(k.v in window)) { out.push(k.v); continue; }
      throw new Error(`${where}: "${k.v}" isn't MilkDrop math`);
    }
    if (k.v === '.') { if (!(p.v === 'a' || p.v === 'Math') || n.t !== 'id') throw new Error(where + ': . not after a or Math'); out.push('.'); continue; }
    if (k.v === '(') {
      if (callNext) { callNext = false; depth++; out.push('('); continue; }   // (function(){...}) ( ) : run on the spot
      // a call only right after Math.x or one of Butterchurn's functions (checked above)
      if ((p.t === 'id' && !MD_WORDS.has(p.v) && !MD_FUNS.has(p.v) && p.v !== 'function' && p.v !== 'return' &&!(at(i - 2).v === '.' && at(i - 3).v === 'Math')) || p.v === ')' || p.v === ']')
        throw new Error(where + ': calls only MilkDrop functions');
      depth++; out.push('('); continue;
    }
    if (k.v === ')') {
      depth--;
      if (iife.length && depth === iife[iife.length - 1] - 1) { iife.pop(); callNext = true; }
      out.push(')'); continue;
    }
    if (k.v === '[') {
      if (n.t === 'str') { stack.push(']'); out.push('['); continue; }
      // indexes only on a's variables (megabuf[i]), and always as a number
      if (!(p.t === 'id' && at(i - 2).v === '.' && at(i - 3).v === 'a') && p.v !== ']') throw new Error(where + ': [ ] only on a variable');
      stack.push(')]'); out.push('[+('); continue;
    }
    if (k.v === ']') { const s = stack.pop(); if (!s) throw new Error(where + ': unbalanced ]'); out.push(s); continue; }
    out.push(k.v);
  }
  if (stack.length || depth || iife.length || callNext) throw new Error(where + ': unbalanced ( ) or [ ]');
  const code = out.join(' ') + ';';   // (spaces: "- -.5" must not become "--.5")
  new Function('a', code + ' return a;');   // a syntax check only: compiled, not run
  return code;
}
function mdCleanVals(v, where) {
  const o = {};
  if (v == null) return o;
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error(where + ': settings are not a list');
  for (const [k, x] of Object.entries(v)) {
    if (x == null) continue;   // (the .milk converter leaves some empty)
    if (!/^[A-Za-z_]\w*$/.test(k) || mdBadName(k)) throw new Error(`${where}: setting ${k} isn't allowed`);
    if (typeof x === 'boolean') { o[k] = +x; continue; }
    if (typeof x !== 'number' || !Number.isFinite(x)) throw new Error(`${where}: setting ${k} isn't a number`);
    o[k] = x;
  }
  return o;
}
function mdClean(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p) || !p.baseVals) throw new Error('not a Butterchurn preset');
  const shader = (s, w) => { if (s == null) return ''; if (typeof s !== 'string' || s.length > 300000) throw new Error(w + ' shader is not text'); return s; };
  const list = (l, w) => { if (l == null) return []; if (!Array.isArray(l) || l.length > 16) throw new Error(w + ' is not a list'); return l; };
  return {
    baseVals: mdCleanVals(p.baseVals, 'settings'),
    init_eqs_str: mdCleanEq(p.init_eqs_str, 'init'),
    frame_eqs_str: mdCleanEq(p.frame_eqs_str, 'frame'),
    pixel_eqs_str: mdCleanEq(p.pixel_eqs_str, 'pixel'),
    warp: shader(p.warp, 'warp'),
    comp: shader(p.comp, 'comp'),
    shapes: list(p.shapes, 'shapes').map((s, i) => ({
      baseVals: mdCleanVals(s?.baseVals, 'shape ' + (i + 1)),
      init_eqs_str: mdCleanEq(s?.init_eqs_str, 'shape ' + (i + 1)),
      frame_eqs_str: mdCleanEq(s?.frame_eqs_str, 'shape ' + (i + 1)),
    })),
    waves: list(p.waves, 'waves').map((s, i) => ({
      baseVals: mdCleanVals(s?.baseVals, 'wave ' + (i + 1)),
      init_eqs_str: mdCleanEq(s?.init_eqs_str, 'wave ' + (i + 1)),
      frame_eqs_str: mdCleanEq(s?.frame_eqs_str, 'wave ' + (i + 1)),
      point_eqs_str: mdCleanEq(s?.point_eqs_str, 'wave ' + (i + 1)),
    })),
  };
}
// the presets MilkDrop goes through: Soranix's own and yours, only yours, or only your favorites
function mdNames() {
  const cur = MD.names[MD.idx];
  const mine = [...MD.mine], all = [...new Set([...Object.keys(MD.presets || {}), ...mine])];
  const favs = mdFavsHere();
  MD.names = (MD.onlyFavs && favs.length ? favs : MD.onlyMine && mine.length ? mine : all).sort((a, b) => a.localeCompare(b));
  const i = MD.names.indexOf(cur); MD.idx = i < 0 ? 0 : i;
}
/* Favorite presets: the ★ button in the MilkDrop bar (or F, or right-click > MilkDrop presets)
   marks the preset that's showing. Kept by name on this PC (LS mdFavs), so they last across
   restarts and updates; Soranix's own presets and yours alike. "Only my favorites" makes ◀ ▶,
   Random and Auto go through them only; the Favorites list jumps straight to one. */
const mdFavs = () => LS.get('mdFavs', []);
// (only the ones that are still there: a preset of yours removed from the folder drops out)
// (before MilkDrop has loaded its presets once, every favorite counts)
const mdFavsHere = () => (MD.presets ? mdFavs().filter(n => MD.mine.has(n) || MD.presets[n]) : mdFavs());
function mdFavMark() {
  const b = $('#md-fav'); if (!b) return;
  const n = MD.names[MD.idx], on = !!n && mdFavs().includes(n);
  b.classList.toggle('on', on); b.textContent = on ? '\u2605' : '\u2606';
  b.title = on ? 'A favorite: click to take it off your favorites (F)' : 'Add this preset to your favorites (F)';
}
function mdFav(name = MD.names[MD.idx], on = !mdFavs().includes(name)) {
  if (!name || !MD.vis) return;
  const list = mdFavs().filter(n => n !== name);
  if (on) list.push(name);
  LS.set('mdFavs', list);
  showMsg(on ? 'ADDED TO FAVORITES: ' + name.toUpperCase() : 'REMOVED FROM FAVORITES: ' + name.toUpperCase(), 1800);
  // the last favorite gone while only favorites play: back to every preset
  if (MD.onlyFavs && !mdFavsHere().length) { MD.onlyFavs = false; LS.set('mdOnlyFavs', false); }
  if (MD.presets) {
    const i = MD.idx; mdNames();
    // taken off while only favorites play: the next favorite comes on
    if (MD.names[MD.idx] !== name && MD.onlyFavs) mdPreset(Math.min(i, MD.names.length - 1));
  }
  mdFavMark();
}
function mdOnlyFavs(on) {
  if (on && !mdFavsHere().length) return showMsg('NO FAVORITES YET: PRESS \u2606 ON A PRESET YOU LIKE', 2500);
  MD.onlyFavs = on; LS.set('mdOnlyFavs', on);
  if (on && MD.onlyMine) { MD.onlyMine = false; LS.set('mdOnlyMine', false); }
  if (MD.presets) { mdNames(); if (on && !mdFavs().includes(MD.names[MD.idx])) mdPreset(Math.floor(Math.random() * MD.names.length)); }
  mdFavMark();
  showMsg(on ? 'MILKDROP: ONLY YOUR FAVORITES' : 'MILKDROP: ALL PRESETS', 1500);
}
// the Favorites ▾ button in the MilkDrop bar: your favorites, click one to play it
function mdFavMenu(e) {
  const b = e.currentTarget.getBoundingClientRect();
  const cur = MD.vis ? MD.names[MD.idx] : null;
  const favs = mdFavsHere().sort((a, b) => a.localeCompare(b));
  const items = favs.length ? favs.map(n => ({ label: n, check: n === cur, fn: () => mdGoTo(n) }))
    : [{ label: 'No favorites yet: press ☆ on a preset you like', disabled: true }];
  items.push('-', { label: `Only my favorites (${favs.length})`, check: MD.onlyFavs, disabled: !favs.length && !MD.onlyFavs, fn: () => mdOnlyFavs(!MD.onlyFavs) });
  openMenu({ clientX: b.left, clientY: b.top, stopPropagation() { e.stopPropagation(); }, preventDefault() { e.preventDefault(); } }, items);
}
// a favorite from the list: shown now (the only-favorites / only-yours choice makes room for it)
async function mdGoTo(name) {
  // MilkDrop closed (the player's visualizer menu): it opens on that preset
  if (!isShown('md')) await toggleMilkdrop(true);
  for (let i = 0; i < 50 && !MD.vis; i++) await new Promise(r => setTimeout(r, 100));
  if (!MD.vis) return;
  if (!MD.names.includes(name)) {
    if (MD.onlyMine) { MD.onlyMine = false; LS.set('mdOnlyMine', false); }
    mdNames();
  }
  const i = MD.names.indexOf(name);
  if (i >= 0) mdPreset(i);
}
async function mdLoadMine() {
  try { MD.mine = new Set(await window.desktop?.presets?.('list') || []); } catch { MD.mine = new Set(); }
  if (MD.presets) mdNames();
}
// one of your presets, read and rebuilt the first time it plays
async function mdMine(name) {
  if (MD.presets[name]) return MD.presets[name];
  const p = mdClean(JSON.parse(await window.desktop.presets('read', name)));
  MD.presets[name] = p; return p;
}
// save a preset (text of a .json file) in the Presets folder, after checking it
async function mdAdd(name, text) {
  const p = mdClean(JSON.parse(text));
  const n = await window.desktop.presets('add', name, text);
  MD.mine.add(n);
  if (MD.presets) { MD.presets[n] = p; mdNames(); }
  return n;
}
async function mdAddFiles(files) {
  const ok = [], bad = [];
  for (const f of files) {
    if (/\.milk$/i.test(f.name)) { bad.push(`${f.name}: a classic .milk file (Soranix plays Butterchurn .json presets; .milk needs converting first)`); continue; }
    try { ok.push(await mdAdd(f.name.replace(/\.json$/i, ''), await f.text())); } catch (e) { bad.push(`${f.name}: ${e.message}`); }
  }
  if (ok.length) {
    showMsg(ok.length === 1 ? 'PRESET ADDED: ' + ok[0].toUpperCase() : ok.length + ' PRESETS ADDED', 2500);
    if (!isShown('md')) await toggleMilkdrop(true);
    if (MD.vis) mdPreset(MD.names.indexOf(ok[0]), 0);
  }
  if (bad.length) winAlert((ok.length ? 'Some files were not added:\n\n' : 'Not added:\n\n') + bad.slice(0, 8).join('\n') + (bad.length > 8 ? `\n...and ${bad.length - 8} more` : ''), { title: 'MILKDROP PRESETS' });
}
function mdPickFiles() {
  const i = document.createElement('input'); i.type = 'file'; i.accept = '.json,.milk'; i.multiple = true;
  i.onchange = () => i.files.length && mdAddFiles([...i.files]); i.click();
}
async function mdRemove() {
  const n = MD.names[MD.idx]; if (!MD.mine.has(n)) return;
  if (!await winConfirm(`Remove the preset "${n}" from your presets?`, { title: 'MILKDROP PRESETS', ok: 'Remove' })) return;
  await window.desktop.presets('remove', n).catch(() => {});
  MD.mine.delete(n); if (!MD.builtin.has(n)) delete MD.presets[n];
  if (!MD.builtin.has(n) && mdFavs().includes(n)) LS.set('mdFavs', mdFavs().filter(x => x !== n));
  if (MD.onlyFavs && !mdFavsHere().length) { MD.onlyFavs = false; LS.set('mdOnlyFavs', false); }
  const i = MD.idx; mdNames(); mdPreset(Math.min(i, MD.names.length - 1));
  showMsg('PRESET REMOVED', 1500);
}
function mdOnlyMine(on) {
  if (on && !MD.mine.size) return showMsg('NO PRESETS OF YOUR OWN YET: GET SOME FIRST', 2500);
  MD.onlyMine = on; LS.set('mdOnlyMine', on);
  if (on && MD.onlyFavs) { MD.onlyFavs = false; LS.set('mdOnlyFavs', false); }
  if (MD.presets) { mdNames(); if (on && !MD.mine.has(MD.names[MD.idx])) mdPreset(Math.floor(Math.random() * MD.names.length)); }
  showMsg(on ? 'MILKDROP: ONLY YOUR PRESETS' : 'MILKDROP: ALL PRESETS', 1500);
}

/* Get presets: the collection's list (one request, kept for a week), the ones Soranix doesn't
   have yet. Click one to try it in MilkDrop (it isn't kept); Add keeps the picked one, Add all
   keeps every one in the list (with the search, every one that matches). */
async function mdCatalog() {
  const kept = LS.get('mdCatalog', null);
  if (kept?.pack === MD_PACK && Date.now() - kept.at < 7 * DAY) return kept.names;
  const r = await fetch(`https://data.jsdelivr.com/v1/package/npm/${MD_PACK}`);
  if (!r.ok) throw new Error('the preset list answered ' + r.status);
  const j = await r.json();
  const names = (j.files?.find(f => f.name === 'presets')?.files?.find(f => f.name === 'converted')?.files || [])
    .filter(f => f.type === 'file' && /\.json$/i.test(f.name)).map(f => f.name.slice(0, -5));
  if (!names.length) throw new Error('the preset list was empty');
  LS.set('mdCatalog', { pack: MD_PACK, at: Date.now(), names });
  return names;
}
async function mdFetch(name) {
  const r = await fetch(MD_CDN + encodeURIComponent(name) + '.json');
  if (!r.ok) throw new Error('download answered ' + r.status);
  const text = await r.text();
  if (text.length > 2e6) throw new Error('preset too big');
  return { text, preset: mdClean(JSON.parse(text)) };
}
async function getPresets() {
  if ($('.dlg-back .mdg-dlg')) return $('.mdg-dlg input').focus();
  closeMenus();
  if (!isShown('md')) toggleMilkdrop(true);
  const back = document.createElement('div');
  back.className = 'dlg-back';
  const d = (isShown('main') && displayOf(winEl('main'))) || primaryDisplay();
  Object.assign(back.style, { inset: 'auto', left: d.x + 'px', top: d.y + 'px', width: d.w + 'px', height: d.h + 'px' });
  back.innerHTML =
    `<div class="win dlg wide active mdg-dlg" role="dialog" aria-label="Get MilkDrop presets">` +
    `<div class="title"><span class="ridge"></span><span class="tname">GET MILKDROP PRESETS</span><span class="ridge"></span><span class="tbtn" data-x title="Close">&times;</span></div>` +
    `<div class="dlg-body">` +
    `<div class="lyrs-for">Free presets from Butterchurn's preset collection. Click one to try it in MilkDrop; Add keeps it.</div>` +
    `<div class="lyrs-q"><label class="dlg-f"><span>Search</span><input data-q placeholder="a name or an artist (Flexi, Geiss, Rovastar...)" spellcheck="false" autocomplete="off"></label></div>` +
    `<div class="lyrs-list mdg-list" role="listbox"><div class="lyrs-msg">Getting the list...</div></div>` +
    `<div class="mdg-status"></div>` +
    `<div class="dlg-btns"><button class="btn" data-folder title="Your presets are kept here">Open the presets folder</button><span class="lyrs-gap"></span>` +
    `<button class="btn" data-all disabled>Add all</button><button class="btn yellow" data-add disabled>Add</button><button class="btn" data-c>Close</button></div>` +
    `</div></div>`;
  $('#desktop').appendChild(back);
  const active = floatDlg(back);
  const list = $('.mdg-list', back), q = $('[data-q]', back), status = $('.mdg-status', back), add = $('[data-add]', back), all = $('[data-all]', back);
  let names = [], shown = [], pick = null, busy = false, tries = 0;
  const tried = new Map();   // name -> downloaded text (kept until the window closes, so Add needs no second download)
  const close = () => { busy = false; back.remove(); removeEventListener('keydown', keys, true); };
  const keys = e => {
    if (!active()) return;
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'Enter' && pick) { e.preventDefault(); add.click(); }
    else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && list.querySelector('.lyrs-row')) {
      e.preventDefault();
      const rows = [...list.querySelectorAll('.lyrs-row')], i = rows.indexOf(document.activeElement);
      const r = rows[e.key === 'ArrowDown' ? Math.min(rows.length - 1, i + 1) : Math.max(0, i - 1)] || rows[0];
      r.focus(); r.click();
    }
  };
  addEventListener('keydown', keys, true);
  const have = n => MD.mine.has(n) || MD.builtin?.has(n);
  const render = () => {
    const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
    shown = names.filter(n => words.every(w => n.toLowerCase().includes(w)));
    const fresh = shown.filter(n => !have(n)).length;
    all.textContent = fresh ? `Add all ${fresh}` : 'Add all'; all.disabled = !fresh || busy;
    add.disabled = !pick || have(pick) || busy;
    if (!shown.length) { list.innerHTML = `<div class="lyrs-msg">No presets match "${esc(q.value)}".</div>`; return; }
    list.innerHTML = shown.map((n, i) => `<button class="lyrs-row mdg-row${n === pick ? ' on' : ''}${have(n) ? ' have' : ''}" data-i="${i}" title="${esc(n)}">` +
      `<span class="lyrs-t">${esc(n)}</span><span class="lyrs-k">${MD.builtin?.has(n) ? 'in Soranix' : MD.mine.has(n) ? 'added' : 'new'}</span></button>`).join('');
  };
  const tryIt = async n => {
    pick = n; render();
    list.querySelector('.mdg-row.on')?.focus();
    if (!MD.vis && !(await ensureMilkdrop())) return;
    const my = ++tries;
    try {
      let p = MD.presets[n];
      if (!p) { status.textContent = 'Downloading ' + n + '...'; const got = await mdFetch(n); tried.set(n, got.text); p = got.preset; }
      if (my !== tries || !back.isConnected) return;
      MD.vis.loadPreset(p, 1.5);
      $('#md-name').textContent = n; $('#md-name').title = n; MD.autoAt = performance.now();
      status.textContent = have(n) ? `Playing: ${n}` : `Trying: ${n} (Add to keep it)`;
    } catch (e) { if (my === tries) status.textContent = `${n}: ${e.message}`; }
  };
  list.onclick = e => { const r = e.target.closest('.mdg-row'); if (r) tryIt(shown[+r.dataset.i]); };
  q.oninput = () => render();
  add.onclick = async () => {
    const n = pick; if (!n || have(n)) return;
    busy = true; render();
    try { await mdAdd(n, tried.get(n) || (await mdFetch(n)).text); MD.idx = MD.names.indexOf(n); status.textContent = 'Added: ' + n; }
    catch (e) { status.textContent = `${n}: ${e.message}`; }
    busy = false; if (back.isConnected) render();
  };
  all.onclick = async () => {
    const todo = shown.filter(n => !have(n)); if (!todo.length) return;
    if (todo.length > 20 && !await winConfirm(`Download ${todo.length} presets (about ${Math.max(1, Math.round(todo.length * 7.5 / 1000))} MB) into your presets folder?`, { title: 'MILKDROP PRESETS', ok: 'Download' })) return;
    busy = true; render();
    let done = 0, failed = 0, at = 0;
    const one = async () => {
      while (busy && at < todo.length) {
        const n = todo[at++];
        try { await mdAdd(n, tried.get(n) || (await mdFetch(n)).text); done++; } catch { failed++; }
        status.textContent = `Downloading... ${done + failed} / ${todo.length}`;
      }
    };
    await Promise.all([one(), one(), one(), one()]);   // 4 at a time
    const stopped = !busy;
    busy = false;
    if (back.isConnected) { status.textContent = `${stopped ? 'Stopped: ' : ''}${done} preset${done === 1 ? '' : 's'} added${failed ? `, ${failed} skipped (not MilkDrop math only, or the download failed)` : ''}.`; render(); }
    if (done) showMsg(done + ' PRESETS ADDED', 2000);
  };
  $('[data-folder]', back).onclick = () => window.desktop.presets('folder');
  $('[data-c]', back).onclick = close;
  $('[data-x]', back).onclick = close;
  q.focus();
  try {
    if (!MD.builtin) await mdBuiltin();
    names = await mdCatalog();
    if (!back.isConnected) return;
    // what Soranix and you don't have yet first, then the rest
    names.sort((a, b) => (have(a) - have(b)) || a.localeCompare(b));
    status.textContent = `${names.filter(n => !have(n)).length} presets you don't have yet, of ${names.length}.`;
    render();
  } catch (e) { list.innerHTML = `<div class="lyrs-msg">Could not get the preset list.<br>${esc(e.message)}</div>`; }
}
// the names of the presets that come with Soranix (without starting MilkDrop)
async function mdBuiltin() {
  if (MD.builtin) return MD.builtin;
  await loadScript('vendor/butterchurnPresets.min.js');
  await loadScript('vendor/butterchurnPresetsExtra.min.js');
  const pk = x => (x?.default || x)?.getPresets?.() || {};
  MD.builtin = new Set([...Object.keys(pk(window.butterchurnPresets)), ...Object.keys(pk(window.butterchurnPresetsExtra))]);
  return MD.builtin;
}
// (one start at a time: the Get presets window and opening MilkDrop can both start it)
function ensureMilkdrop() {
  if (MD.vis) return Promise.resolve(true);
  return MD.starting ||= mdStart().finally(() => { MD.starting = null; });
}
async function mdStart() {
  if (MD.vis) return true;
  const msg = $('#md-status');
  msg.textContent = 'Loading MilkDrop...';
  try {
    await loadScript('vendor/butterchurn.min.js');
    await loadScript('vendor/butterchurnPresets.min.js');
    await loadScript('vendor/butterchurnPresetsExtra.min.js');
  } catch (e) { msg.textContent = 'MilkDrop could not load: ' + e.message; return false; }
  const bc = window.butterchurn?.default || window.butterchurn;
  const pk = x => (x?.default || x)?.getPresets?.() || {};
  MD.presets = Object.assign({}, pk(window.butterchurnPresets), pk(window.butterchurnPresetsExtra));
  MD.builtin = new Set(Object.keys(MD.presets));
  await mdLoadMine();   // (yours, from the Presets folder: read when they first play)
  mdNames();
  await startAudioCapture();
  const ctx = AUD.ctx || new AudioContext();
  const cv = $('#mdcv');
  try {
    // Match Butterchurn's context attributes because the first getContext call sets them.
    const gl = cv.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false });
    if (!gl) throw new Error('WebGL 2 is unavailable');
    MD.maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    const { width, height, meshWidth, meshHeight, key } = mdRenderSize(Math.max(64, cv.clientWidth), Math.max(48, cv.clientHeight));
    cv.width = width; cv.height = height;
    MD.vis = bc.createVisualizer(ctx, cv, { width, height, meshWidth, meshHeight, pixelRatio: 1, textureRatio: 1 });
    MD.size = key;
  } catch (e) {
    msg.textContent = GPUS && !GPUS.active ? 'MilkDrop needs hardware acceleration, which is off: turn it on in Settings > Hardware acceleration.'
      : 'Your graphics card did not start WebGL: ' + e.message;
    return false;
  }
  if (AUD.src) MD.vis.connectAudio(AUD.src); else MD.vis.connectAudio(MD.fake = fakeAudio(ctx));
  msg.textContent = '';
  mdPreset(Math.floor(Math.random() * MD.names.length), 0);
  return true;
}
async function mdPreset(i, blend = 2.7, tries = 0) {
  if (!MD.vis || !MD.names.length) return;
  MD.idx = (i + MD.names.length) % MD.names.length;
  const name = MD.names[MD.idx];
  MD.autoAt = performance.now();
  let p = MD.presets[name];
  if (!p && MD.mine.has(name)) {
    try { p = await mdMine(name); }
    catch (e) {
      // one of yours that can't be used: say why once, and go on to the next one
      console.log('[milkdrop] preset skipped', name, e.message);
      showMsg('PRESET SKIPPED: ' + name.toUpperCase() + ' (' + e.message + ')', 3000);
      MD.mine.delete(name); mdNames();
      if (tries < 5 && MD.names.length) return mdPreset(MD.idx, blend, tries + 1);
      return;
    }
    if (MD.names[MD.idx] !== name) return;   // (another preset was picked meanwhile)
  }
  try { MD.vis.loadPreset(p, blend); } catch (e) { console.log('[milkdrop] preset failed', name, e.message); }
  $('#md-name').textContent = name; $('#md-name').title = name + (MD.mine.has(name) ? ' (yours)' : '');
  mdFavMark();
}
let mdLast = 0;
function mdRenderSize(w, h) {
  const rw = w * devicePixelRatio, rh = h * devicePixelRatio;
  // Budget the whole backing canvas, including the gaps in a staggered span.
  const limit = Math.min(3840, MD.maxTexture), budget = 6000000;
  const scale = Math.min(1, limit / rw, limit / rh, Math.sqrt(budget / (rw * rh)));
  const width = Math.max(1, Math.floor(rw * scale)), height = Math.max(1, Math.floor(rh * scale));
  const meshWidth = MD.fullscreen ? Math.max(1, Math.min(96, Math.round(36 * (rw / rh)))) : 48;
  return { width, height, meshWidth, meshHeight: 36, key: width + 'x' + height + ':' + meshWidth };
}
function mdFrame(now) {
  if (!MD.vis || !isShown('md')) { MD.raf = 0; return; }
  if (unseen() || now - mdLast < 1000 / 60 - 2) { MD.raf = requestAnimationFrame(mdFrame); return; }
  mdLast = now;
  const cv = $('#mdcv'), w = cv.clientWidth, h = cv.clientHeight;
  if (w > 0 && h > 0) {
    const { width, height, meshWidth, meshHeight, key } = mdRenderSize(w, h);
    if (key !== MD.size) {
      if (cv.width !== width) cv.width = width;
      if (cv.height !== height) cv.height = height;
      MD.vis.setRendererSize(width, height, { meshWidth, meshHeight });
      MD.size = key;
    }
  }
  if (MD.auto && performance.now() - MD.autoAt > 20000) mdPreset(Math.floor(Math.random() * MD.names.length));
  try { MD.vis.render(); } catch {}
  MD.raf = requestAnimationFrame(mdFrame);
}
async function toggleMilkdrop(on = !isShown('md')) {
  showWin('md', on);
  if (!on || MD.fullscreen) return;
  const w = winEl('md');
  if (!wasMoved('md')) placeFree(w); else fitOnScreen(w);
  if (await ensureMilkdrop() && !MD.raf) MD.raf = requestAnimationFrame(mdFrame);
}
/* Settings > Lyrics on the visualizer: the line being sung floats over MilkDrop (also in
   fullscreen), karaoke style. Lyrics come from LRCLIB like the Now Playing window (and share
   its saved copies), so this costs no Spotify requests. Off by default.
   One lookup per song, shared with the lyrics window (lyrLookup): lyrics you picked with Search
   show here too, and while the lyrics window shows the same song its lines and timing (arrows,
   Sync, listening) are used as they change. Turning Lyrics on looks again; a lookup that failed
   is asked once more after 15 s. No lyrics, plain (unsynced) lyrics or an instrumental say so
   for a few seconds instead of showing nothing. */
const VL = { on: LS.get('mdLyrics', false), key: null, lines: null, offset: null, note: '', noteAt: 0, retry: null, shown: null, cur: -2, size: 0 };
function vlNote(text) { VL.note = text; VL.noteAt = performance.now(); VL.shown = null; }
function setVisLyrics(on) {
  VL.on = on; LS.set('mdLyrics', on); VL.cur = -2; VL.shown = null;
  if (on) VL.key = null;
  $('#md-lyr').classList.toggle('on', false);
  $('#md-lyrics')?.classList.toggle('on', on);
  showMsg(on ? 'LYRICS ON THE VISUALIZER: ON' : 'LYRICS ON THE VISUALIZER: OFF', 2000);
}
async function visLyricsLoad(t) {
  const key = t.uri;
  VL.key = key; VL.lines = null; VL.offset = null; VL.note = ''; VL.cur = -2; VL.shown = null;
  const dur = S.dur || t.duration_ms || 0;
  const info = { name: t.name, artist: t.artists?.[0]?.name || '', album: t.album?.name || '', dur };
  let j;
  try { j = await lyrLookup(t, info); }
  catch {
    if (VL.key !== key) return;
    VL.lines = [];
    if (VL.retry !== key) { VL.retry = key; setTimeout(() => { if (VL.key === key) VL.key = null; }, 15000); }
    else vlNote('LYRICS SERVICE NOT REACHED');
    return;
  }
  if (VL.key !== key) return;
  // the same timing the lyrics window would use for this song
  const mine = lyrSmartOn() || j?.picked ? lyrSongOffsets()[key] : null;
  const tm = mine?.scale ? { introMs: 0, scale: mine.scale } : lyrTiming(j, dur);
  VL.offset = mine ? mine.ms : lyrSmartOn() ? -tm.introMs : LS.get('lyrOffset2', 0);
  const raw = j && !j.instrumental ? j.limusic || parseLRC(j.syncedLyrics) : [];
  VL.lines = lyrScaled(raw, tm);
  if (!raw.length) vlNote(!j ? 'NO LYRICS FOUND' : j.instrumental ? '\u266A INSTRUMENTAL \u266A' : 'LYRICS NOT TIME-SYNCED');
}
function visLyricsTick() {
  const box = $('#md-lyr');
  const show = VL.on && isShown('md') && !!S.track && !S.stopped;
  if (!show) { if (box.classList.contains('on')) box.classList.remove('on'); return; }
  if (VL.key !== S.track.uri) { visLyricsLoad(S.track); }
  // the lyrics window showing this song: its lines and timing, as you change them there
  const win = isShown('lyr') && LYR.key === VL.key && LYR.lines?.length;
  const L2 = win ? LYR.lines : VL.lines;
  // In a span the overlays occupy only the origin display.
  const h = $('#md-overlays').clientHeight, size = Math.round(Math.max(13, Math.min(64, h / 11)));
  if (size !== VL.size) { VL.size = size; box.style.setProperty('--lyr-size', size + 'px'); }
  if (!L2 || !L2.length) {
    if (VL.note && performance.now() - VL.noteAt < 4000) {
      if (VL.shown !== VL.note) { VL.shown = VL.note; VL.cur = -2; box.classList.add('on'); $('.cur', box).textContent = VL.note; $('.nxt', box).textContent = ''; }
      return;
    }
    VL.shown = null;
    if (box.classList.contains('on')) box.classList.remove('on');
    return;
  }
  const pos = curPos() + LYR_BASE + (win ? LYR.offset : VL.offset ?? LYR.offset);
  let i = -1;
  for (let k = 0; k < L2.length && L2[k].t <= pos; k++) i = k;
  if (i === VL.cur && L2 === VL.shown) return;
  VL.cur = i; VL.shown = L2;
  const cur = i >= 0 ? L2[i].text.trim() : '', nxt = (L2[i + 1]?.text || '').trim();
  box.classList.add('on');
  $('.cur', box).textContent = cur || (i >= 0 ? '\u266A' : '');
  $('.nxt', box).textContent = nxt;
}

const mdCanSpan = () => window.desktop?.canSpanDisplays && displays().length >= 2;
function mdNeighbor(origin) {
  // Prefer a shared edge to a corner, then the shortest gap and closest centers.
  const rank = d => {
    const dx = Math.max(0, d.fx - origin.fx - origin.fw, origin.fx - d.fx - d.fw);
    const dy = Math.max(0, d.fy - origin.fy - origin.fh, origin.fy - d.fy - d.fh);
    const overlapX = Math.min(d.fx + d.fw, origin.fx + origin.fw) - Math.max(d.fx, origin.fx);
    const overlapY = Math.min(d.fy + d.fh, origin.fy + origin.fh) - Math.max(d.fy, origin.fy);
    const edge = overlapY > 0 ? 0 : overlapX > 0 ? 1 : 2;
    const centers = Math.hypot(d.fx + d.fw / 2 - origin.fx - origin.fw / 2, d.fy + d.fh / 2 - origin.fy - origin.fh / 2);
    return { d, gap: Math.hypot(dx, dy), edge, centers };
  };
  return displays().filter(d => d.id !== origin.id).map(rank)
    .sort((a, b) => a.gap - b.gap || a.edge - b.edge || a.centers - b.centers)[0]?.d;
}
function mdMenuBounds(x, y) {
  if (MD.fullscreen) {
    const d = displays().find(d => MD.fullscreen.displayIds.includes(d.id) &&
      x >= d.fx && x < d.fx + d.fw && y >= d.fy && y < d.fy + d.fh);
    if (d) return displayBounds(d);
  }
  return { x: 0, y: 0, width: innerWidth, height: innerHeight };
}
function mdFitFullscreen() {
  const full = MD.fullscreen, all = displays();
  const selected = full.displayIds.map(id => all.find(d => d.id === id)).filter(Boolean);
  const origin = selected[0] || primaryDisplay();
  if (full.mode === 'dual' && !mdCanSpan()) full.mode = 'single';
  const pair = full.mode === 'dual' ? [origin, selected[1] || mdNeighbor(origin)] : [origin];
  full.displayIds = pair.map(d => d.id);
  const L = Math.min(...pair.map(d => d.fx)), T = Math.min(...pair.map(d => d.fy));
  const R = Math.max(...pair.map(d => d.fx + d.fw)), B = Math.max(...pair.map(d => d.fy + d.fh));
  const w = winEl('md');
  Object.assign(w.style, { left: L + 'px', top: T + 'px', width: (R - L) + 'px', height: (B - T) + 'px' });
  // Same rectangles as the native shape, including disconnected or staggered displays.
  const path = pair.map(d => `M ${d.fx - L} ${d.fy - T} h ${d.fw} v ${d.fh} h ${-d.fw} Z`).join(' ');
  w.style.clipPath = `path("${path}")`;
  Object.assign($('#md-overlays').style, {
    left: (origin.fx - L) + 'px', top: (origin.fy - T) + 'px', width: origin.fw + 'px', height: origin.fh + 'px',
  });
}
function mdFullscreen(mode, pairIds) {
  const w = winEl('md');
  const previous = MD.fullscreen, stage = $('#md-stage'), hint = $('#md-hint');
  if (mode) {
    if (!isShown('md') || (mode === 'dual' && !mdCanSpan())) return;
    const all = displays();
    const current = all.find(d => d.id === previous?.displayIds[0]) || displayOf(w) || primaryDisplay();
    if (pairIds) MD.spanPair = pairIds;
    const preferred = mode === 'dual' && (pairIds || (previous?.mode === 'dual' ? previous.displayIds : MD.spanPair));
    const pair = preferred && preferred.map(id => all.find(d => d.id === id));
    let selected = [current];
    if (pair && pair.every(Boolean)) {
      const origin = pair.find(d => d.id === current.id) || pair.find(d => d.primary) || pair[0];
      selected = [origin, pair.find(d => d.id !== origin.id)];
    }
    const { left, top, width, height } = w.style;
    MD.fullscreen = { mode, displayIds: selected.map(d => d.id), saved: previous?.saved || { left, top, width, height } };
    $('#desktop').classList.add('md-fullscreen');
    w.classList.add('md-full'); focusWin(w);
    mdFitFullscreen();
    closeMenus();
    stage.title = 'Double-click to exit fullscreen';
    clearTimeout(MD.hintTimer);
    hint.classList.remove('md-hint');
    hint.textContent = (mode === 'dual' ? 'Dual-screen fullscreen' : 'Fullscreen') + ' · Esc or double-click to exit';
    void hint.offsetWidth; // restart the fade when switching modes
    hint.classList.add('md-hint');
    MD.hintTimer = setTimeout(() => { hint.textContent = ''; }, 2800);
  } else if (previous) {
    MD.fullscreen = null;
    Object.assign(w.style, previous.saved, { clipPath: '' });
    $('#md-overlays').removeAttribute('style');
    w.classList.remove('md-full');
    $('#desktop').classList.remove('md-fullscreen');
    stage.title = 'Double-click for fullscreen';
    clearTimeout(MD.hintTimer);
    hint.textContent = '';
    closeMenus();
    keepVisible();
  } else {
    return;
  }
  reportShape();
}
function mdFullscreenItems() {
  const full = MD.fullscreen, all = displays();
  const items = [{ label: 'MilkDrop fullscreen', check: full?.mode === 'single', disabled: !isShown('md'), fn: () => mdFullscreen('single') }];
  if (mdCanSpan()) {
    items.push({ label: 'MilkDrop fullscreen (2 screens)', check: full?.mode === 'dual', disabled: !isShown('md'), fn: () => mdFullscreen('dual') });
    if (all.length > 2) {
      const pairs = [], active = full?.mode === 'dual' ? full.displayIds : MD.spanPair;
      const label = (d, i) => `Display ${i + 1}${d.primary ? ' (primary)' : ''}`;
      all.forEach((d, i) => all.slice(i + 1).forEach((other, offset) => {
        pairs.push({
          label: `${label(d, i)} + ${label(other, i + offset + 1)}`,
          check: active?.includes(d.id) && active?.includes(other.id),
          fn: () => mdFullscreen('dual', [d.id, other.id]),
        });
      }));
      items.push({ label: 'Span monitor pair', disabled: !isShown('md'), sub: pairs });
    }
  }
  if (full) items.push({ label: 'Exit fullscreen', key: 'Esc', fn: () => mdFullscreen(null) });
  return items;
}
function mdPresetItems() {
  const cur = MD.vis ? MD.names[MD.idx] : null, isFav = !!cur && mdFavs().includes(cur);
  const favs = mdFavsHere().sort((a, b) => a.localeCompare(b));
  return [
    { label: 'MilkDrop: random preset', disabled: !MD.vis, fn: () => mdPreset(Math.floor(Math.random() * MD.names.length)) },
    { label: 'MilkDrop: change preset every 20 s', check: MD.auto, fn: () => $('#md-auto').click() },
    { label: 'MilkDrop: show lyrics', check: VL.on, fn: () => setVisLyrics(!VL.on) },
    ...(YT.on ? [{ label: 'MilkDrop: show comments', check: typeof CHAT !== 'undefined' && CHAT.mdOn, fn: () => typeof setMdComments === 'function' && setMdComments(!CHAT.mdOn) }] : []),
    { label: 'MilkDrop presets', sub: [
      { label: 'Get more presets...', fn: getPresets },
      { label: 'Load a preset file (.json)...', fn: mdPickFiles },
      { label: 'Open the presets folder', fn: () => window.desktop?.presets?.('folder') },
      '-',
      { label: `Only my presets (${MD.mine.size})`, check: MD.onlyMine, disabled: !MD.mine.size && !MD.onlyMine, fn: () => mdOnlyMine(!MD.onlyMine) },
      { label: `Only my favorites (${favs.length})`, check: MD.onlyFavs, disabled: !favs.length && !MD.onlyFavs, fn: () => mdOnlyFavs(!MD.onlyFavs) },
      cur && (isFav ? { label: `Remove "${cur}" from favorites`, key: 'F', disabled: !MD.vis, fn: () => mdFav(cur, false) }
        : { label: `Add "${cur}" to favorites`, key: 'F', disabled: !MD.vis, fn: () => mdFav(cur, true) }),
      { label: `Favorites (${favs.length})`, disabled: !favs.length, sub: favs.map(n => ({ label: n, check: n === cur, fn: () => mdGoTo(n) })) },
      '-',
      MD.mine.has(cur) && { label: `Remove "${cur}"...`, fn: mdRemove },
    ].filter(Boolean) },
  ];
}
function setupMilkdrop() {
  mdLoadMine();
  addEventListener('drop', e => {
    const fs = [...(e.dataTransfer?.files || [])].filter(f => /\.(json|milk)$/i.test(f.name)); if (!fs.length) return;
    e.preventDefault(); e.stopPropagation(); mdAddFiles(fs);
  }, true);
  // it was open: open it again (after switching between Spotify and YouTube Music, or a restart)
  if (LS.get('shown', {}).md) { winEl('md').classList.add('hidden'); setTimeout(() => toggleMilkdrop(true), 0); }
  $('#md-prev').onclick = () => mdPreset(MD.idx - 1);
  $('#md-next').onclick = () => mdPreset(MD.idx + 1);
  $('#md-rand').onclick = () => mdPreset(Math.floor(Math.random() * MD.names.length));
  $('#md-auto').classList.toggle('on', MD.auto);
  $('#md-lyrics').classList.toggle('on', VL.on);
  $('#md-lyrics').onclick = () => setVisLyrics(!VL.on);
  $('#md-fav').onclick = () => mdFav();
  $('#md-favs').onclick = mdFavMenu;
  mdFavMark();
  $('#md-auto').onclick = () => { MD.auto = !MD.auto; LS.set('mdAuto', MD.auto); $('#md-auto').classList.toggle('on', MD.auto); MD.autoAt = performance.now(); };
  $('#md-full').onclick = () => mdFullscreen('single');
  $('#md-dual').onclick = () => mdFullscreen('dual');
  const stage = $('#md-stage');
  stage.addEventListener('dblclick', () => mdFullscreen(MD.fullscreen ? null : 'single'));
  stage.addEventListener('contextmenu', e => openMenu(e, [...mdFullscreenItems(), '-', ...mdPresetItems()]));
  window.desktop?.onFullscreenExit?.(() => mdFullscreen(null));
  addEventListener('keydown', e => {
    if (e.key === 'Escape' && MD.fullscreen) {
      mdFullscreen(null);
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
  // opened last time? reopen it
  if (isShown('md')) { winEl('md').classList.add('hidden'); toggleMilkdrop(true); }
}

/* Settings > Always on top: Soranix's windows stay above other apps (clicks elsewhere still
   go to the app behind). Remembered after restarts. */
function setOnTop(on) {
  LS.set('onTop', on);
  updateClutter();
  window.desktop?.setOnTop?.(on);
  showMsg(on ? 'ALWAYS ON TOP: ON' : 'ALWAYS ON TOP: OFF', 1800);
}

/* ------------------------------------------------------------------ Up Next (Spotify's queue)
   Loaded once per song change (and when the window opens or you press RELOAD), so it costs
   Spotify's rate limits almost nothing. */
const UPN = { items: [], timer: 0, loading: false, at: 0, loadTimer: 0, loadStep: 0 };
const UPN_LOAD_FRAMES = ['Loading.', 'Loading. .', 'Loading. . .'];
function upnStopAnim() { if (UPN.loadTimer) { clearInterval(UPN.loadTimer); UPN.loadTimer = 0; } }
function upnStartAnim() {
  if (UPN.loadTimer) return;
  UPN.loadStep = 0;
  const tick = () => {
    const el = $('#upn-list .upn-loading');
    if (!el || UPN.items.length || (!UPN.loading && !RADIO.busy)) { upnStopAnim(); return; }
    el.textContent = UPN_LOAD_FRAMES[UPN.loadStep % UPN_LOAD_FRAMES.length];
    UPN.loadStep++;
  };
  tick();
  UPN.loadTimer = setInterval(tick, 450);
}
function upNextSoon(ms = 1200) { clearTimeout(UPN.timer); UPN.timer = setTimeout(loadUpNext, ms); }
/* What plays next, worked out here when the song is from Soranix's playlist (or a mix) and
   shuffle is off: your queued songs first, then the rest of the list. No request needed.
   Otherwise (shuffle, or music started elsewhere) Spotify is asked. */
function localUpNext() {
  if (!S.track) return QU.items.slice();   // nothing playing here: only what you queued
  if (S.shuffle) return null;
  // (YouTube Music: while a queued song plays, the playlist goes on after the song before it)
  const i = plIndexOfCurrent() >= 0 ? plIndexOfCurrent() : YT.on && S.now[S.plCur] ? S.plCur : -1; if (i < 0) return null;
  // only songs of the service you're on (a mixed playlist's others play after a switch)
  // (SoundCloud Go+ songs, which are skipped, aren't coming up)
  const mine = t => svcOfRow(t) === curRow() && !(t.mvt === 'SNIP' && svcOfRow(t) === 'sc');
  const rest = S.now.slice(i + 1).filter(mine).slice(0, 30);
  if (S.repeat === 1 && rest.length < 30) rest.push(...S.now.slice(0, i + 1).filter(mine).slice(0, 30 - rest.length));
  return [...QU.items.filter(mine), ...rest];
}
async function loadUpNext(fromSpotify = false) {
  if ((!S.me && !YT.on) || !(isShown('eq') || isShown('qu')) || UPN.loading) return;
  const local = !fromSpotify && localUpNext();
  if (local) {
    const seen = new Set([S.track?.uri, songKey({ name: S.track?.name, artist: S.track?.artists?.[0]?.name })]);
    UPN.items = local.filter(t => { if (!t?.uri) return false; const k = songKey(t); if (seen.has(t.uri) || seen.has(k)) return false; seen.add(t.uri); seen.add(k); return true; });
    UPN.at = Date.now();
    renderUpNext(); renderQueue();
    return;
  }
  if (pausedFor('/me/player/queue') > 0) return; // Spotify asked us to wait
  UPN.loading = true;
  if (!UPN.items.length) renderUpNext();
  try {
    const j = await api('/me/player/queue');
    // Spotify pads its queue by repeating songs (short list, repeat on), so show each song once,
    // and not the one that's playing right now
    const seen = new Set();
    const cur = j?.currently_playing;
    if (cur?.uri) { seen.add(cur.uri); seen.add(songKey({ name: cur.name, artist: cur.artists?.[0]?.name || cur.show?.name })); }
    UPN.items = (j?.queue || []).map(t => (t?.type === 'episode'
      ? { type: 'track', uri: t.uri, id: t.id, name: t.name, artist: t.show?.name || '', album: '', dur: t.duration_ms, episode: true, img: t.images?.at(-1)?.url }
      : { ...mapTrack(t), img: t?.album?.images?.at(-1)?.url })).filter(t => {
      if (!t || !t.uri) return false;
      const k = songKey(t);
      if (seen.has(t.uri) || seen.has(k)) return false;
      seen.add(t.uri); seen.add(k);
      return true;
    });
    UPN.at = Date.now();
    pruneQueue(UPN.items);
  } catch (e) { console.log('[upnext]', e.message); }
  UPN.loading = false;
  renderUpNext(); renderQueue();
}
function renderUpNext() {
  const box = $('#upn-list');
  // (still connecting at start: nothing yet, rather than a "connect" message for a moment)
  if (!S.me && !YT.on) { upnStopAnim(); box.innerHTML = (LS.get('token') || LS.get('spFree', false)) ? '' : '<div class="upn-empty">Connect Spotify to see what plays next.</div>'; setPx($('#upn-count'), ''); return; }
  if (!UPN.items.length && (UPN.loading || RADIO.busy)) {
    box.innerHTML = '<div class="upn-empty upn-loading">Loading.</div>';
    setPx($('#upn-count'), tr('LOADING'));
    upnStartAnim();
    return;
  }
  upnStopAnim();
  if (!UPN.items.length) { box.innerHTML = '<div class="upn-empty">Nothing coming up yet.<br>Play something, or right-click a song &gt; Add to queue.</div>'; setPx($('#upn-count'), tr('0 NEXT')); return; }
  box.innerHTML = UPN.items.map((t, i) =>
    `<div class="upn-row" draggable="true" data-i="${i}" title="${esc(t.artist)} - ${esc(t.name)}">` +
    (t.img ? `<img src="${esc(t.img)}" alt="" loading="lazy">` : '<span class="upn-noimg">\u266A</span>') +
    `<span class="t">${i + 1}. ${esc(t.artist)} - ${esc(t.name)}</span><span class="d">${fmt(t.dur)}</span></div>`).join('');
  setPx($('#upn-count'), tr(`${UPN.items.length} NEXT`));
}
/* Jump to a queued song: if it's in the Soranix playlist, play it from there (keeps the
   order); otherwise skip forward to it. */
async function jumpUpNext(i) {
  const t = UPN.items[i]; if (!t || !ready()) return;
  const k = S.now.findIndex(x => x.uri === t.uri);
  if (k >= 0) return playIndex(k);
  showMsg('SKIPPING TO ' + t.name.toUpperCase(), 2000);
  for (let n = 0; n <= i; n++) { await S.player.nextTrack(); await sleep(250); }
}
function setupUpNext() {
  const box = $('#upn-list');
  let sel = -1;
  box.onclick = e => {
    const r = e.target.closest('.upn-row'); if (!r) return;
    sel = +r.dataset.i;
    $$('.upn-row', box).forEach(x => x.classList.toggle('sel', +x.dataset.i === sel));
  };
  box.ondblclick = e => { const r = e.target.closest('.upn-row'); if (r) jumpUpNext(+r.dataset.i); };
  box.addEventListener('contextmenu', e => {
    const r = e.target.closest('.upn-row'); if (!r) return;
    songMenu(e, [UPN.items[+r.dataset.i]], { from: 'lib' });
  });
  $('#upn-refresh').onclick = () => { showMsg('RELOADING UP NEXT FROM SPOTIFY', 1000); loadUpNext(true); };
  $('#upn-add').onclick = () => { showWin('lib', true); if (S.me) $('#q').focus(); };
  $('#upn-queue').onclick = () => toggleQueueWin(true);
  // load when the window is opened
  new MutationObserver(() => { if (isShown('eq') && Date.now() - UPN.at > 5000) upNextSoon(100); })
    .observe(winEl('eq'), { attributes: true, attributeFilter: ['class'] });
  renderUpNext();
  setTimeout(() => upNextSoon(100), 3000);
}

/* ------------------------------------------------------------------ Queue (songs you added)
   Spotify's queue mixes the songs you add with the rest of what's playing, and doesn't say which
   is which, so Soranix remembers what you add here. A song leaves the list once it starts
   playing (or once it's no longer in Spotify's queue, e.g. cleared in the Spotify app). */
const QU = { items: LS.get('myQueue', []) };
/* same song? Spotify sometimes swaps in another copy of a song (different id), so also
   compare title + first artist */
const songKey = t => ((t?.name || '') + '|' + ((t?.artist || t?.artists?.[0]?.name || '').split(',')[0])).toLowerCase().trim();
const sameSong = (a, b) => !!a && !!b && (a.uri === b.uri || (b.linked_from?.uri && a.uri === b.linked_from.uri) || songKey(a) === songKey(b));
// (YouTube Music mode has a queue of its own: the two never mix)
function saveQueue() { LS.set(YT.on ? W().queue : 'myQueue', QU.items); }
function queuePlayed(t) {
  if (!t) return;
  const i = QU.items.findIndex(x => sameSong(x, { ...t, artist: t.artists?.map(a => a.name).join(', ') }));
  if (i >= 0) { QU.items.splice(0, i + 1); saveQueue(); renderQueue(); }
}
function pruneQueue(spotifyQueue) {
  // keep only songs Spotify still has queued (in order, counting duplicates)
  const left = spotifyQueue.slice();
  const keep = QU.items.filter(x => { const k = left.findIndex(t => sameSong(x, t)); if (k < 0) return false; left.splice(k, 1); return true; });
  // borrow the cover picture from Spotify's queue list for songs added without one
  for (const x of keep) if (!x.img) { const m = spotifyQueue.find(t => sameSong(x, t) && t.img); if (m) { x.img = m.img; saveQueue(); } }
  if (keep.length !== QU.items.length) { QU.items = keep; saveQueue(); }
}
function renderQueue() {
  const box = $('#qu-list'); if (!box) return;
  if (!QU.items.length) {
    box.innerHTML = '<div class="upn-empty">No songs queued.<br>Right-click any song &gt; Add to queue (Q).</div>';
    setPx($('#qu-count'), ''); return;
  }
  const total = QU.items.reduce((a, t) => a + (t.dur || 0), 0);
  box.innerHTML = QU.items.map((t, i) =>
    `<div class="upn-row" draggable="true" data-i="${i}" title="${esc(t.artist)} - ${esc(t.name)}">` +
    (t.img ? `<img src="${esc(t.img)}" alt="" loading="lazy">` : '<span class="upn-noimg">\u266A</span>') +
    `<span class="t">${i + 1}. ${esc(t.artist)} - ${esc(t.name)}</span><span class="d">${fmt(t.dur)}</span></div>`).join('');
  setPx($('#qu-count'), `${tr(`${QU.items.length} QUEUED`)} ${fmt(total)}`);
}
/* Jump to a queued song: skip forward through Spotify's queue until it plays. */
async function jumpQueue(i) {
  const t = QU.items[i]; if (!t || !ready()) return;
  if (YT.on) { QU.items.splice(0, i); saveQueue(); renderQueue(); return ytPlayQueued(); }
  const k = UPN.items.findIndex(x => sameSong(t, x));
  showMsg('SKIPPING TO ' + t.name.toUpperCase(), 2000);
  for (let n = 0; n <= Math.max(0, k); n++) { await S.player.nextTrack(); await sleep(250); }
}
function toggleQueueWin(on = !isShown('qu')) {
  showWin('qu', on);
  if (!on) return;
  const w = winEl('qu');
  if (!wasMoved('qu')) placeFree(w); else fitOnScreen(w);
  renderQueue(); upNextSoon(100);
}
function setupQueueWin() {
  const box = $('#qu-list');
  let sel = -1;
  box.onclick = e => {
    const r = e.target.closest('.upn-row'); if (!r) return;
    sel = +r.dataset.i; $$('.upn-row', box).forEach(x => x.classList.toggle('sel', +x.dataset.i === sel));
  };
  box.ondblclick = e => { const r = e.target.closest('.upn-row'); if (r) jumpQueue(+r.dataset.i); };
  box.addEventListener('contextmenu', e => {
    const r = e.target.closest('.upn-row'); if (!r) return;
    songMenu(e, [QU.items[+r.dataset.i]], { from: 'lib' });
  });
  $('#qu-add').onclick = () => { showWin('lib', true); if (S.me) $('#q').focus(); };
  $('#qu-clear').onclick = async () => {
    if (!QU.items.length) return;
    if (!await winConfirm('Forget the songs in this list?\n\nSpotify doesn\'t let apps remove songs from its queue, so they will still play; they just won\'t be listed here.', { title: 'CLEAR QUEUE LIST', ok: 'Clear' })) return;
    QU.items = []; saveQueue(); renderQueue();
  };
  renderQueue();
  // was open last time: opened again once the monitors are known (where it was, on its own monitor)
  if (LS.get('shown', {}).qu) { winEl('qu').classList.add('hidden'); Promise.race([S.displaysReady, sleep(1500)]).then(() => toggleQueueWin(true)); }
}

/* ------------------------------------------------------------------ Visualizer window
   A big analyser in its own window, in several looks: Prev / Next / Random, a click on it (next
   look) or right-click (pick one; or a new look with every song). It reads the same sound as the
   main window's small one (the PC's sound, analysed here: no requests), and moves with the
   simulated beat when that sound isn't available. Drawn only while the window is open. */
const VZ_STYLES = [['fire', 'Fire bars'], ['silver', 'Silver bars'], ['mirror', 'Mirror glow'], ['scope', 'Scope'],
  ['waterfall', 'Waterfall'], ['circle', 'Circle'], ['classic', 'Classic bars'],
  ['rainbow', 'Rainbow bars'], ['neon', 'Neon mirror'], ['leds', 'LED dots'], ['line', 'Spectrum line'], ['stars', 'Starfield'],
  ['tunnel', 'Tunnel'], ['ring', 'Ring wave'], ['phase', 'Phase scope'], ['fountain', 'Fountain'], ['plasma', 'Plasma']];
const VZ = { style: LS.get('vzStyle', 0) % VZ_STYLES.length, auto: LS.get('vzAuto', false), bars: [], peaks: [], peakV: [],
  sim: [...Array(128)].map(() => Math.random() * 6.28), lastUri: null, idle: false, key: '', fx: {} };
const vzPlaying = () => !!(S.track && !S.paused && !S.stopped);
/* n bands, bass on the left, 0..1 */
function vzBands(n) {
  const out = new Float32Array(n);
  if (!vzPlaying()) return out;
  if (audioLive()) {
    AUD.an.getByteFrequencyData(AUD.freq);
    const bins = AUD.freq.length, lo = 2, hi = Math.floor(bins * 0.72);
    for (let i = 0; i < n; i++) {
      const a = Math.floor(lo * Math.pow(hi / lo, i / n)), b = Math.max(a + 1, Math.floor(lo * Math.pow(hi / lo, (i + 1) / n)));
      let m = 0; for (let k = a; k < b; k++) m = Math.max(m, AUD.freq[k]);
      out[i] = Math.min(1, Math.max(0, (m - 20) / 215));
    }
    return out;
  }
  const t = performance.now() / 1000, beat = Math.exp(-((t * 1000) % 500) / 110);
  for (let i = 0; i < n; i++) {
    const bass = 1 - i / (n * 1.15);
    const v = (0.33 + 0.28 * Math.sin(t * (2 + (i % 19) * 0.37) + VZ.sim[i % 128]) + 0.22 * Math.random()) * (0.5 + 0.5 * bass) + beat * bass * 0.45;
    out[i] = Math.min(1, Math.max(0, v));
  }
  return out;
}
/* bars jump up and fall back gently; peaks stay a moment, then drop */
function vzStep(n, fall = 0.035) {
  if (VZ.bars.length !== n) { VZ.bars = new Array(n).fill(0); VZ.peaks = new Array(n).fill(0); VZ.peakV = new Array(n).fill(0); }
  const b = vzBands(n);
  for (let i = 0; i < n; i++) {
    VZ.bars[i] = b[i] > VZ.bars[i] ? b[i] : Math.max(0, VZ.bars[i] - fall);
    if (VZ.bars[i] >= VZ.peaks[i]) { VZ.peaks[i] = VZ.bars[i]; VZ.peakV[i] = -0.012; }
    else { VZ.peakV[i] += 0.0016; VZ.peaks[i] = Math.max(0, VZ.peaks[i] - Math.max(0, VZ.peakV[i])); }
  }
  return VZ.bars;
}
/* how loud overall, and in the bass (0..1), for the looks that aren't bars */
function vzLevel() { const b = vzStep(32, 0.04); let s = 0; for (const v of b) s += v; return { lvl: s / b.length, bass: (b[0] + b[1] + b[2] + b[3]) / 4 }; }
/* the sound's wave, -1..1 (simulated when it isn't heard) */
function vzWave(n) {
  const out = new Float32Array(n);
  if (!vzPlaying()) return out;
  if (audioLive()) { for (let x = 0; x < n; x++) out[x] = (AUD.time[Math.floor(x / n * AUD.time.length)] - 128) / 128; return out; }
  const t = performance.now() / 1000;
  for (let x = 0; x < n; x++) out[x] = Math.sin(x * 0.09 + t * 9) * 0.4 + Math.sin(x * 0.023 - t * 4) * 0.3 + (Math.random() - 0.5) * 0.12;
  return out;
}
const vzLin = (c, y0, y1, stops) => { const g = c.createLinearGradient(0, y0, 0, y1); stops.forEach(([o, col]) => g.addColorStop(o, col)); return g; };
const VZ_DRAW = {
  fire(c, W, H, d) {
    c.fillStyle = '#050302'; c.fillRect(0, 0, W, H);
    const bw = Math.max(3, Math.round(5 * d)), n = Math.floor(W / bw), bars = vzStep(n);
    c.fillStyle = vzLin(c, H, 0, [[0, '#7a0000'], [0.35, '#e03000'], [0.7, '#ff9a00'], [1, '#ffe85a']]);
    for (let i = 0; i < n; i++) { const h = Math.round(bars[i] * (H - 2)); if (h) c.fillRect(i * bw, H - h, bw - Math.max(1, Math.round(d)), h); }
    c.fillStyle = '#fff6c8';
    for (let i = 0; i < n; i++) if (VZ.peaks[i] > 0.02) c.fillRect(i * bw, H - 1 - Math.round(VZ.peaks[i] * (H - 2)), bw - Math.max(1, Math.round(d)), Math.max(1, Math.round(d)));
  },
  silver(c, W, H, d) {
    c.fillStyle = vzLin(c, 0, H, [[0, '#1c1c1c'], [1, '#050505']]); c.fillRect(0, 0, W, H);
    const bw = Math.max(2, Math.round(3 * d)), n = Math.floor(W / bw), bars = vzStep(n, 0.03);
    c.fillStyle = vzLin(c, H, 0, [[0, '#3a3a3a'], [0.6, '#b8b8b8'], [1, '#ffffff']]);
    const gap = Math.max(1, Math.round(d * 0.7));
    for (let i = 0; i < n; i++) { const h = Math.round(bars[i] * (H - 3)); if (h) c.fillRect(i * bw, H - h, bw - gap, h); }
    c.fillStyle = '#ffffff';
    for (let i = 0; i < n; i++) if (VZ.peaks[i] > 0.02) c.fillRect(i * bw, H - 2 - Math.round(VZ.peaks[i] * (H - 3)), bw - gap, Math.max(1, Math.round(d)));
  },
  mirror(c, W, H, d) {
    c.fillStyle = vzLin(c, 0, H, [[0, '#2b1450'], [0.62, '#1a0c33'], [1, '#0c0618']]); c.fillRect(0, 0, W, H);
    const n = Math.max(24, Math.floor(W / (3 * d))), bars = vzStep(n, 0.03), base = Math.round(H * 0.66), step = W / (n - 1);
    const shape = (k, s) => { c.beginPath(); c.moveTo(0, base); for (let i = 0; i < n; i++) c.lineTo(i * step, base - k * bars[i] * base * s); c.lineTo(W, base); c.closePath(); };
    c.save();
    c.shadowColor = '#40ffd0'; c.shadowBlur = 10 * d;
    c.fillStyle = vzLin(c, base, 0, [[0, '#20c0a0'], [0.5, '#60ffe0'], [1, '#ffffff']]);
    shape(1, 0.95); c.fill();
    c.restore();
    c.globalAlpha = 0.35; c.fillStyle = vzLin(c, base, H, [[0, '#40e0c0'], [1, '#40e0c000']]);
    shape(-1, (H - base) / base * 0.9); c.fill(); c.globalAlpha = 1;
    c.fillStyle = '#c8fff0'; c.fillRect(0, base, W, Math.max(1, Math.round(d)));
  },
  scope(c, W, H, d) {
    c.fillStyle = '#020a04'; c.fillRect(0, 0, W, H);
    c.fillStyle = '#0a2a12';
    for (let x = 0; x < W; x += Math.round(16 * d)) c.fillRect(x, 0, 1, H);
    for (let y = H / 2 % Math.round(16 * d); y < H; y += Math.round(16 * d)) c.fillRect(0, Math.round(y), W, 1);
    const n = Math.max(64, Math.floor(W / d)), w = vzWave(n);
    c.save(); c.strokeStyle = '#5cff7a'; c.lineWidth = Math.max(1, 1.3 * d); c.shadowColor = '#00ff40'; c.shadowBlur = 8 * d;
    c.beginPath();
    for (let i = 0; i < n; i++) { const x = i / (n - 1) * W, y = H / 2 + w[i] * (H / 2 - 3 * d); i ? c.lineTo(x, y) : c.moveTo(x, y); }
    c.stroke(); c.restore();
  },
  waterfall(c, W, H, d, fresh) {
    // a new column on the right each frame, the rest slides left (loud = bright)
    if (fresh) { c.fillStyle = '#000'; c.fillRect(0, 0, W, H); }
    const s = Math.max(1, Math.round(2 * d)), n = Math.max(32, Math.floor(H / Math.max(2, Math.round(2 * d)))), b = vzBands(n);
    c.drawImage(c.canvas, -s, 0);
    const bh = H / n;
    for (let i = 0; i < n; i++) {
      const v = b[i], y = H - (i + 1) * bh;
      c.fillStyle = v < 0.02 ? '#000' : `hsl(${Math.round(250 - v * 250)},100%,${Math.round(8 + v * 52)}%)`;
      c.fillRect(W - s, Math.floor(y), s, Math.ceil(bh));
    }
  },
  circle(c, W, H, d) {
    c.fillStyle = '#04040c'; c.fillRect(0, 0, W, H);
    const n = 64, bars = vzStep(n, 0.03), cx = W / 2, cy = H / 2, m = Math.min(W, H), r0 = m * 0.2, len = m * 0.28;
    const rot = performance.now() / 9000;
    c.lineWidth = Math.max(1.5, (2 * Math.PI * r0 / n) * 0.55); c.lineCap = 'round';
    for (let i = 0; i < n; i++) {
      const k = i < n / 2 ? i : n - 1 - i, v = bars[k * 2 % n] || bars[k], a = rot + i / n * Math.PI * 2;
      c.strokeStyle = `hsl(${Math.round(i / n * 360 + rot * 60) % 360},90%,${Math.round(45 + v * 25)}%)`;
      c.beginPath(); c.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
      c.lineTo(cx + Math.cos(a) * (r0 + 2 + v * len), cy + Math.sin(a) * (r0 + 2 + v * len)); c.stroke();
    }
    const avg = bars.reduce((x, y) => x + y, 0) / n;
    c.fillStyle = `rgba(255,255,255,${0.06 + avg * 0.25})`; c.beginPath(); c.arc(cx, cy, r0 * (0.7 + avg * 0.25), 0, Math.PI * 2); c.fill();
  },
  classic(c, W, H, d) {
    // the main window's analyser, big: the skin's own analyser colours when it has them
    const v = SKIN.on && SKIN.vis?.length >= 24 ? SKIN.vis : null;
    c.fillStyle = v ? v[0] : '#000'; c.fillRect(0, 0, W, H);
    const px = Math.max(2, Math.round(2 * d)), bw = px * 4, n = Math.floor(W / bw), bars = vzStep(n);
    const rows = Math.floor(H / px);
    const col = f => v ? v[2 + Math.min(15, Math.floor((1 - f) * 16))] : f > 0.8 ? '#e02000' : f > 0.55 ? '#e0c000' : '#00c000';
    for (let i = 0; i < n; i++) {
      const h = Math.round(bars[i] * rows);
      for (let y = 0; y < h; y++) { c.fillStyle = col(y / rows); c.fillRect(i * bw, H - (y + 1) * px, bw - px, px); }
      if (VZ.peaks[i] > 0.02) { c.fillStyle = v ? v[23] : '#a8a8c8'; c.fillRect(i * bw, H - (Math.round(VZ.peaks[i] * rows) + 1) * px, bw - px, px); }
    }
  },
  // ---- more looks
  rainbow(c, W, H, d) {
    c.fillStyle = '#050508'; c.fillRect(0, 0, W, H);
    const bw = Math.max(3, Math.round(4 * d)), n = Math.floor(W / bw), bars = vzStep(n), gap = Math.max(1, Math.round(d)), hue = performance.now() / 40;
    for (let i = 0; i < n; i++) {
      const h = Math.round(bars[i] * (H - 2)), col = `hsl(${Math.round(i / n * 300 + hue) % 360},95%,55%)`;
      if (h) { c.fillStyle = col; c.fillRect(i * bw, H - h, bw - gap, h); }
      if (VZ.peaks[i] > 0.02) { c.fillStyle = '#fff'; c.fillRect(i * bw, H - 1 - Math.round(VZ.peaks[i] * (H - 2)), bw - gap, gap); }
    }
  },
  neon(c, W, H, d) {
    // bars grow both ways from the middle line
    c.fillStyle = '#07020c'; c.fillRect(0, 0, W, H);
    const bw = Math.max(3, Math.round(4 * d)), n = Math.floor(W / bw), bars = vzStep(n, 0.03), mid = H / 2, gap = Math.max(1, Math.round(d));
    c.save(); c.shadowColor = '#ff3ad8'; c.shadowBlur = 8 * d;
    c.fillStyle = vzLin(c, 0, H, [[0, '#ff4fd8'], [0.5, '#7af0ff'], [1, '#ff4fd8']]);
    for (let i = 0; i < n; i++) { const h = Math.max(gap, Math.round(bars[i] * (mid - 2 * d))); c.fillRect(i * bw, mid - h, bw - gap, h * 2); }
    c.restore();
  },
  leds(c, W, H, d) {
    c.fillStyle = '#060606'; c.fillRect(0, 0, W, H);
    const cell = Math.max(4, Math.round(6 * d)), cols = Math.floor(W / cell), rows = Math.floor(H / cell), bars = vzStep(cols), rad = cell * 0.36;
    const ox = (W - cols * cell) / 2 + cell / 2, oy = H - (H - rows * cell) / 2 - cell / 2;
    for (let i = 0; i < cols; i++) {
      const lit = Math.round(bars[i] * rows), pk = Math.round(VZ.peaks[i] * rows);
      for (let r = 0; r < rows; r++) {
        const f = r / rows, on = r < lit || (r === pk - 1 && pk > 1);
        c.fillStyle = on ? (f > 0.78 ? '#ff3a2a' : f > 0.5 ? '#ffd02a' : '#3aff5a') : '#18201a';
        c.beginPath(); c.arc(ox + i * cell, oy - r * cell, rad, 0, Math.PI * 2); c.fill();
      }
    }
  },
  line(c, W, H, d) {
    c.fillStyle = '#04060c'; c.fillRect(0, 0, W, H);
    const n = Math.max(24, Math.floor(W / (6 * d))), bars = vzStep(n, 0.025), step = W / (n - 1);
    const y = i => H - 2 * d - bars[i] * (H - 6 * d);
    const path = () => { c.beginPath(); c.moveTo(0, y(0)); for (let i = 1; i < n; i++) { const xm = (i - 0.5) * step; c.quadraticCurveTo((i - 1) * step, y(i - 1), xm, (y(i - 1) + y(i)) / 2); } c.lineTo(W, y(n - 1)); };
    const g = c.createLinearGradient(0, 0, W, 0);
    [[0, '#ff3a3a'], [0.25, '#ffd23a'], [0.5, '#3aff8a'], [0.75, '#3ab4ff'], [1, '#c43aff']].forEach(([o, col]) => g.addColorStop(o, col));
    path(); c.lineTo(W, H); c.lineTo(0, H); c.closePath(); c.globalAlpha = 0.25; c.fillStyle = g; c.fill(); c.globalAlpha = 1;
    c.save(); c.shadowColor = '#ffffff'; c.shadowBlur = 6 * d; path(); c.strokeStyle = g; c.lineWidth = Math.max(1.5, 1.6 * d); c.stroke(); c.restore();
  },
  stars(c, W, H, d, fresh) {
    const fx = VZ.fx, { lvl, bass } = vzLevel();
    if (fresh || !fx.stars) { c.fillStyle = '#000'; c.fillRect(0, 0, W, H); fx.stars = [...Array(260)].map(() => ({ x: Math.random() * 2 - 1, y: Math.random() * 2 - 1, z: Math.random() })); }
    c.fillStyle = 'rgba(0,0,8,0.35)'; c.fillRect(0, 0, W, H);
    const cx = W / 2, cy = H / 2, sp = vzPlaying() ? 0.006 + bass * 0.045 + lvl * 0.01 : 0;
    for (const s of fx.stars) {
      s.z -= sp;
      if (s.z <= 0.02) { s.x = Math.random() * 2 - 1; s.y = Math.random() * 2 - 1; s.z = 1; }
      const px = cx + s.x / s.z * cx, py = cy + s.y / s.z * cy;
      if (px < 0 || px > W || py < 0 || py > H) { s.z = 1; continue; }
      const k = 1 - s.z, sz = Math.max(1, k * 3.4 * d);
      c.fillStyle = `rgba(${200 + Math.round(55 * k)},${210 + Math.round(45 * k)},255,${0.5 + k * 0.5})`;
      c.fillRect(px, py, sz, sz);
    }
  },
  tunnel(c, W, H, d, fresh) {
    const fx = VZ.fx, { lvl, bass } = vzLevel(), bars = VZ.bars;
    if (fresh) { c.fillStyle = '#000'; c.fillRect(0, 0, W, H); }
    c.fillStyle = 'rgba(0,0,0,0.3)'; c.fillRect(0, 0, W, H);
    fx.ph = (fx.ph || 0) + (vzPlaying() ? 0.012 + lvl * 0.05 : 0);
    const cx = W / 2, cy = H / 2, R = Math.hypot(cx, cy), K = 14;
    c.lineWidth = Math.max(1, (1 + bass * 3) * d);
    for (let k = 0; k < K; k++) {
      const f = ((k + fx.ph * 4) % K) / K, r = f * f * R;
      if (r < 2) continue;
      c.strokeStyle = `hsla(${Math.round(k * 26 + fx.ph * 90) % 360},90%,${55 + Math.round(lvl * 20)}%,${Math.min(1, f * 1.6)})`;
      c.beginPath();
      for (let a = 0; a <= 48; a++) {
        const t = a / 48 * Math.PI * 2, wob = 1 + (bars[Math.floor((a % 48) / 48 * bars.length)] || 0) * 0.18 * f;
        const x = cx + Math.cos(t) * r * wob * (W / H > 1 ? 1.25 : 1), y = cy + Math.sin(t) * r * wob;
        a ? c.lineTo(x, y) : c.moveTo(x, y);
      }
      c.stroke();
    }
  },
  ring(c, W, H, d, fresh) {
    // the wave, bent into a circle
    if (fresh) { c.fillStyle = '#000'; c.fillRect(0, 0, W, H); }
    c.fillStyle = 'rgba(2,0,10,0.28)'; c.fillRect(0, 0, W, H);
    const n = 200, w = vzWave(n), cx = W / 2, cy = H / 2, R = Math.min(W, H) * 0.3, hue = (performance.now() / 30) % 360;
    c.save(); c.shadowColor = `hsl(${hue},100%,60%)`; c.shadowBlur = 10 * d;
    c.strokeStyle = `hsl(${hue},100%,70%)`; c.lineWidth = Math.max(1.5, 1.5 * d);
    c.beginPath();
    for (let i = 0; i <= n; i++) {
      const t = i / n * Math.PI * 2, r = R * (1 + w[i % n] * 0.55);
      const x = cx + Math.cos(t) * r, y = cy + Math.sin(t) * r;
      i ? c.lineTo(x, y) : c.moveTo(x, y);
    }
    c.stroke(); c.restore();
  },
  phase(c, W, H, d, fresh) {
    // the wave against itself a moment later: a spinning knot that grows with the sound
    if (fresh) { c.fillStyle = '#000'; c.fillRect(0, 0, W, H); }
    c.fillStyle = 'rgba(0,6,2,0.25)'; c.fillRect(0, 0, W, H);
    const n = 512, w = vzWave(n), lag = 37, cx = W / 2, cy = H / 2, s = Math.min(W, H) * 0.46, rot = performance.now() / 4000;
    const cs = Math.cos(rot), sn = Math.sin(rot);
    c.save(); c.shadowColor = '#b6ff3a'; c.shadowBlur = 8 * d; c.strokeStyle = '#d8ff7a'; c.lineWidth = Math.max(1, 1.1 * d);
    c.beginPath();
    for (let i = 0; i + lag < n; i++) {
      const a = w[i], b = w[i + lag], x = (a * cs - b * sn) * s, y = (a * sn + b * cs) * s;
      i ? c.lineTo(cx + x * (W / H > 1 ? 1.3 : 1), cy + y) : c.moveTo(cx + x, cy + y);
    }
    c.stroke(); c.restore();
  },
  fountain(c, W, H, d, fresh) {
    const fx = VZ.fx, bars = vzStep(32, 0.04);
    if (fresh || !fx.ps) { c.fillStyle = '#000'; c.fillRect(0, 0, W, H); fx.ps = []; }
    c.fillStyle = 'rgba(0,0,0,0.22)'; c.fillRect(0, 0, W, H);
    if (vzPlaying()) for (let b = 0; b < 32; b++) {
      const v = bars[b]; if (v < 0.15 || Math.random() > v) continue;
      fx.ps.push({ x: (b + Math.random()) / 32 * W, y: H, vx: (Math.random() - 0.5) * 1.2 * d, vy: -(2 + v * v * 9) * d * Math.sqrt(H / (116 * d)), hue: Math.round(b / 32 * 280), life: 1 });
    }
    if (fx.ps.length > 900) fx.ps.splice(0, fx.ps.length - 900);
    const g = 0.12 * d * Math.sqrt(H / (116 * d)), sz = Math.max(1.5, 1.6 * d);
    fx.ps = fx.ps.filter(p => {
      p.x += p.vx; p.y += p.vy; p.vy += g; p.life -= 0.008;
      if (p.y > H + 2 || p.life <= 0) return false;
      c.fillStyle = `hsla(${p.hue},100%,62%,${p.life})`; c.fillRect(p.x, p.y, sz, sz);
      return true;
    });
  },
  plasma(c, W, H, d) {
    // soft moving colour, drawn small and stretched: faster and brighter with the music
    const fx = VZ.fx, { lvl, bass } = vzLevel();
    const w = 96, h = Math.max(24, Math.round(96 * H / W));
    if (!fx.off || fx.off.height !== h) { fx.off = document.createElement('canvas'); fx.off.width = w; fx.off.height = h; fx.img = fx.off.getContext('2d').createImageData(w, h); }
    fx.t = (fx.t || 0) + (vzPlaying() ? 0.02 + lvl * 0.09 : 0.004);
    const t = fx.t, px = fx.img.data, br = 0.3 + lvl * 0.7, k = 1 + bass * 1.5;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const v = Math.sin(x * 0.11 * k + t) + Math.sin(y * 0.15 - t * 1.3) + Math.sin((x + y) * 0.07 + t * 0.7) + Math.sin(Math.hypot(x - w / 2, y - h / 2) * 0.16 - t * 1.7);
      const i = (y * w + x) * 4;
      px[i] = (128 + 127 * Math.sin(v * Math.PI + t)) * br;
      px[i + 1] = (128 + 127 * Math.sin(v * Math.PI + t + 2.1)) * br;
      px[i + 2] = (128 + 127 * Math.sin(v * Math.PI + t + 4.2)) * br;
      px[i + 3] = 255;
    }
    fx.off.getContext('2d').putImageData(fx.img, 0, 0);
    c.imageSmoothingEnabled = true; c.drawImage(fx.off, 0, 0, W, H);
  },
};
function vzDraw() {
  const w = winEl('vz'); if (w.classList.contains('shaded')) return;
  const cv = $('#vz-cv'), r = cv.getBoundingClientRect(), d = window.devicePixelRatio || 1;
  const W = Math.max(1, Math.round(r.width * d)), H = Math.max(1, Math.round(r.height * d));
  let fresh = false;
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; fresh = true; }
  // a new look with every song (when asked)
  const uri = S.track?.uri || '';
  if (VZ.auto && VZ.lastUri != null && uri && uri !== VZ.lastUri) vzSet(vzRandom());
  VZ.lastUri = uri;
  const key = VZ_STYLES[VZ.style][0] + W + 'x' + H + (SKIN.on ? SKIN.name : '');
  if (key !== VZ.key) { VZ.key = key; fresh = true; VZ.idle = false; }
  // stopped and everything has fallen: drawn once, then left alone
  const settled = !vzPlaying() && VZ.bars.every(b => b < 0.01) && VZ.peaks.every(p => p < 0.02);
  if (settled && VZ.idle && !fresh) return;
  VZ.idle = settled;
  const c = cv.getContext('2d');
  // (sizes in the looks are in the window's drawn pixels: screen pixels per drawn pixel)
  const px = Math.max(1, d * (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--z')) || 1));
  VZ_DRAW[VZ_STYLES[VZ.style][0]](c, W, H, px, fresh);
}
const vzRandom = () => { let k; do k = Math.floor(Math.random() * VZ_STYLES.length); while (k === VZ.style && VZ_STYLES.length > 1); return k; };
function vzSet(k) {
  VZ.style = (k + VZ_STYLES.length) % VZ_STYLES.length; LS.set('vzStyle', VZ.style);
  VZ.bars = []; VZ.peaks = []; VZ.key = ''; VZ.fx = {};
  setPx($('#vz-name'), tr(VZ_STYLES[VZ.style][1].toUpperCase()));
}
function toggleVizWin(on = !isShown('vz')) {
  showWin('vz', on);
  if (!on) return;
  const w = winEl('vz');
  if (!wasMoved('vz')) placeFree(w); else fitOnScreen(w);
}
function setupVisualizer() {
  setPx($('#vz-name'), tr(VZ_STYLES[VZ.style][1].toUpperCase()));
  $('#vz-prev').onclick = () => vzSet(VZ.style - 1);
  $('#vz-next').onclick = () => vzSet(VZ.style + 1);
  $('#vz-rand').onclick = () => vzSet(vzRandom());
  $('#vz-cv').onclick = () => vzSet(VZ.style + 1);
  $('#vz-cv').addEventListener('contextmenu', e => openMenu(e, [
    ...VZ_STYLES.map(([, name], i) => ({ label: name, check: i === VZ.style, fn: () => vzSet(i) })),
    '-',
    { label: 'New look with every song', check: VZ.auto, fn: () => { VZ.auto = !VZ.auto; LS.set('vzAuto', VZ.auto); } },
    { label: 'Close', fn: () => toggleVizWin(false) },
  ]));
  // was open last time: opened again once the monitors are known
  if (LS.get('shown', {}).vz) { winEl('vz').classList.add('hidden'); Promise.race([S.displaysReady, sleep(1500)]).then(() => toggleVizWin(true)); }
}

/* ------------------------------------------------------------------ equalizer
   A real 10-band equalizer, Winamp's layout and bands (60 Hz ... 16 kHz, ±12 dB, preamp). The
   sound itself is filtered inside the music player (eq-frame.js, put in Spotify's player frame by
   main.js; the filter design is spotifast's: solved peaking filters that meet every slider). This
   window only keeps the settings and sends them. Spotify for now. */
const EQ_LBL = ['70', '180', '320', '600', '1K', '3K', '6K', '12K', '14K', '16K'];
// Winamp's own presets, in its order, then a few more (values as spotifast ships them)
const EQ_PRESETS = [
  ['Classical', [0, 0, 0, 0, 0, 0, -7.2, -7.2, -7.2, -9.6]], ['Club', [0, 0, 8, 5.6, 5.6, 5.6, 3.2, 0, 0, 0]],
  ['Dance', [9.6, 7.2, 2.4, 0, 0, -5.6, -7.2, -7.2, 0, 0]], ['Full Bass', [-8, 9.6, 9.6, 5.6, 1.6, -4, -8, -10.4, -11.2, -11.2]],
  ['Full Bass & Treble', [7.2, 5.6, 0, -7.2, -4.8, 1.6, 8, 11.2, 12, 12]], ['Full Treble', [-9.6, -9.6, -9.6, -4, 2.4, 11.2, 12, 12, 12, 12]],
  ['Laptop Speakers / Headphones', [4.8, 11.2, 5.6, -3.2, -2.4, 1.6, 4.8, 9.6, 12, 12]], ['Large Hall', [10.4, 10.4, 5.6, 5.6, 0, -4.8, -4.8, -4.8, 0, 0]],
  ['Live', [-4.8, 0, 4, 5.6, 5.6, 5.6, 4, 2.4, 2.4, 2.4]], ['Party', [7.2, 7.2, 0, 0, 0, 0, 0, 0, 7.2, 7.2]],
  ['Pop', [-1.6, 4.8, 7.2, 8, 5.6, 0, -2.4, -2.4, -1.6, -1.6]], ['Reggae', [0, 0, 0, -5.6, 0, 6.4, 6.4, 0, 0, 0]],
  ['Rock', [8, 4.8, -5.6, -8, -3.2, 4, 8.8, 11.2, 11.2, 11.2]], ['Ska', [-2.4, -4.8, -4, 0, 4, 5.6, 8.8, 9.6, 11.2, 9.6]],
  ['Soft', [4.8, 1.6, 0, -2.4, 0, 4, 8, 9.6, 11.2, 12]], ['Soft Rock', [4, 4, 2.4, 0, -4, -5.6, -3.2, 0, 2.4, 8.8]],
  ['Techno', [8, 5.6, 0, -5.6, -4.8, 0, 8, 9.6, 9.6, 8.8]],
];
const EQ_MORE = [
  ['Bass Booster', [8.8, 7.2, 5.6, 3.2, 0.8, 0, 0, 0, 0, 0]], ['Bass Reducer', [-8.8, -7.2, -5.6, -3.2, -0.8, 0, 0, 0, 0, 0]],
  ['Treble Booster', [0, 0, 0, 0, 0, 0.8, 3.2, 5.6, 7.2, 8.8]], ['Vocal Booster', [-2.4, -4.8, -4.8, 1.6, 5.6, 5.6, 4, 1.6, 0, -2.4]],
  ['Small Speakers', [-8, -6.4, -4, -1.6, 1.6, 3.2, 4.8, 5.6, 5.6, 5.6]], ['Spoken Word', [-3.2, -0.8, 0, 0.8, 4, 5.6, 4.8, 2.4, 0.8, 0]],
  ['Loudness', [9.6, 6.4, 0, 0, -2.4, 0, -1.6, 0, 8, 1.6]], ['Night Listening', [-4.8, -3.2, -1.6, 0.8, 2.4, 3.2, 2.4, 0.8, -1.6, -3.2]],
];
const EQS = Object.assign({ on: false, auto: false, pre: 0, bands: Array(10).fill(0) }, LS.get('eq', {}));
// AUTO (like Winamp's): what you set while a song plays is kept for that song and comes back when
// it plays again; songs without their own keep your normal settings (EQS.base, what you set with
// AUTO off or with nothing playing). The 500 newest songs are kept.
let eqSendT = 0, eqLoading = false, eqSongKey = null;
const eqSnap = () => ({ on: EQS.on, pre: EQS.pre, bands: EQS.bands.slice() });
function eqSongChanged(t) {
  if (!EQS.auto || !t?.uri || t.uri === eqSongKey) return;
  eqSongKey = t.uri;
  const mine = LS.get('eqSongs', {})[t.uri], use = mine || EQS.base;
  if (!use) return;
  eqLoading = true; Object.assign(EQS, { on: use.on, pre: use.pre, bands: use.bands.slice() }); eqChanged(); eqLoading = false;
  if (mine) showMsg('EQ: THIS SONG\'S SETTINGS', 1500);
}
// saved at once, sent to the player at most every 40 ms while a slider is dragged
function eqChanged() {
  if (!eqLoading) {
    if (EQS.auto && S.track?.uri) {
      const m = LS.get('eqSongs', {}); m[S.track.uri] = { ...eqSnap(), at: Date.now() };
      LS.set('eqSongs', Object.fromEntries(Object.entries(m).sort((a, b) => b[1].at - a[1].at).slice(0, 500)));
      eqSongKey = S.track.uri;
    } else EQS.base = eqSnap();
  }
  LS.set('eq', EQS); eqDraw();
  if (eqSendT) return;
  eqSendT = setTimeout(() => { eqSendT = 0; window.desktop?.setEq?.(EQS); }, 40);
}
const eqTop = db => Math.round((12 - db) / 24 * 52);      // a slider's thumb position for its dB
function eqDraw() {
  $('#eq-on').classList.toggle('on', EQS.on); $('#eq-auto').classList.toggle('on', !!EQS.auto);
  $('#eqz-body').classList.toggle('off', !EQS.on);
  $$('#eqz-body .vs').forEach(s => {
    const i = +s.dataset.i, v = i < 0 ? EQS.pre : EQS.bands[i];
    s.firstChild.style.top = eqTop(v) + 'px';
    // Winamp colours: green when cut, yellow at 0, red when boosted
    s.style.setProperty('--h', Math.round(60 - v * 5));
    const name = i < 0 ? 'Preamp' : /K$/.test(EQ_LBL[i]) ? EQ_LBL[i].replace('K', ' kHz') : EQ_LBL[i] + ' Hz';
    s.title = `${name}: ${v > 0 ? '+' : ''}${v.toFixed(1)} dB (double-click: 0, wheel: ±1)`;
  });
  // the curve: a smooth line through the sliders, as Winamp draws it
  const cv = $('#eqcv'), c = cv.getContext('2d'), W = cv.width, H = cv.height;
  c.clearRect(0, 0, W, H);
  const y = db => (H - 2) * (12 - db) / 24 + 1, pts = EQS.bands.map((v, i) => [2 + i * (W - 5) / 9, y(v)]);
  skinEqSliders();
  if (skinEqCurve(c, W, H, pts)) return;   // (a skin: its graph and colours)
  c.fillStyle = '#9497b4';
  for (const [x] of pts) c.fillRect(Math.round(x), 0, 1, H);
  c.strokeStyle = EQS.on ? '#f0d020' : '#a09a60'; c.lineWidth = 1; c.beginPath();
  for (let x = 0; x < W; x++) {
    let k = 0; while (k < 8 && pts[k + 1][0] < x) k++;
    const [x0, y0] = pts[k], [x1, y1] = pts[k + 1], t = Math.max(0, Math.min(1, (x - x0) / (x1 - x0))), sm = t * t * (3 - 2 * t);
    const yy = y0 + (y1 - y0) * sm;
    if (x) c.lineTo(x + 0.5, yy); else c.moveTo(0.5, yy);
  }
  c.stroke();
}
function eqSetBands(bands, pre) {
  EQS.bands = bands.map(v => Math.max(-12, Math.min(12, Math.round(v * 10) / 10)));
  if (pre != null) EQS.pre = pre;
  eqChanged();
}
function eqPresetMenu(e) {
  const mine = LS.get('eqMine', {});
  const same = b => b.every((v, i) => Math.abs(v - EQS.bands[i]) < 0.05);
  const item = ([n, b]) => ({ label: n, check: same(b), fn: () => { EQS.on = true; eqSetBands(b); showMsg('EQ: ' + n.toUpperCase()); } });
  openMenu(e, [
    item(['Flat', Array(10).fill(0)]),
    ...EQ_PRESETS.map(item),
    { label: 'More', sub: () => EQ_MORE.map(item) },
    '-',
    ...(Object.keys(mine).length ? Object.entries(mine).map(([n, b]) => item([n, b])) : [{ label: '(none of your own yet)', disabled: true }]),
    ['Save as preset...', async () => {
      const n = (await winPrompt('Name for these settings:', '', { title: 'SAVE PRESET', ok: 'Save' }))?.trim(); if (!n) return;
      const m = LS.get('eqMine', {}); m[n] = EQS.bands.slice(); LS.set('eqMine', m); showMsg('EQ PRESET SAVED: ' + n.toUpperCase());
    }],
    { label: 'Delete one of yours', disabled: !Object.keys(mine).length, sub: () => Object.keys(mine).map(n => ({ label: n, fn: () => { const m = LS.get('eqMine', {}); delete m[n]; LS.set('eqMine', m); } })) },
  ]);
}
function toggleEqWin(on = !isShown('eqz')) {
  showWin('eqz', on);
  if (!on) return;
  const w = winEl('eqz');
  if (!wasMoved('eqz')) placeFree(w); else fitOnScreen(w);
}
function setupEq() {
  const body = $('#eqz-body');
  const slider = (x, i) => {
    const s = document.createElement('div'); s.className = 'vs' + (i < 0 ? ' pre' : ''); s.dataset.i = i; s.style.left = x + 'px';
    s.innerHTML = '<div class="vthumb"></div>'; body.appendChild(s);
    const l = document.createElement('span'); l.className = 'eqlbl' + (i < 0 ? ' pre' : ''); l.style.left = x + 'px'; body.appendChild(l);
    if (i < 0) l.dataset.px = 'PREAMP';
    setPx(l, i < 0 ? tr('PREAMP') : EQ_LBL[i]);
    const set = v => { v = Math.max(-12, Math.min(12, Math.round(v * 10) / 10)); if (i < 0) EQS.pre = v; else EQS.bands[i] = v; eqChanged(); };
    s.addEventListener('pointerdown', e => {
      e.preventDefault(); s.setPointerCapture(e.pointerId);
      const at = ev => { const r = s.getBoundingClientRect(), z = r.height / 63; set(12 - ((ev.clientY - r.top) / z - 5.5) / 52 * 24); };
      at(e); s.onpointermove = at;
      s.onpointerup = () => { s.onpointermove = s.onpointerup = null; };
    });
    s.addEventListener('dblclick', () => set(0));
    s.addEventListener('wheel', e => { e.preventDefault(); e.stopPropagation(); set((i < 0 ? EQS.pre : EQS.bands[i]) + (e.deltaY < 0 ? 1 : -1)); }, { passive: false });
  };
  slider(21, -1);
  EQ_LBL.forEach((_, i) => slider(78 + i * 18, i));
  $('#eq-on').onclick = () => { EQS.on = !EQS.on; eqChanged(); showMsg('EQUALIZER: ' + (EQS.on ? 'ON' : 'OFF')); };
  $('#eq-auto').onclick = () => {
    EQS.auto = !EQS.auto; eqSongKey = null;
    if (EQS.auto) { EQS.base = eqSnap(); eqSongChanged(S.track); }
    else if (EQS.base) { eqLoading = true; Object.assign(EQS, EQS.base, { bands: EQS.base.bands.slice() }); eqLoading = false; }
    eqLoading = true; eqChanged(); eqLoading = false; showMsg(EQS.auto ? 'EQ AUTO: SETTINGS KEPT FOR EACH SONG' : 'EQ AUTO: OFF', 2000);
  };
  $('#eq-presets').onclick = e => eqPresetMenu(e);
  eqDraw();
  // the player gets the settings as soon as it starts (it keeps them for every song)
  if (EQS.on) window.desktop?.setEq?.(EQS);
  addEventListener('keydown', e => { if (e.altKey && e.code === 'KeyG' && !e.target.closest('input,textarea')) { e.preventDefault(); toggleEqWin(); } });
  if (LS.get('shown', {}).eqz) { winEl('eqz').classList.add('hidden'); Promise.race([S.displaysReady, sleep(1500)]).then(() => toggleEqWin(true)); }
}

/* ------------------------------------------------------------------ Discord activity
   The Discord button (next to shuffle) shows "Listening to Spotify / YouTube Music / SoundCloud"
   on your Discord profile, like Discord's own Spotify activity: the song, artist, cover, a
   progress bar and the service's logo. The title is the name of a Discord application, one per
   service, that you make in Discord's Developer Portal (Settings > Discord activity takes their
   ids). Nothing is sent while paused or stopped, and only to the Discord app on this PC. */
const DCA = { on: LS.get('discord', false), last: '', sentAt: 0, warned: '', cleared: false };
const DC_LOGO = 'https://raw.githubusercontent.com/mixooo/Soranix/main/icons/';
const DC_LOGOS = { spotify: DC_LOGO + 'discord-spotify.png', ytm: DC_LOGO + 'discord-ytm.png', sc: DC_LOGO + 'discord-sc.png' };
const dcSvc = () => (YT.on ? YT.svc : 'spotify');
// Spotify Free: no Discord activity (its button is off); the setting is kept for Premium and the other services
const dcOff = () => typeof spfOn === 'function' && spfOn();
const dcAppId = () => (dcOff() ? '' : String(LS.get('discordApps', {})[dcSvc()] || '').trim());
function dcActivity() {
  const t = S.track;
  if (!t || S.paused || S.stopped) return null;
  const pos = curPos(), dur = S.dur || 0, now = Date.now();
  const txt = x => { x = String(x || '').slice(0, 128); return x.length < 2 ? (x + '  ').slice(0, 2) : x; };   // (Discord wants 2-128 characters)
  const cover = (t.album?.images || []).reduce((m, i) => (!m || (i.width || 0) > (m.width || 0) ? i : m), null)?.url || '';
  const a = { type: 2, details: txt(t.name), state: txt((t.artists || []).map(x => x.name).join(', ')), assets: {} };
  if (dur) a.timestamps = { start: Math.round(now - pos), end: Math.round(now - pos + dur) };
  if (/^https:\/\//.test(cover) && cover.length <= 256) { a.assets.large_image = cover; if (t.album?.name) a.assets.large_text = txt(t.album.name); }
  // (no small service logo for YouTube Music / SoundCloud: the title already says which)
  if (DC_LOGOS[dcSvc()] && !YT.on) { a.assets.small_image = DC_LOGOS[dcSvc()]; a.assets.small_text = SVC_NAME[dcSvc()]; }
  return a;
}
const DC_SAY = {
  'no-discord': 'DISCORD ISN\'T RUNNING - OPEN IT TO SHOW YOUR ACTIVITY',
  'refused': 'DISCORD DIDN\'T ACCEPT THE APP ID - CHECK SETTINGS > DISCORD ACTIVITY',
  'bad-id': 'THAT DISCORD APP ID DOESN\'T LOOK RIGHT - CHECK SETTINGS > DISCORD ACTIVITY',
};
async function dcUpdate(force = false) {
  if (!DCA.on || !window.desktop?.discord) return;
  const id = dcAppId();
  // no app id for this service: an activity left from the other service is taken away
  if (!id) { if (!DCA.cleared) { DCA.cleared = true; DCA.last = ''; window.desktop.discord('', null).catch(() => {}); } return; }
  DCA.cleared = false;
  const act = dcActivity();
  // sent only when what it shows changes: the song, play / pause, a jump in position (Discord takes
  // at most 5 changes in 20 seconds)
  const key = act ? `${act.details}|${act.state}|${Math.round((act.timestamps?.start || 0) / 4000)}` : 'none';
  if (!force && (key === DCA.last || Date.now() - DCA.sentAt < 4000)) return;
  DCA.last = key; DCA.sentAt = Date.now();
  const r = await window.desktop.discord(id, act).catch(() => 'no-discord');
  if (r === 'ok') DCA.warned = '';
  else { DCA.last = ''; if (DCA.warned !== r) { DCA.warned = r; showMsg(DC_SAY[r] || 'DISCORD: ' + r, 4000); } }
}
setInterval(() => dcUpdate(false), 2000);
function toggleDiscord() {
  if (!window.desktop?.discord) return showMsg('DISCORD ACTIVITY NEEDS THE DESKTOP APP', 2500);
  if (dcOff()) return showMsg('DISCORD ACTIVITY IS NOT AVAILABLE WITH SPOTIFY FREE', 3000);
  if (!DCA.on && !dcAppId()) { showMsg(`ADD THE DISCORD APP ID FOR ${SVC_NAME[dcSvc()].toUpperCase()} FIRST`, 3000); return discordSettings(); }
  DCA.on = !DCA.on; LS.set('discord', DCA.on);
  $('#tog-dc')?.classList.toggle('on', DCA.on);
  DCA.last = ''; DCA.warned = ''; DCA.cleared = false;
  if (DCA.on) { showMsg('DISCORD ACTIVITY: ON', 1800); dcUpdate(true); }
  else { showMsg('DISCORD ACTIVITY: OFF', 1800); window.desktop.discord('', null).catch(() => {}); }
}
async function discordSettings() {
  const ids = LS.get('discordApps', {});
  const r = await winDialog({ title: 'DISCORD ACTIVITY', wide: true, ok: 'Save',
    message: 'Your Discord profile can show "Listening to ..." with the song, cover and a progress bar. The title is the name of a Discord application, so make one per service:\n\n' +
      '1. Open discord.com/developers/applications and press New Application.\n' +
      '2. Name it exactly as the title should read: YouTube Music, SoundCloud or Spotify.\n' +
      '3. Copy its Application ID (General Information) into the matching box below.\n\n' +
      'Leave a box empty to show nothing in that mode. (Spotify: Discord already shows your Spotify listening by itself when Spotify is connected in Discord > Settings > Connections.) Then press the Discord button next to shuffle.',
    fields: [
      { label: 'YouTube Music app ID', value: ids.ytm || '', placeholder: 'e.g. 1234567890123456789' },
      { label: 'SoundCloud app ID', value: ids.sc || '', placeholder: 'e.g. 1234567890123456789' },
      { label: 'Spotify app ID (optional)', value: ids.spotify || '', placeholder: 'leave empty to use Discord\'s own Spotify activity' },
    ] });
  if (!r) return;
  const clean = v => String(v || '').replace(/\D/g, '');
  LS.set('discordApps', { ytm: clean(r[0]), sc: clean(r[1]), spotify: clean(r[2]) });
  showMsg('DISCORD APP IDS SAVED', 1800);
  DCA.last = ''; DCA.warned = ''; DCA.cleared = false;
  if (DCA.on) dcUpdate(true);
}

/* ------------------------------------------------------------------ hardware acceleration
   Settings > Hardware acceleration: Automatic (off on old graphics, a missing or pre-2017 driver,
   or after the graphics part crashed twice; main.js decides), Always on, Always off. Soranix
   draws with the graphics card when it's on; off draws without it (slower, no MilkDrop) but fixes
   white flashing on graphics that can't handle the see-through layer. A change needs a restart. */
let GPUS = null;
const gpuRefresh = () => window.desktop?.gpu?.('get').then(g => { GPUS = g; }).catch(() => {});
gpuRefresh();
window.desktop?.onGpu?.(async m => {
  if (m?.type !== 'auto-off') return;
  await gpuRefresh();
  if (await winConfirm(`Soranix's graphics part stopped working twice in a few minutes, which can make the screen flash white.\n\nHardware acceleration is now off from the next start (Settings > Hardware acceleration). Restart Soranix now?`,
    { title: 'HARDWARE ACCELERATION', ok: 'Restart now', cancel: 'Later' })) window.desktop.gpu('restart');
});
function gpuItems() {
  const g = GPUS || {};
  const why = g.auto?.off ? `off: ${g.auto.reason}` : 'on: your graphics are fine';
  const set = async mode => {
    await window.desktop.gpu('set', mode); await gpuRefresh();
    if (GPUS.next === GPUS.active) return showMsg('HARDWARE ACCELERATION: ' + ({ auto: 'AUTOMATIC', on: 'ON', off: 'OFF' })[mode], 1800);
    if (await winConfirm(`Hardware acceleration will be ${GPUS.next ? 'on' : 'off'} after Soranix restarts.\n\n` +
      (GPUS.next ? 'Soranix draws with the graphics card: smoother, and MilkDrop works.' : 'Soranix draws without the graphics card: fixes white flashing on old graphics, but it uses more of the processor and MilkDrop runs slower.') +
      '\n\nRestart now?', { title: 'HARDWARE ACCELERATION', ok: 'Restart now', cancel: 'Later' })) window.desktop.gpu('restart');
  };
  return [
    { label: `Now ${g.active ? 'on' : 'off'}${g.name ? ' - ' + g.name : ''}`, disabled: true },
    '-',
    { label: `Automatic (${why})`, check: g.mode === 'auto', fn: () => set('auto') },
    { label: 'Always on', check: g.mode === 'on', fn: () => set('on') },
    { label: 'Always off (fixes white flashing on old graphics)', check: g.mode === 'off', fn: () => set('off') },
  ];
}

/* ------------------------------------------------------------------ Last.fm scrobbling
   Songs you play (Spotify, YouTube Music, SoundCloud) are added to your Last.fm profile, like
   Last.fm's own scrobbler: "now playing" when a song starts, and a scrobble once you've heard half
   of it or 4 minutes (songs under 30 s don't count; podcasts never). Time is counted only while
   it plays, so seeking doesn't count. Scrobbles Last.fm couldn't take (offline, Last.fm down)
   wait on this PC and go with the next ones (50 at a time). YouTube videos are sent as their song
   (the audio track found for them, or the song read from the title). No Spotify requests.
   LF_APP: a Last.fm API account built into Soranix (empty: each user makes their own in
   Settings > Last.fm). */
const LF_APP = { key: '', secret: '' };
const LF = { cfg: LS.get('lastfm', {}), play: null, busy: false, warned: '', retryAt: 0 };
const lfKeys = () => (LF.cfg.key && LF.cfg.secret ? { key: LF.cfg.key, secret: LF.cfg.secret } : LF_APP);
const lfOn = () => !!(LF.cfg.on && LF.cfg.sk && lfKeys().key && window.desktop?.lastfm);
function lfSong(t) {
  if (!t || t.type === 'episode' || /:episode:/.test(t.uri || '')) return null;
  let track = t.name || '', artist = (t.artists || [])[0]?.name || '', album = t.album?.name || '';
  if (YT.on && YT.svc === 'ytm') {
    const row = S.now.find(x => x.id === t.id) || { id: t.id, name: track, artist };
    const audio = YT.audioOf?.[row.id];
    if (audio?.title) { track = audio.title; artist = audio.artists?.[0] || artist; album = audio.album || ''; }
    else if (isVideoRow(row)) { const v = videoSong(track, artist); track = v.name; artist = v.artist; album = ''; }
  } else if (YT.on && YT.svc === 'sc' && / [-–—] /.test(track)) {
    // SoundCloud uploads are often "Artist - Song" under the uploader's name
    const v = videoSong(track, artist); track = v.name; artist = v.artist;
  }
  track = track.trim(); artist = artist.trim();
  return track && artist ? { track, artist, album: album.trim(), dur: S.dur || t.duration_ms || 0 } : null;
}
function lfTick() {
  const t = S.track, song = t && !S.stopped ? lfSong(t) : null;
  const id = song ? `${t.uri || t.id}|${song.track}` : '';
  const pos = curPos(), now = performance.now();
  let p = LF.play;
  // a new play: another song, or the same one from the start again (repeat) after most of it
  if (id && (!p || p.id !== id || (p.lastPos > 30000 && pos < 15000 && pos < p.lastPos - 30000))) {
    p = LF.play = { id, song, start: Math.floor(Date.now() / 1000), heard: 0, last: now, lastPos: pos, sent: false, np: false };
  }
  if (!p) return;
  if (p.id === id) {
    if (!S.paused) p.heard += Math.min(now - p.last, 3000);
    p.lastPos = pos;
  }
  p.last = now;
  if (!lfOn() || p.id !== id) return;
  if (!S.paused && !p.np) { p.np = true; lfCall('nowplaying', { song: p.song }); }
  if (!p.sent && p.song.dur >= 30000 && p.heard >= Math.min(p.song.dur / 2, 240000)) {
    p.sent = true;
    const q = LS.get('lastfmQueue', []);
    q.push({ ...p.song, timestamp: p.start });
    LS.set('lastfmQueue', q.slice(-500));
    LF.retryAt = 0; lfFlush();
  }
}
setInterval(lfTick, 1000);
setInterval(() => lfFlush(), 60000);
const LF_SAY = {
  'bad-key': 'LAST.FM: THE API KEY OR SECRET ISN\'T RIGHT - CHECK SETTINGS > LAST.FM',
  9: 'LAST.FM SIGNED YOU OUT - CONNECT AGAIN IN SETTINGS > LAST.FM',
  10: 'LAST.FM DIDN\'T ACCEPT THE API KEY - CHECK SETTINGS > LAST.FM',
  13: 'LAST.FM DIDN\'T ACCEPT THE SHARED SECRET - CHECK SETTINGS > LAST.FM',
  26: 'LAST.FM SUSPENDED THIS API KEY - MAKE A NEW ONE IN SETTINGS > LAST.FM',
};
async function lfCall(fn, args) {
  const r = await window.desktop.lastfm(fn, { ...lfKeys(), sk: LF.cfg.sk, ...args }).catch(e => ({ error: 'net', message: e.message }));
  if (r?.error && LF_SAY[r.error]) {
    if (r.error === 9) { LF.cfg.sk = ''; LF.cfg.user = ''; LS.set('lastfm', LF.cfg); }
    if (LF.warned !== String(r.error)) { LF.warned = String(r.error); showMsg(LF_SAY[r.error], 5000); }
  } else if (!r?.error) LF.warned = '';
  return r;
}
async function lfFlush() {
  if (LF.busy || !lfOn() || Date.now() < LF.retryAt) return;
  const q = LS.get('lastfmQueue', []);
  if (!q.length) return;
  LF.busy = true;
  const batch = q.slice(0, 50);
  const r = await lfCall('scrobble', { items: batch });
  LF.busy = false;
  if (r?.error) {
    // offline / Last.fm busy: kept for later; a problem with the key or login: kept until fixed
    LF.retryAt = Date.now() + (r.error === 'net' || r.error === 11 || r.error === 16 || r.error === 29 ? 2 * 60000 : 15 * 60000);
    console.log('[lastfm] scrobble failed', r.error, r.message);
    return;
  }
  const left = LS.get('lastfmQueue', []).slice(batch.length);
  LS.set('lastfmQueue', left);
  console.log('[lastfm] scrobbled', batch.length, r.scrobbles?.['@attr'] || '');
  if (left.length) setTimeout(() => lfFlush(), 2000);
}
function lfToggle() {
  if (!window.desktop?.lastfm) return showMsg('LAST.FM NEEDS THE DESKTOP APP', 2500);
  if (!LF.cfg.sk) return lastfmSettings();
  LF.cfg.on = !LF.cfg.on; LS.set('lastfm', LF.cfg);
  showMsg(LF.cfg.on ? 'LAST.FM SCROBBLING: ON' : 'LAST.FM SCROBBLING: OFF', 1800);
  if (LF.cfg.on) { if (LF.play) LF.play.np = false; LF.retryAt = 0; lfFlush(); }
}
function lastfmItems() {
  const items = [{ label: 'Scrobble my songs to Last.fm', check: lfOn(), fn: lfToggle }];
  items.push(LF.cfg.sk
    ? { label: `Connected as ${LF.cfg.user || '?'}: disconnect`, fn: () => { Object.assign(LF.cfg, { sk: '', user: '', on: false }); LS.set('lastfm', LF.cfg); showMsg('LAST.FM DISCONNECTED', 1800); } }
    : { label: 'Connect to Last.fm...', fn: lastfmSettings });
  if (LF.cfg.user) items.push({ label: 'Open my Last.fm profile', fn: () => window.open(`https://www.last.fm/user/${encodeURIComponent(LF.cfg.user)}`) });
  const waiting = LS.get('lastfmQueue', []).length;
  if (waiting) items.push({ label: `${waiting} scrobble${waiting > 1 ? 's' : ''} waiting: send now`, disabled: !lfOn(), fn: () => { LF.retryAt = 0; lfFlush(); } });
  return items;
}
async function lastfmSettings() {
  if (!window.desktop?.lastfm) return showMsg('LAST.FM NEEDS THE DESKTOP APP', 2500);
  let keys = lfKeys();
  if (!LF_APP.key || LF.cfg.key) {
    const r = await winDialog({ title: 'LAST.FM', wide: true, ok: 'Connect',
      message: 'Soranix can add the songs you play to your Last.fm profile (scrobbling). It needs a Last.fm API account, made once:\n\n' +
        '1. Sign in on last.fm, then open last.fm/api/account/create.\n' +
        '2. Application name: Soranix. Description: anything. Leave the callback URL empty, then Submit.\n' +
        '3. Copy the API key and the Shared secret into the boxes below.\n\n' +
        'After Connect, Last.fm opens in your browser: press Yes, allow access, then come back here.',
      fields: [
        { label: 'API key', value: LF.cfg.key || '', placeholder: '32 letters and numbers' },
        { label: 'Shared secret', value: LF.cfg.secret || '', placeholder: '32 letters and numbers' },
      ] });
    if (!r) return;
    const clean = v => String(v || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
    keys = { key: clean(r[0]), secret: clean(r[1]) };
    if (keys.key.length !== 32 || keys.secret.length !== 32) return showMsg(LF_SAY['bad-key'], 5000);
    Object.assign(LF.cfg, keys); LS.set('lastfm', LF.cfg);
  }
  const start = await window.desktop.lastfm('start', keys).catch(e => ({ error: 'net', message: e.message }));
  if (start?.error) return showMsg(LF_SAY[start.error] || `LAST.FM: ${start.message || start.error}`.toUpperCase(), 5000);
  const done = await winDialog({ title: 'LAST.FM', ok: 'Done',
    message: 'Last.fm opened in your browser. Press "Yes, allow access" there, then press Done here.' });
  if (!done) return;
  const fin = await window.desktop.lastfm('finish', { ...keys, token: start.token }).catch(e => ({ error: 'net', message: e.message }));
  if (fin?.error || !fin?.sk) {
    return showMsg(fin?.error === 14 ? 'LAST.FM: ACCESS WASN\'T ALLOWED YET - TRY CONNECT AGAIN' : `LAST.FM: ${fin?.message || fin?.error || 'NO LOGIN'}`.toUpperCase(), 5000);
  }
  Object.assign(LF.cfg, { sk: fin.sk, user: fin.user, on: true }); LS.set('lastfm', LF.cfg);
  LF.warned = ''; LF.retryAt = 0; if (LF.play) LF.play.np = false;
  showMsg(`LAST.FM: CONNECTED AS ${String(fin.user || '').toUpperCase()} - SCROBBLING ON`, 3500);
  lfFlush();
}

/* ------------------------------------------------------------------ mini mode
   The player as one slim bar (song, time, buttons, volume, position), for a corner of a second
   screen. The other windows are only hidden, not closed, and come back where they were; windows
   docked to the player move along if the bar was moved. Remembered after restarts. */
const MINI = { on: false };
function toggleMini(on = !MINI.on, save = true) {
  const m = winEl('main');
  if (on === MINI.on) return;
  if (on) {
    if (m.classList.contains('shaded')) toggleShade(m, false);
    const group = dockedGroup(m).filter(w => w !== m).map(w => w.dataset.win);
    LS.set('mini', { on: true, group, x: m.offsetLeft, y: m.offsetTop });
  }
  MINI.on = on;
  m.classList.toggle('minibar', on);
  document.body.classList.toggle('mini-mode', on);
  if (!on) {
    // the bar was moved: windows that were docked to the player come along
    const st = LS.get('mini', {}), dx = m.offsetLeft - (st.x ?? m.offsetLeft), dy = m.offsetTop - (st.y ?? m.offsetTop);
    if (dx || dy) for (const k of st.group || []) { const w = winEl(k); if (!w) continue; w.style.left = (w.offsetLeft + dx) + 'px'; w.style.top = (w.offsetTop + dy) + 'px'; }
    LS.set('mini', { on: false });
    focusWin(m);
    if (save) { savePos(); keepVisible(); }
  }
  MINI.timeKey = MINI.textKey = '';
  reportPlayer(); reportShape();
  if (save && on) showMsg('MINI MODE  -  CTRL+M OR DOUBLE-CLICK FOR THE FULL PLAYER', 2500);
}
function setupMini() {
  for (const b of $$('.mini-body .mb')) { b.innerHTML = ICON[b.dataset.m]; b.onclick = () => T[b.dataset.m](); }
  $('#mini-time').onclick = () => { S.remaining = !S.remaining; LS.set('remaining', S.remaining); };
  $('#mini-marq').ondblclick = () => toggleMini(false);
  hDrag($('#mvol'), f => setVol(Math.round(f * 100)));
  hDrag($('#mseek'), f => { if (S.track) { S.seeking = true; S.seekFrac = f; showMsg('SEEK TO: ' + fmt(f * S.dur) + '/' + fmt(S.dur)); } }, f => {
    if (!S.seeking) return;
    S.seeking = false;
    if (S.track && S.player) { const ms = f * S.dur; S.player.seek(ms); S.pos = ms; S.ts = performance.now(); }
  });
  if (LS.get('mini', {}).on) toggleMini(true, false);
}
function drawMini(now) {
  const has = !!S.track && !S.stopped;
  const ms = S.remaining ? S.dur - curPos() : curPos();
  const t = has ? (S.remaining ? '-' : '') + fmt(Math.max(0, ms)) : '';
  if (MINI.timeKey !== t) { MINI.timeKey = t; setPx($('#mini-time'), t); }
  $('#mini-time').style.visibility = has && S.paused && Math.floor(now / 500) % 2 ? 'hidden' : '';
  const box = $('#mini-marq'), span = $('#mini-text');
  const text = S.msg && now < S.msgUntil ? S.msg : updateBanner(now) || S.marqBase;
  if (MINI.textKey !== text) { MINI.textKey = text; MINI.x = 0; setPx(span, text + '  ***  ' + text); span.style.transform = ''; MINI.wide = 0; }
  if (!MINI.wide) MINI.wide = span.offsetWidth / 2 || 1;
  if (MINI.wide <= box.clientWidth) { if (span.dataset.txt !== text) setPx(span, text); }
  else if (now - (MINI.t || 0) > 140) { MINI.t = now; MINI.x = (MINI.x + 2) % MINI.wide; span.style.transform = `translateX(${-MINI.x}px)`; }
  const f = S.seeking ? S.seekFrac : S.dur ? curPos() / S.dur : 0;
  $('#mseek i').style.width = (has ? Math.max(0, Math.min(1, f)) * 100 : 0) + '%';
  $('#mvol i').style.width = S.vol + '%';
}

/* ------------------------------------------------------------------ listening counts per playlist
   Spotify doesn't tell apps how much you listen to each playlist, so Soranix counts it here: a
   song that plays 30 seconds or more from one of your playlists adds a play (and the time) to
   it. Playlists > By you can then be sorted by Most listened or Recently listened. Costs no
   requests; once, the last 50 plays from Spotify (Recently Played, 1 request) give it a head start. */
const PLAYS = { counts: LS.get('plPlays', {}), cur: null };
const PL_SORTS = [['', 'Spotify order'], ['most', 'Most listened'], ['recent', 'Recently listened']];
function notePlayContext(s, t) {
  // Spotify names the playlist when it plays one itself; when Soranix hands it the songs (its
  // playlist window, a mix) the context is "webapi", and the songs remember their playlist instead
  PLAYS.cur = t ? { uri: t.uri, ctx: /^spotify:playlist:/.test(s?.context?.uri || '') ? s.context.uri : '', counted: false } : null;
}
function countPlayTick() {
  const c = PLAYS.cur;
  if (!c || c.counted || !S.track || S.track.uri !== c.uri || S.paused || curPos() < 30000) return;
  const ctx = c.ctx || S.now.find(x => x.uri === c.uri)?.ctx || '';
  const m = /^spotify:playlist:(\w+)$/.exec(ctx);
  c.counted = true;
  if (!m) return;
  c.id = m[1];
  const e = PLAYS.counts[c.id] || (PLAYS.counts[c.id] = { n: 0, last: 0 });
  e.n++; e.last = Date.now();
  LS.set('plPlays', PLAYS.counts);
  if (LIBX.byYou && LS.get('plSort', '')) renderTree();
}
setInterval(countPlayTick, 5000);
async function seedPlayCounts() {
  if (LS.get('plPlaysSeeded', false) || !S.me) return;
  LS.set('plPlaysSeeded', true);
  try {
    const j = await api('/me/player/recently-played?limit=50');
    for (const it of j?.items || []) {
      const m = /^spotify:playlist:(\w+)$/.exec(it.context?.uri || ''); if (!m) continue;
      const e = PLAYS.counts[m[1]] || (PLAYS.counts[m[1]] = { n: 0, last: 0 });
      e.n++; e.last = Math.max(e.last, Date.parse(it.played_at) || 0);
    }
    LS.set('plPlays', PLAYS.counts);
    renderTree();
  } catch { LS.del('plPlaysSeeded'); }
}
function sortByListening(pls) {
  const mode = LS.get('plSort', '');
  if (!mode) return pls;
  const k = p => PLAYS.counts[p.id] || { n: 0, last: 0 };
  // never played from Soranix: below the rest, in Spotify's order
  return pls.map((p, i) => [p, i]).sort(([a, i], [b, j]) => {
    const x = k(a), y = k(b);
    const d = mode === 'most' ? (y.n - x.n) || (y.last - x.last) : (y.last - x.last) || (y.n - x.n);
    return d || i - j;
  }).map(([p]) => p);
}

/* ------------------------------------------------------------------ roll up (window shade)
   A rolled-up window shows only its title bar. Windows docked underneath it (directly or in a
   chain) slide up to close the gap, and back down when it unrolls, so everything stays docked.
   Remembered after restarts. */
function toggleShade(w, on = !w.classList.contains('shaded'), save = true) {
  if (w.dataset.win === 'main' && MINI.on) return toggleMini(false); // double-click on the mini bar: full player
  if (w.classList.contains('shaded') === on) return;
  const before = w.offsetHeight, top = w.offsetTop, bottom = top + before;
  // windows stacked underneath it: touching its bottom edge (and overlapping it sideways),
  // then whatever is stacked under those, and so on
  const all = $$('.win').filter(o => o !== w && !o.classList.contains('hidden'));
  const below = [];
  for (let i = -1; i < below.length; i++) {
    const a = rectOf(i < 0 ? w : below[i]);
    for (const o of all) {
      if (below.includes(o)) continue;
      const b = rectOf(o);
      const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      if (Math.abs(a.y + a.h - b.y) <= 2 && overlapX > 2) below.push(o);
    }
  }
  w.classList.toggle('shaded', on);
  const delta = w.offsetHeight - before;
  for (const o of below) o.style.top = Math.round(o.offsetTop + delta) + 'px';
  if (save) {
    const sh = LS.get('shadedWins', {}); sh[w.dataset.win] = on; LS.set('shadedWins', sh);
    savePos();
  }
  reportPlayer(); reportShape();
  if (w.dataset.win === 'lyr' && !on && LYR.lines) { padLyrics(); LYR.cur = -2; }
}
function restoreShades() {
  const sh = LS.get('shadedWins', {});
  for (const k of WINS) if (sh[k]) winEl(k).classList.add('shaded'); // positions were saved rolled up
}

/* ------------------------------------------------------------------ O A I D V (the little letters left of the time)
   O options menu, A always on top, I song info, D double size, V visualization menu. */
const isDouble = () => (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--z')) || 1) > crispZoom(1) + 0.01;
function updateClutter() {
  const el = k => document.querySelector(`.clutter [data-cl="${k}"]`);
  el('a')?.classList.toggle('on', !!LS.get('onTop', false));
  el('d')?.classList.toggle('on', isDouble());
}
function visMenu(e) {
  const pick = m => { S.visMode = m; LS.set('visMode', m); showMsg('VISUALIZER: ' + ['BARS', 'SCOPE', 'OFF'][m]); };
  openMenu(e, [
    { label: 'Spectrum analyzer (bars)', check: S.visMode === 0, fn: () => pick(0) },
    { label: 'Oscilloscope', check: S.visMode === 1, fn: () => pick(1) },
    { label: 'Off', check: S.visMode === 2, fn: () => pick(2) },
    '-',
    { label: isShown('md') ? 'Close MilkDrop' : 'Open MilkDrop', fn: () => toggleMilkdrop() },
    ...mdFullscreenItems(),
    ...mdPresetItems(),
  ]);
}
async function showSongInfo() {
  const t = S.track;
  if (!t) return showMsg('NOTHING IS PLAYING', 1500);
  // Local music file: show file path, format, bitrate, sample rate, and Show in folder
  if (svcOfRow(t) === 'lf' && typeof lfSongInfo === 'function') return lfSongInfo(t);
  // YouTube Music / SoundCloud: what the player knows (no requests), with the song's own link
  if (svcOfRow(t) !== 'sp') {
    const row = S.now.find(x => x.id === t.id) || QU.items.find(x => x.id === t.id) || t;
    const svc = SVC_NAME[ROW_SVC[svcOfRow(t)]];
    const link = await songLinkOf({ ...row, uri: t.uri, id: t.id }).catch(() => '');
    const cover = (t.album?.images || []).reduce((m, i) => (!m || (i.width || 0) > (m.width || 0) ? i : m), null)?.url || row.imgLarge || row.img || '';
    const album = (typeof row.album === 'string' ? row.album : row.album?.name) || t.album?.name || '';
    const kind = svcOfRow(t) === 'yt' ? ({ OMV: 'Music video', UGC: 'Video', ATV: 'Song' }[String(row.mvt || '').replace('MUSIC_VIDEO_TYPE_', '')] || '') : (/ \(Go\+\)$/.test(row.name || '') ? 'Go+ song (30-second preview)' : 'Song');
    const lines = [
      t.name,
      (t.artists || []).map(a => a.name).join(', ') || row.artist || '',
      '',
      album ? 'Album:      ' + album : null,
      kind ? 'Type:       ' + kind : null,
      'Length:     ' + fmt(t.duration_ms || row.dur || S.dur),
      'Service:    ' + svc,
      link ? 'Link:       ' + link : null,
    ].filter(x => x !== null);
    return winAlert(lines.join('\n'), { title: 'SONG INFO', ok: 'Close', cover, wide: true });
  }
  const id = t.id || idOf(t.uri);
  let d = null;
  // a song's details never change: ask Spotify once, then keep them
  d = await DB.get('track:' + id);
  if (!d) {
    try {
      const x = await Promise.race([api('/tracks/' + id), sleep(180).then(() => null)]);
      if (x) {
        const a = x.album || {};
        d = { artists: (x.artists || []).map(r => ({ name: r.name })), track_number: x.track_number, disc_number: x.disc_number, duration_ms: x.duration_ms, explicit: x.explicit,
          external_ids: { isrc: x.external_ids?.isrc }, album: { name: a.name, release_date: a.release_date, album_type: a.album_type, total_tracks: a.total_tracks, images: a.images } };
        DB.set('track:' + id, d);
      }
    } catch (e) { /* show what the player already knows */ }
  }
  const al = d?.album || {};
  const date = al.release_date || '';
  const nice = date.length === 10 ? new Date(date + 'T00:00:00').toLocaleDateString(window.I18n?.language || navigator.language || 'en', { year: 'numeric', month: 'long', day: 'numeric' }) : date;
  const kind = { album: 'Album', single: 'Single', compilation: 'Compilation' }[al.album_type] || '';
  const lines = [
    t.name,
    (d?.artists || t.artists || []).map(a => a.name).join(', '),
    '',
    'Album:      ' + (al.name || t.album?.name || '?') + (kind ? `  (${kind})` : ''),
    'Released:   ' + (nice || '?'),
    'Track:      ' + (d?.track_number ? `${d.track_number}${al.total_tracks ? ' of ' + al.total_tracks : ''}` : '?') + (d?.disc_number > 1 ? `  (disc ${d.disc_number})` : ''),
    'Length:     ' + fmt(d?.duration_ms || S.dur),
    'Explicit:   ' + (d ? (d.explicit ? 'Yes' : 'No') : '?'),
    d?.external_ids?.isrc ? 'ISRC:       ' + d.external_ids.isrc : null,
    'Spotify:    https://open.spotify.com/track/' + id,
    typeof spfOn === 'function' && spfOn() ? 'Sound:      YouTube Music (Spotify Free)' : null,
  ].filter(x => x !== null);
  const cover = (al.images || t.album?.images || []).reduce((m, i) => (!m || (i.width || 0) > (m.width || 0) ? i : m), null)?.url || '';
  if (typeof spfOn === 'function' && spfOn()) {
    const pick = await winDialog({ message: lines.join('\n'), title: 'SONG INFO', ok: 'Wrong song? Pick another', cancel: 'Close', cover, wide: true });
    if (pick && typeof spfPickMatch === 'function') spfPickMatch(t);
    return;
  }
  winAlert(lines.join('\n'), { title: 'SONG INFO', ok: 'Close', cover, wide: true });
}
function setupClutter() {
  const act = {
    o: e => optionsMenu(e),
    a: () => setOnTop(!LS.get('onTop', false)),
    i: () => showSongInfo(),
    d: () => toggleDouble(),
    v: e => visMenu(e),
  };
  $$('.clutter [data-cl]').forEach(el => {
    el.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      act[el.dataset.cl](e);
    });
    el.addEventListener('click', e => e.stopPropagation());
  });
  updateClutter();
}

/* ------------------------------------------------------------------ drag to reorder
   Press on a song and drag up or down: a green line shows where it will land. Works in the
   Soranix playlist window, in Spotify playlists you made and in your SoundCloud playlists (saved
   there). native: the rows are draggable (library songs can also be dropped on other windows),
   so the browser's own drag is followed instead of the mouse. */
function enableReorder(box, rowSel, { canDrag = () => true, selected = () => [], onDrop, scroller = box, native = false }) {
  let st = null;
  // the green line lives on top of everything (lists get redrawn, so it can't live inside them)
  const line = document.createElement('div'); line.className = 'drop-line'; line.hidden = true;
  $('#desktop').appendChild(line);
  const rows = () => $$(rowSel, box);
  const gapAt = y => {               // index of the gap (0 = before the first row) nearest to y
    const rs = rows();
    for (let i = 0; i < rs.length; i++) { const r = rs[i].getBoundingClientRect(); if (y < r.top + r.height / 2) return i; }
    return rs.length;
  };
  const showLine = g => {
    const rs = rows(); if (!rs.length) return;
    const sr = scroller.getBoundingClientRect();
    let y = g < rs.length ? rs[g].getBoundingClientRect().top : rs[rs.length - 1].getBoundingClientRect().bottom;
    y = Math.max(sr.top, Math.min(sr.bottom - 2, y - 1));
    Object.assign(line.style, { left: sr.left + 'px', width: sr.width + 'px', top: y + 'px' });
    line.hidden = false;
  };
  const finish = done => {
    const sel = selected(); const picked = sel.includes(done.i) ? sel.slice() : [done.i];
    picked.sort((a, b) => a - b);
    // dropping right where it already is changes nothing
    const first = picked[0], last = picked[picked.length - 1];
    if (picked.length === last - first + 1 && done.gap >= first && done.gap <= last + 1) return;
    onDrop(picked, done.gap);
  };
  if (native) {
    let nd = null;
    box.addEventListener('dragstart', e => {
      const row = e.target.closest(rowSel);
      nd = row && !e.shiftKey && !e.ctrlKey && canDrag() ? { i: +row.dataset.i, gap: null } : null;
    });
    scroller.addEventListener('dragover', e => {
      if (!nd) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'copy';
      const sr = scroller.getBoundingClientRect();
      if (e.clientY < sr.top + 24) scroller.scrollTop -= 12; else if (e.clientY > sr.bottom - 24) scroller.scrollTop += 12;
      nd.gap = gapAt(e.clientY); showLine(nd.gap);
    });
    scroller.addEventListener('dragleave', e => { if (nd && !scroller.contains(e.relatedTarget)) { line.hidden = true; nd.gap = null; } });
    scroller.addEventListener('drop', e => {
      if (!nd) return;
      e.preventDefault(); e.stopPropagation();
      const done = nd; nd = null; line.hidden = true;
      if (done.gap != null) finish(done);
    });
    addEventListener('dragend', () => { nd = null; line.hidden = true; });
    return;
  }
  box.addEventListener('pointerdown', e => {
    const row = e.target.closest(rowSel);
    if (!row || e.button !== 0 || e.shiftKey || e.ctrlKey || !canDrag()) return;
    st = { i: +row.dataset.i, y: e.clientY, on: false };
  });
  const move = e => {
    if (!st) return;
    if (!st.on) { if (Math.abs(e.clientY - st.y) < 5) return; st.on = true; document.body.classList.add('dragging'); }
    // scroll the list when dragging near its top or bottom edge
    const sr = scroller.getBoundingClientRect();
    if (e.clientY < sr.top + 14) scroller.scrollTop -= 10; else if (e.clientY > sr.bottom - 14) scroller.scrollTop += 10;
    st.gap = gapAt(e.clientY); showLine(st.gap);
  };
  const up = () => {
    if (!st) return;
    const done = st; st = null; line.hidden = true; document.body.classList.remove('dragging');
    if (!done.on || done.gap == null) return;
    box.addEventListener('click', ev => ev.stopPropagation(), { capture: true, once: true }); // no click after a drag
    finish(done);
  };
  addEventListener('pointermove', move); addEventListener('pointerup', up);
}
/* move items (by index) so they sit before position `gap`; returns the new list and where they went */
function moveBlock(list, idx, gap) {
  const set = new Set(idx), block = idx.map(i => list[i]);
  const rest = list.filter((_, i) => !set.has(i));
  const at = gap - idx.filter(i => i < gap).length;
  rest.splice(at, 0, ...block);
  return { list: rest, at };
}
function setupReorder() {
  // Soranix playlist window
  enableReorder($('#pllist'), '.plrow', {
    selected: () => [...S.plSel],
    onDrop: (idx, gap) => {
      const { list, at } = moveBlock(S.pl, idx, gap);
      S.pl = list; S.plSel = new Set(idx.map((_, k) => at + k)); S.plAnchor = at;
      renderPL();
      showMsg(idx.length > 1 ? `MOVED ${idx.length} SONGS` : 'MOVED: ' + S.pl[at].name.toUpperCase(), 1500);
    },
  });
  // My playlists window: drag songs up and down to reorder
  enableReorder($('#mx-songs'), '.mx-song', {
    canDrag: () => !!mixById(MXV.sel),
    selected: () => (MXV.song >= 0 ? [MXV.song] : []),
    onDrop: (idx, gap) => {
      const l = mixById(MXV.sel); if (!l) return;
      const { list, at } = moveBlock(l.songs, idx, gap);
      l.songs = list; MXV.song = at;
      mixSave(); renderMyLists();
      showMsg('MOVED: ' + l.songs[at].name.toUpperCase(), 1500);
    },
  });
  // Spotify playlists you made: reorder on Spotify too
  const ownPl = () => {
    const v = L.view; if (!v?.node?.startsWith('pl:') || v.kind !== 'track') return null;
    const p = S.playlists.find(x => 'pl:' + x.id === v.node);
    return p && S.me && (p.ownerId === S.me.id || p.collab) ? p : null;
  };
  enableReorder($('#grid tbody'), 'tr[data-i]', {
    scroller: $('.tablewrap'), native: true,
    canDrag: () => L.view?.kind === 'track' && !L.view.filter &&
      (YT.on ? !!scOpenOwn() && L.view.rows.every(r => r.id) : !!ownPl() && L.view.rows.every(r => r.pos != null)),
    selected: () => [...L.sel],
    onDrop: async (idx, gap) => {
      if (YT.on) return scDropSongs(idx, gap);
      const p = ownPl(), v = L.view; if (!p) return;
      // Spotify moves one continuous run of songs at a time
      const run = idx.every((x, k) => k === 0 || x === idx[k - 1] + 1) ? idx : [idx[0]];
      const rows = v.rows;
      const prevRows = rows.slice();
      const prevSel = new Set(L.sel);
      const from = rows[run[0]].pos;
      const before = gap < rows.length ? rows[gap].pos : rows[rows.length - 1].pos + 1;
      const free = typeof spfOn === 'function' && spfOn();
      const movedUids = free ? run.map(i => rows[i]?.uid).filter(Boolean) : [];
      const newPosition = free ? (gap === 0 ? { moveType: 'TOP_OF_PLAYLIST', fromUid: null } : gap >= rows.length ? { moveType: 'BOTTOM_OF_PLAYLIST', fromUid: null } : { moveType: 'BEFORE_UID', fromUid: rows[gap]?.uid || null }) : null;
      const { list, at } = moveBlock(rows, run, gap);
      v.rows = list; L.sel = new Set(run.map((_, k) => at + k)); renderView(); // show it right away
      await act('Reorder playlist', async () => {
        try {
          const body = { range_start: from, insert_before: before, range_length: run.length, ...(free ? { _uids: movedUids, _newPosition: newPosition } : {}) };
          const r = await api(`/playlists/${p.id}/items`, { method: 'PUT', body });
          // positions follow the new order; keep Spotify's new version stamp so the saved copy stays valid
          v.rows.forEach((row, k) => { row.pos = k; });
          if (r?.snapshot_id) { updatePlaylistLocal(p, { snapshot: r.snapshot_id }); DB.set('pl:' + p.id, { snapshot: r.snapshot_id, at: Date.now(), rows: v.rows, next: v.next || null }); }
          else DB.del('pl:' + p.id);
          showMsg('PLAYLIST ORDER SAVED TO SPOTIFY', 1500);
        } catch (err) {
          v.rows = prevRows; L.sel = prevSel; renderView();
          throw err;
        }
      });
    },
  });
}

/* ------------------------------------------------------------------ search inside a list
   With Liked Songs or a playlist open, the search box finds songs in that list (title, artist
   or album). The whole list is loaded once for this, gently, then kept while the list is open. */
function listSearchable(v) {
  return !!v && v.kind === 'track' && !v.tabs && (v.node === 'liked' || !!v.node?.startsWith('pl:')) && (v.rows.length > 0 || !!v.all);
}
const norm = x => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
function doSearch() {
  const q = $('#q').value;
  if (typeof locOn === 'function' && locOn()) return lfSearch(q);
  if (listSearchable(L.view)) return filterView(q);
  if (YT.on) return ytSearch(q);
  runSearch(q);
}
async function filterView(q) {
  const v = L.view; if (!v) return;
  q = q.trim();
  if (!v.all && v.node === 'liked') {
    const c = await DB.get('liked');
    if (c && Date.now() - c.at < PL_REFRESH && c.rows?.length >= v.rows.length) { v.all = c.rows.slice(); v.next = null; }
  }
  if (!v.all) {
    // load the rest of the list first (once), about 50 songs per request
    v.all = v.rows.slice();
    let pages = 0;
    while (v.next && pages++ < 60) {
      if (v.node?.startsWith('pl:') && overBudget('/playlists/x/items')) { libStatus('Loaded as much as is safe for now. Search again in a few minutes for the rest.'); break; }
      libStatus(`Loading ${v.title} to search it... ${v.all.length} songs so far`);
      try {
        const j = v.pick(await api(v.next, { bulk: true }));
        v.all.push(...(j.items || []).map((it, i) => v.map(it, (j.offset || 0) + i)).filter(Boolean));
        v.next = j.next;
      } catch (e) { libStatus('Could not load everything: ' + e.message); break; }
      if (L.view !== v) return;   // you moved to another list meanwhile
    }
    if (!v.next && v.node === 'liked') DB.set('liked', { at: Date.now(), rows: v.all });
    if (!v.next && v.node?.startsWith('pl:')) { const p = plById(v.node.slice(3)); if (p?.snapshot) DB.set(v.node, { snapshot: p.snapshot, at: Date.now(), rows: v.all }); }
  }
  if (L.view !== v) return;
  v.filter = q;
  const words = norm(q).split(/\s+/).filter(Boolean);
  v.rows = !words.length ? v.all.slice() : v.all.filter(r => {
    const hay = norm(`${r.name} ${r.artist} ${r.album}`);
    return words.every(w => hay.includes(w));
  });
  L.sel.clear();
  renderView();
  if (words.length && !v.rows.length) {
    $('#grid tbody').innerHTML = `<tr class="msg"><td colspan="5">No songs in ${esc(v.title)} match "${esc(q)}". Press Esc to see them all, or open Search Spotify to look everywhere.</td></tr>`;
  }
}

/* ------------------------------------------------------------------ saved copies (IndexedDB)
   Playlists are kept on this PC with Spotify's version stamp (snapshot_id). A playlist is only
   downloaded again when its stamp changes, so opening it is instant and costs no requests. */
const DB = (() => {
  let opening;
  const openDb = name => new Promise((res, rej) => {
    const r = indexedDB.open(name, 1); let fresh = false;
    r.onupgradeneeded = () => { fresh = true; r.result.createObjectStore('kv'); };
    r.onsuccess = () => res({ db: r.result, fresh }); r.onerror = () => rej(r.error);
  });
  const open = () => (opening ??= (async () => {
    const { db } = await openDb('soranix');
    return db;
  })());
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction('kv', mode), req = fn(t.objectStore('kv'));
      t.oncomplete = () => res(req?.result); t.onerror = () => rej(t.error);
    });
  };
  // when each saved item was last used (for the cleanup below)
  const used = LS.get('dbUsed', {}); let flush = 0;
  const touch = k => { used[k] = Date.now(); clearTimeout(flush); flush = setTimeout(() => LS.set('dbUsed', used), 5000); };
  return {
    used,
    get: k => run('readonly', st => st.get(k)).then(v => { if (v !== undefined) touch(k); return v; }).catch(() => undefined),
    set: (k, v) => { touch(k); return run('readwrite', st => st.put(JSON.parse(JSON.stringify(v)), k)).catch(() => {}); },
    del: k => { delete used[k]; return run('readwrite', st => st.delete(k)).catch(() => {}); },
    clear: () => { for (const k in used) delete used[k]; LS.set('dbUsed', used); return run('readwrite', st => st.clear()).catch(() => {}); },
    keys: () => run('readonly', st => st.getAllKeys()).catch(() => []),
  };
})();
function savePlaylistList() { LS.set('playlistsCache', S.playlists); }
const ago = t => {
  const m = Math.round((Date.now() - t) / 60000);
  return !t ? 'never' : m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};
/* the small line under "Playlists": when they were refreshed, or how long Spotify wants us to wait */
function playlistsStatus() {
  const wait = pausedFor('/me/playlists');
  if (wait > 0) return `\u23F3 Spotify asks to wait ${Math.ceil(wait / 60000)} min${S.playlists.length ? ' (showing saved list)' : ''}`;
  return `\u27F3 Refresh  \u00B7  updated ${ago(LS.get('playlistsCacheAt', 0))}`;
}
/* Settings > Clear cache: forget every saved playlist and song list on this PC. They are
   downloaded again from Spotify the next time they're needed. */
async function clearCache() {
  await DB.clear();
  LS.del('playlistsCacheAt');
  if (L.view?.all) { L.view.all = null; L.view.filter = null; }
  const wait = pausedFor('/me/playlists');
  if (wait > 0) { renderTree(); return showMsg(`CACHE CLEARED - PLAYLISTS RELOAD IN ${Math.ceil(wait / 60000)} MIN (SPOTIFY ASKED TO WAIT)`, 4000); }
  showMsg('CACHE CLEARED - RELOADING PLAYLISTS...', 2000);
  syncPlaylists(true, true).then(() => showMsg('CACHE CLEARED', 1500)).catch(() => {}).finally(renderTree);
}
async function refreshPlaylistsNow() {
  // showing albums / artists / podcasts? refresh that list instead
  const k = LIBKEY[LIBX.filter];
  if (k && LIBX.filter !== 'playlists') {
    await DB.del('lib:' + k); LIBX[k] = null;
    showMsg('REFRESHING ' + LIBX.filter.toUpperCase() + '...', 1500);
    return setFilter(LIBX.filter);
  }
  const wait = pausedFor('/me/playlists');
  if (wait > 0) return showMsg(`SPOTIFY ASKS TO WAIT ${Math.ceil(wait / 60000)} MIN BEFORE REFRESHING PLAYLISTS`, 3500);
  const since = Date.now() - LS.get('playlistsCacheAt', 0);
  if (since < 2 * 60000) return showMsg(`PLAYLISTS WERE UPDATED ${Math.max(1, Math.round(since / 1000))} SEC AGO - ALREADY UP TO DATE`, 2500);
  if (overBudget('/me/playlists')) return showMsg('REFRESHED A LOT LATELY - SHOWING THE SAVED LIST FOR A FEW MINUTES', 3500);
  showMsg('REFRESHING PLAYLISTS...', 1500);
  try { await syncPlaylists(true, true); showMsg('PLAYLISTS UPDATED', 1500); }
  catch (e) { showMsg(e.status === 429 ? 'SPOTIFY IS BUSY - TRY AGAIN LATER' : 'COULD NOT REFRESH: ' + e.message.toUpperCase(), 3000); }
  renderTree();
}

/* ------------------------------------------------------------------ similar music after a searched song
   Play a song from Search and a mix follows it: artists related to that song's artist (Deezer's
   free public list, since Spotify no longer gives apps genres or related artists), a few songs
   each found on Spotify. How the mix is put together:
   - it stays close to the song you started from: refills mostly use artists related to that song,
     plus a couple related to what's playing now
   - the same artist never plays twice within 4 songs
   - karaoke, instrumental, live and similar versions are left out (nightcore and sped-up stay),
     unless the song you started from is one
   - a few of your Liked Songs by those artists are mixed in (from the saved copy: no requests)
   - songs a mix played in the last 3 days are skipped (it remembers the last 200)
   - skip an artist's song in the first 30 seconds and the mix plays less of them; skip twice
     and they're dropped from this mix
   Related artists and their songs are kept on this PC for a week. */
const RADIO = { on: false, busy: false, resync: false, now: false, idx: -1, syncing: false, seen: new Set(), seed: '', seedTrack: null, down: {}, last: null };
const radioEnabled = () => LS.get('songRadio', true);
const shuffleArr = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const WEEK = 7 * 864e5;
const primaryArtist = t => t?.artists?.[0]?.name || (t?.artist || '').split(',')[0].trim();
async function relatedArtists(name) {
  const key = 'rel:' + norm(name);
  const c = await DB.get(key); if (c && Date.now() - c.at < WEEK) return c.names;
  const J = async u => { const r = await fetch(u); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); };
  try {
    const s = await J('https://api.deezer.com/search/artist?limit=10&q=' + encodeURIComponent(name));
    // same name, and the best-known one if several artists share it
    const a = (s.data || []).filter(x => norm(x.name) === norm(name)).sort((x, y) => (y.nb_fan || 0) - (x.nb_fan || 0))[0];
    const names = a ? ((await J(`https://api.deezer.com/artist/${a.id}/related?limit=20`)).data || []).map(x => x.name) : [];
    DB.set(key, { at: Date.now(), names });
    return names;
  } catch (e) { console.log('[mix] related artists:', e.message); return []; }
}
async function songsBy(name) {
  const key = 'by:' + norm(name);
  const c = await DB.get(key); if (c && Date.now() - c.at < WEEK) return c.rows;
  const j = await api(`/search?q=${encodeURIComponent(`artist:"${name}"`)}&type=track&limit=10`, { bulk: true });
  const rows = (j?.tracks?.items || []).filter(t => t.artists?.some(a => norm(a.name) === norm(name))).map(t => mapTrack(t)).filter(Boolean);
  DB.set(key, { at: Date.now(), rows });
  return rows;
}
/* versions that rarely belong in a mix (nightcore and sped-up are fine) */
const ODD_VERSION = /\b(karaoke|instrumental|a ?cappella|acapella|originally performed|in the style of|tribute to|backing track|music box|lullaby)\b/i;
const LIVE_VERSION = /(\(|\[|- )live\b|\blive (at|in|from|on)\b|\(live\)/i;
function fitsMix(t) {
  const seed = RADIO.seedTrack || {};
  const me = `${t.name} ${t.album}`, them = `${seed.name || ''} ${seed.album || ''}`;
  if (ODD_VERSION.test(me) && !ODD_VERSION.test(them)) return false;
  if (LIVE_VERSION.test(me) && !LIVE_VERSION.test(them)) return false;
  return true;
}
/* what mixes played lately: song -> when (the last 200) */
function notePlayed(t) {
  const h = LS.get('mixHistory', {});
  h[songKey(t)] = Date.now();
  for (const k of Object.keys(h).sort((a, b) => h[b] - h[a]).slice(200)) delete h[k];
  LS.set('mixHistory', h);
}
async function likedBy(names) {
  const c = await DB.get('liked'); if (!c?.rows) return [];
  const want = new Set(names.map(norm));
  return c.rows.filter(r => (r.artists || []).some(a => want.has(norm(a.name))) || want.has(norm(primaryArtist(r))));
}
/* order songs so no artist comes back within 4 songs (counting what's already queued) */
function spreadArtists(list, before = []) {
  const left = list.slice(), out = [], placed = before.map(t => norm(primaryArtist(t)));
  const art = t => norm(primaryArtist(t));
  while (left.length) {
    const recent = new Set(placed.slice(-4));
    const remaining = {}; left.forEach(t => { remaining[art(t)] = (remaining[art(t)] || 0) + 1; });
    let pick = -1;
    const allowed = left.map((t, k) => k).filter(k => !recent.has(art(left[k])));
    if (allowed.length) {
      // the artist with the most songs still waiting goes first, so nobody gets stuck at the end
      const most = Math.max(...allowed.map(k => remaining[art(left[k])]));
      const best = allowed.filter(k => remaining[art(left[k])] === most);
      pick = best[Math.floor(Math.random() * best.length)];
    } else {
      // every artist left was just played: take the one played longest ago
      const lastAt = t => placed.lastIndexOf(art(t));
      pick = left.reduce((b, t, k) => (lastAt(t) < lastAt(left[b]) ? k : b), 0);
    }
    const [t] = left.splice(pick, 1); out.push(t); placed.push(art(t));
  }
  return out;
}
async function buildMix(cur) {
  const seedName = RADIO.seed; if (!seedName) return [];
  const curName = primaryArtist(cur);
  const hist = LS.get('mixHistory', {});
  const ok = t => { const k = songKey(t); return !RADIO.seen.has(k) && !(hist[k] && Date.now() - hist[k] < 3 * 864e5) && fitsMix(t); };
  const down = n => RADIO.down[norm(n)] || 0;
  // mostly artists related to the song you started from, a couple related to what's playing now
  const fromSeed = await relatedArtists(seedName);
  const fromCur = curName && norm(curName) !== norm(seedName) ? await relatedArtists(curName) : [];
  const pool = [...new Set([...shuffleArr(fromSeed.slice(0, 15)).slice(0, 5), ...shuffleArr(fromCur.slice(0, 10)).slice(0, 2)])]
    .filter(n => down(n) < 2 && norm(n) !== norm(seedName));
  const out = [];
  for (const n of pool) {
    try { out.push(...shuffleArr((await songsBy(n)).filter(ok)).slice(0, down(n) ? 1 : 3)); }
    catch (e) { if (e.status === 429) break; }
  }
  // a couple more by the artist you started with (more if little else was found)
  if (down(seedName) < 2) { try { out.push(...shuffleArr((await songsBy(seedName)).filter(ok)).slice(0, out.length < 5 ? 6 : 2)); } catch {} }
  // a few songs you already like by these artists
  out.push(...shuffleArr((await likedBy([seedName, ...pool])).filter(ok)).slice(0, 3));
  const uniq = out.filter(t => { const k = songKey(t); if (RADIO.seen.has(k)) return false; RADIO.seen.add(k); return true; });
  return spreadArtists(uniq, S.now.slice(-4));
}
async function playWithRadio(r) {
  S.src = 'lib'; S.lib = [{ ...r }]; saveNow(); renderPL(false);
  Object.assign(RADIO, { on: true, seen: new Set([songKey(r)]), seed: primaryArtist(r), seedTrack: r, down: {}, last: null });
  extendRadio(r, true);            // start building the mix while the song starts
  await playIndex(0);
  showMsg('MAKING A MIX OF SIMILAR MUSIC...', 2500);
}
async function extendRadio(cur, now) {
  if (RADIO.busy) return; RADIO.busy = true;
  if (isShown('eq') && !UPN.items.length) renderUpNext();
  try {
    const mix = await buildMix(cur);
    if (!RADIO.on) return;
    if (!mix.length) return showMsg('NO SIMILAR MUSIC FOUND FOR THIS SONG', 2500);
    S.now.push(...mix); saveNow();
    // Spotify hears about the new songs at the end of the song that's playing (see radioHandover):
    // handing it a new list restarts playback, which in the middle of a song is an audible stutter
    RADIO.resync = true;
    showMsg(`UP NEXT: ${mix.length} SONGS LIKE ${RADIO.seed}`.toUpperCase(), 3000);
  } finally { RADIO.busy = false; if (isShown('eq')) loadUpNext(); }
}
/* The mix reaches Spotify in the last moment of the song that's playing: the next song starts from
   the new list (one request, as before), and nothing restarts in the middle of a song. Pressing
   Next or picking a song hands it over too (playIndex sends the whole list). */
setInterval(() => {
  if (!RADIO.on || !RADIO.resync || RADIO.syncing || S.paused || !S.track || !S.dur) return;
  if (S.dur - curPos() > 900) return;
  const i = plIndexOfCurrent(); if (i < 0 || i + 1 >= S.now.length) return;
  RADIO.syncing = true;
  Promise.resolve(playIndex(i + 1)).finally(() => { RADIO.syncing = false; upNextSoon(1500); });
}, 250);
/* skipped twice: take that artist's remaining songs out of this mix */
function dropUpcoming(artist, from) {
  const k = norm(artist);
  const before = S.now.length;
  S.now = S.now.filter((t, n) => n <= from || norm(primaryArtist(t)) !== k);
  if (S.now.length !== before) { saveNow(); renderPL(false); RADIO.resync = true; RADIO.now = true; }
}
function radioTick(changed, paused) {
  const i = plIndexOfCurrent();
  // the song before was skipped early: play less of that artist
  if (changed && RADIO.last?.inMix && RADIO.last.pos < 30000 && RADIO.last.dur > 45000) {
    const k = norm(RADIO.last.artist);
    RADIO.down[k] = (RADIO.down[k] || 0) + 1;
    console.log('[mix] skipped', RADIO.last.artist, 'x' + RADIO.down[k]);
    if (RADIO.down[k] >= 2 && i >= 0) dropUpcoming(RADIO.last.artist, i);
  }
  if (i < 0) {
    // the mix wasn't handed over in time and Spotify went on to something of its own: back to the mix
    if (changed && RADIO.resync && RADIO.idx >= 0 && RADIO.idx + 1 < S.now.length && !RADIO.syncing) { RADIO.resync = false; playIndex(RADIO.idx + 1); return; }
    if (changed) RADIO.on = false; return;   // something else is playing now
  }
  RADIO.idx = i;
  if (changed) notePlayed(S.now[i]);
  RADIO.last = { artist: primaryArtist(S.now[i]), pos: curPos(), dur: S.dur, inMix: i > 0 };
  if (changed && i >= S.now.length - 3) extendRadio(S.now[i], false);
}

/* ------------------------------------------------------------------ Spotify web session
   Like spotifast's librespot session: the heavy reads go through a hidden Spotify web player
   (main.js, spw-preload.js) with the same internal requests Spotify's own player makes, which
   don't count against this app's Web API limits. They're answered here in the Web API's own
   shape, so the rest of Soranix doesn't know the difference:
     /playlists/{id}/items   (anyone's playlist, Spotify's own too, every song)
     /artists/{id}, /artists/{id}/albums, /albums/{id}, /albums/{id}/tracks
     /search (songs, artists, albums, playlists)
   Anything else, or any failure, goes to the Web API as before. It uses the Spotify sign-in
   Soranix already has; Settings > Spotify web session turns it off. */
const SPW = { on: LS.get('spwOn', true), ok: false, checked: 0, n: 0, fails: 0, plName: {} };
const SPW_PATHS = /^\/(playlists\/[0-9A-Za-z]{22}\/items|artists\/[0-9A-Za-z]{22}(\/albums)?|albums\/[0-9A-Za-z]{22}(\/tracks)?|search)$/;
async function spwReady() {
  if (!SPW.on || YT.on || !window.desktop?.spw) return false;
  if (SPW.asking) return SPW.asking;   // (one check at a time; the others wait for it)
  if (Date.now() - SPW.checked < (SPW.ok ? 300000 : 60000)) return SPW.ok;
  SPW.asking = (async () => {
    try { const s = await window.desktop.spw('status'); SPW.ok = !!s?.signedIn; } catch { SPW.ok = false; }
    SPW.checked = Date.now(); SPW.asking = null;
    return SPW.ok;
  })();
  return SPW.asking;
}
function setSpw(on) {
  SPW.on = on; LS.set('spwOn', on); SPW.checked = 0;
  if (!on) window.desktop?.spw?.('stop'); else spwReady();
  showMsg(on ? 'SPOTIFY WEB SESSION: ON' : 'SPOTIFY WEB SESSION: OFF (WEB API ONLY)', 2500);
}
const spq = (name, vars) => { SPW.n++; return window.desktop.spw('query', [name, vars]); };
const pfId = uri => String(uri || '').split(':').pop();
const pfImgs = src => (src || []).slice().sort((a, b) => (b.width || 0) - (a.width || 0)).map(s => ({ url: s.url, width: s.width || null, height: s.height || null }));
const pfArtists = a => (a?.items || []).map(x => ({ type: 'artist', id: pfId(x.uri), uri: x.uri, name: x.profile?.name || '' }));
function pfTrack(d, album) {
  if (!d?.uri?.startsWith('spotify:track:')) return null;   // (local files and episodes: as the Web API, not songs)
  const al = album || d.albumOfTrack;
  return {
    type: 'track', id: pfId(d.uri), uri: d.uri, name: d.name || '',
    duration_ms: d.trackDuration?.totalMilliseconds ?? d.duration?.totalMilliseconds ?? 0,
    artists: pfArtists(d.artists), explicit: d.contentRating?.label === 'EXPLICIT', is_playable: d.playability?.playable !== false,
    track_number: d.trackNumber, disc_number: d.discNumber,
    ...(al?.uri ? { album: { type: 'album', id: pfId(al.uri), uri: al.uri, name: al.name || '', images: pfImgs(al.coverArt?.sources) } } : {}),
  };
}
const pfDate = d => d?.isoString ? d.isoString.slice(0, d.precision === 'YEAR' ? 4 : d.precision === 'MONTH' ? 7 : 10) : d?.year ? String(d.year) : '';
const pfAlbum = a => a?.uri ? {
  type: 'album', album_type: String(a.type || 'album').toLowerCase(), id: pfId(a.uri), uri: a.uri, name: a.name || '',
  artists: pfArtists(a.artists), release_date: pfDate(a.date), total_tracks: a.tracks?.totalCount ?? a.tracksV2?.totalCount, images: pfImgs(a.coverArt?.sources),
} : null;
const pfArtist = a => a?.uri ? {
  type: 'artist', id: pfId(a.uri), uri: a.uri, name: a.profile?.name || '', genres: [],
  images: pfImgs(a.visuals?.avatarImage?.sources), followers: { total: a.stats?.followers ?? null },
} : null;
const pfPlaylist = p => p?.uri ? {
  type: 'playlist', id: pfId(p.uri), uri: p.uri, name: p.name || '', description: p.description || '',
  owner: { id: pfId(p.ownerV2?.data?.uri), display_name: p.ownerV2?.data?.name || '' },
  images: pfImgs(p.images?.items?.[0]?.sources), collaborative: false, public: true,
} : null;
// a Web API page: items, total, and the address of the next page (the same request, further on)
function pfPage(u, items, total, off, lim) {
  let next = null;
  if (off + lim < total) { const n = new URL(u); n.searchParams.set('offset', off + lim); n.searchParams.set('limit', lim); next = n.href; }
  return { href: u.href, items, total, offset: off, limit: lim, next };
}
async function spwRoute(path) {
  const u = new URL(path.startsWith('http') ? path : API + path);
  const p = u.pathname.replace(/^\/v1/, ''), q = u.searchParams;
  if (!SPW_PATHS.test(p) || !(await spwReady())) return null;
  const off = Math.max(0, +q.get('offset') || 0), lim = Math.max(1, Math.min(+q.get('limit') || 20, 100));
  const [, kind, id, sub] = /^\/(\w+)(?:\/(\w+))?(?:\/(\w+))?$/.exec(p);
  if (kind === 'playlists') {
    const d = (await spq('fetchPlaylist', { uri: 'spotify:playlist:' + id, offset: off, limit: lim, enableWatchFeedEntrypoint: false }))?.playlistV2;
    if (!d?.content) throw new Error('playlist not readable');
    SPW.plName[id] = { name: d.name || '', owner: d.ownerV2?.data?.name || '' };   // (a playlist opened from a link shows its name)
    const items = d.content.items.map(x => { const t = pfTrack(x.itemV2?.data); return { added_at: x.addedAt?.isoString || null, uid: x.uid || null, is_local: !t, item: t, track: t }; });
    return pfPage(u, items, d.content.totalCount ?? items.length, off, lim);
  }
  if (kind === 'artists' && !sub) {
    const a = (await spq('queryArtistOverview', { uri: 'spotify:artist:' + id, locale: '', includePrerelease: false }))?.artistUnion;
    const r = pfArtist(a); if (!r) throw new Error('artist not readable');
    return r;
  }
  if (kind === 'artists' && sub === 'albums') {
    const groups = (q.get('include_groups') || 'album,single,compilation').split(',');
    const all = ['album', 'single', 'compilation'].every(g => groups.includes(g));
    const d = (await spq('queryArtistDiscographyAll', { uri: 'spotify:artist:' + id, offset: off, limit: lim, order: 'DATE_DESC' }))?.artistUnion?.discography?.all;
    if (!d) throw new Error('albums not readable');
    let items = d.items.map(x => pfAlbum(x.releases?.items?.[0])).filter(Boolean);
    if (!all) items = items.filter(a => groups.includes(a.album_type));
    return pfPage(u, items, d.totalCount ?? items.length, off, lim);
  }
  if (kind === 'albums') {
    const a = (await spq('getAlbum', { uri: 'spotify:album:' + id, locale: '', offset: sub ? off : 0, limit: sub ? lim : 50 }))?.albumUnion;
    if (!a?.tracksV2) throw new Error('album not readable');
    const tracks = a.tracksV2.items.map(x => { const t = pfTrack(x.track, null); if (t) delete t.album; return t; }).filter(Boolean);
    const page = pfPage(sub ? u : new URL(API + `/albums/${id}/tracks`), tracks, a.tracksV2.totalCount ?? tracks.length, sub ? off : 0, sub ? lim : 50);
    return sub ? page : { ...pfAlbum(a), tracks: page };
  }
  if (kind === 'search') {
    const types = (q.get('type') || '').split(',');
    if (!types.every(t => ['track', 'artist', 'album', 'playlist'].includes(t))) return null;   // (podcasts: the Web API)
    // field filters (artist:"Name") aren't understood there: the words are searched, and the
    // results kept to that artist
    const raw = q.get('q') || '', who = /artist:"([^"]+)"/i.exec(raw)?.[1]?.toLowerCase();
    const term = raw.replace(/\b\w+:"([^"]*)"/g, '$1').replace(/\b\w+:(\S+)/g, '$1').trim();
    const s = (await spq('searchDesktop', { searchTerm: term, offset: off, limit: lim, numberOfTopResults: 5, includeAudiobooks: false, includePreReleases: false, includeLocalConcertsField: false, includeArtistHasConcertsField: false }))?.searchV2;
    if (!s) throw new Error('search failed');
    const byWho = list => !who ? list : list.filter(x => (x.artists || []).some(a => a.name.toLowerCase() === who) || (x.type === 'artist' && x.name.toLowerCase() === who));
    const out = {};
    if (types.includes('track')) out.tracks = pfPage(u, byWho((s.tracksV2?.items || []).map(x => pfTrack(x.item?.data)).filter(Boolean)), s.tracksV2?.totalCount ?? 0, off, lim);
    if (types.includes('artist')) out.artists = pfPage(u, byWho((s.artists?.items || []).map(x => pfArtist(x.data)).filter(Boolean)), s.artists?.totalCount ?? 0, off, lim);
    if (types.includes('album')) out.albums = pfPage(u, byWho((s.albumsV2?.items || []).map(x => pfAlbum(x.data)).filter(Boolean)), s.albumsV2?.totalCount ?? 0, off, lim);
    if (types.includes('playlist')) out.playlists = pfPage(u, (s.playlists?.items || []).map(x => pfPlaylist(x.data)).filter(Boolean), s.playlists?.totalCount ?? 0, off, lim);
    return out;
  }
  return null;
}

/* ------------------------------------------------------------------ saved answers
   Some Spotify answers are kept on this PC (search results for a day, album tracklists for
   good, your top lists for a day). At most 400 are kept; the oldest go first. */
const DAY = 864e5;
function saveAnswer(path, j) {
  DB.set('get:' + path, { at: Date.now(), j });
  const idx = LS.get('savedAnswers', []).filter(p => p !== path);
  idx.push(path);
  while (idx.length > 400) DB.del('get:' + idx.shift());
  LS.set('savedAnswers', idx);
}
/* ------------------------------------------------------------------ Windows media controls
   The song, artist and cover show in Windows' media flyout (volume / lock screen), and its
   buttons and your keyboard's media keys control Soranix.
   The music itself plays inside Spotify's player frame, which Windows would describe only as
   "Soranix", so this page plays a silent sound alongside it: that makes Windows read the
   details from here. No Spotify requests: everything comes from the player. */
const OSM = { el: null, key: '', playing: null, posAt: 0 };
function silentTrack() {
  if (OSM.el) return OSM.el;
  const rate = 8000, n = rate, b = new ArrayBuffer(44 + n * 2), d = new DataView(b);   // 1 s of silence (WAV)
  const w = (o, s) => [...s].forEach((c, i) => d.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); d.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt '); d.setUint32(16, 16, true); d.setUint16(20, 1, true); d.setUint16(22, 1, true);
  d.setUint32(24, rate, true); d.setUint32(28, rate * 2, true); d.setUint16(32, 2, true); d.setUint16(34, 16, true); w(36, 'data'); d.setUint32(40, n * 2, true);
  const el = document.createElement('audio');
  el.src = URL.createObjectURL(new Blob([b], { type: 'audio/wav' })); el.loop = true; el.volume = 0.01;
  document.body.appendChild(el);
  return (OSM.el = el);
}
function osMedia(changed) {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession, t = S.track;
  if (!t) { if (OSM.key) { OSM.key = ''; ms.metadata = null; ms.playbackState = 'none'; OSM.el?.pause(); } return; }
  const key = t.uri;
  if (changed || key !== OSM.key) {
    OSM.key = key;
    ms.metadata = new MediaMetadata({
      title: t.name, artist: (t.artists || []).map(a => a.name).join(', '), album: t.album?.name || '',
      artwork: (t.album?.images || []).filter(i => i?.url).map(i => ({ src: i.url, sizes: i.width ? `${i.width}x${i.height}` : '640x640', type: 'image/jpeg' })),
    });
  }
  const playing = !S.paused;
  if (playing !== OSM.playing || changed) {
    OSM.playing = playing;
    ms.playbackState = playing ? 'playing' : 'paused';
    const el = silentTrack();
    if (playing) el.play().catch(() => {}); else el.pause();
  }
  // the time bar (only when something changed or every 10 s; Windows moves it on by itself)
  if (S.dur && (changed || Date.now() - OSM.posAt > 10000)) {
    OSM.posAt = Date.now();
    try { ms.setPositionState({ duration: S.dur / 1000, position: Math.min(S.dur, curPos()) / 1000, playbackRate: 1 }); } catch {}
  }
}
function setupOsMedia() {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  const h = {
    play: () => { if (S.track && S.paused) S.player.resume(); else if (!S.track) T.play(); },
    pause: () => { if (S.track && !S.paused) S.player.pause(); },
    stop: () => T.stop(),
    previoustrack: () => T.prev(),
    nexttrack: () => T.next(),
    seekto: d => { if (S.track && d.seekTime != null) S.player.seek(Math.round(d.seekTime * 1000)); },
  };
  for (const [a, fn] of Object.entries(h)) { try { ms.setActionHandler(a, d => { S.activeAt = Date.now(); OSM.posAt = 0; fn(d); }); } catch {} }
}
setupOsMedia();

/* ------------------------------------------------------------------ updates
   Soranix checks GitHub for a newer release twice a day and asks before installing it. "Later"
   hides that version for a day; Settings > Check for updates asks right away. */
let APP_VERSION = '';
// a Linux distribution's package: its package manager updates Soranix
let UPD_MANAGED = false;
window.desktop?.updateManaged?.().then(v => { UPD_MANAGED = !!v; }).catch(() => {});
/* While an update downloads, the player's display takes turns: 5 seconds of the download's
   progress, 5 seconds of the song, and so on, so it's clear the update is on its way. */
const UPDL = { on: false, version: '', pct: 0, t0: 0 };
function updateBanner(now) {
  if (!UPDL.on || Math.floor((now - UPDL.t0) / 5000) % 2) return null;
  return tr(`DOWNLOADING UPDATE${UPDL.version ? ' ' + UPDL.version : ''}: ${UPDL.pct}%`);
}
window.desktop?.appVersion?.().then(v => { APP_VERSION = v || ''; setTimeout(whatsNewAfterUpdate, 2500); });
// an update downloading while the player restarted (a switch to YouTube Music / SoundCloud and back):
// its progress shows again right away, in every mode
window.desktop?.updateProgress?.().then(d => { if (d) Object.assign(UPDL, { on: true, version: d.version || '', pct: d.pct || 0, t0: performance.now() }); }).catch(() => {});

/* What's new: on the first start after an update, the new version's release notes show once.
   They were saved when you pressed Install, so no request is needed; otherwise (installed by
   hand) they come from GitHub once and are kept. Settings > What's new shows them again. */
const notesText = md => String(md || '').replace(/\r/g, '')
  .split(/^#+\s*install\b/im)[0]                     // the install steps aren't news
  .replace(/^#+\s*/gm, '').replace(/\*\*|__|`/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  .split('\n').map(l => l.trim()).filter(l => l && !/^what'?s new:?$/i.test(l))
  // bullets as dots, and a gap above each heading
  .map((l, i) => (/^[-*]\s/.test(l) ? '• ' + l.slice(2) : (i ? '\n' : '') + l.toUpperCase())).join('\n');
async function notesFor(version) {
  const saved = LS.get('notes:' + version);
  if (saved) return saved;
  const r = await fetch(`https://api.github.com/repos/mixooo/Soranix/releases/tags/v${version}`, { headers: { Accept: 'application/vnd.github+json' } });
  if (!r.ok) throw new Error('GitHub answered ' + r.status);
  const text = notesText((await r.json()).body);
  if (text) LS.set('notes:' + version, text);
  return text;
}
async function showWhatsNew(manual = false) {
  const v = APP_VERSION;
  if (!v) return;
  let text = '';
  try { text = await notesFor(v); }
  catch (e) { if (manual) return winAlert(`The notes for Soranix ${v} couldn't be loaded (${e.message}).\n\nThey're also on github.com/mixooo/Soranix/releases`, { title: "WHAT'S NEW" }); return; }
  if (!text) { if (manual) winAlert(`No notes were published for Soranix ${v}.`, { title: "WHAT'S NEW" }); return; }
  winAlert(text, { title: `WHAT'S NEW IN SORANIX ${v}`, ok: 'Close', wide: true });
}
function whatsNewAfterUpdate() {
  const v = APP_VERSION, seen = LS.get('seenVersion');
  if (!v || seen === v) return;
  LS.set('seenVersion', v);
  // a brand-new install (nothing saved yet) doesn't need the news, only people who updated
  if (!seen && !LS.get('pos') && !LS.get('me')) return;
  // old saved notes aren't needed any more
  for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (/^spotamp\.notes:/.test(k) && k !== 'spotamp.notes:' + v) localStorage.removeItem(k); }
  showWhatsNew();
}
const plainNotes = md => String(md || '')
  .replace(/\r/g, '').replace(/^#+\s*/gm, '').replace(/\*\*|__|`/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  .split('\n').map(l => l.trim()).filter(l => l && !/^what'?s new:?$/i.test(l)).slice(0, 10).join('\n');
window.desktop?.onUpdate?.(async m => {
  if (m.state === 'available') {
    const later = LS.get('updLater');
    // (Later quiets the twice-a-day check for a day; at every launch it's asked again)
    if (!m.manual && !m.launch && later?.version === m.version && Date.now() - later.at < DAY) return;
    const notes = plainNotes(m.notes);
    const yes = await winConfirm(
      `Soranix ${m.version} is available (you have ${m.current}).\n\n` +
      (notes ? `What's new:\n${notes}\n\n` : '') +
      `Install it now? Soranix downloads it (${m.sizeMB} MB), checks it, closes, updates and starts again.`,
      { title: 'UPDATE AVAILABLE', ok: 'Install', cancel: 'Later', wide: true });
    if (yes) { LS.set('notes:' + m.version, notesText(m.notes)); Object.assign(UPDL,{ on: true, version: m.version, pct: 0, t0: performance.now() }); window.desktop.installUpdate(); }
    else LS.set('updLater', { version: m.version, at: Date.now() });
  } else if (m.state === 'downloading') { UPDL.pct = m.pct; if (m.version) UPDL.version = m.version; if (!UPDL.on) Object.assign(UPDL, { on: true, t0: performance.now() }); }
  else if (m.state === 'installing') { UPDL.on = false; showMsg(`INSTALLING SORANIX ${m.version} - BACK IN A FEW SECONDS`, 8000); }
  else if (m.state === 'none') showMsg(`SORANIX ${m.version} IS THE LATEST VERSION`, 2500);
  else if (m.state === 'error') (UPDL.on = false), winAlert('The update could not be installed:\n' + m.message + '\n\nYou can also download it from github.com/mixooo/Soranix/releases', { title: 'UPDATE' });
});

/* buttons under the taskbar preview (point at Soranix on the taskbar) */
window.desktop?.onThumbCmd?.(cmd => {
  S.activeAt = Date.now();
  if (cmd === 'play') { if (S.track && !S.paused) return; return T.play(); }   // already playing: don't restart the song
  // from the global hotkeys
  if (cmd === 'toggle') return S.track ? T.pause() : T.play();
  if (cmd === 'volup' || cmd === 'voldown') { setVol(S.vol + (cmd === 'volup' ? 5 : -5)); return showMsg('VOLUME: ' + S.vol + '%', 1000); }
  if (T[cmd]) T[cmd]();
});
/* Settings > Lower music while someone talks: the desktop app's sound helper watches voice chat
   apps (Discord, TeamSpeak, Mumble, Teams...) and turns Soranix down while one plays sound, then
   back up. Off by default. (A game's own voice chat is part of the game's sound, so it can't be
   told apart from the game.) */
function setDuck(v, quiet = false) {
  LS.set('duck', v);
  window.desktop?.setDuck?.(v);
  if (!quiet) showMsg(v ? `VOICE CHAT: MUSIC ${v === 100 ? 'SILENT' : v + '% QUIETER'} WHILE SOMEONE TALKS` : 'VOICE CHAT DUCKING: OFF', 2500);
}
if (LS.get('duck', 0)) setDuck(LS.get('duck', 0), true);
/* Settings > Global hotkeys: Ctrl+Alt+Space play / pause, Ctrl+Alt+Right / Left next / previous,
   Ctrl+Alt+Up / Down volume, even while a game or another app has the keyboard. Off by default,
   so they never take keys a game uses. */
const GK = { got: {} };
const keyName = k => (k || '').replace(/Control/g, 'Ctrl');
async function setGlobalKeys(on, quiet = false) {
  if (!window.desktop?.globalKeys) return;
  LS.set('globalKeys', on);
  GK.got = (await window.desktop.globalKeys(on)) || {};
  if (!on) return quiet || showMsg('GLOBAL HOTKEYS OFF', 2000);
  const names = { toggle: 'Play / pause', next: 'Next', prev: 'Previous', volup: 'Volume up', voldown: 'Volume down' };
  const missing = Object.keys(names).filter(c => !GK.got[c]);
  if (quiet) return;
  winAlert('Global hotkeys are on. They work even while a game or another app is in front:\n\n' +
    Object.entries(names).map(([c, n]) => `${n}: ${GK.got[c] ? keyName(GK.got[c]) : '(taken by another program)'}`).join('\n') +
    (missing.length ? '\n\nAnother program on this PC already uses the missing keys.' : ''), { title: 'GLOBAL HOTKEYS' });
}
if (LS.get('globalKeys', false)) setGlobalKeys(true, true);
/* you're away: nothing playing and no clicks or keys for 20 minutes */
const away = () => S.paused !== false && Date.now() - (S.activeAt || Date.now()) > 20 * 60000;

/* ------------------------------------------------------------------ cleanup of saved copies
   Once a day: anything not opened for 60 days is deleted, and if Soranix's storage ever goes
   over 50 MB, the least recently used quarter goes too. */
async function cleanSaved() {
  if (Date.now() - LS.get('dbCleanAt', 0) < DAY) return;
  LS.set('dbCleanAt', Date.now());
  const keys = (await DB.keys()).map(String), now = Date.now(), used = DB.used;
  for (const k of keys) if (!used[k]) used[k] = now;           // saved before this was tracked
  for (const k of Object.keys(used)) if (!keys.includes(k)) delete used[k];
  const old = keys.filter(k => now - used[k] > 60 * DAY);
  for (const k of old) await DB.del(k);
  const est = await navigator.storage?.estimate?.().catch(() => null);
  let trimmed = 0;
  if (est?.usage > 50 * 1048576) {
    const rest = keys.filter(k => !old.includes(k)).sort((a, b) => used[a] - used[b]);
    for (const k of rest.slice(0, Math.ceil(rest.length / 4))) { await DB.del(k); trimmed++; }
  }
  LS.set('dbUsed', used);
  LS.set('savedAnswers', LS.get('savedAnswers', []).filter(p => used['get:' + p]));
  console.log('[cleanup] saved items:', keys.length, 'removed unused:', old.length, 'trimmed:', trimmed, 'storage MB:', est ? (est.usage / 1048576).toFixed(1) : '?');
}

/* ------------------------------------------------------------------ shortcut helpers */
/* Ctrl+K / Ctrl+L: search all of Spotify. Ctrl+F: search inside the open list (Liked Songs or a
   playlist); anywhere else it searches Spotify too. */
function focusSearch(where) {
  if (!S.me) return showMsg('CONNECT SPOTIFY FIRST', 2000);
  showWin('lib', true);
  if (where === 'spotify' && listSearchable(L.view)) openNode('search');
  if (where === 'list' && !listSearchable(L.view)) showMsg('OPEN LIKED SONGS OR A PLAYLIST TO SEARCH INSIDE IT', 2500);
  const q = $('#q'); q.focus(); q.select();
}
function libBack() {
  const v = L.history.pop(); if (!v) return;
  if (L.view) (L.fwd ||= []).push(L.view);
  setView(v, false);
}
function libForward() {
  const v = L.fwd?.pop(); if (!v) return;
  if (L.view) L.history.push(L.view);
  setView(v, false);
}
function toggleMute() {
  if (S.vol > 0) { S.unmuteVol = S.vol; setVol(0); showMsg('MUTED  (CTRL+SHIFT+DOWN AGAIN TO UNMUTE)', 1800); }
  else { setVol(S.unmuteVol || 50); showMsg('VOLUME: ' + S.vol + '%', 1000); }
}
/* Ctrl+P: the Settings menu, opened at the main window's options button */
/* Settings > Close to tray / Open when Windows starts (kept by the desktop app) */
let TRAYS = null;
const OS_NAME = { darwin: 'your Mac', linux: 'your computer' }[window.desktop?.platform] || 'Windows';
window.desktop?.tray?.().then(r => { TRAYS = r; }).catch(() => {});
async function setTray(change) {
  try { TRAYS = await window.desktop.tray(change); } catch (e) { return showMsg('COULD NOT CHANGE IT: ' + e.message.toUpperCase(), 3000); }
  if ('tray' in change) showMsg(TRAYS.tray ? 'CLOSE KEEPS SORANIX IN THE TRAY' : 'CLOSE QUITS SORANIX', 2500);
  if ('startup' in change) showMsg(TRAYS.startup ? `SORANIX OPENS WHEN ${OS_NAME.toUpperCase()} STARTS` : `SORANIX NO LONGER OPENS WITH ${OS_NAME.toUpperCase()}`, 2500);
}
/* Settings > Song on the taskbar button and Song popup (both off until turned on). One check a
   second of what plays, whatever the service: S.track / S.pos / S.dur are kept by each of them. */
let songExtrasKey = '', songExtrasLast = '';
function songExtrasTick() {
  const t = S.track, on = !!t && !S.stopped;
  const artist = t ? (t.artists || []).map(a => a.name).join(', ') : '';
  if (window.desktop?.taskbarSong) {
    if (LS.get('taskbarSong', false) && on) window.desktop.taskbarSong({ title: `${artist ? artist + ' - ' : ''}${t.name} - Soranix`, pos: curPos(), dur: S.dur, paused: !!S.paused });
    else if (songExtrasLast) window.desktop.taskbarSong(null);
    songExtrasLast = LS.get('taskbarSong', false) && on ? 'on' : '';
  }
  const key = on ? (t.uri || t.id || t.name) : '';
  if (key && key !== songExtrasKey && LS.get('songPopup', false) && window.desktop?.songPopup) {
    const imgs = t.album?.images || [];
    const c = SKIN.on ? SKIN.colors : {};
    window.desktop.songPopup({ title: t.name, artist, img: (imgs[1] || imgs[0])?.url || '', bg: c.plBg, fg: c.plNormal, hi: c.plCurrent });
  }
  if (key) songExtrasKey = key;
}
function songExtrasStart() {
  setInterval(() => { songExtrasTick(); resumeTick(); }, 1000);
  addEventListener('beforeunload', () => resumeTick(true));
  resumeCueStart();
  // Settings > Sound output: the device chosen last time
  if (LS.get('audioOut', '') && window.desktop?.audioOut) window.desktop.audioOut(LS.get('audioOut', ''));
}
function setSongExtra(k, on, msg) { LS.set(k, on); showMsg(msg, 2000); songExtrasTick(); }

/* Settings > Resume where you left off: what plays is remembered (the list that plays is kept
   anyway: plSrc / plLib), and on the next start Play picks it up at the same second, on the same
   service. Nothing plays by itself; playing anything else forgets it. */
let resumeSaved = 0;
function resumeTick(now) {
  if (S.cue && S.track && !S.stopped && !S.paused && !S.cue.going) S.cue = null;   // something else plays: the cue is gone
  if (!LS.get('resume', false) || !S.track || S.stopped) return;
  if (!now && Date.now() - resumeSaved < 5000) return;
  resumeSaved = Date.now();
  LS.set('resumeAt', { uri: S.track.uri, name: S.track.name, i: plIndexOfCurrent(), pos: Math.round(curPos()), src: S.src, row: curRow() });
}
function resumeCueStart() {
  const r = LS.get('resume', false) && LS.get('resumeAt');
  if (!r?.uri || !(r.pos >= 0)) return;
  S.cue = r;
  setTimeout(() => { if (S.cue === r && !S.track) showMsg(`PRESS PLAY TO PICK UP ${String(r.name || '').toUpperCase()} AT ${fmt(r.pos)}`, 6000); }, 4000);
}
// T.play from a stop: the remembered song, then the remembered second
function resumeCuePlay() {
  const c = S.cue;
  if (!c || c.src !== S.src || c.row !== curRow()) { S.cue = null; return false; }
  const i = sameTrack(S.now[c.i], c) ? c.i : S.now.findIndex(x => sameTrack(x, c));
  if (i < 0) { S.cue = null; return false; }
  c.going = true;
  playIndex(i);
  const t0 = Date.now();
  const wait = setInterval(() => {
    if (Date.now() - t0 > 20000 || S.cue !== c) { clearInterval(wait); if (S.cue === c) S.cue = null; return; }
    if (!S.track || !sameTrack(S.track, c) || S.paused || !S.dur) return;
    clearInterval(wait); S.cue = null;
    const ms = Math.min(c.pos, Math.max(0, S.dur - 3000));
    if (ms > 1000) { S.player.seek(ms); S.pos = ms; S.ts = performance.now(); showMsg('PICKED UP AT ' + fmt(ms), 2000); }
  }, 250);
  return true;
}

/* Settings > Sound output: which speakers or headphones Soranix plays to. Kept by name: each
   frame that plays (Spotify's player, YouTube Music, this page) finds that device itself. */
/* Settings > Startup sound: a sound file of your own (none comes with Soranix), played once when
   Soranix starts, at the player's volume and on Settings > Sound output. Not when the player
   restarts to switch services (sessionStorage lasts through those reloads, not a new start). */
async function startupSound(test = false) {
  if (!window.desktop?.startupSound) return;
  if (!test) {
    if (!LS.get('startSound', false) || sessionStorage.getItem('sxStartSound')) return;
    sessionStorage.setItem('sxStartSound', '1');
  }
  const s = await window.desktop.startupSound('get').catch(() => null);
  if (!s?.data) { if (test) showMsg('NO STARTUP SOUND PICKED YET', 2000); return; }
  const url = URL.createObjectURL(new Blob([s.data], { type: s.mime }));
  const a = new Audio(url);
  a.volume = Math.max(0, Math.min(1, (Number(S.vol) || 0) / 100));
  const out = LS.get('audioOut', '');
  if (out && a.setSinkId) {
    try { const d = (await navigator.mediaDevices.enumerateDevices()).find(x => x.kind === 'audiooutput' && x.label === out); if (d) await a.setSinkId(d.deviceId); } catch {}
  }
  a.onended = a.onerror = () => URL.revokeObjectURL(url);
  a.play().catch(() => {});
}
function startupSoundItems() {
  const on = LS.get('startSound', false), name = LS.get('startSoundName', '');
  const pick = async () => {
    let r;
    try { r = await window.desktop.startupSound('pick'); }
    catch (e) { return showMsg('STARTUP SOUND: ' + String(e.message).replace(/^Error invoking remote method '[\w-]+': (Error: )?/, '').toUpperCase(), 4000); }
    if (!r) return;
    LS.set('startSoundName', r.name); LS.set('startSound', true);
    showMsg('STARTUP SOUND: ' + r.name.toUpperCase(), 2500);
    startupSound(true);
  };
  return [
    { label: 'Off', check: !on || !name, fn: () => { LS.set('startSound', false); showMsg('STARTUP SOUND OFF', 2000); } },
    { label: name ? 'On: ' + name : 'On (pick a sound file first)', check: on && !!name, disabled: !name, fn: () => { LS.set('startSound', true); showMsg('STARTUP SOUND ON', 2000); } },
    '-',
    { label: 'Pick a sound file...', fn: pick },
    { label: 'Listen to it', disabled: !name, fn: () => startupSound(true) },
    { label: 'Remove the sound file', disabled: !name, fn: async () => {
      await window.desktop.startupSound('clear').catch(() => {});
      LS.del('startSoundName'); LS.set('startSound', false);
      showMsg('STARTUP SOUND REMOVED', 2000);
    } },
  ];
}
async function audioOutItems() {
  let outs = [];
  try { outs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audiooutput' && d.label && !/^(default|communications)$/.test(d.deviceId)); } catch {}
  const cur = LS.get('audioOut', '');
  const items = [{ label: `System default (as ${OS_NAME} sets it)`, check: !cur, fn: () => setAudioOut('') }];
  for (const d of outs) items.push({ label: d.label, check: d.label === cur, fn: () => setAudioOut(d.label) });
  if (cur && !outs.some(d => d.label === cur)) items.push({ label: cur + ' (not connected: the default plays)', check: true, disabled: true });
  return items;
}
function setAudioOut(name) {
  LS.set('audioOut', name);
  window.desktop?.audioOut?.(name);
  showMsg('SOUND OUTPUT: ' + (name || 'SYSTEM DEFAULT').toUpperCase(), 2500);
}
function openSettingsMenu() {
  const o = $('[data-cl="o"]') || $('#w-main');
  const r = o.getBoundingClientRect();
  openMenu({ clientX: r.right, clientY: r.top }, settingsItems());
}

/* start after every section above is defined (keep this the last line) */
if (window.I18n?.ready) window.I18n.ready.then(boot);
else boot();

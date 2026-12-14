// Runs inside the Soranix window before the page. It tells the desktop shell whether the
// mouse is over a Soranix window (catch the click) or over empty space (let the click
// fall through to whatever is behind), and exposes minimize / quit to the page.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const OURS = location.origin === 'http://127.0.0.1:8888';
let over = null;
const setOver = v => { if (v !== over) { over = v; ipcRenderer.send('ui-hover', v); } };

contextBridge.exposeInMainWorld('desktop', {
  minimize: () => ipcRenderer.send('app-cmd', 'minimize'),
  quit: () => ipcRenderer.send('app-cmd', 'quit'),
  close: () => ipcRenderer.send('app-cmd', 'close'),   // the player's X: to the tray, or quit
  // Monitors' work areas and full bounds in page coordinates.
  getDisplays: () => ipcRenderer.invoke('get-displays'),
  onDisplays: cb => ipcRenderer.on('displays', (_e, d) => cb(d)),
  platform: process.platform,
  setLanguage: language => ipcRenderer.invoke('set-language', String(language || 'en')),
  onLayerShown: cb => ipcRenderer.on('layer-shown', (_e, v) => cb(v)),
  canSpanDisplays: process.platform !== 'darwin',
  onFullscreenExit: cb => ipcRenderer.on('fullscreen-exit', () => cb()),
  // where the player (main + EQ + playlist) is, in page coordinates
  playerRect: r => ipcRenderer.send('player-rect', r),
  // the areas the layer should actually cover: Soranix windows, menus, dialogs
  layerShape: (rects, fullscreen) => ipcRenderer.send('layer-shape', rects, fullscreen),
  // Spotify login in a small pop-up window
  openLogin: url => ipcRenderer.send('open-login', url),
  // left/right balance of Soranix's sound (-100 left ... 100 right)
  setBalance: v => ipcRenderer.send('balance', v),
  // lower the music while a voice chat app plays sound (0 = off, 50, 80, 100 = silent)
  setDuck: v => ipcRenderer.send('duck', v),
  // keep Soranix above other apps
  setOnTop: on => ipcRenderer.send('on-top', !!on),
  // Settings > Song on the taskbar button / Song popup
  taskbarSong: s => ipcRenderer.send('taskbar-song', s || null),
  songPopup: s => ipcRenderer.send('song-popup', s),
  // Settings > Sound output: a device's name, '' = the system's
  audioOut: name => ipcRenderer.invoke('audio-out', String(name || '')),
  // Settings > Startup sound: 'pick' | 'clear' | 'get'
  startupSound: fn => ipcRenderer.invoke('startup-sound', String(fn || '')),
  // YouTube Music (test): controls the hidden YouTube Music window
  ytm: (fn, args) => ipcRenderer.invoke('ytm', fn, args || []),
  onYtm: cb => ipcRenderer.on('ytm-event', (_e, m) => cb(m)),
  sc: (fn, args) => ipcRenderer.invoke('sc', fn, args || []),
  scapi: (fn, args) => ipcRenderer.invoke('scapi', fn, args || []),
  // Navidrome / Subsonic server (navidrome-main.js)
  ndapi: (fn, args) => ipcRenderer.invoke('ndapi', fn, args || []),
  // Plex Media Server (plex-main.js)
  pxapi: (fn, args) => ipcRenderer.invoke('pxapi', fn, args || []),
  // Radio Browser (radio-main.js)
  rbapi: (fn, args) => ipcRenderer.invoke('rbapi', fn, args || []),
  // Chromecast (cast-main.js)
  cast: (fn, args) => ipcRenderer.invoke('cast', fn, args || []),
  onCast: cb => ipcRenderer.on('cast-event', (_e, m) => cb(m)),
  // Pandora (pandora-main.js)
  pdapi: (fn, args) => ipcRenderer.invoke('pdapi', fn, args || []),
  // Discord: the "Listening to ..." activity (app id of the service, and what to show; none = off)
  discord: (appId, activity) => ipcRenderer.invoke('discord', appId || '', activity || null),
  // Last.fm scrobbling: sign-in (start / finish), now playing and scrobbles, signed in main
  lastfm: (fn, args) => ipcRenderer.invoke('lastfm', fn, args || {}),
  // songs of a Spotify playlist made by someone else (Spotify's public embed page, up to 100)
  spotifyEmbed: id => ipcRenderer.invoke('spotify-embed', id),
  // Settings > Hardware acceleration (get / set auto|on|off / restart), and its news (auto-off)
  gpu: (fn, arg) => ipcRenderer.invoke('gpu', fn || 'get', arg),
  onGpu: cb => ipcRenderer.on('gpu-event', (_e, m) => cb(m)),
  // Spotify web session (hidden web player): status / show / hide / login / logout / reload / stop / query / webApi / hashes
  spw: (fn, args) => ipcRenderer.invoke('spw', fn, args || []),
  onSpw: cb => ipcRenderer.on('spw-event', (_e, m) => cb(m)),
  // Equalizer: { on, pre, bands[10] } in dB (-12..12), applied inside the music player's frame
  setEq: s => ipcRenderer.invoke('eq', s),
  audioStats: () => ipcRenderer.invoke('audio-stats'),
  // YouTube Music mode: lyrics from Limusic's lyrics service, by video id
  limusicLyrics: id => ipcRenderer.invoke('limusic-lyrics', id),
  // Song comments for YouTube Music: read, load more/replies, like, post, and subscribe via youtube.com
  ytComments: id => ipcRenderer.invoke('yt-comments', id),
  ytCommentsMore: (ctx, token) => ipcRenderer.invoke('yt-comments-more', ctx, token),
  ytLikeComment: (action, ctx) => ipcRenderer.invoke('yt-like-comment', action, ctx),
  ytDeleteComment: (action, ctx) => ipcRenderer.invoke('yt-like-comment', action, ctx),
  ytPostComment: (id, body, ts, ctx) => ipcRenderer.invoke('yt-post-comment', id, body, ts, ctx),
  ytSubscribe: (channelId, on, ctx) => ipcRenderer.invoke('yt-subscribe', channelId, !!on, ctx),
  // Smart lyrics: NetEase Cloud Music's free lyrics (search by words / the LRC of one song)
  netease: (fn, arg) => ipcRenderer.invoke('netease-lyrics', fn, arg),
  // Settings > Global hotkeys (Ctrl+Alt+Space / arrows anywhere); answers the ones it couldn't take
  globalKeys: on => ipcRenderer.invoke('global-keys', !!on),
  // the buttons under the taskbar preview (prev / play / pause / stop / next)
  onThumbCmd: cb => ipcRenderer.on('thumb-cmd', (_e, cmd) => cb(cmd)),
  // Settings > Minimize to tray / Open when Windows starts: tray({ tray, startup }) -> { tray, startup }
  tray: change => ipcRenderer.invoke('tray', change || null),
  // Skins (.wsz) in the Skins folder: skins('list') / ('read', name) / ('add', name, bytes) / ('remove', name) / ('folder')
  skins: (fn, name, bytes) => ipcRenderer.invoke('skins', fn, name, bytes),
  presets: (fn, name, text) => ipcRenderer.invoke('presets', fn, name, text),
  // Links: follow a short link, the link Soranix was started with, watch the clipboard for copied
  // music links (and their notification), send spotify: links to Soranix (on / off)
  resolveLink: url => ipcRenderer.invoke('resolve-link', url),
  lrclibPublish: d => ipcRenderer.invoke('lrclib-publish', d),   // Search lyrics > Upload lyrics
  // Download songs (downloads.js): dl('status' | 'install' | 'set' | 'pick-folder' | 'open' | 'start' | 'cancel', arg)
  dl: (fn, arg) => ipcRenderer.invoke('dl', fn, arg),
  // the visualizers' sound: 'page' (this page) or 'ytm' (the YouTube Music window), asked just before getDisplayMedia
  captureTarget: which => ipcRenderer.invoke('capture-target', which),
  onDl: cb => ipcRenderer.on('dl-event', (_e, m) => cb(m)),
  startLink: () => ipcRenderer.invoke('start-link'),
  linkWatch: on => ipcRenderer.invoke('link-watch', !!on),
  linkNotify: (title, body, text) => ipcRenderer.invoke('link-notify', title, body, text),
  spotifyLinks: on => ipcRenderer.invoke('spotify-links', !!on),
  onLink: cb => ipcRenderer.on('link-event', (_e, m) => cb(m)),
  // Local music player: pick files/folders, list/rescan, .lrc/embedded lyrics, show in folder
  lf: (fn, arg) => ipcRenderer.invoke('lf', fn, arg),
  onLf: cb => ipcRenderer.on('lf-event', (_e, m) => cb(m)),
  filePath: f => { try { return webUtils?.getPathForFile?.(f) || f?.path || ''; } catch { return ''; } },
  // updates from GitHub releases: told when one is available, installed only when asked
  appVersion: () => ipcRenderer.invoke('app-version'),
  onUpdate: cb => ipcRenderer.on('update', (_e, m) => cb(m)),
  checkUpdate: () => ipcRenderer.send('update-check'),
  installUpdate: () => ipcRenderer.send('update-install'),
  updateManaged: () => ipcRenderer.invoke('update-managed'),
  updateProgress: () => ipcRenderer.invoke('update-progress'),
});

if (!OURS) {
  // Spotify's login page fills the window and needs every click
  setOver(true);
} else {
  const mark = () => document.documentElement && document.documentElement.classList.add('desktop');
  mark();
  window.addEventListener('DOMContentLoaded', mark);
  const UI = '.win:not(.hidden), .menu, .dlg-back, .svcfly';
  const check = e => {
    if (e.buttons) return setOver(true); // keep the mouse while dragging a window or slider
    const el = document.elementFromPoint(e.clientX, e.clientY);
    setOver(!!(el && el.closest(UI)));
  };
  window.addEventListener('mousemove', check, true);
  window.addEventListener('mouseup', check, true);
  document.addEventListener('mouseleave', () => setOver(false));
}

/* Soranix: Chromecast (Google Cast) UI & player bridge (prototype).
   Supports direct-stream services (Plex, Navidrome, Radio, SoundCloud, Local files).
   Loaded after radio.js / pandora.js and app.js. */
const CAST = { on: false, name: '', host: '', port: 8009, state: 'IDLE', pos: 0, dur: 0, lastSrc: '' };
const CAST_SVCS = new Set(['px', 'nd', 'rb', 'sc', 'lf']);

function castSupported() {
  return typeof YT !== 'undefined' && YT.on && CAST_SVCS.has(YT.svc);
}

async function castLoadCurrent(startMs = 0) {
  if (!CAST.on || !castSupported()) return;
  const isLf = YT.svc === 'lf';
  const a = isLf ? (typeof LF_AUDIO !== 'undefined' ? LF_AUDIO.a : null) : (typeof SCP !== 'undefined' ? SCP.a : null);
  const meta = isLf ? (typeof LF_AUDIO !== 'undefined' ? LF_AUDIO.meta : null) : (typeof SCP !== 'undefined' ? SCP.meta : null);
  const src = a?.currentSrc || a?.src || '';
  if (!src && !meta) return;
  CAST.lastSrc = src;

  let filePath = '';
  if (isLf && src.includes('/lf/')) {
    try {
      const id = decodeURIComponent(new URL(src).pathname.split('/lf/')[1] || '');
      const f = typeof LF !== 'undefined' ? LF.files?.find(x => String(x.id) === id) : null;
      if (f?.path) filePath = f.path;
    } catch {}
  }

  const title = meta?.title || S?.track?.name || 'Soranix';
  const artist = (meta?.artists || []).join(', ') || (S?.track?.artists || []).map(x => x.name).join(', ');
  const album = meta?.album || S?.track?.album?.name || '';
  const img = meta?.imgLarge || meta?.img || '';
  const isLive = YT.svc === 'rb';
  const hls = !!(typeof SCP !== 'undefined' && SCP.hls);

  try {
    a.pause();
  } catch {}
  await window.desktop.cast('load', [{
    url: filePath ? '' : src,
    filePath,
    hls,
    isLive,
    title,
    artist,
    album,
    img,
    startMs,
  }]);
}

function castHookPlayers() {
  if (CAST._hooked) return;
  CAST._hooked = true;

  const targets = [
    typeof SC_LOCAL !== 'undefined' && SC_LOCAL,
    typeof ND_LOCAL !== 'undefined' && ND_LOCAL,
    typeof PX_LOCAL !== 'undefined' && PX_LOCAL,
    typeof RB_LOCAL !== 'undefined' && RB_LOCAL,
  ].filter(Boolean);

  for (const T of targets) {
    const origLoad = T.load;
    const origPlay = T.play;
    const origPause = T.pause;
    const origSeek = T.seek;
    const origVol = T.volume;
    const origState = T.state;

    T.load = async (id, startMs) => {
      const r = await origLoad.call(T, id, startMs);
      if (CAST.on && castSupported()) {
        try { SCP.a?.pause(); } catch {}
        await castLoadCurrent(startMs || 0).catch(e => showMsg('CAST: ' + e.message.toUpperCase(), 3500));
      }
      return r;
    };
    T.play = () => (CAST.on && castSupported() ? window.desktop.cast('play') : origPlay.call(T));
    T.pause = () => (CAST.on && castSupported() ? window.desktop.cast('pause') : origPause.call(T));
    T.seek = ms => (CAST.on && castSupported() ? window.desktop.cast('seek', [ms]) : origSeek.call(T, ms));
    T.volume = p => (CAST.on && castSupported() ? window.desktop.cast('volume', [p]) : origVol.call(T, p));
    T.state = () => {
      const base = origState.call(T);
      if (!CAST.on || !castSupported()) return base;
      return {
        ...base,
        paused: CAST.state !== 'PLAYING' && CAST.state !== 'BUFFERING',
        pos: Math.round((CAST.pos || 0) * 1000),
        dur: base.dur || Math.round((CAST.dur || 0) * 1000),
      };
    };
  }

  window.desktop?.onCast?.(m => {
    if (!m) return;
    if (m.type === 'disconnected') {
      CAST.on = false;
      CAST.name = '';
      showMsg('CHROMECAST DISCONNECTED', 2500);
    } else if (m.type === 'status') {
      const prev = CAST.state;
      CAST.state = m.playerState || 'IDLE';
      CAST.pos = m.currentTime || 0;
      CAST.dur = m.duration || 0;
      if (prev === 'PLAYING' && CAST.state === 'IDLE' && typeof SCP !== 'undefined') {
        SCP.ended = true;
      }
    }
  });
}

async function castConnectDevice(dev) {
  castHookPlayers();
  showMsg(`CONNECTING TO ${String(dev.name || dev.host).toUpperCase()}...`, 2500);
  try {
    const res = await window.desktop.cast('connect', [dev]);
    CAST.on = true;
    CAST.name = res.name;
    CAST.host = res.host;
    CAST.port = res.port;
    showMsg(`CASTING TO ${res.name.toUpperCase()}`, 3000);
    if (castSupported() && S?.track) {
      await castLoadCurrent(S.pos || 0).catch(e => showMsg('CAST: ' + e.message.toUpperCase(), 3500));
    }
  } catch (e) {
    showMsg('CAST: ' + e.message.toUpperCase(), 4000);
  }
}

async function castPickDialog() {
  if (!castSupported()) {
    return winAlert('Chromecast is available in Plex, Navidrome, Radio, SoundCloud, and Local player modes.', { title: 'CHROMECAST' });
  }
  showMsg('SEARCHING FOR CHROMECASTS...', 2500);
  const devs = await window.desktop.cast('discover').catch(() => []);
  const list = devs.length
    ? devs.map((d, i) => `${i + 1}. ${d.name} (${d.model} — ${d.host})`).join('\n')
    : 'No Chromecast devices found automatically via mDNS.';
  const r = await winDialog({
    title: 'CHROMECAST',
    wide: true,
    ok: 'Connect',
    message: `Found devices:\n${list}\n\nEnter a device number (1-${Math.max(1, devs.length)}) or a Chromecast IP address:`,
    fields: [{ label: 'Device # or IP', value: devs.length ? '1' : '', placeholder: '1 or 192.168.1.50', required: true }],
  });
  if (!r) return;
  const val = String(r[0] || '').trim();
  const idx = /^\d+$/.test(val) ? parseInt(val, 10) - 1 : -1;
  if (idx >= 0 && devs[idx]) return castConnectDevice(devs[idx]);
  return castConnectDevice({ host: val.split(':')[0], port: parseInt(val.split(':')[1], 10) || 8009, name: val });
}

function castMenuItems() {
  if (CAST.on) {
    return [
      { label: `Connected: ${CAST.name}`, disabled: true },
      { label: 'Switch Chromecast...', fn: castPickDialog },
      { label: 'Disconnect Chromecast', fn: () => window.desktop.cast('disconnect') },
    ];
  }
  return [
    { label: 'Find Chromecasts...', disabled: !window.desktop?.cast, fn: castPickDialog },
  ];
}

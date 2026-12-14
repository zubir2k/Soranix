/* Soranix: Chromecast (Google Cast) prototype — zero external dependencies.
   Uses Node's dgram for mDNS (_googlecast._tcp.local) discovery, tls + minimal CastV2
   protobuf framing on port 8009, and a tiny LAN HTTP bridge when casting local files. */
const dgram = require('dgram');
const tls = require('tls');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_RECEIVER = 'CC1AD845';
const NS_CONN = 'urn:x-cast:com.google.cast.tp.connection';
const NS_HB = 'urn:x-cast:com.google.cast.tp.heartbeat';
const NS_RECV = 'urn:x-cast:com.google.cast.receiver';
const NS_MEDIA = 'urn:x-cast:com.google.cast.media';

// ---- Minimal CastV2 protobuf encoder / decoder (CastMessage) ----
function varint(n) {
  const out = [];
  let v = n >>> 0;
  while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v >>>= 7; }
  out.push(v);
  return Buffer.from(out);
}
function strField(num, str) {
  const b = Buffer.from(String(str), 'utf8');
  return Buffer.concat([varint((num << 3) | 2), varint(b.length), b]);
}
function intField(num, val) {
  return Buffer.concat([varint((num << 3) | 0), varint(val)]);
}
function encodeCastMessage({ sourceId, destinationId, namespace, payload }) {
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const body = Buffer.concat([
    intField(1, 0), // protocol_version = CASTV2_1_0 (0)
    strField(2, sourceId),
    strField(3, destinationId),
    strField(4, namespace),
    intField(5, 0), // payload_type = STRING (0)
    strField(6, json),
  ]);
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(body.length, 0);
  return Buffer.concat([len, body]);
}
function decodeCastMessage(buf) {
  let i = 0;
  const msg = {};
  const readVarint = () => {
    let res = 0, shift = 0;
    while (i < buf.length) {
      const b = buf[i++];
      res |= (b & 0x7f) << shift;
      if (!(b & 0x80)) return res >>> 0;
      shift += 7;
    }
    return res >>> 0;
  };
  while (i < buf.length) {
    const tag = readVarint();
    const field = tag >>> 3, wire = tag & 7;
    if (wire === 0) {
      const v = readVarint();
      if (field === 1) msg.protocolVersion = v;
      else if (field === 5) msg.payloadType = v;
    } else if (wire === 2) {
      const len = readVarint();
      const slice = buf.subarray(i, i + len);
      i += len;
      if (field === 2) msg.sourceId = slice.toString('utf8');
      else if (field === 3) msg.destinationId = slice.toString('utf8');
      else if (field === 4) msg.namespace = slice.toString('utf8');
      else if (field === 6) msg.payloadUtf8 = slice.toString('utf8');
      else if (field === 7) msg.payloadBinary = slice;
    } else break;
  }
  return msg;
}

// ---- Minimal mDNS query & response parser for _googlecast._tcp.local ----
function mdnsQueryPacket(name = '_googlecast._tcp.local') {
  const labels = name.split('.').map(p => {
    const b = Buffer.from(p, 'utf8');
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  return Buffer.concat([
    Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), // Header: 1 question
    ...labels,
    Buffer.from([0, 0, 12, 0, 1]), // QTYPE=PTR(12), QCLASS=IN(1)
  ]);
}
function readDnsName(buf, offset) {
  const parts = [];
  let pos = offset, jumped = false, endPos = offset, hops = 0;
  while (pos < buf.length && hops++ < 64) {
    const len = buf[pos];
    if (len === 0) { if (!jumped) endPos = pos + 1; break; }
    if ((len & 0xc0) === 0xc0) {
      if (!jumped) endPos = pos + 2;
      pos = ((len & 0x3f) << 8) | buf[pos + 1];
      jumped = true;
    } else {
      pos++;
      parts.push(buf.subarray(pos, pos + len).toString('utf8'));
      pos += len;
      if (!jumped) endPos = pos;
    }
  }
  return { name: parts.join('.'), next: endPos };
}
function parseMdnsRecords(buf) {
  if (buf.length < 12) return [];
  const qd = buf.readUInt16BE(4), an = buf.readUInt16BE(6), ns = buf.readUInt16BE(8), ar = buf.readUInt16BE(10);
  let pos = 12;
  for (let i = 0; i < qd && pos < buf.length; i++) {
    pos = readDnsName(buf, pos).next + 4;
  }
  const recs = [];
  const total = an + ns + ar;
  for (let i = 0; i < total && pos + 10 <= buf.length; i++) {
    const { name, next } = readDnsName(buf, pos);
    pos = next;
    if (pos + 10 > buf.length) break;
    const type = buf.readUInt16BE(pos);
    const rdlen = buf.readUInt16BE(pos + 8);
    const rstart = pos + 10;
    const rend = rstart + rdlen;
    if (rend > buf.length) break;
    if (type === 1 && rdlen === 4) { // A
      recs.push({ type: 'A', name, ip: `${buf[rstart]}.${buf[rstart + 1]}.${buf[rstart + 2]}.${buf[rstart + 3]}` });
    } else if (type === 12) { // PTR
      recs.push({ type: 'PTR', name, target: readDnsName(buf, rstart).name });
    } else if (type === 33 && rdlen >= 6) { // SRV
      const port = buf.readUInt16BE(rstart + 4);
      const target = readDnsName(buf, rstart + 6).name;
      recs.push({ type: 'SRV', name, port, target });
    } else if (type === 16) { // TXT
      const txt = {};
      let p = rstart;
      while (p < rend) {
        const l = buf[p++];
        if (p + l > rend) break;
        const s = buf.subarray(p, p + l).toString('utf8');
        const eq = s.indexOf('=');
        if (eq > 0) txt[s.slice(0, eq)] = s.slice(eq + 1);
        p += l;
      }
      recs.push({ type: 'TXT', name, txt });
    }
    pos = rend;
  }
  return recs;
}

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return '127.0.0.1';
}

function register(ipcMain, getMainWin) {
  let client = null; // { sock, host, port, name, transportId, mediaSessionId, reqId, pending, hb, poll, state }
  let lanSrv = null; // { server, port, token, routes: Map }

  const emit = m => {
    try {
      const w = getMainWin();
      if (w && !w.isDestroyed()) w.webContents.send('cast-event', m);
    } catch {}
  };

  function ensureLanServer() {
    if (lanSrv) return lanSrv;
    const token = crypto.randomBytes(16).toString('hex');
    const routes = new Map();
    const server = http.createServer((req, res) => {
      try {
        const u = new URL(req.url, 'http://127.0.0.1');
        const parts = u.pathname.replace(/^\/+/, '').split('/');
        if (parts[0] !== token || !parts[1] || !routes.has(parts[1])) {
          res.writeHead(404); return res.end();
        }
        const entry = routes.get(parts[1]);
        if (entry.filePath) {
          const stat = fs.statSync(entry.filePath);
          const range = req.headers.range;
          if (range) {
            const m = /bytes=(\d+)-(\d*)/.exec(range);
            const start = m ? parseInt(m[1], 10) : 0;
            const end = m && m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
            res.writeHead(206, {
              'Content-Range': `bytes ${start}-${end}/${stat.size}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': end - start + 1,
              'Content-Type': entry.mime || 'audio/mpeg',
            });
            fs.createReadStream(entry.filePath, { start, end }).pipe(res);
          } else {
            res.writeHead(200, {
              'Accept-Ranges': 'bytes',
              'Content-Length': stat.size,
              'Content-Type': entry.mime || 'audio/mpeg',
            });
            fs.createReadStream(entry.filePath).pipe(res);
          }
          return;
        }
        res.writeHead(404); res.end();
      } catch {
        res.writeHead(500); res.end();
      }
    });
    server.listen(0, '0.0.0.0');
    const port = server.address().port;
    lanSrv = { server, port, token, routes };
    return lanSrv;
  }

  function stageLocalFile(filePath, mime) {
    const s = ensureLanServer();
    if (s.routes.size > 20) s.routes.clear();
    const key = crypto.randomBytes(8).toString('hex');
    s.routes.set(key, { filePath, mime });
    return `http://${lanIp()}:${s.port}/${s.token}/${key}`;
  }

  async function discover(timeoutMs = 2500) {
    return new Promise(resolve => {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      const services = new Map();
      const srvs = new Map();
      const txts = new Map();
      const ips = new Map();

      sock.on('message', (msg, rinfo) => {
        for (const r of parseMdnsRecords(msg)) {
          if (r.type === 'PTR' && r.name === '_googlecast._tcp.local') services.set(r.target, rinfo.address);
          else if (r.type === 'SRV') srvs.set(r.name, { port: r.port, target: r.target });
          else if (r.type === 'TXT') txts.set(r.name, r.txt);
          else if (r.type === 'A') ips.set(r.name, r.ip);
        }
      });
      sock.on('error', () => { try { sock.close(); } catch {} resolve([]); });
      sock.bind(0, () => {
        try {
          sock.setMulticastTTL(2);
          const q = mdnsQueryPacket('_googlecast._tcp.local');
          sock.send(q, 0, q.length, 5353, '224.0.0.251');
        } catch {}
      });
      setTimeout(() => {
        try { sock.close(); } catch {}
        const out = [];
        for (const [svcName, rinfoIp] of services) {
          const srv = srvs.get(svcName);
          const txt = txts.get(svcName) || {};
          const host = (srv && ips.get(srv.target)) || rinfoIp;
          const port = srv?.port || 8009;
          const name = txt.fn || svcName.replace(/\._googlecast\._tcp\.local$/, '');
          out.push({ id: txt.id || `${host}:${port}`, name, model: txt.md || 'Chromecast', host, port });
        }
        resolve(out.sort((a, b) => a.name.localeCompare(b.name)));
      }, timeoutMs);
    });
  }

  function disconnect() {
    if (!client) return true;
    const c = client;
    client = null;
    clearInterval(c.hb);
    clearInterval(c.poll);
    for (const rej of c.pending.values()) rej(new Error('Disconnected'));
    c.pending.clear();
    try { c.sock.destroy(); } catch {}
    emit({ type: 'disconnected' });
    return true;
  }

  function sendMsg(c, destinationId, namespace, payload, waitReply = false) {
    if (!c || c.sock.destroyed) return Promise.reject(new Error('Not connected to Chromecast'));
    const reqId = waitReply ? ++c.reqId : undefined;
    const body = reqId ? { ...payload, requestId: reqId } : payload;
    c.sock.write(encodeCastMessage({ sourceId: 'sender-0', destinationId, namespace, payload: body }));
    if (!waitReply) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { c.pending.delete(reqId); reject(new Error('Chromecast timed out')); }, 10000);
      c.pending.set(reqId, v => { clearTimeout(t); resolve(v); });
    });
  }

  async function connect({ host, port = 8009, name = 'Chromecast' }) {
    disconnect();
    return new Promise((resolve, reject) => {
      const sock = tls.connect({ host, port: Number(port) || 8009, rejectUnauthorized: false });
      const c = {
        sock, host, port: Number(port) || 8009, name,
        transportId: '', mediaSessionId: null, reqId: 0,
        pending: new Map(), buf: Buffer.alloc(0),
        hb: null, poll: null,
        state: { connected: true, name, playerState: 'IDLE', currentTime: 0, duration: 0, volume: 1 },
      };
      sock.once('error', e => {
        if (client === c) disconnect();
        reject(new Error(`Could not connect to ${name}: ${e.message}`));
      });
      sock.on('close', () => { if (client === c) disconnect(); });
      sock.on('data', chunk => {
        c.buf = Buffer.concat([c.buf, chunk]);
        while (c.buf.length >= 4) {
          const len = c.buf.readUInt32BE(0);
          if (c.buf.length < 4 + len) break;
          const pkt = c.buf.subarray(4, 4 + len);
          c.buf = c.buf.subarray(4 + len);
          const msg = decodeCastMessage(pkt);
          if (msg.payloadType !== 0 || !msg.payloadUtf8) continue;
          let data;
          try { data = JSON.parse(msg.payloadUtf8); } catch { continue; }
          if (msg.namespace === NS_HB && data.type === 'PING') {
            sendMsg(c, 'receiver-0', NS_HB, { type: 'PONG' }).catch(() => {});
          }
          if (data.requestId && c.pending.has(data.requestId)) {
            const fn = c.pending.get(data.requestId);
            c.pending.delete(data.requestId);
            fn(data);
          }
          if (msg.namespace === NS_RECV && data.status?.volume?.level != null) {
            c.state.volume = data.status.volume.level;
          }
          if (msg.namespace === NS_MEDIA && data.type === 'MEDIA_STATUS' && Array.isArray(data.status)) {
            const st = data.status[0];
            if (st) {
              if (st.mediaSessionId != null) c.mediaSessionId = st.mediaSessionId;
              c.state.playerState = st.playerState || c.state.playerState;
              if (st.currentTime != null) c.state.currentTime = st.currentTime;
              if (st.media?.duration != null) c.state.duration = st.media.duration;
              emit({ type: 'status', ...c.state });
            }
          }
        }
      });
      sock.once('secureConnect', async () => {
        client = c;
        try {
          await sendMsg(c, 'receiver-0', NS_CONN, { type: 'CONNECT' });
          c.hb = setInterval(() => sendMsg(c, 'receiver-0', NS_HB, { type: 'PING' }).catch(() => {}), 5000);
          const launch = await sendMsg(c, 'receiver-0', NS_RECV, { type: 'LAUNCH', appId: DEFAULT_RECEIVER }, true);
          const app = (launch.status?.applications || []).find(a => a.appId === DEFAULT_RECEIVER) || launch.status?.applications?.[0];
          if (!app?.transportId) throw new Error('Chromecast Default Media Receiver did not start');
          c.transportId = app.transportId;
          await sendMsg(c, c.transportId, NS_CONN, { type: 'CONNECT' });
          c.poll = setInterval(() => {
            if (c.mediaSessionId != null) sendMsg(c, c.transportId, NS_MEDIA, { type: 'GET_STATUS', mediaSessionId: c.mediaSessionId }, false).catch(() => {});
          }, 1500);
          emit({ type: 'connected', name });
          resolve({ name, host, port: c.port });
        } catch (e) {
          disconnect();
          reject(e);
        }
      });
    });
  }

  const CAST_FN = {
    discover: () => discover(),
    connect: dev => connect(dev),
    disconnect: () => disconnect(),
    status: () => (client ? { ...client.state } : { connected: false }),
    async load(item) {
      if (!client) throw new Error('Not connected to Chromecast');
      let url = String(item?.url || '');
      if (item?.filePath) url = stageLocalFile(item.filePath, item.mime || 'audio/mpeg');
      if (!/^https?:\/\//i.test(url)) throw new Error('Cast requires an HTTP/HTTPS stream or local file');
      const media = {
        contentId: url,
        streamType: item.isLive ? 'LIVE' : 'BUFFERED',
        contentType: item.mime || (item.hls ? 'application/x-mpegURL' : 'audio/mpeg'),
        metadata: {
          metadataType: 3, // MusicTrackMediaMetadata
          title: item.title || 'Soranix',
          artist: item.artist || '',
          albumName: item.album || '',
          images: item.img && /^https?:\/\//i.test(item.img) ? [{ url: item.img }] : [],
        },
      };
      const res = await sendMsg(client, client.transportId, NS_MEDIA, {
        type: 'LOAD',
        media,
        autoplay: true,
        currentTime: Math.max(0, Number(item.startMs || 0) / 1000),
      }, true);
      if (res?.type === 'LOAD_FAILED') throw new Error('Chromecast could not play this stream');
      const st = res?.status?.[0];
      if (st?.mediaSessionId != null) client.mediaSessionId = st.mediaSessionId;
      return true;
    },
    async play() {
      if (!client || client.mediaSessionId == null) return false;
      await sendMsg(client, client.transportId, NS_MEDIA, { type: 'PLAY', mediaSessionId: client.mediaSessionId }, true);
      return true;
    },
    async pause() {
      if (!client || client.mediaSessionId == null) return false;
      await sendMsg(client, client.transportId, NS_MEDIA, { type: 'PAUSE', mediaSessionId: client.mediaSessionId }, true);
      return true;
    },
    async seek(ms) {
      if (!client || client.mediaSessionId == null) return false;
      await sendMsg(client, client.transportId, NS_MEDIA, { type: 'SEEK', mediaSessionId: client.mediaSessionId, currentTime: Math.max(0, Number(ms) / 1000) }, true);
      return true;
    },
    async stop() {
      if (!client || client.mediaSessionId == null) return false;
      await sendMsg(client, client.transportId, NS_MEDIA, { type: 'STOP', mediaSessionId: client.mediaSessionId }, true);
      return true;
    },
    async volume(pct) {
      if (!client) return false;
      const level = Math.max(0, Math.min(1, Number(pct) / 100));
      await sendMsg(client, 'receiver-0', NS_RECV, { type: 'SET_VOLUME', volume: { level } }, true);
      return true;
    },
  };

  ipcMain.handle('cast', async (_e, fn, args) => {
    if (!Object.hasOwn(CAST_FN, fn)) throw new Error('unknown Cast call');
    return CAST_FN[fn](...(Array.isArray(args) ? args : []));
  });

  return { disconnect };
}

module.exports = { register, encodeCastMessage, decodeCastMessage, mdnsQueryPacket, parseMdnsRecords };

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');
const selfsigned = require('selfsigned');

// ---------- config ----------
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
loadEnv(path.join(__dirname, '.env'));

const HTTP_PORT = Number(process.env.PORT || process.env.HTTP_PORT || 3000);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 3443);
const PIN = process.env.PIN || '';
const CLOUD = !!process.env.PORT;   // hosting services set PORT and add HTTPS for us
const CF_KEY = process.env.CF_TURN_KEY_ID || '';
const CF_TOKEN = process.env.CF_TURN_API_TOKEN || '';
let ICE_SERVERS = [];
try {
  ICE_SERVERS = JSON.parse(process.env.ICE_SERVERS || '[]');
} catch (e) {
  console.warn('ICE_SERVERS is not valid JSON, ignoring it.');
}

const CAM_IDS = ['cam1', 'cam2', 'cam3'];
const STALE_MS = 10000;          // a frame older than this counts as "no video"
const MAX_FRAME = 1024 * 1024;   // 1 MB per JPEG is far more than needed
const PUBLIC = path.join(__dirname, 'public');

// ---------- state ----------
const cameras = {};
for (const id of CAM_IDS) {
  cameras[id] = { ws: null, label: id, frame: null, frameAt: 0, streams: new Set(), snapAt: 0, sentWant: false };
}
const viewers = new Map();       // viewerId -> ws (WebRTC viewers)
const snapClients = new Map();   // ip -> last snapshot request time
let lastSnapAt = 0;
let nextViewerId = 1;

// ---------- auth ----------
const TOKEN = PIN ? crypto.createHmac('sha256', PIN).update('homecam-session').digest('hex') : '';
const fails = new Map();         // ip -> { count, until }

function sameString(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function hasCookie(req) {
  const m = String(req.headers.cookie || '').match(/(?:^|;\s*)homecam=([a-f0-9]+)/);
  return !!m && sameString(m[1], TOKEN);
}

// Returns true when the request may proceed. Sets the cookie after a good ?pin=
function authorised(req, res, query) {
  if (!PIN || hasCookie(req)) return true;
  if (typeof query.pin !== 'string') return false;
  const ip = req.socket.remoteAddress;
  const f = fails.get(ip) || { count: 0, until: 0 };
  if (f.until > Date.now()) return false;
  if (sameString(query.pin, PIN)) {
    fails.delete(ip);
    res.setHeader('Set-Cookie', `homecam=${TOKEN}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${req.secure ? '; Secure' : ''}`);
    return true;
  }
  f.count += 1;
  if (f.count >= 10) { f.count = 0; f.until = Date.now() + 5 * 60 * 1000; }
  fails.set(ip, f);
  return false;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function pinPage(req) {
  const keep = Object.keys(req.query)
    .filter((k) => k !== 'pin' && typeof req.query[k] === 'string')
    .map((k) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(req.query[k])}">`)
    .join('');
  const wrong = (typeof req.query.pin === 'string')
    ? '<p style="color:#f88;margin:0 0 12px">Wrong PIN. Try again.</p>' : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Enter PIN</title></head>
<body style="background:#111;color:#eee;font-family:Helvetica,Arial,sans-serif;text-align:center;padding:40px 16px">
<form method="get" action="${escapeHtml(req.path)}">
${wrong}
<p>Enter PIN</p>${keep}
<p><input type="password" name="pin" style="font-size:22px;padding:8px;width:160px;text-align:center"></p>
<p><input type="submit" value="Unlock" style="font-size:18px;padding:8px 24px"></p>
</form></body></html>`;
}

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (authorised(req, res, req.query)) return next();
  res.status(401).type('html').send(pinPage(req));
});

const page = (file) => (req, res) => res.sendFile(path.join(PUBLIC, file));
app.get('/', page('index.html'));
app.get('/cam', page('cam.html'));
app.get('/view', page('view.html'));
app.get('/legacy', page('legacy.html'));

let cfCache = { at: 0, servers: [] };
async function iceServers() {
  if (!CF_KEY || !CF_TOKEN) return ICE_SERVERS;
  if (Date.now() - cfCache.at < 6 * 3600 * 1000 && cfCache.servers.length) return cfCache.servers;
  try {
    const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${CF_KEY}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${CF_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: 86400 })
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = (await r.json()).iceServers;
    const list = (Array.isArray(data) ? data : [data]).map((s) => ({
      ...s, urls: [].concat(s.urls).filter((u) => !/:53(\?|$)/.test(u))   // Chrome warns on port 53
    }));
    cfCache = { at: Date.now(), servers: list };
    return list;
  } catch (e) {
    console.warn('Cloudflare TURN failed:', e.message);
    return cfCache.servers.length ? cfCache.servers : ICE_SERVERS;
  }
}

app.get('/api/config', async (req, res) => {
  res.json({ iceServers: await iceServers(), httpsPort: HTTPS_PORT, httpPort: HTTP_PORT });
});

app.get('/api/status', (req, res) => {
  const now = Date.now();
  for (const [ip, t] of snapClients) if (now - t > STALE_MS) snapClients.delete(ip);
  const out = {};
  let mjpeg = 0;
  for (const id of CAM_IDS) {
    const c = cameras[id];
    mjpeg += c.streams.size;
    out[id] = {
      online: !!c.ws,
      label: c.label,
      hasVideo: !!c.ws,   // frames flow only on demand, so online means ready
      lastFrameAt: c.frameAt || null,
      frameAgeMs: c.frameAt ? now - c.frameAt : null
    };
  }
  res.json({
    time: now,
    cameras: out,
    viewers: { webrtc: viewers.size, mjpeg, snapshot: snapClients.size }
  });
});

// The camera only sends JPEGs while someone watches them (saves mobile data and bandwidth).
function wantsFrames(c) {
  return c.streams.size > 0 || Date.now() - c.snapAt < 15000;
}
function syncFrames(id) {
  const c = cameras[id];
  const want = wantsFrames(c);
  if (c.ws && want !== c.sentWant) { c.sentWant = want; send(c.ws, { type: 'frames', on: want }); }
}

app.get('/snap/:file', async (req, res) => {
  const id = req.params.file.replace(/\.jpg$/, '');
  if (!CAM_IDS.includes(id)) return res.status(404).send('Unknown camera');
  const c = cameras[id];
  snapClients.set(req.socket.remoteAddress, Date.now());
  c.snapAt = Date.now();
  syncFrames(id);
  for (let i = 0; i < 15 && (!c.frame || Date.now() - c.frameAt > 3000); i++) {
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!c.frame || Date.now() - c.frameAt > 3000) return res.status(503).send('No video');
  res.type('jpeg').send(c.frame);
});

// Each part is followed immediately by the next boundary, so Safari paints the
// frame now instead of waiting for the following one.
function writePart(res, frame) {
  // Skip frames for slow clients rather than queueing them in memory.
  if (res.writableLength > MAX_FRAME) return;
  res.write(`Content-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`);
  res.write(frame);
  res.write('\r\n--frame\r\n');
}

app.get('/stream/:camId', (req, res) => {
  const id = req.params.camId;
  if (!CAM_IDS.includes(id)) return res.status(404).send('Unknown camera');
  const c = cameras[id];
  res.writeHead(200, {
    'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Pragma': 'no-cache',
    'Connection': 'close',
    'X-Accel-Buffering': 'no'
  });
  res.write('--frame\r\n');
  if (c.frame && Date.now() - c.frameAt < STALE_MS) writePart(res, c.frame);
  c.streams.add(res);
  syncFrames(id);
  res.on('close', () => { c.streams.delete(res); syncFrames(id); });
});

// ---------- WebSocket: signalling + frame relay ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });

function send(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function toViewers(msg) {
  for (const ws of viewers.values()) send(ws, msg);
}

function register(ws, msg) {
  if (msg.role === 'viewer') {
    ws.role = 'viewer';
    ws.viewerId = String(nextViewerId++);
    viewers.set(ws.viewerId, ws);
    for (const id of CAM_IDS) {
      const c = cameras[id];
      if (!c.ws) continue;
      send(ws, { type: 'camera-online', camId: id, label: c.label });
      send(c.ws, { type: 'viewer-join', viewerId: ws.viewerId });
    }
  } else if (msg.role === 'camera' && CAM_IDS.includes(msg.camId)) {
    const c = cameras[msg.camId];
    if (c.ws && c.ws !== ws) {
      send(c.ws, { type: 'replaced' });
      c.ws.close();
    }
    ws.role = 'camera';
    ws.camId = msg.camId;
    c.ws = ws;
    c.label = String(msg.label || msg.camId).slice(0, 40);
    c.frame = null;
    c.frameAt = 0;
    c.sentWant = false;
    send(ws, { type: 'registered', camId: msg.camId });
    syncFrames(msg.camId);
    toViewers({ type: 'camera-online', camId: msg.camId, label: c.label });
    for (const viewerId of viewers.keys()) send(ws, { type: 'viewer-join', viewerId });
  }
}

function onMessage(ws, data, isBinary) {
  if (isBinary) {
    if (ws.role !== 'camera') return;
    const c = cameras[ws.camId];
    // Only accept real JPEGs from the camera that currently owns this slot.
    if (c.ws !== ws || data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return;
    c.frame = data;
    c.frameAt = Date.now();
    for (const res of c.streams) writePart(res, data);
    return;
  }
  let msg;
  try { msg = JSON.parse(data.toString()); } catch (e) { return; }
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'register' && !ws.role) return register(ws, msg);

  if (ws.role === 'camera' && msg.type === 'signal') {
    send(viewers.get(String(msg.to)), { type: 'signal', camId: ws.camId, data: msg.data });
  }
  if (ws.role === 'camera' && msg.type === 'torch-state') {
    toViewers({ type: 'torch-state', camId: ws.camId, supported: !!msg.supported, on: !!msg.on });
  }
  if (ws.role === 'viewer' && CAM_IDS.includes(msg.camId)) {
    const camWs = cameras[msg.camId].ws;
    if (msg.type === 'signal') send(camWs, { type: 'signal', from: ws.viewerId, data: msg.data });
    if (msg.type === 'restart') send(camWs, { type: 'viewer-join', viewerId: ws.viewerId });
    if (msg.type === 'torch') send(camWs, { type: 'torch', on: !!msg.on });
  }
}

function onClose(ws) {
  if (ws.role === 'viewer') {
    viewers.delete(ws.viewerId);
    for (const id of CAM_IDS) send(cameras[id].ws, { type: 'viewer-leave', viewerId: ws.viewerId });
  } else if (ws.role === 'camera') {
    const c = cameras[ws.camId];
    if (c.ws !== ws) return;
    c.ws = null;
    c.frame = null;
    toViewers({ type: 'camera-offline', camId: ws.camId });
  }
}

wss.on('connection', (ws) => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', (data, isBinary) => onMessage(ws, data, isBinary));
  ws.on('close', () => onClose(ws));
  ws.on('error', () => ws.terminate());
});

setInterval(() => CAM_IDS.forEach(syncFrames), 5000);

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 10000);

function onUpgrade(req, socket, head) {
  // Refuse other websites trying to open our socket from the user's browser.
  let sameOrigin = true;
  if (req.headers.origin) {
    try { sameOrigin = new URL(req.headers.origin).host === req.headers.host; }
    catch (e) { sameOrigin = false; }
  }
  if (req.url !== '/ws' || !sameOrigin || (PIN && !hasCookie(req))) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
}

// ---------- servers ----------
function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) out.push(i.address);
    }
  }
  return out;
}

// Self-signed certificate, rebuilt only when this PC's IP addresses change.
async function certificate() {
  const dir = path.join(__dirname, 'certs');
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  const ipsFile = path.join(dir, 'ips.txt');
  const ips = ['127.0.0.1', ...lanAddresses()].sort();
  const stamp = ips.join(',');
  if (fs.existsSync(keyFile) && fs.existsSync(certFile) && fs.existsSync(ipsFile) &&
      fs.readFileSync(ipsFile, 'utf8') === stamp) {
    return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
  }
  const end = new Date();
  end.setFullYear(end.getFullYear() + 1);
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'homecam' }], {
    keySize: 2048,
    algorithm: 'sha256',
    notAfterDate: end,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      {
        name: 'subjectAltName',
        altNames: [{ type: 2, value: 'localhost' }, ...ips.map((ip) => ({ type: 7, ip }))]
      }
    ]
  });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(keyFile, pems.private, { mode: 0o600 });
  fs.writeFileSync(certFile, pems.cert);
  fs.writeFileSync(ipsFile, stamp);
  return { key: pems.private, cert: pems.cert };
}

async function start() {
  if (CLOUD) {
    // Behind the host's HTTPS: one plain HTTP port, no certificate needed.
    const server = http.createServer(app);
    server.on('upgrade', onUpgrade);
    server.listen(HTTP_PORT, () => console.log(`HomeCam (cloud mode) on port ${HTTP_PORT}. PIN ${PIN ? 'ON' : 'OFF'}, TURN ${CF_KEY ? 'ON' : 'OFF'}`));
    return;
  }
  const httpServer = http.createServer(app);
  const httpsServer = https.createServer(await certificate(), app);
  for (const server of [httpServer, httpsServer]) {
    server.on('upgrade', onUpgrade);
    server.on('error', (e) => { console.error(e.message); process.exit(1); });
  }
  httpServer.listen(HTTP_PORT);
  httpsServer.listen(HTTPS_PORT, () => {
    const ips = lanAddresses();
    console.log('\nHomeCam is running. PIN is ' + (PIN ? 'ON' : 'OFF'));
    for (const ip of ips.length ? ips : ['localhost']) {
      console.log(`\n  Camera phones : https://${ip}:${HTTPS_PORT}/cam?id=cam1  (and ?id=cam2)`);
      console.log(`  Modern viewer : https://${ip}:${HTTPS_PORT}/view`);
      console.log(`  iPhone 4S     : http://${ip}:${HTTP_PORT}/legacy`);
    }
    console.log('');
  });
}

start();

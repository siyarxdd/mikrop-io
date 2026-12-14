'use strict';
// Mikrop.io — tek odalı çok oyunculu sunucu
// Çalıştır: npm install && node server.js   (varsayılan port 3000)

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const W = 6000, H = 6000;
const TICK = 25;               // saniyede simülasyon + gönderim
const FOOD_MAX = 1100, VIRUS_MAX = 20;
const BOT_TARGET = 20;         // oyuncu yokken bot sayısı
const BOT_MIN = 6;             // kalabalık olsa da en az bu kadar bot kalır
const MAX_CLIENTS = 60;
const ALLOW_IMAGES = true;     // false yaparsan oyuncular resim yükleyemez
const SKIN_COUNT = 20;         // istemcideki skin sayısıyla aynı olmalı

const NAMES = ['Siyar','Şiyar','Kaan','Zeynep','Mert','Elif','Can','Defne','Burak','Ece','Arda','Selin','Emre','Derya','Onur','Ayşe','Baran','Cem','Deniz','Ada','Yiğit','Melis','Tuna','Naz','Barış','Su','Kerem','Pars','Mikrop','Amip','Bakteri','Virüs','Çılgın','Obur'];

const rnd = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const rad = m => 4 * Math.sqrt(m);

// ---------- HTTP (index.html'i sunar) ----------
const indexHtml = fs.readFileSync(path.join(__dirname, 'index.html'));
const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (u === '/' || u === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(indexHtml);
  } else if (u === '/health') {
    res.writeHead(200); res.end('ok');
  } else {
    res.writeHead(404); res.end('404');
  }
});

// ---------- Oyun durumu ----------
let now = 0, nextCell = 1, nextPid = 1;
let players = [], foods = [], viruses = [], vq = [];
const clients = new Set();

function newPlayer(name, hue, bot) {
  return { id: nextPid++, name, hue, skin: 0, img: '', bot, client: null, cells: [], dead: true,
    tx: W / 2, ty: H / 2, thinkAt: 0, respawnAt: 0, wx: W / 2, wy: H / 2,
    killer: '', maxM: 0, joinedAt: 0 };
}
const mkCell = (p, x, y, m, vx, vy, mergeAt) => ({ id: nextCell++, x, y, m, vx, vy, mergeAt, r: rad(m), p });
const total = p => { let s = 0; for (const c of p.cells) s += c.m; return s; };
function centroid(p) {
  let sx = 0, sy = 0, sm = 0;
  for (const c of p.cells) { sx += c.x * c.m; sy += c.y * c.m; sm += c.m; }
  return sm ? [sx / sm, sy / sm, sm] : [W / 2, H / 2, 30];
}

function spawn(p, m) {
  let bx = W / 2, by = H / 2, bd = -1;
  for (let t = 0; t < 6; t++) {           // diğer hücrelerden en uzak noktayı seç
    const x = rnd(300, W - 300), y = rnd(300, H - 300);
    let md = 1e9;
    for (const q of players) { if (q.dead) continue; for (const c of q.cells) { const d = Math.hypot(c.x - x, c.y - y) - c.r; if (d < md) md = d; } }
    if (md > bd) { bd = md; bx = x; by = y; }
  }
  p.dead = false; p.killer = '';
  p.cells = [mkCell(p, bx, by, m, 0, 0, 0)];
  p.tx = bx; p.ty = by;
}
const addFood = () => foods.push({ x: rnd(20, W - 20), y: rnd(20, H - 20), m: Math.random() < .15 ? 2 : 1, hue: Math.floor(rnd(0, 360)), vx: 0, vy: 0, e: false });
const addVirus = () => viruses.push({ x: rnd(300, W - 300), y: rnd(300, H - 300), m: 100, r: 40 });
for (let i = 0; i < FOOD_MAX; i++) addFood();
for (let i = 0; i < VIRUS_MAX; i++) addVirus();

let botCounter = 0;
function addBot() {
  const base = NAMES[botCounter % NAMES.length];
  const p = newPlayer(base + (botCounter >= NAMES.length ? botCounter : ''), Math.floor(rnd(0, 360)), true);
  botCounter++;
  p.skin = Math.floor(rnd(0, SKIN_COUNT));
  players.push(p); spawn(p, rnd(18, 60));
}
function manageBots() {
  const humans = players.filter(p => !p.bot).length;
  const want = Math.max(BOT_MIN, BOT_TARGET - humans);
  const bots = players.filter(p => p.bot);
  if (bots.length < want) addBot();
  else if (bots.length > want) {
    let v = bots[0];
    for (const b of bots) if (total(b) < total(v)) v = b;
    players.splice(players.indexOf(v), 1);
  }
}

// ---------- Eylemler ----------
function split(p) {
  if (p.dead) return;
  for (const c of p.cells.slice()) {
    if (p.cells.length >= 16) break; if (c.m < 36) continue;
    let dx = p.tx - c.x, dy = p.ty - c.y, d = Math.hypot(dx, dy) || 1; dx /= d; dy /= d;
    c.m /= 2; const t = now + 12 + c.m * .02; c.mergeAt = t;
    p.cells.push(mkCell(p, c.x, c.y, c.m, dx * (750 + c.r), dy * (750 + c.r), t));
  }
}
function eject(p) {
  if (p.dead) return;
  for (const c of p.cells) {
    if (c.m < 35) continue;
    let dx = p.tx - c.x, dy = p.ty - c.y, d = Math.hypot(dx, dy) || 1; dx /= d; dy /= d;
    c.m -= 16;
    foods.push({ x: c.x + dx * (c.r + 12), y: c.y + dy * (c.r + 12), m: 12, hue: p.hue, vx: dx * 820, vy: dy * 820, e: true, ig: p, igT: now + .35 });
  }
}
function burst(p, c, v) {
  c.m += v.m; const n = Math.min(7, 16 - p.cells.length); if (n <= 0) return;
  const each = c.m / (n + 1); c.m = each; c.mergeAt = now + 14;
  for (let i = 0; i < n; i++) { const a = Math.random() * 6.283; p.cells.push(mkCell(p, c.x, c.y, each, Math.cos(a) * 700, Math.sin(a) * 700, now + 14)); }
}

// ---------- Bot zekâsı ----------
function think(p) {
  if (!p.cells.length) return;
  let c = p.cells[0]; for (const k of p.cells) if (k.m > c.m) c = k;
  const vis = 500 + c.r * 3;
  let prey = null, pd = 1e9, thr = null, td = 1e9, vir = null, vd = 1e9;
  for (const q of players) {
    if (q === p || q.dead) continue;
    for (const o of q.cells) {
      const dx = o.x - c.x, dy = o.y - c.y; if (dx > vis || dx < -vis || dy > vis || dy < -vis) continue;
      const d = Math.hypot(dx, dy);
      if (o.m > c.m * 1.25) { if (d < td) { td = d; thr = o; } }
      else if (c.m > o.m * 1.25 && d < pd) { pd = d; prey = o; }
    }
  }
  if (c.m > 135) for (const v of viruses) { const d = Math.hypot(v.x - c.x, v.y - c.y); if (d < c.r + v.r + 120 && d < vd) { vd = d; vir = v; } }
  let tx, ty;
  if (thr && td < thr.r + c.r + 380) {
    const dx = c.x - thr.x, dy = c.y - thr.y, d = Math.hypot(dx, dy) || 1; tx = c.x + dx / d * 600; ty = c.y + dy / d * 600;
    p.tx = clamp(tx, 80, W - 80); p.ty = clamp(ty, 80, H - 80);
    if (td < thr.r + c.r + 60 && c.m > 40 && Math.random() < .25 && p.cells.length < 3) split(p);
    return;
  } else if (vir) {
    const dx = c.x - vir.x, dy = c.y - vir.y, d = Math.hypot(dx, dy) || 1; tx = c.x + dx / d * 400; ty = c.y + dy / d * 400;
  } else if (prey) {
    tx = prey.x + (prey.vx || 0) * .3; ty = prey.y + (prey.vy || 0) * .3;
    p.tx = clamp(tx, 80, W - 80); p.ty = clamp(ty, 80, H - 80);
    if (c.m > 90 && prey.m * 2.6 < c.m && pd < c.r * 3.2 && pd > c.r * 1.2 && p.cells.length < 4 && Math.random() < .35) split(p);
    return;
  } else {
    let best = 1e9, bf = null;
    for (const f of foods) {
      const dx = f.x - c.x, dy = f.y - c.y; if (dx > 900 || dx < -900 || dy > 900 || dy < -900) continue;
      const s = (dx * dx + dy * dy) / (f.m * f.m); if (s < best) { best = s; bf = f; }
    }
    if (bf) { tx = bf.x; ty = bf.y; }
    else { if (Math.hypot(p.wx - c.x, p.wy - c.y) < 150 || Math.random() < .05) { p.wx = rnd(200, W - 200); p.wy = rnd(200, H - 200); } tx = p.wx; ty = p.wy; }
  }
  p.tx = clamp(tx, 80, W - 80); p.ty = clamp(ty, 80, H - 80);
}

// ---------- Simülasyon ----------
function step(dt) {
  now += dt;
  const died = [];
  for (const p of players) {
    if (p.dead) { if (p.bot && now >= p.respawnAt) spawn(p, rnd(18, 60)); continue; }
    if (p.bot && now >= p.thinkAt) { think(p); p.thinkAt = now + .22 + Math.random() * .15; }
    const cs = p.cells, k = Math.pow(.02, dt);
    for (const c of cs) {
      c.r = rad(c.m);
      const dx = p.tx - c.x, dy = p.ty - c.y, d = Math.hypot(dx, dy) || 1;
      const sp = 420 * Math.pow(c.m, -.22) * Math.min(1, d / Math.max(12, c.r * .5));
      c.x = clamp(c.x + dx / d * sp * dt + c.vx * dt, 0, W); c.y = clamp(c.y + dy / d * sp * dt + c.vy * dt, 0, H);
      c.vx *= k; c.vy *= k;
      if (c.m > 40) c.m -= c.m * .0015 * dt;
    }
    for (let i = 0; i < cs.length; i++) {
      const a = cs[i]; if (a.dead) continue;
      for (let j = i + 1; j < cs.length; j++) {
        const b = cs[j]; if (b.dead) continue;
        const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || .01, md = a.r + b.r;
        if (d < md) {
          if (now < a.mergeAt || now < b.mergeAt) { const push = (md - d) * .5 * Math.min(1, dt * 12), nx = dx / d, ny = dy / d; a.x -= nx * push; a.y -= ny * push; b.x += nx * push; b.y += ny * push; }
          else if (d < Math.max(a.r, b.r) * .6) { const big = a.m >= b.m ? a : b, sm = big === a ? b : a; big.m += sm.m; sm.dead = true; big.r = rad(big.m); }
        }
      }
    }
    p.cells = cs.filter(c => !c.dead);
  }
  // fırlatılan kütle hareketi
  for (const f of foods) if (f.vx || f.vy) {
    f.x = clamp(f.x + f.vx * dt, 0, W); f.y = clamp(f.y + f.vy * dt, 0, H);
    const k = Math.pow(.01, dt); f.vx *= k; f.vy *= k; if (Math.abs(f.vx) < 4 && Math.abs(f.vy) < 4) f.vx = f.vy = 0;
  }
  // yem ve virüs yeme
  for (const p of players) {
    if (p.dead) continue;
    for (const c of p.cells.slice()) {
      c.r = rad(c.m);
      for (let i = foods.length - 1; i >= 0; i--) {
        const f = foods[i], dx = f.x - c.x, dy = f.y - c.y;
        if (dx > c.r || dx < -c.r || dy > c.r || dy < -c.r) continue;
        if (f.ig === p && now < f.igT) continue;
        if (dx * dx + dy * dy < c.r * c.r) { c.m += f.m; foods[i] = foods[foods.length - 1]; foods.pop(); c.r = rad(c.m); }
      }
      for (let i = viruses.length - 1; i >= 0; i--) {
        const v = viruses[i];
        if (c.m > v.m * 1.3 && Math.hypot(v.x - c.x, v.y - c.y) < c.r - v.r * .2) { viruses.splice(i, 1); vq.push(now + 8); burst(p, c, v); break; }
      }
    }
  }
  // hücre - hücre yutma
  const all = [];
  for (const p of players) if (!p.dead) for (const c of p.cells) all.push(c);
  for (let i = 0; i < all.length; i++) {
    const a = all[i]; if (a.dead) continue;
    for (let j = i + 1; j < all.length; j++) {
      const b = all[j]; if (b.dead || a.p === b.p) continue;
      let big = a, sm = b; if (b.m > a.m) { big = b; sm = a; }
      if (big.m > sm.m * 1.25 && Math.hypot(big.x - sm.x, big.y - sm.y) < big.r - sm.r * .35) {
        big.m += sm.m; sm.dead = true; sm.p.killer = big.p.name; big.r = rad(big.m);
        if (sm === a) break;
      }
    }
  }
  for (const p of players) {
    if (p.dead) continue;
    p.cells = p.cells.filter(c => !c.dead);
    for (const c of p.cells) c.r = rad(c.m);
    if (!p.cells.length) { p.dead = true; if (p.bot) p.respawnAt = now + 2 + Math.random() * 3; else died.push(p); }
    else if (!p.bot) { const t = total(p); if (t > p.maxM) p.maxM = t; }
  }
  for (const p of died) {
    players.splice(players.indexOf(p), 1);
    const cl = p.client;
    if (cl) { cl.p = null; send(cl, { t: 'dead', killer: p.killer, maxM: Math.floor(p.maxM), secs: Math.round(now - p.joinedAt) }); }
  }
  for (let i = 0; i < 14 && foods.length < FOOD_MAX; i++) addFood();
  for (let i = vq.length - 1; i >= 0; i--) if (now >= vq[i]) { vq.splice(i, 1); addVirus(); }
}

// ---------- Ağ ----------
function send(cl, obj) { if (cl.ws.readyState === 1) cl.ws.send(JSON.stringify(obj)); }

function broadcastChat(obj) {
  const packet = JSON.stringify(obj);
  for (const cl of clients) if (cl.ws.readyState === 1) cl.ws.send(packet);
}
function broadcastChatOnline() {
  broadcastChat({ t: 'chatOnline', count: clients.size });
}

const zoomFor = (M, vw, vh, spectate) => (Math.sqrt(vw * vh) / 900) / (1 + Math.sqrt(M) * .012) * (spectate ? .8 : 1);

let tickN = 0, lb = [], lbDirty = false;
function broadcast() {
  // sıralama (2 Hz) ve lider
  let leader = null, lm = -1;
  for (const p of players) { if (p.dead) continue; const t = total(p); if (t > lm) { lm = t; leader = p; } }
  if (tickN % (TICK >> 1) === 0) {
    lb = players.filter(p => !p.dead).map(p => [p.id, p.name, Math.floor(total(p))]).sort((a, b) => b[2] - a[2]).slice(0, 8);
    lbDirty = true;
  }
  for (const cl of clients) {
    if (cl.ws.readyState !== 1 || cl.ws.bufferedAmount > 262144) continue;
    const me = cl.p && !cl.p.dead && cl.p.cells.length ? cl.p : null;
    const src = me || leader;
    const [fx, fy, M] = src ? centroid(src) : [W / 2, H / 2, 30];
    const z = zoomFor(M, cl.vw, cl.vh, !me);
    const hw = cl.vw / 2 / z + 250, hh = cl.vh / 2 / z + 250;
    const L = fx - hw, R = fx + hw, T = fy - hh, B = fy + hh;
    const cells = [], names = {}, fd = [], vs = [];
    for (const q of players) {
      if (q.dead) continue;
      for (const c of q.cells) {
        if (q !== me && (c.x + c.r < L || c.x - c.r > R || c.y + c.r < T || c.y - c.r > B)) continue;
        cells.push([c.id, q.id, Math.round(c.x), Math.round(c.y), Math.round(c.m * 10) / 10]);
        if (!cl.known.has(q.id)) { cl.known.add(q.id); names[q.id] = q.img ? [q.name, q.hue, q.skin, q.img] : [q.name, q.hue, q.skin]; }
      }
    }
    for (const f of foods) if (f.x > L && f.x < R && f.y > T && f.y < B) fd.push([Math.round(f.x), Math.round(f.y), f.m, f.hue, f.e ? 1 : 0]);
    for (const v of viruses) if (v.x > L - 60 && v.x < R + 60 && v.y > T - 60 && v.y < B + 60) vs.push([Math.round(v.x), Math.round(v.y)]);
    const msg = { t: 's', f: [Math.round(fx), Math.round(fy), Math.round(M)], c: cells, fd, v: vs };
    if (Object.keys(names).length) msg.n = names;
    if (lbDirty) { msg.lb = lb; msg.on = clients.size; }
    cl.ws.send(JSON.stringify(msg));
  }
  lbDirty = false;
}

const wss = new WebSocketServer({ server, maxPayload: 12288 });
wss.on('connection', ws => {
  if (clients.size >= MAX_CLIENTS) { ws.close(1013, 'full'); return; }
  const cl = { ws, p: null, lastName: 'Adsız', vw: 1280, vh: 720, known: new Set(), alive: true, lastSplit: 0, lastEject: 0, lastChat: 0, msgs: 0 };
  clients.add(cl);
  ws.on('pong', () => { cl.alive = true; });
  send(cl, { t: 'hi', W, H });
  send(cl, { t: 'chatOnline', count: clients.size });
  broadcastChatOnline();
  ws.on('message', data => {
    if (++cl.msgs > 200) return;          // saniyede en fazla 200 mesaj
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    const setView = v => { if (Array.isArray(v) && Number.isFinite(v[0]) && Number.isFinite(v[1])) { cl.vw = clamp(v[0], 200, 4000); cl.vh = clamp(v[1], 200, 4000); } };
    switch (m.t) {
      case 'v': setView(m.v); break;
      case 'join': {
        if (cl.p && !cl.p.dead) break;
        setView(m.v);
        const name = String(m.name || '').replace(/[\u0000-\u001f<>&"]/g, '').trim().slice(0, 14) || 'Adsız';
        cl.lastName = name;
        const hue = Number.isFinite(m.hue) ? ((m.hue % 360) + 360) % 360 : 200;
        const p = newPlayer(name, hue, false);
        p.img = ALLOW_IMAGES && typeof m.img === 'string' && m.img.length <= 9000 && /^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(m.img) ? m.img : '';
        p.skin = Number.isInteger(m.skin) && m.skin >= 0 && m.skin < SKIN_COUNT ? m.skin : 0;
        p.client = cl; p.joinedAt = now; cl.p = p;
        players.push(p); spawn(p, 24); p.maxM = 24;
        send(cl, { t: 'joined', id: p.id });
        break;
      }
      case 'in': {
        const p = cl.p; if (!p || p.dead) break;
        if (Number.isFinite(m.x) && Number.isFinite(m.y)) { p.tx = clamp(m.x, 0, W); p.ty = clamp(m.y, 0, H); }
        break;
      }
      case 'sp': { const t = Date.now(); if (cl.p && t - cl.lastSplit > 120) { cl.lastSplit = t; split(cl.p); } break; }
      case 'ej': { const t = Date.now(); if (cl.p && t - cl.lastEject > 45) { cl.lastEject = t; eject(cl.p); } break; }
      case 'chat': {
        const p = cl.p;
        const t = Date.now();
        if (t - cl.lastChat < 800) break;
        const text = String(m.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 180);
        if (!text) break;
        cl.lastChat = t;
        const senderName = (p && p.name) || cl.lastName || 'Adsız';
        const senderId = p ? p.id : 0;
        broadcastChat({ t: 'chat', name: senderName, text, playerId: senderId });
        break;
      }
    }
  });
  ws.on('close', () => {
    clients.delete(cl);
    broadcastChatOnline();
    if (cl.p) { const i = players.indexOf(cl.p); if (i >= 0) players.splice(i, 1); cl.p = null; }
  });
  ws.on('error', () => {});
});

// ---------- Döngüler ----------
let last = process.hrtime.bigint();
setInterval(() => {
  const t = process.hrtime.bigint();
  const dt = Math.min(.1, Number(t - last) / 1e9); last = t;
  if (!clients.size) return;               // kimse yokken dünya donar
  tickN++;
  if (tickN % TICK === 0) manageBots();
  step(dt);
  broadcast();
}, 1000 / TICK);
setInterval(() => { for (const cl of clients) cl.msgs = 0; }, 1000);
setInterval(() => {                         // bağlantı kontrolü
  for (const cl of clients) { if (!cl.alive) { cl.ws.terminate(); continue; } cl.alive = false; try { cl.ws.ping(); } catch (e) {} }
}, 30000);

for (let i = 0; i < BOT_TARGET; i++) addBot();
server.listen(PORT, () => console.log(`Mikrop.io hazır: http://localhost:${PORT}`));

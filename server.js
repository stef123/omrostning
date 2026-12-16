'use strict';

/**
 * Handledningsomröstning – lokal utvecklingsserver.
 * ----------------------
 * Ren Node.js (inga npm-paket) som serverar:
 *   - statisk frontend från ./public
 *   - ett litet REST-API (/api/courses, /api/state, /api/topic, /api/vote)
 * Databas: en JSON-fil (db.json) i roten.
 *
 * All logik sitter i core.js – samma kärna används av Netlify-funktionen
 * (netlify/functions/api.js) med en Upstash-Redis-store istället för filen.
 *
 * Kör: node server.js   (Krav: Node 18+, ingen npm install behövs)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

/* .env ska vara läst INNAN core.js krävs (core läser sin konfig vid modul-läsning). */
const { loadEnvFile } = require('./load-env');
loadEnvFile(path.join(__dirname, '.env'));

const core = require('./core');

// Felaktigt tidschema: avsluta direkt (samma beteende som tidigare).
try {
  core.assertConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const DB_FILE = path.join(__dirname, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

/* ============================== FIL-BASERAD STORE ============================== */

function readDbFile() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch { return null; }
}

function writeDbFile(db) {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

// Enkelprocess: alla db-operationer körs i tur och ordning,
// så att parallella anrop inte kan skriva över varandra – samma garanti som tidigare.
let chain = Promise.resolve();
const store = {
  get: () => Promise.resolve(readDbFile()),
  set: (db) => { writeDbFile(db); return Promise.resolve(); },
  withLock: (fn) => {
    const run = chain.then(fn, fn);
    chain = run.then(() => {}, () => {});
    return run;
  },
};

/* ============================== HTTP-HJÄLPARE ============================== */

function sendJson(res, code, obj, extraHeaders) {
  if (res.headersSent) {
    try { res.end(); } catch { /* ignore */ }
    return;
  }
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    ...(extraHeaders || {}),
  };
  res.writeHead(code, headers);
  res.end(JSON.stringify(obj));
}

function readBody(req, limit) {
  limit = limit || 10 * 1024;
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('too large'));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/* ============================== STATISKA FILER ============================== */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolved = path.resolve(PUBLIC_DIR, rel);
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { 'Access-Control-Allow-Origin': '*' });
    return res.end('Forbidden');
  }
  try {
    const data = await fs.promises.readFile(resolved);
    const ext = path.extname(resolved).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    };
    if (ext === '.html') headers['Content-Security-Policy'] = "frame-ancestors *";
    res.writeHead(200, headers);
    res.end(data);
  } catch {
    res.writeHead(404, { 'Access-Control-Allow-Origin': '*' });
    res.end('Ej hittad');
  }
}

/* ============================== SERVER ============================== */

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
      });
      return res.end();
    }

    /* ---------- API ---------- */
    if (p.startsWith('/api/')) {
      if (p === '/api/courses' && req.method === 'GET') {
        return sendJson(res, 200, { courses: core.COURSES });
      }

      if (p === '/api/state' && req.method === 'GET') {
        const c = core.resolveCourse(url.searchParams);
        if (c.error) return sendJson(res, 400, { error: c.error });
        const v = core.voterIdentity(req.headers.cookie, null); // säkerställer cookie-ID så fort sidan laddas
        const extra = v.setCookie ? { 'Set-Cookie': v.setCookie } : {};
        return sendJson(res, 200, await core.getState(store, c.course, v.id), extra);
      }

      if (p === '/api/topic' && req.method === 'POST') {
        const c = core.resolveCourse(url.searchParams);
        if (c.error) return sendJson(res, 400, { error: c.error });
        const body = JSON.parse((await readBody(req)) || '{}');
        const title = String(body.title || '').trim();
        const v = core.voterIdentity(req.headers.cookie, body.clientId);
        if (title.length < 2 || title.length > 300) {
          return sendJson(res, 400, { error: 'Ämnet ska vara 2–300 tecken.' });
        }
        const topic = await core.addTopic(store, c.course, title, v.id);
        const extra = v.setCookie ? { 'Set-Cookie': v.setCookie } : {};
        return sendJson(res, 201, { topic }, extra);
      }

      if (p === '/api/vote' && req.method === 'POST') {
        const c = core.resolveCourse(url.searchParams);
        if (c.error) return sendJson(res, 400, { error: c.error });
        const body = JSON.parse((await readBody(req)) || '{}');
        const v = core.voterIdentity(req.headers.cookie, body.clientId);
        const topic = await core.castVote(store, c.course, String(body.topicId || ''), v.id);
        const extra = v.setCookie ? { 'Set-Cookie': v.setCookie } : {};
        return sendJson(res, 200, { topic }, extra);
      }

      if (p === '/api/unvote' && req.method === 'POST') {
        const c = core.resolveCourse(url.searchParams);
        if (c.error) return sendJson(res, 400, { error: c.error });
        const body = JSON.parse((await readBody(req)) || '{}');
        const v = core.voterIdentity(req.headers.cookie, body.clientId);
        const topic = await core.castUnvote(store, c.course, String(body.topicId || ''), v.id);
        const extra = v.setCookie ? { 'Set-Cookie': v.setCookie } : {};
        return sendJson(res, 200, { topic }, extra);
      }

      if (p === '/api/delete-topic' && req.method === 'POST') {
        const c = core.resolveCourse(url.searchParams);
        if (c.error) return sendJson(res, 400, { error: c.error });
        const body = JSON.parse((await readBody(req)) || '{}');
        const v = core.voterIdentity(req.headers.cookie, body.clientId);
        const out = await core.deleteTopic(store, c.course, String(body.topicId || ''), v.id);
        const extra = v.setCookie ? { 'Set-Cookie': v.setCookie } : {};
        return sendJson(res, 200, out, extra);
      }

      return sendJson(res, 404, { error: 'Ej hittad.' });
    }

    /* ---------- Statisk frontend ---------- */
    if (req.method !== 'GET') {
      res.writeHead(405, { 'Access-Control-Allow-Origin': '*', Allow: 'GET' });
      return res.end('Method not allowed');
    }
    return await serveStatic(res, p);
  } catch (err) {
    if (err instanceof core.ApiError) {
      return sendJson(res, err.status, { error: err.message });
    }
    if (String(err.message).startsWith('too large')) {
      return sendJson(res, 413, { error: 'För stort indata.' });
    }
    if (err instanceof SyntaxError) {
      return sendJson(res, 400, { error: 'Ogiltig JSON.' });
    }
    console.error(err);
    return sendJson(res, 500, { error: 'Okänt serverfel.' });
  }
});

server.listen(PORT, HOST, () => {
  const cfg = core.getCfg();
  console.log(`Handledningsomröstning lyssnar på http://localhost:${PORT}`);
  console.log(`  Grupper: ${core.COURSES.join(', ')} (väljs via ?COURSE=…)`);
  for (const p of [cfg.A, cfg.B]) {
    const other = p.key === 'A' ? cfg.B : cfg.A;
    console.log(
      `  Period ${p.key}: öppen ${core.DOW_NAMES[p.startDow]} ${core.fmtHM(p.startT)} → ${core.DOW_NAMES[p.closeDow]} ${core.fmtHM(p.closeT)} ` +
      `| resultat ${core.DOW_NAMES[p.closeDow]} ${core.fmtHM(p.closeT)} → ${core.DOW_NAMES[other.startDow]} ${core.fmtHM(other.startT)}`
    );
  }
  if (process.env.OVR_NOW) console.log(`(OVR_NOW är satt: "nu" låst till ${process.env.OVR_NOW})`);
});

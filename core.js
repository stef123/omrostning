'use strict';

/**
 * Delad kärna för Handledningsomröstning.
 * ------------------------------
 * All logik som inte är transporthanter: tidsschema, tillägesberäkning och
 * alla databasoperationer. Lagring är abstraherad: varje dataoperation tar ett
 * `store`-objekt:
 *
 *   store.get()     -> Promise<dbObject|null>   (hela db:n som JSON-objekt)
 *   store.set(db)   -> Promise<void>            (persiste hela db:n)
 *   store.withLock  -> (fn) => Promise          (valfri exklusion)
 *
 * Används både av den lokala servern (server.js, filbaserad store) och av
 * Netlify-funktionen (netlify/functions/api.js, Upstash Redis).
 */

const crypto = require('crypto');

/* ============================== KONFIGURATION ============================== */

const DOW_NAMES = ['sön', 'mån', 'tis', 'ons', 'tor', 'fre', 'lör'];

function cfgDow(value, dflt, key) {
  const n = value === undefined ? dflt : Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 6) {
    throw new Error(`${key}: ange en veckodag 0 (sön)–6 (lör).`);
  }
  return n;
}

function cfgTime(value, dflt, key) {
  const s = (value === undefined ? dflt : String(value)).trim();
  const m = /^([01]?\d|2[0-3]):([0-5]?\d)$/.exec(s);
  if (!m) throw new Error(`${key}: använd formatet HH:MM (24-timarsklockslag).`);
  return { h: Number(m[1]), m: Number(m[2]) };
}

function fmtHM(t) {
  return String(t.h).padStart(2, '0') + ':' + String(t.m).padStart(2, '0');
}

/* ---------- tidshjälpare (veckodag + klockslag, serverns lokala tidszon) ---------- */

function lastOccurrenceAtOrBefore(t, dow, time) {
  const d = new Date(t.getFullYear(), t.getMonth(), t.getDate(), time.h, time.m, 0, 0);
  d.setTime(d.getTime() - ((d.getDay() - dow + 7) % 7) * 86400000);
  if (d.getTime() > t.getTime()) d.setTime(d.getTime() - 7 * 86400000);
  return d;
}

function nextOccurrence(t, dow, time) {
  const d = new Date(t.getFullYear(), t.getMonth(), t.getDate(), time.h, time.m, 0, 0);
  d.setTime(d.getTime() + ((dow - d.getDay() + 7) % 7) * 86400000);
  if (d.getTime() <= t.getTime()) d.setTime(d.getTime() + 7 * 86400000);
  return d;
}

function buildConfig() {
  const A = {
    key: 'A',
    startDow: cfgDow(process.env.PERIOD_A_START_DOW, 4, 'PERIOD_A_START_DOW'),
    startT: cfgTime(process.env.PERIOD_A_START_TIME, '16:00', 'PERIOD_A_START_TIME'),
    closeDow: cfgDow(process.env.PERIOD_A_CLOSE_DOW, 1, 'PERIOD_A_CLOSE_DOW'),
    closeT: cfgTime(process.env.PERIOD_A_CLOSE_TIME, '12:00', 'PERIOD_A_CLOSE_TIME'),
  };
  const B = {
    key: 'B',
    startDow: cfgDow(process.env.PERIOD_B_START_DOW, 2, 'PERIOD_B_START_DOW'),
    startT: cfgTime(process.env.PERIOD_B_START_TIME, '12:00', 'PERIOD_B_START_TIME'),
    closeDow: cfgDow(process.env.PERIOD_B_CLOSE_DOW, 3, 'PERIOD_B_CLOSE_DOW'),
    closeT: cfgTime(process.env.PERIOD_B_CLOSE_TIME, '12:00', 'PERIOD_B_CLOSE_TIME'),
  };
  if (A.startDow === B.startDow) {
    throw new Error('Period A och B får inte starta på samma dag.');
  }
  // Varje period måste stänga för röstning innan nästa period startar.
  const anchor = new Date(2026, 0, 1, 12, 0, 0, 0);
  for (const p of [A, B]) {
    const other = p.key === 'A' ? B : A;
    const start = lastOccurrenceAtOrBefore(anchor, p.startDow, p.startT);
    const cutoff = nextOccurrence(start, p.closeDow, p.closeT);
    const nextBoundary = nextOccurrence(start, other.startDow, other.startT);
    if (cutoff >= nextBoundary) {
      throw new Error(
        `Period ${p.key}: röstningsstängning ${DOW_NAMES[p.closeDow]} ${fmtHM(p.closeT)} ` +
        `måste ligga före nästa periodstart (${DOW_NAMES[other.startDow]} ${fmtHM(other.startT)}).`
      );
    }
  }
  return { A, B };
}

// Lata initiering: felaktig konfiguration yttrar sig som ett fel per anrop
// (på Netlify kan man inte process.exit i en serverless-funktion).
let _cfg;
function getCfg() {
  if (!_cfg) _cfg = buildConfig();
  return _cfg;
}

/* ============================== FELMODELL ============================== */

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Samma som getCfg, men som ApiError (för HTTP-lagret). */
function assertConfig() {
  try {
    return getCfg();
  } catch (err) {
    throw new ApiError(500, 'Felaktig tidskonfiguration: ' + err.message);
  }
}

/* ============================== STUDENTGRUPPER ============================== */

// Kommaseparerad lista över tillåtna grupper (COURSES=… i miljön).
// Varje grupp har sin egen, helt separata omröstning (ämnen, röster, arkiv).
const COURSES = (process.env.COURSES || 'GDB_WUH')
  .split(',')
  .map((s) => s.trim().toUpperCase())
  .filter(Boolean);

function resolveCourse(searchParams) {
  const raw = String(searchParams.get('COURSE') || '').trim().toUpperCase();
  if (!/^[A-Z0-9_]{2,32}$/.test(raw)) {
    return { error: 'Ange en grupp med ?COURSE=… (t.ex. GDB_WUH).' };
  }
  if (!COURSES.includes(raw)) {
    return { error: `Okänd grupp: ${raw}. Tillåtna: ${COURSES.join(', ')}.` };
  }
  return { course: raw };
}

/* ============================== TIDSLAGIK ============================== */

function now() {
  // OVR_NOW (ISO-datum) kan sätts för test/demo; annars systemklockan.
  return process.env.OVR_NOW ? new Date(process.env.OVR_NOW) : new Date();
}

/** Vilken period gäller vid `t`? Senaste periodstarten ≤ t vinner. */
function periodAt(t) {
  const cfg = getCfg();
  const a = lastOccurrenceAtOrBefore(t, cfg.A.startDow, cfg.A.startT);
  const b = lastOccurrenceAtOrBefore(t, cfg.B.startDow, cfg.B.startT);
  return a.getTime() >= b.getTime() ? { key: 'A', start: a } : { key: 'B', start: b };
}

/** Sista tidpunkt då röstning/uppskrivning accepteras under perioden. */
function periodCutoff(key, start) {
  const cfg = getCfg();
  return nextOccurrence(start, cfg[key].closeDow, cfg[key].closeT);
}

/** När perioden sluter (och nästa öppnas). */
function periodEnd(key, start) {
  const cfg = getCfg();
  const other = key === 'A' ? 'B' : 'A';
  return nextOccurrence(start, cfg[other].startDow, cfg[other].startT);
}

function isVotingOpen(t, key, start) {
  return t.getTime() < periodCutoff(key, start).getTime();
}

function keyOfStart(d) {
  const cfg = getCfg();
  return d.getDay() === cfg.A.startDow ? 'A' : 'B';
}

/* ============================== DATABAS ============================== */

/** Normalisera (och eventuellt migrera) en rå db. */
function load(raw) {
  let db = raw && typeof raw === 'object' ? raw : {};
  // Migrera det gamla enkel-omröstningsformatet till den första gruppen.
  if (db.currentPeriod && !db.courses) {
    const first = COURSES[0] || 'GDB_WUH';
    db.courses = db.courses || {};
    if (!db.courses[first]) {
      db.courses[first] = { currentPeriod: db.currentPeriod, archive: db.archive || [] };
    }
    delete db.currentPeriod;
    delete db.archive;
  }
  if (!db.courses || typeof db.courses !== 'object') db.courses = {};
  return db;
}

/** Hämtar (eller skapar) en gruppens omröstningsdata. */
function courseState(db, course) {
  if (!db.courses[course]) {
    db.courses[course] = {
      currentPeriod: { id: periodAt(now()).start.toISOString(), topics: [] },
      archive: [],
    };
  }
  return db.courses[course];
}

/**
 * Säkerställer att gruppens currentPeriod är perioden som gäller vid `t`.
 * Arkiverar automatiskt alla perioder som passerat en gräns (inkl. fall där
 * servern varit stängd över flera gränser).
 */
async function ensurePeriodFor(store, db, course, t) {
  const cs = courseState(db, course);
  let guard = 0;
  let changed = false;
  while (guard++ < 30) {
    const { key, start } = periodAt(t);
    if (cs.currentPeriod.id === start.toISOString()) break;
    const oldKey = keyOfStart(new Date(cs.currentPeriod.id));
    cs.archive.unshift({
      id: cs.currentPeriod.id,
      closedAt: periodEnd(oldKey, new Date(cs.currentPeriod.id)).toISOString(),
      topics: cs.currentPeriod.topics,
    });
    cs.currentPeriod = { id: start.toISOString(), topics: [] };
    changed = true;
  }
  if (changed) await store.set(db);
}

/* ============================== API-HJÄLPARE ============================== */

/**
 * Offentlig vy av ett ämne. Medvetet inga röstar-ID – bara antal (anonymitet).
 * `own`/`deletable` beräknas gentemot den anropande röstarens ID och läcker
 * inget om andra. `allowDelete` ska vara falsk för arkiverade ämnen.
 */
function publicTopic(t, voterId, allowDelete) {
  const out = { id: t.id, title: t.title, votes: t.voters.length, createdAt: t.createdAt };
  out.own = !!(voterId && t.author === voterId);
  out.deletable = !!(allowDelete && out.own && t.voters.every((v) => v === voterId));
  return out;
}

function sortedTopics(topics) {
  return [...topics].sort((a, b) => (b.votes - a.votes) || (a.createdAt - b.createdAt));
}

function isValidClientId(id) {
  return typeof id === 'string' && id.length >= 8 && id.length <= 128 && /^[a-zA-Z0-9-]+$/.test(id);
}

const VOTER_COOKIE = 'ov_id';

function parseCookies(header) {
  if (!header) return {};
  const out = {};
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

/**
 * Identifierar den anonyme röstaren, i denna ordning:
 *   1. server-utdelad cookie (1 år) – överlever cache-rensning, gemensam för alla flikar
 *   2. clientId i bodyn (webbläsarens egen ID, fallback)
 *   3. ny genererad ID + Set-Cookie
 * IP används medvetet inte: på campusnät delar alla samma NAT-IP.
 *
 * Returnerar { id, setCookie } där setCookie är en cookie-sträng eller null.
 */
function voterIdentity(cookieHeader, bodyClientId) {
  const fromCookie = parseCookies(cookieHeader)[VOTER_COOKIE];
  if (isValidClientId(fromCookie)) return { id: fromCookie, setCookie: null };
  if (isValidClientId(String(bodyClientId || ''))) return { id: String(bodyClientId), setCookie: null };
  const id = crypto.randomUUID();
  return { id, setCookie: `${VOTER_COOKIE}=${id}; Path=/; Max-Age=31536000; SameSite=Lax` };
}

/* ============================== DB-OPERATIONER (store) ============================== */

/** Kör `fn` exklusivt om store:n erbjuder lås, annars direkt. */
async function withLock(store, fn) {
  if (typeof store.withLock === 'function') return store.withLock(fn);
  return fn();
}

/** Beräknar (och vid gränsövergång arkiverar) gruppens aktuella tillstånd. */
async function getState(store, course, voterId) {
  return withLock(store, async () => {
    const db = load(await store.get());
    const t = now();
    await ensurePeriodFor(store, db, course, t);
    const cs = courseState(db, course);
    const { key, start } = periodAt(t);
    const cutoff = periodCutoff(key, start);
    const openNow = t.getTime() < cutoff.getTime();
    return {
      course,
      serverTime: t.getTime(),
      mode: openNow ? 'open' : 'results',
      periodStart: start.toISOString(),
      votingCloses: cutoff.toISOString(),
      periodEnd: periodEnd(key, start).toISOString(),
      topics: sortedTopics(cs.currentPeriod.topics.map((x) => publicTopic(x, voterId, openNow))),
      archive: cs.archive.map((p) => ({
        id: p.id,
        closedAt: p.closedAt,
        topics: sortedTopics(p.topics.map((x) => publicTopic(x, voterId, false))),
      })),
    };
  });
}

/** Skriv upp ett ämne. Kaster ApiError(403) när röstningen är stängd. */
async function addTopic(store, course, title, voterId) {
  return withLock(store, async () => {
    const db = load(await store.get());
    const t = now();
    await ensurePeriodFor(store, db, course, t);
    const { key, start } = periodAt(t);
    if (!isVotingOpen(t, key, start)) {
      throw new ApiError(403, 'Omröstningen är stängd för nya ämnen just nu.');
    }
    const cs = courseState(db, course);
    const topic = { id: crypto.randomUUID(), title, createdAt: t.getTime(), author: voterId, voters: [] };
    cs.currentPeriod.topics.push(topic);
    await store.set(db);
    return publicTopic(topic, voterId, true);
  });
}

/** Rösta på ett ämne (idempotent per röstare). Kaster ApiError(403/404). */
async function castVote(store, course, topicId, voterId) {
  return withLock(store, async () => {
    const db = load(await store.get());
    const t = now();
    await ensurePeriodFor(store, db, course, t);
    const { key, start } = periodAt(t);
    if (!isVotingOpen(t, key, start)) {
      throw new ApiError(403, 'Röstningen är stängd just nu.');
    }
    const cs = courseState(db, course);
    const topic = cs.currentPeriod.topics.find((x) => x.id === topicId);
    if (!topic) {
      throw new ApiError(404, 'Ämnet hittades inte i gruppens aktuella omröstning.');
    }
    if (!topic.voters.includes(voterId) && topic.voters.length < 100000) {
      topic.voters.push(voterId); // anonym: bara slump-ID sparas
      await store.set(db);
    }
    return publicTopic(topic, voterId, true); // idempotent
  });
}

/** Ta bort sin egen röst på ett ämne (endast i öppet läge). */
async function castUnvote(store, course, topicId, voterId) {
  return withLock(store, async () => {
    const db = load(await store.get());
    const t = now();
    await ensurePeriodFor(store, db, course, t);
    const { key, start } = periodAt(t);
    if (!isVotingOpen(t, key, start)) {
      throw new ApiError(403, 'Röstningen är stängd just nu.');
    }
    const cs = courseState(db, course);
    const topic = cs.currentPeriod.topics.find((x) => x.id === topicId);
    if (!topic) {
      throw new ApiError(404, 'Ämnet hittades inte i gruppens aktuella omröstning.');
    }
    const i = topic.voters.indexOf(voterId);
    if (i === -1) {
      throw new ApiError(404, 'Du har inte röstat på detta ämne.');
    }
    topic.voters.splice(i, 1);
    await store.set(db);
    return publicTopic(topic, voterId, true);
  });
}

/**
 * Radera ett ämne man själv skrivit upp, förutsatt att ingen annan har
 * röstat på det (egen röst räknas ej). Endast i öppet läge.
 */
async function deleteTopic(store, course, topicId, voterId) {
  return withLock(store, async () => {
    const db = load(await store.get());
    const t = now();
    await ensurePeriodFor(store, db, course, t);
    const { key, start } = periodAt(t);
    if (!isVotingOpen(t, key, start)) {
      throw new ApiError(403, 'Röstningen är stängd just nu.');
    }
    const cs = courseState(db, course);
    const idx = cs.currentPeriod.topics.findIndex((x) => x.id === topicId);
    if (idx === -1) {
      throw new ApiError(404, 'Ämnet hittades inte i gruppens aktuella omröstning.');
    }
    const topic = cs.currentPeriod.topics[idx];
    if (topic.author !== voterId) {
      throw new ApiError(403, 'Du kan bara ta bort ämnen du själv skrivit upp.');
    }
    if (!topic.voters.every((v) => v === voterId)) {
      throw new ApiError(403, 'Ämnet kan inte tas bort – någon annan har röstat på det.');
    }
    cs.currentPeriod.topics.splice(idx, 1);
    await store.set(db);
    return { ok: true };
  });
}

module.exports = {
  DOW_NAMES,
  fmtHM,
  getCfg,
  assertConfig,
  COURSES,
  resolveCourse,
  now,
  periodAt,
  periodCutoff,
  periodEnd,
  isVotingOpen,
  keyOfStart,
  load,
  courseState,
  publicTopic,
  sortedTopics,
  ApiError,
  isValidClientId,
  parseCookies,
  voterIdentity,
  VOTER_COOKIE,
  withLock,
  getState,
  addTopic,
  castVote,
  castUnvote,
  deleteTopic,
};

'use strict';

/**
 * Smoke-test som stegtar veckan framåt med serverns OVR_NOW-hake
 * och verifierar lägen, arkivering, röstning, idempotens,
 * kursisolering (COURSE) och migration av gammalt db-format.
 * Kräver Node 18+ (global fetch).
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const DB = path.join(ROOT, 'db.json');
const CUR = 'GDB_WUH'; // primär grupp i testerna
const COURSES_ENV = 'GDB_WUH,TESTB,TESTC';
let portSeq = 3920; // unikt portnummer per fas – undviker bind-race mellan faserna
let BASE = `http://127.0.0.1:${portSeq}`;

let passed = 0;
let failed = 0;

function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log('  ✓ ' + name);
  } else {
    failed++;
    console.log('  ✗ ' + name + (extra ? ' — ' + extra : ''));
  }
}

/** Lägger på ?COURSE=… på API-slingor (utom /api/courses). */
function cpath(p, course) {
  const c = course === undefined ? CUR : course;
  if (c && p.startsWith('/api/') && p !== '/api/courses') {
    return p + (p.includes('?') ? '&' : '?') + 'COURSE=' + encodeURIComponent(c);
  }
  return p;
}

async function req(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* icke-JSON */ }
  return { status: res.status, data };
}

function startServer(ovrNow, extraEnv) {
  const port = ++portSeq;
  BASE = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), OVR_NOW: ovrNow, COURSES: COURSES_ENV, ...(extraEnv || {}) },
    stdio: 'ignore',
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    srv.on('exit', (code) => {
      if (!settled) { settled = true; reject(new Error('serverprocessen avslutade vid start (exit ' + code + ')')); }
    });
    const t0 = Date.now();
    (async function poll() {
      if (settled) return;
      try {
        const r = await fetch(BASE + cpath('/api/state'));
        if (r.ok) { settled = true; return resolve(srv); }
      } catch { /* inte uppe än */ }
      if (Date.now() - t0 > 8000) {
        settled = true;
        kill(srv);
        return reject(new Error('servern startade inte'));
      }
      setTimeout(poll, 150);
    })();
  });
}

function kill(srv) {
  try { srv.kill('SIGKILL'); } catch { /* ignore */ }
}

function expectStartupFailure(extraEnv) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(++portSeq), COURSES: COURSES_ENV, ...(extraEnv || {}) },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('exit', (code) => resolve({ code, err }));
  });
}

(async () => {
  fs.rmSync(DB, { force: true });

  // [1] Fredag 10:00 — period A, öppet
  let srv = await startServer('2026-09-11T10:00:00');
  console.log(`\n[1] fredag 2026-09-11 10:00 (${CUR}) → förväntat: ÖPPET (period A)`);
  let s = (await req('GET', cpath('/api/state'))).data;
  check('mode = open', s.mode === 'open', s.mode);
  check('course i svaret', s.course === 'GDB_WUH', s.course);
  let ps = new Date(s.periodStart);
  check('periodStart = torsdag 16:00', ps.getDay() === 4 && ps.getHours() === 16, s.periodStart);
  let vc = new Date(s.votingCloses);
  check('votingCloses = måndag 12:00', vc.getDay() === 1 && vc.getHours() === 12, s.votingCloses);
  let pe = new Date(s.periodEnd);
  check('periodEnd = tisdag 12:00', pe.getDay() === 2 && pe.getHours() === 12, s.periodEnd);

  const a = (await req('POST', cpath('/api/topic'), { title: 'Kursprovsfrågor', clientId: 'aaaa-1111-aaaa' })).data;
  const b = (await req('POST', cpath('/api/topic'), { title: 'Referat och protokoll', clientId: 'bbbb-2222-bbbb' })).data;
  check('ämnen skapas', !!(a && a.topic && a.topic.id && b.topic));
  check('för kort ämne avvisas (400)', (await req('POST', cpath('/api/topic'), { title: 'x', clientId: 'cccc-3333-cccc' })).status === 400);

  const v1 = (await req('POST', cpath('/api/vote'), { topicId: a.topic.id, clientId: 'cccc-3333-cccc' })).data;
  check('första rösten räknas', v1.topic.votes === 1, String(v1.topic.votes));
  const v2 = (await req('POST', cpath('/api/vote'), { topicId: a.topic.id, clientId: 'cccc-3333-cccc' })).data;
  check('dubbelröst är idempotent', v2.topic.votes === 1, String(v2.topic.votes));
  const v3 = (await req('POST', cpath('/api/vote'), { topicId: a.topic.id, clientId: 'dddd-4444-dddd' })).data;
  check('andra röstare räknas', v3.topic.votes === 2, String(v3.topic.votes));
  await req('POST', cpath('/api/vote'), { topicId: b.topic.id, clientId: 'cccc-3333-cccc' });

  s = (await req('GET', cpath('/api/state'))).data;
  check('sorterat: flest röster först', s.topics[0].id === a.topic.id && s.topics[0].votes === 2);
  check('inga röstar-ID läcker i svaret', !JSON.stringify(s).includes('cccc-3333'));
  kill(srv);

  // [2] Måndag 11:59 — fortfarande öppet
  srv = await startServer('2026-09-14T11:59:00');
  s = (await req('GET', cpath('/api/state'))).data;
  check('måndag 11:59 → fortfarande öppet', s.mode === 'open', s.mode);
  kill(srv);

  // [3] Måndag 13:00 — enbart resultat
  srv = await startServer('2026-09-14T13:00:00');
  console.log('\n[2] måndag 2026-09-14 13:00 → förväntat: RESULTAT-ONLY');
  s = (await req('GET', cpath('/api/state'))).data;
  check('mode = results', s.mode === 'results', s.mode);
  check('nytt ämne avvisas (403)', (await req('POST', cpath('/api/topic'), { title: 'Spamma här', clientId: 'eeee-5555-eeee' })).status === 403);
  check('röst avvisas (403)', (await req('POST', cpath('/api/vote'), { topicId: a.topic.id, clientId: 'eeee-5555-eeee' })).status === 403);
  check('resultatet ligger kvar', s.topics.length === 2, String(s.topics.length));
  kill(srv);

  // [4] Tisdag 12:00 — gräns: arkiv + ny period B
  srv = await startServer('2026-09-15T12:00:00');
  console.log('\n[3] tisdag 2026-09-15 12:00 → förväntat: ÖPPET (ny period B), A arkiverad');
  s = (await req('GET', cpath('/api/state'))).data;
  check('mode = open', s.mode === 'open', s.mode);
  ps = new Date(s.periodStart);
  check('ny period startar tisdag 12:00', ps.getDay() === 2 && ps.getHours() === 12, s.periodStart);
  check('ämnelistan är tom', s.topics.length === 0, String(s.topics.length));
  check('period A arkiverad', s.archive.length === 1 && s.archive[0].topics.length === 2);
  const archVotes = Object.fromEntries(s.archive[0].topics.map((t) => [t.title, t.votes]));
  check('arkiverade röster bevarade', archVotes['Kursprovsfrågor'] === 2 && archVotes['Referat och protokoll'] === 1, JSON.stringify(archVotes));
  const c = (await req('POST', cpath('/api/topic'), { title: 'Fråga om hemläxa', clientId: 'ffff-6666-ffff' })).data;
  check('ny period tar emot ämnen', !!(c && c.topic));
  kill(srv);

  // [5] Onsdag 13:00 — enbart resultat (period B)
  srv = await startServer('2026-09-16T13:00:00');
  console.log('\n[4] onsdag 2026-09-16 13:00 → förväntat: RESULTAT-ONLY (period B)');
  s = (await req('GET', cpath('/api/state'))).data;
  check('mode = results', s.mode === 'results', s.mode);
  check('period B:s ämne syns', s.topics.length === 1 && s.topics[0].title === 'Fråga om hemläxa');
  check('arkivet har fortfarande 1 period', s.archive.length === 1);
  kill(srv);

  // [6] Torsdag 16:00 — gräns: arkiv + ny period C
  srv = await startServer('2026-09-17T16:00:00');
  console.log('\n[5] torsdag 2026-09-17 16:00 → förväntat: ÖPPET (ny period C), B arkiverad');
  s = (await req('GET', cpath('/api/state'))).data;
  check('mode = open', s.mode === 'open', s.mode);
  ps = new Date(s.periodStart);
  check('ny period startar torsdag 16:00', ps.getDay() === 4 && ps.getHours() === 16, s.periodStart);
  check('ämnelistan är tom', s.topics.length === 0, String(s.topics.length));
  check('två arkiverade perioder', s.archive.length === 2, String(s.archive.length));
  check('arkiv ordning: senaste först', s.archive[0].topics.some((t) => t.title === 'Fråga om hemläxa'));
  check('äldsta perioden kvar i botten', s.archive[1].topics.some((t) => t.title === 'Kursprovsfrågor'));
  kill(srv);

  // [7] Anpassat schema via miljövariabler (samma namn som i .env)
  //     A: fre 09:00 → lör 12:00 (öppet) | lör 12:00 → mån 15:00 (resultat)
  //     B: mån 15:00 → tor 08:00 (öppet) | tor 08:00 → fre 09:00 (resultat)
  const CUSTOM = {
    PERIOD_A_START_DOW: '5', PERIOD_A_START_TIME: '09:00',   // fre 09:00
    PERIOD_A_CLOSE_DOW: '6', PERIOD_A_CLOSE_TIME: '12:00',   // lör 12:00 (0=sön…6=lör!)
    PERIOD_B_START_DOW: '1', PERIOD_B_START_TIME: '15:00',   // mån 15:00
    PERIOD_B_CLOSE_DOW: '4', PERIOD_B_CLOSE_TIME: '08:00',   // tor 08:00
  };
  fs.rmSync(DB, { force: true });

  srv = await startServer('2026-09-18T10:00:00', CUSTOM);
  console.log('\n[6] anpassat schema — fre 2026-09-18 10:00 → förväntat: ÖPPET (A)');
  s = (await req('GET', cpath('/api/state'))).data;
  ps = new Date(s.periodStart);
  check('period A startar fre 09:00', ps.getDay() === 5 && ps.getHours() === 9, s.periodStart);
  vc = new Date(s.votingCloses);
  check('röstning stänger lör 12:00', vc.getDay() === 6 && vc.getHours() === 12, s.votingCloses);
  pe = new Date(s.periodEnd);
  check('period A slutar mån 15:00', pe.getDay() === 1 && pe.getHours() === 15, s.periodEnd);
  const ca = (await req('POST', cpath('/api/topic'), { title: 'Schemaprova', clientId: 'aaaa-1111-aaaa' })).data;
  check('öppet i anpassat schema', !!(ca && ca.topic));
  kill(srv);

  srv = await startServer('2026-09-19T11:00:00', CUSTOM);
  s = (await req('GET', cpath('/api/state'))).data;
  check('lör 11:00 → fortfarande öppet', s.mode === 'open', s.mode);
  kill(srv);

  srv = await startServer('2026-09-19T13:00:00', CUSTOM);
  s = (await req('GET', cpath('/api/state'))).data;
  check('lör 13:00 → resultat', s.mode === 'results', s.mode);
  check('anpassat ämne syns i resultat', s.topics.some((t) => t.title === 'Schemaprova'));
  kill(srv);

  srv = await startServer('2026-09-21T15:00:00', CUSTOM);
  s = (await req('GET', cpath('/api/state'))).data;
  ps = new Date(s.periodStart);
  check('mån 15:00 → öppet (B), A arkiverad', s.mode === 'open' && ps.getDay() === 1 && ps.getHours() === 15 && s.archive.length === 1,
    JSON.stringify({ mode: s.mode, ps: s.periodStart, arch: s.archive.length }));
  kill(srv);

  srv = await startServer('2026-09-24T07:59:00', CUSTOM);
  s = (await req('GET', cpath('/api/state'))).data;
  check('tor 07:59 → fortfarande öppet', s.mode === 'open', s.mode);
  kill(srv);

  srv = await startServer('2026-09-24T08:00:00', CUSTOM);
  s = (await req('GET', cpath('/api/state'))).data;
  check('tor 08:00 → resultat (exakt stängningsögonblick)', s.mode === 'results', s.mode);
  kill(srv);

  srv = await startServer('2026-09-25T09:00:00', CUSTOM);
  s = (await req('GET', cpath('/api/state'))).data;
  ps = new Date(s.periodStart);
  check('fre 09:00 → ny vecka, A igen, B arkiverad', s.mode === 'open' && ps.getDay() === 5 && ps.getHours() === 9 && s.archive.length === 2,
    JSON.stringify({ mode: s.mode, ps: s.periodStart, arch: s.archive.length }));
  kill(srv);

  const bad = await expectStartupFailure({ PERIOD_A_CLOSE_DOW: '2' }); // tisdag = B start → ogiltigt
  check('felaktigt schema stoppas vid start', bad.code === 1 && /konfiguration/i.test(bad.err), 'code=' + bad.code);

  // [8] Anonym ID-utdelning: ingen clientId i bodyn → servern delar ut ett eget (cookie)
  srv = await startServer('2026-09-17T17:00:00');
  console.log('\n[7] ID-hantering → förväntat: server-utdelat ID fungerar utan klient-ID');
  const tc = (await req('POST', cpath('/api/topic'), { title: 'Ämne utan klient-ID', clientId: 'aaaa-1111-aaaa' })).data;
  const vNoId = await req('POST', cpath('/api/vote'), { topicId: tc.topic.id }); // medvetet utan clientId
  check('röst lyckas utan clientId (server delar ut ID)', vNoId.status === 200 && vNoId.data.topic.votes === 1, JSON.stringify(vNoId.data || {}));
  kill(srv);

  // [9] Kursisolering: varje grupp har sin egen omröstning
  srv = await startServer('2026-09-11T10:00:00'); // period A öppen (standard-schema)
  console.log('\n[8] kursisolering → förväntat: separata omröstningar per COURSE');
  const courses = (await req('GET', '/api/courses')).data;
  check('/api/courses returnerar konfigurerade grupper',
    courses.courses.includes('GDB_WUH') && courses.courses.includes('TESTB') && courses.courses.includes('TESTC'), JSON.stringify(courses));

  const sB = (await req('GET', cpath('/api/state', 'TESTB'))).data;
  check('TESTB: öppen och tom', sB.mode === 'open' && sB.topics.length === 0 && sB.course === 'TESTB', JSON.stringify({ mode: sB.mode, topics: sB.topics.length }));

  const ta = (await req('POST', cpath('/api/topic'), { title: 'GDB_WUH ämne', clientId: 'aaaa-1111-aaaa' })).data;
  const tb = (await req('POST', cpath('/api/topic', 'TESTB'), { title: 'TESTB ämne', clientId: 'bbbb-2222-bbbb' })).data;
  check('båda grupperna tar emot ämnen', !!(ta && ta.topic && tb && tb.topic));

  const sA2 = (await req('GET', cpath('/api/state'))).data;
  const sB2 = (await req('GET', cpath('/api/state', 'TESTB'))).data;
  check('ämnena syns bara i sin egen grupp',
    sA2.topics.length === 1 && sA2.topics[0].title === 'GDB_WUH ämne' &&
    sB2.topics.length === 1 && sB2.topics[0].title === 'TESTB ämne',
    JSON.stringify({ A: sA2.topics.map(t => t.title), B: sB2.topics.map(t => t.title) }));

  const rNoCourse = await req('GET', '/api/state'); // utan ?COURSE
  check('saknad COURSE → 400', rNoCourse.status === 400 && /COURSE/i.test(rNoCourse.data.error), JSON.stringify(rNoCourse.data));
  const rUnknown = await req('GET', cpath('/api/state', 'OBKAND'));
  check('okänd COURSE → 400 med lista över tillåtna grupper',
    rUnknown.status === 400 && /GDB_WUH/.test(rUnknown.data.error) && /TESTB/.test(rUnknown.data.error), JSON.stringify(rUnknown.data));
  const rVoteUnknown = await req('POST', cpath('/api/vote', 'OBKAND'), { topicId: ta.topic.id });
  check('röst till okänd grupp → 400', rVoteUnknown.status === 400, String(rVoteUnknown.status));

  await req('POST', cpath('/api/vote', 'TESTB'), { topicId: tb.topic.id, clientId: 'cccc-3333-cccc' });
  const sB3 = (await req('GET', cpath('/api/state', 'TESTB'))).data;
  check('röst räknas i TESTB', sB3.topics[0].votes === 1, JSON.stringify(sB3.topics));
  const sA3 = (await req('GET', cpath('/api/state'))).data;
  check('GDB_WUH påverkas inte av TESTB-röst', sA3.topics[0].votes === 0, JSON.stringify(sA3.topics));
  kill(srv);

  // [9] Unvote + radera ämne (öppet läge), förbjudet i resultat-läge
  fs.rmSync(DB, { force: true });
  srv = await startServer('2026-09-11T10:00:00'); // period A öppen
  console.log('\n[9] unvote + radera → förväntat: egen röst ångras, eget ämne tas bort');
  const d1 = (await req('POST', cpath('/api/topic'), { title: 'Ämne A', clientId: 'aaaa-1111-aaaa' })).data;
  const d2 = (await req('POST', cpath('/api/topic'), { title: 'Ämne B', clientId: 'bbbb-2222-bbbb' })).data;
  check('ämnen skapas', !!(d1 && d1.topic && d2 && d2.topic));
  await req('POST', cpath('/api/vote'), { topicId: d1.topic.id, clientId: 'cccc-3333-cccc' });
  await req('POST', cpath('/api/vote'), { topicId: d2.topic.id, clientId: 'cccc-3333-cccc' });

  check('unvote sänker röstetal', (await req('POST', cpath('/api/unvote'), { topicId: d2.topic.id, clientId: 'cccc-3333-cccc' })).data.topic.votes === 0);
  check('unvote på ej röstat ämne → 404', (await req('POST', cpath('/api/unvote'), { topicId: d1.topic.id, clientId: 'eeee-5555-eeee' })).status === 404);
  check('radera främmande ämne → 403', (await req('POST', cpath('/api/delete-topic'), { topicId: d1.topic.id, clientId: 'cccc-3333-cccc' })).status === 403);
  check('radera eget ämne med annans röst → 403', (await req('POST', cpath('/api/delete-topic'), { topicId: d1.topic.id, clientId: 'aaaa-1111-aaaa' })).status === 403);
  check('radera eget ämne utan andras röster → 200', (await req('POST', cpath('/api/delete-topic'), { topicId: d2.topic.id, clientId: 'bbbb-2222-bbbb' })).status === 200);

  s = (await req('GET', cpath('/api/state'))).data;
  check('raderat ämne är borta', s.topics.length === 1 && s.topics[0].id === d1.topic.id, JSON.stringify(s.topics.map((t) => t.title)));
  check('annans röst kvar på kvarvarande ämne', s.topics[0].votes === 1, String(s.topics[0].votes));
  kill(srv);

  srv = await startServer('2026-09-14T13:00:00'); // enbart resultat
  check('unvote i resultat-läge → 403', (await req('POST', cpath('/api/unvote'), { topicId: d1.topic.id, clientId: 'cccc-3333-cccc' })).status === 403);
  check('radering i resultat-läge → 403', (await req('POST', cpath('/api/delete-topic'), { topicId: d1.topic.id, clientId: 'aaaa-1111-aaaa' })).status === 403);
  kill(srv);
  fs.rmSync(DB, { force: true });

  // [10] Migration: gammalt grupperlöst db-format → första gruppen
  fs.rmSync(DB, { force: true });
  fs.writeFileSync(DB, JSON.stringify({
    currentPeriod: {
      id: new Date(2026, 8, 10, 16, 0, 0, 0).toISOString(), // torsdag 16:00 = period A
      topics: [{ id: 'migrated-1', title: 'Migrerat ämne', createdAt: 1, voters: ['aaaa-1111-aaaa'] }],
    },
    archive: [],
  }));
  srv = await startServer('2026-09-11T10:00:00');
  console.log('\n[10] migration → förväntat: gammalt db-format hamnar i första gruppen');
  s = (await req('GET', cpath('/api/state'))).data;
  check('gammalt format migreras till GDB_WUH', s.topics.some((t) => t.title === 'Migrerat ämne'), JSON.stringify(s.topics));
  const sOther = (await req('GET', cpath('/api/state', 'TESTB'))).data;
  check('andra grupperna påverkas inte av migrationen', sOther.topics.length === 0, JSON.stringify(sOther.topics));
  kill(srv);

  fs.rmSync(DB, { force: true });

  console.log(`\n${passed} lyckades, ${failed} misslyckades`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('TESTFEL: ' + e.message);
  process.exit(1);
});

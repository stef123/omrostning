'use strict';

/**
 * Testar Netlify-funktionens lag (netlify/functions/api.js) med en
 * minnes-store – samma beteende som servern, utan nätverk och utan Upstash.
 * Kräver Node 18+ (global fetch behövs ej här).
 *
 * Kör: node test/function.js
 */

const core = require('../core');
const { makeHandler } = require('../netlify/functions/api');

const C = 'GDB_WUH'; // defaultgrupp i core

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

/** Minnes-store: samma form som serverns fil-store (lås på operationsnivå). */
function memStore() {
  let data = null;
  let chain = Promise.resolve();
  return {
    get: async () => (data ? JSON.parse(JSON.stringify(data)) : null),
    set: async (db) => { data = JSON.parse(JSON.stringify(db)); },
    withLock: (fn) => {
      const run = chain.then(fn, fn);
      chain = run.then(() => {}, () => {});
      return run;
    },
  };
}

function event(method, path, body, headers) {
  // Sätt form som riktiga Netlify-event (aws-lambda-compat): ren `path` +
  // `queryStringParameters` som objekt.
  let p = path;
  let qsp = undefined;
  const q = p.indexOf('?');
  if (q !== -1) {
    const qs = p.slice(q + 1);
    p = p.slice(0, q);
    qsp = {};
    for (const pair of qs.split('&')) {
      const eq = pair.indexOf('=');
      const k = decodeURIComponent(eq === -1 ? pair : pair.slice(0, eq));
      const v = eq === -1 ? '' : decodeURIComponent(pair.slice(eq + 1));
      qsp[k] = v;
    }
  }
  return {
    httpMethod: method,
    path: p,
    queryStringParameters: qsp,
    // Strängar skickas råa (som i riktiga Netlify-event), objekt som JSON.
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    headers: headers || {},
  };
}

const cookieOf = (r) => {
  const c = r.headers['Set-Cookie'] || r.headers['set-cookie'] || '';
  return c.split(';')[0];
};

(async () => {
  // Låst "nu": torsdag 17:00, period A öppen (oavsett vilket klockslag testet körs).
  process.env.OVR_NOW = '2026-09-17T17:00:00';

  const handler = makeHandler(memStore());

  console.log('\n[1] grundläggande routing');
  let r = await handler(event('GET', '/api/courses'));
  check('GET /api/courses → 200 + grupper', r.statusCode === 200 &&
    JSON.parse(r.body).courses.includes('GDB_WUH'), JSON.stringify(r.body));

  r = await handler(event('GET', '/api/state'));
  check('GET /api/state utan COURSE → 400', r.statusCode === 400, String(r.statusCode));

  r = await handler(event('GET', '/api/state?COURSE=' + C));
  check('GET /api/state?COURSE → 200 + tillstånd', r.statusCode === 200 &&
    JSON.parse(r.body).mode === 'open', JSON.stringify(r.body).slice(0, 120));
  check('Set-Cookie utfärdas vid first visit', /^ov_id=[a-f0-9-]{36}$/.test(cookieOf(r)), cookieOf(r));

  r = await handler(event('GET', '/api/state?COURSE=OBKAND'));
  check('okänd grupp → 400 med tillåtna grupper', r.statusCode === 400 &&
    /GDB_WUH/.test(r.body), r.body);

  r = await handler(event('OPTIONS', '/api/state?COURSE=' + C));
  check('OPTIONS → 204 + CORS-huvuden', r.statusCode === 204 &&
    r.headers['Access-Control-Allow-Origin'] === '*', JSON.stringify(r.headers));

  r = await handler(event('GET', '/api/okand'));
  check('okänd /api-slinga → 404', r.statusCode === 404, String(r.statusCode));

  console.log('\n[2] röstning (öppet läge)');
  // OVR_NOW: torsdag 17:00, period A öppen.

  r = await handler(event('POST', `/api/topic?COURSE=${C}`, { title: 'Kursprovsfrågor' }));
  check('POST /api/topic → 201 + nyckel', r.statusCode === 201 &&
    !!(r.body && JSON.parse(r.body).topic.id), r.body);
  const topicId = JSON.parse(r.body).topic.id;
  const voter1 = cookieOf(r);
  check('ny röstare får cookie', /^ov_id=/.test(voter1), voter1);

  r = await handler(event('POST', `/api/topic?COURSE=${C}`, { title: 'x' }, { Cookie: voter1 }));
  check('för kort ämne → 400', r.statusCode === 400, String(r.statusCode));

  r = await handler(event('POST', `/api/topic?COURSE=${C}`, 'inte-json', { Cookie: voter1 }));
  check('ogiltig JSON → 400', r.statusCode === 400, String(r.statusCode));

  r = await handler(event('GET', `/api/state?COURSE=${C}`, null, { Cookie: voter1 }));
  let s = JSON.parse(r.body);
  check('own/deletable-flaggor för ägaren', s.topics[0].own === true && s.topics[0].deletable === true, JSON.stringify(s.topics[0]));

  r = await handler(event('POST', `/api/vote?COURSE=${C}`, { topicId }, { Cookie: voter1 }));
  check('första rösten räknas', r.statusCode === 200 && JSON.parse(r.body).topic.votes === 1, r.body);
  r = await handler(event('POST', `/api/vote?COURSE=${C}`, { topicId }, { Cookie: voter1 }));
  check('dubbelröst är idempotent', JSON.parse(r.body).topic.votes === 1, r.body);

  let voter2 = '';
  r = await handler(event('POST', `/api/vote?COURSE=${C}`, { topicId }));
  voter2 = cookieOf(r);
  check('annan röstare (utan cookie → ny cookie) räknas', r.statusCode === 200 &&
    JSON.parse(r.body).topic.votes === 2 && /^ov_id=/.test(voter2), r.body);

  r = await handler(event('POST', `/api/vote?COURSE=${C}`, { topicId: 'inga-efterfrågar' }, { Cookie: voter1 }));
  check('röst på okänt ämne → 404', r.statusCode === 404, String(r.statusCode));

  r = await handler(event('GET', `/api/state?COURSE=${C}`, null, { Cookie: voter1 }));
  s = JSON.parse(r.body);
  check('tillståndet visar ämnet med 2 röster', s.topics.length === 1 && s.topics[0].votes === 2, r.body);
  check('inga röstar-ID läcker i svaret', !r.body.includes(voter1.slice(6)), r.body);

  // Unvote (bara sin egen röst) + radera ämne (bara eget, utan andras röster)
  r = await handler(event('POST', `/api/delete-topic?COURSE=${C}`, { topicId }, { Cookie: voter1 }));
  check('radering blockerad: någon annan har röstat (403)', r.statusCode === 403, String(r.statusCode));
  r = await handler(event('POST', `/api/unvote?COURSE=${C}`, { topicId }, { Cookie: voter2 }));
  check('unvote av röstare 2 → 1 röst', r.statusCode === 200 && JSON.parse(r.body).topic.votes === 1, r.body);
  r = await handler(event('POST', `/api/unvote?COURSE=${C}`, { topicId }, { Cookie: voter2 }));
  check('unvote igen → 404', r.statusCode === 404, String(r.statusCode));
  r = await handler(event('POST', `/api/unvote?COURSE=${C}`, { topicId }, { Cookie: voter1 }));
  check('unvote av röstare 1 → 0 röster', r.statusCode === 200 && JSON.parse(r.body).topic.votes === 0, r.body);
  r = await handler(event('POST', `/api/delete-topic?COURSE=${C}`, { topicId }, { Cookie: voter1 }));
  check('radera eget ämne utan andras röster → 200', r.statusCode === 200, String(r.statusCode));
  r = await handler(event('GET', `/api/state?COURSE=${C}`));
  s = JSON.parse(r.body);
  check('ämnet är raderat', s.topics.length === 0, r.body);

  // Nytt ämne som bär fase [3]/[4] (stängt läge + arkivering)
  r = await handler(event('POST', `/api/topic?COURSE=${C}`, { title: 'Kursprovsfrågor' }, { Cookie: voter1 }));
  const topicId2 = JSON.parse(r.body).topic.id;
  check('nytt ämne skapas', r.statusCode === 201 && !!topicId2, r.body);

  console.log('\n[3] stängt läge (måndag 13:00 → enbart resultat)');
  process.env.OVR_NOW = '2026-09-21T13:00:00';

  r = await handler(event('GET', `/api/state?COURSE=${C}`));
  s = JSON.parse(r.body);
  check('mode = results', s.mode === 'results', s.mode);
  check('resultatet ligger kvar', s.topics.length === 1 && s.topics[0].votes === 0, r.body);

  r = await handler(event('POST', `/api/topic?COURSE=${C}`, { title: 'Spamma här' }));
  check('nytt ämne avvisas (403)', r.statusCode === 403, String(r.statusCode));
  r = await handler(event('POST', `/api/vote?COURSE=${C}`, { topicId: topicId2 }));
  check('röst avvisas (403)', r.statusCode === 403, String(r.statusCode));
  r = await handler(event('POST', `/api/unvote?COURSE=${C}`, { topicId: topicId2 }, { Cookie: voter1 }));
  check('unvote avvisas (403)', r.statusCode === 403, String(r.statusCode));
  r = await handler(event('POST', `/api/delete-topic?COURSE=${C}`, { topicId: topicId2 }, { Cookie: voter1 }));
  check('radering avvisas (403)', r.statusCode === 403, String(r.statusCode));

  console.log('\n[4] periodgräns (tisdag 13:00 → ny period B, A arkiverad)');
  process.env.OVR_NOW = '2026-09-22T13:00:00';

  r = await handler(event('GET', `/api/state?COURSE=${C}`));
  s = JSON.parse(r.body);
  check('mode = open (period B)', s.mode === 'open', s.mode);
  check('ämnelistan är tom i nya perioden', s.topics.length === 0, r.body);
  check('period A arkiverad med ämnet', s.archive.length === 1 && s.archive[0].topics.length === 1,
    r.body);
  check('arkiverade ämnen är inte raderbara', s.archive[0].topics[0].deletable === false,
    JSON.stringify(s.archive[0].topics[0]));

  delete process.env.OVR_NOW;

  console.log(`\n${passed} lyckades, ${failed} misslyckades.`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('TESTFEL: ' + e.message);
  process.exit(1);
});

'use strict';

/**
 * Netlify-funktion: Handledningsomröstning API.
 * ---------------------------------------------
 * Allra /api/* omdirigeras hit (netlify.toml). Samma kärna (core.js) som den
 * lokala servern, men med Upstash Redis (gratisplan) som lagring – se
 * store-upstash.js. Miljövariabler: COURSES, PERIOD_* (valfritt),
 * UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN, och gärna
 * TZ=Europe/Stockholm (Netlify kör annars UTC).
 */

const core = require('../../core');
// store-upstash krävs lat (inuti getStore) så att testet kan köra
// makeHandler med en annan store utan att @upstash/redis behöver vara installerat.

const MAX_BODY = 10 * 1024;

function json(code, obj, extraHeaders) {
  return {
    statusCode: code,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      ...(extraHeaders || {}),
    },
    body: JSON.stringify(obj),
  };
}

/** Header-lookup oberoende av storleksbokstäver. */
function getHeader(headers, name) {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) return headers[k];
  }
  return undefined;
}

/**
 * URL för anropet. Query-parametrarna kan ligga i olika fält beroende på
 * anropsform: `queryStringParameters` (objekt, modernt aws-lambda-compat-
 * format), `queryString` (rå sträng, äldre format) eller ihopfogad i `path`
 * (enkel anrop/tester). Stöd alla tre.
 */
function requestUrl(event) {
  let p = event.path || '/';
  let qs = '';
  if (event.queryStringParameters && typeof event.queryStringParameters === 'object') {
    qs = Object.entries(event.queryStringParameters)
      .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v))
      .join('&');
  } else if (typeof event.queryString === 'string' && event.queryString) {
    qs = event.queryString;
  }
  const qIdx = p.indexOf('?');
  if (qIdx !== -1) {
    if (!qs) qs = p.slice(qIdx + 1);
    p = p.slice(0, qIdx);
  }
  return new URL(p + (qs ? '?' + qs : ''), 'https://app.internal');
}

function parseBody(event) {
  if (!event.body) return {};
  let raw = event.body;
  if (event.isBase64Encoded) raw = Buffer.from(raw, 'base64').toString('utf8');
  if (raw.length > MAX_BODY) throw new core.ApiError(413, 'För stort indata.');
  try {
    return JSON.parse(raw);
  } catch {
    throw new core.ApiError(400, 'Ogiltig JSON.');
  }
}

function cookieFrom(event) {
  return getHeader(event.headers, 'Cookie');
}

/**
 * Bygger en hanterare kopplad till en specifik store.
 * Exporteras för test (test/function.js använder en minnes-store).
 * Kärnan släpper igenom ApiError som fel – den yttras här som HTTP-svar så
 * att samma beteende gäller oavsett hur hanteraren anropas (direkt eller
 * via exports.handler).
 */
function makeHandler(store) {
  const coreHandler = async (event) => {
    const method = String(event.httpMethod || 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      return {
        statusCode: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400',
        },
        body: '',
      };
    }

    const url = requestUrl(event);
    const p = url.pathname;

    // Felaktig tidskonfiguration (sällsynt): visa ett tydligt fel i svaret.
    core.assertConfig();

    if (p === '/api/courses' && method === 'GET') {
      return json(200, { courses: core.COURSES });
    }

    if (p === '/api/state' && method === 'GET') {
      const c = core.resolveCourse(url.searchParams);
      if (c.error) return json(400, { error: c.error });
      const v = core.voterIdentity(cookieFrom(event), null); // säkerställer cookie-ID så fort sidan laddas
      const extra = v.setCookie ? { 'Set-Cookie': v.setCookie } : {};
      return json(200, await core.getState(store, c.course, v.id), extra);
    }

    if (p === '/api/topic' && method === 'POST') {
      const c = core.resolveCourse(url.searchParams);
      if (c.error) return json(400, { error: c.error });
      const body = parseBody(event);
      const title = String(body.title || '').trim();
      const v = core.voterIdentity(cookieFrom(event), body.clientId);
      if (title.length < 2 || title.length > 120) {
        return json(400, { error: 'Ämnet ska vara 2–120 tecken.' });
      }
      const topic = await core.addTopic(store, c.course, title, v.id);
      const extra = v.setCookie ? { 'Set-Cookie': v.setCookie } : {};
      return json(201, { topic }, extra);
    }

    if (p === '/api/vote' && method === 'POST') {
      const c = core.resolveCourse(url.searchParams);
      if (c.error) return json(400, { error: c.error });
      const body = parseBody(event);
      const v = core.voterIdentity(cookieFrom(event), body.clientId);
      const topic = await core.castVote(store, c.course, String(body.topicId || ''), v.id);
      const extra = v.setCookie ? { 'Set-Cookie': v.setCookie } : {};
      return json(200, { topic }, extra);
    }

    if (p === '/api/unvote' && method === 'POST') {
      const c = core.resolveCourse(url.searchParams);
      if (c.error) return json(400, { error: c.error });
      const body = parseBody(event);
      const v = core.voterIdentity(cookieFrom(event), body.clientId);
      const topic = await core.castUnvote(store, c.course, String(body.topicId || ''), v.id);
      const extra = v.setCookie ? { 'Set-Cookie': v.setCookie } : {};
      return json(200, { topic }, extra);
    }

    if (p === '/api/delete-topic' && method === 'POST') {
      const c = core.resolveCourse(url.searchParams);
      if (c.error) return json(400, { error: c.error });
      const body = parseBody(event);
      const v = core.voterIdentity(cookieFrom(event), body.clientId);
      const out = await core.deleteTopic(store, c.course, String(body.topicId || ''), v.id);
      const extra = v.setCookie ? { 'Set-Cookie': v.setCookie } : {};
      return json(200, out, extra);
    }

    return json(404, { error: 'Ej hittad.' });
  };

  return async (event) => {
    try {
      return await coreHandler(event);
    } catch (err) {
      if (err instanceof core.ApiError) return json(err.status, { error: err.message });
      throw err;
    }
  };
}

/* Reella anrop: store mot Upstash (miljövariabler från Netlify). */
let _store = null;
function getStore() {
  if (!_store) {
    const { makeStore } = require('../../store-upstash');
    _store = makeStore();
  }
  return _store;
}

exports.handler = async (event) => {
  let store;
  try {
    store = getStore();
  } catch (err) {
    if (err instanceof core.ApiError) return json(err.status, { error: err.message });
    throw err;
  }
  try {
    return await makeHandler(store)(event);
  } catch (err) {
    if (err instanceof core.ApiError) return json(err.status, { error: err.message });
    console.error(err);
    // `detail` syns bara här (små internverktyg): gör felanalogi enklare.
    return json(500, { error: 'Okänt serverfel.', detail: String((err && err.message) || err) });
  }
};

module.exports.makeHandler = makeHandler;

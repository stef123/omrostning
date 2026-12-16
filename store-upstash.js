'use strict';

/**
 * Upstash Redis (REST API) som lagringsstore för Netlify.
 *
 * Hela db:n sparas som en JSON-sträng under en nyckel. Skrivoperationer
 * körs under ett kort livstidslås (SET … NX EX) så att två parallella
 * funktioner inte kan skriva över varandra.
 *
 * Använder Upstashes REST-API direkt (global fetch, Node 18+) istället för
 * @upstash/redis – klientbiblioteket stöder inte SET-flaggorna (NX/EX) som
 * låset kräver. Inga npm-beroenden behövs alltså.
 *
 * Miljövariabler: UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
 * (kopiera från Upstash-dashboarden, gratisplan räcker gott).
 */

const core = require('./core');

const DB_KEY = 'ov_db';
const LOCK_KEY = 'ov_lock';

/**
 * Skapar en store. `env` kan injiceras för test; annars process.env.
 * @param {object} [env]
 */
function makeStore(env) {
  env = env || process.env;
  if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) {
    throw new core.ApiError(
      500,
      'UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN saknas – sätt dem under ' +
      'Netlify > Site configuration > Environment variables.'
    );
  }
  // Tål värden inklistrade med citattecken eller blanksteg, t.ex. "https://…".
  const clean = (v) => String(v).trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  const url = clean(env.UPSTASH_REDIS_REST_URL).replace(/\/+$/, '');
  const token = clean(env.UPSTASH_REDIS_REST_TOKEN);

  /**
   * Generiskt Upstash-REST-anrop: POST {url}/ med kommandot som JSON-array,
   * t.ex. ["GET", "ov_db"]. Returnerar fältet `result` (null = ingen träff).
   */
  async function cmd(args) {
    const res = await fetch(url + '/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify(args),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error('Upstash svarade ' + res.status + ' ' + res.statusText + (text ? ': ' + text.slice(0, 200) : ''));
    }
    const out = await res.json();
    if (out && out.error) throw new Error('Upstash: ' + out.error);
    return out ? out.result : null;
  }

  return {
    async get() {
      const raw = await cmd(['GET', DB_KEY]);
      if (!raw) return null;
      try { return JSON.parse(raw); } catch { return null; }
    },

    async set(db) {
      await cmd(['SET', DB_KEY, JSON.stringify(db)]);
    },

    /**
     * Servertidsskydd: köra `fn` exklusivt. Låset får 5 s TTL (faller bort
     * automatiskt om funktionen kraschar) och vi väntar upp till 2,5 s.
     */
    async withLock(fn, opts) {
      const timeoutMs = (opts && opts.timeoutMs) || 2500;
      const ttlSec = Math.ceil(((opts && opts.ttlMs) || 5000) / 1000);
      const pollMs = (opts && opts.pollMs) || 60;
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const ok = await cmd(['SET', LOCK_KEY, '1', 'NX', 'EX', ttlSec]);
        if (ok === 'OK') {
          try {
            return await fn();
          } finally {
            try { await cmd(['DEL', LOCK_KEY]); } catch { /* låset löper i tiden */ }
          }
        }
        if (Date.now() >= deadline) {
          throw new core.ApiError(503, 'Databasen är upptagen just nu – prova igen om en stund.');
        }
        await new Promise((r) => setTimeout(r, pollMs + Math.random() * pollMs));
      }
    },
  };
}

module.exports = { makeStore, DB_KEY, LOCK_KEY };

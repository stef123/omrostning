'use strict';

/**
 * Importerar den lokala db.json till Upstash Redis (lagret Netlify använder).
 *
 *   node scripts/import-db.js
 *
 * Läser .env i projektroten (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN)
 * eller tar dem från skalmiljön. OBS: ersätter eventuell befintlig data i
 * Upstash – kör endast vid uppstart av deploymenten.
 */

const fs = require('fs');
const path = require('path');

const { loadEnvFile } = require('../load-env');
loadEnvFile(path.join(__dirname, '..', '.env'));

const { makeStore, DB_KEY } = require('../store-upstash');

const dbFile = path.join(__dirname, '..', 'db.json');
if (!fs.existsSync(dbFile)) {
  console.error('db.json hittades inte i projektroten – inget att importera.');
  process.exit(1);
}

const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));

function countTopics(d) {
  if (!d.courses) return 0;
  return Object.values(d.courses).reduce(
    (sum, c) => sum + (c.currentPeriod ? c.currentPeriod.topics.length : 0) +
      (c.archive ? c.archive.reduce((a, p) => a + p.topics.length, 0) : 0),
    0
  );
}

(async () => {
  const store = makeStore();
  const grupper = Object.keys(db.courses || {});
  await store.set(db);

  const back = await store.get();
  const ok = back && back.courses &&
    Object.keys(back.courses).every((c) => JSON.stringify(back.courses[c]) === JSON.stringify(db.courses[c]));
  if (!ok) throw new Error('Verifiering misslyckades – kontrollera data i Upstash.');

  console.log(`Importerade db.json till Upstash (nyckel "${DB_KEY}").`);
  console.log(`  Grupper: ${grupper.join(', ') || '(inga)'}`);
  console.log(`  Totalt antal ämnen (nuvarande + arkiverade): ${countTopics(db)}`);
})().catch((err) => {
  console.error('Import misslyckades: ' + err.message);
  process.exit(1);
});

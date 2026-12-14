'use strict';

/**
 * Live-verifierar uppkopplingen till Upstash (get/set/lås med riktiga anrop).
 * Kräver UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN i .env eller
 * skalmiljön. Ändrar inte beständigt: eventuell befintlig data återställs.
 *
 *   node scripts/check-upstash.js
 */

const path = require('path');

const { loadEnvFile } = require('../load-env');
loadEnvFile(path.join(__dirname, '..', '.env'));

const { makeStore } = require('../store-upstash');

let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    console.log('  ✓ ' + name);
  } else {
    failed++;
    console.log('  ✗ ' + name + (extra ? ' — ' + extra : ''));
  }
}

(async () => {
  const store = makeStore(); // kastar tydligt fel om miljövariabler saknas
  const before = await store.get();

  const testDb = {
    courses: {
      LIVECHECK: {
        currentPeriod: { id: new Date().toISOString(), topics: [{ id: 'live-1', title: 'Livecheck', createdAt: Date.now(), voters: [] }] },
        archive: [],
      },
    },
  };

  await store.set(testDb);
  const roundtrip = await store.get();
  check('set + get-roundtrip',
    !!roundtrip && !!roundtrip.courses && !!roundtrip.courses.LIVECHECK &&
    roundtrip.courses.LIVECHECK.currentPeriod.topics[0].id === 'live-1',
    JSON.stringify(roundtrip || null).slice(0, 120));

  // Konkurrens: två parallella withLock-kallor får aldrig köra överlappande.
  let running = 0;
  let maxConcurrent = 0;
  const work = async () => {
    running++;
    maxConcurrent = Math.max(maxConcurrent, running);
    await new Promise((r) => setTimeout(r, 150)); // gör kritiska sektionen mätbar
    running--;
  };
  await Promise.all([store.withLock(work), store.withLock(work)]);
  check('parallell lås körs exklusive (max 1 inre)', maxConcurrent === 1, 'maxConcurrent=' + maxConcurrent);

  await store.set(before || {}); // återställ (null ↔ {} beter sig identiskt i core.load)
  const after = await store.get();
  check('databasen återställd', JSON.stringify(after) === JSON.stringify(before || {}),
    JSON.stringify(after || null).slice(0, 120));

  if (failed) {
    console.log(failed + ' misslyckades');
    process.exit(1);
  }
  console.log('Alla livekollar mot Upstash lyckades.');
})().catch((err) => {
  console.error('FEL: ' + (err && err.message || err));
  process.exit(1);
});

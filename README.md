# Handledningsomröstning

En enkel, anonym one-page-app där studenter kan **skriva upp ämnen** och **rösta på varandras ämnen** inför handledning. Live-uppdaterad lista (polling), automatisk arkivering och historik – inga konton, inga namn.

Byggt med ren HTML/CSS/JS på fronten och ren Node.js på backen. Logiken sitter i en delad kärna (`core.js`) som används både av den lokala servern (filbaserad `db.json`) och av Netlify-funktionen (Upstash Redis, gratisplan).

## Kör appen

Krav: **Node.js 18+** (ingen `npm install` behövs för lokal körning).

```bash
node server.js          # eller: npm start
```

Appen ligger därefter på <http://localhost:8080>. Byt port med `PORT=9000 node server.js` eller via `PORT` i `.env`.

## Deployment till Netlify (gratisplan)

Fronten servas statiskt, API:et körs som en serverless-funktion (`netlify/functions/api.js`). Data lagras i **Upstash Redis** (gratisplan: 512 MB, inga kort uppgifter) – Netlify har ingen beständig disk, så `db.json` kan inte användas i produktion.

### Steg

1. **Skapa en Upstash Redis (gratis)**: på [upstash.com](https://upstash.com) → Create Database. Kopiera **REST URL** och **token**.
2. **Koppla repo:t till Netlify** (Add new site → Import an existing project). Ingen build-kommando behövs – `netlify.toml` anger `public` som public- katalog.
3. **Sätt miljövariabler** (Netlify → Site configuration → Environment variables):

   | Variabel | Värde |
   |---|---|
   | `UPSTASH_REDIS_REST_URL` | Från Upstash |
   | `UPSTASH_REDIS_REST_TOKEN` | Från Upstash (sparas som secret) |
   | `TZ` | `Europe/Stockholm` (Netlify kör annars i UTC – se nedan) |
   | `COURSES` | t.ex. `GDB_WUH` (denna är standard om den utelämnas) |
   | `PERIOD_*` | Valfritt – standardvärdena gäller om de utelämnas |

4. **Migra befintlig data** (endast första gången, om `db.json` redan har ämnen/röster):

   ```bash
   node scripts/import-db.js   # läser .env eller skalmiljön
   ```

### Värt att veta

- **Tidszon**: schemat tolkas i serverns lokala tid. Netlify kör i **UTC**, så sätt `TZ=Europe/Stockholm` (Node respekterar `TZ`). Glöm du det skiftar alla gränser 2–3 timmar.
- **Gratisplanens gränser**: ~10 GB funktionsresurs/mån och 10 s exekvering per anrop. Appen gör några lilla Redis-anrop per request – långt ifrån gränserna.
- **Inbäddning**: sidan skickar fortfarande `frame-ancestors *` (via `netlify.toml`), så Canvas-ramen ovanför fungerar oförändrat.
- `OVR_NOW` kan sällas som miljövariabel för att låsa "nu" till en vald tidpunkt (test/demo), exakt som lokalt.

## Anslut i Canvas

Sidan skickar `Content-Security-Policy: frame-ancestors *` och `Access-Control-Allow-Origin: *`, så den går att bädda in direkt. **Viktigt: lägg till gruppens kod som query-string** (`?COURSE=…`) – varje grupp får sin egen isolerade omröstning:

```html
<iframe src="https://din-server.exempel.se/?COURSE=GDB_WUH" width="100%" height="700" style="border:0;" title="Handledningsomröstning GDB WUH"></iframe>
```

Ett och samma URL gäller alla tider – sidan avgör själv vilket läge som gäller. Kodens delar (t.ex. `GDB` och `WUH`) visas i sidtexten som `GDB · WUH`. Öppnar man sidan utan `COURSE` får man en vy med klickbara länkar till konfigurerade grupper. Enbart grupper som finns med i `COURSES` (i `.env`) kan användas.

## Tidsschema (automatiskt, utan cron)

Två omröstningsperioder per vecka. Varje period har en **startgräns** och en **röstningsstängning**; vid den andra periodens startgräns arkiveras den aktuella perioden automatiskt och en ny, tom omröstning öppnas. Läget beräknas ren datum/tidsbaserat vid varje anrop (senaste startgräns ≤ nu), så det fungerar även om servern har varit stängd över en gräns – då arkiveras alla passerade perioder.

Standardvärdena (kan ändras i `.env`, se nedan):

| Period | Öppet (uppskrivning + röstning) | Enbart resultat |
|---|---|---|
| **A** | torsdag 16:00 → måndag 12:00 | måndag 12:00 → tisdag 12:00 |
| **B** | tisdag 12:00 → onsdag 12:00 | onsdag 12:00 → torsdag 16:00 |

## Konfiguration (`.env`)

Tider och port justeras i `.env` i rotmappen – ingen kodändring behövs:

```ini
# veckodagar: 0=sön 1=mån 2=tis 3=ons 4=tor 5=fre 6=lör ; klockslag: HH:MM
PORT=8080

# --- Studentgrupper ---
# Endast koder som finns här kan rösta; varje grupp = egen isolerad omröstning
COURSES=GDB_WUH

# Period A: torsdag 16:00 → måndag 12:00 (öppet)
PERIOD_A_START_DOW=4
PERIOD_A_START_TIME=16:00
# sista tidpunkt uppskrivning/röstning är tillåten
PERIOD_A_CLOSE_DOW=1
PERIOD_A_CLOSE_TIME=12:00

# Period B: tisdag 12:00 → onsdag 12:00 (öppet)
PERIOD_B_START_DOW=2
PERIOD_B_START_TIME=12:00
PERIOD_B_CLOSE_DOW=3
PERIOD_B_CLOSE_TIME=12:00
```

- "Close"-tiden är den sista stund som uppskrivning/röstning accepteras; resten av perioden (till nästa startgräns) är **enbart resultat**.
- Servern validerar schemat vid start och avslutas med ett tydligt felmeddelande om tider är ogiltiga (t.ex. stängning efter nästa periodstart eller båda perioderna startar samma dag).
- Miljövariabler i skalrummet har företräde framför `.env` (`PORT=4000 node server.js`).
- Tiderna tolkas i serverns lokala tidszon.
- Ändra `.env` och starta om servern – befintliga ämnen/arkiv påverkas inte (period-ID:n i databasen är tidsstämpelbaserade).

## API

Alla anrop utom `/api/courses` kräver `?COURSE=<kod>` (t.ex. `?COURSE=GDB_WUH`).

| Metod | Slinga | Body | Beskrivning |
|---|---|---|---|
| GET  | `/api/courses` | – | Lista över konfigurerade grupper |
| GET  | `/api/state?COURSE=…` | – | Läge (`open`/`results`), ämnen sorterade efter röster (inkl. `own`/`deletable` för den anropande), nästa övergång, arkiv – för just den gruppen |
| POST | `/api/topic?COURSE=…` | `{ title }` | Skriv upp ämne (endast i öppet läge, annars `403`); avsändaren registreras som ägare |
| POST | `/api/vote?COURSE=…`  | `{ topicId }` | Rösta (idempotent per röstare; `403` när stängt) |
| POST | `/api/unvote?COURSE=…` | `{ topicId }` | Ångra sin egen röst (`404` om man inte röstat; `403` när stängt) |
| POST | `/api/delete-topic?COURSE=…` | `{ topicId }` | Radera ett ämne man själv skapat, om ingen annan har röstat på det (`403` annars) |

Röstare-ID:t delas ut av servern som cookie (se Anonymitet) – `clientId` i bodyn behövs ej längre, men tas fortfarande emot som fallback.

## Anonymitet

- Inga namn, inga konton, ingen persondata sparas.
- Servern delar ut ett slumpat, anonymt ID som **cookie (1 år)** – överlever cache-rensning och är gemensam för alla flikar. Webbläsarens egen `localStorage`-ID skickas med som fallback.
- ID:t används bara för att spärre dubbelröstning per ämne. API:et exponerar bara **antal** röster, aldrig vilka ID:n som röstat.
- Egna röster markeras lokalt i `localStorage` – knappen blir **Ångra röst** och tar bort just din röst. Ett ämne du själv skrivit upp kan du **ta bort** så länge ingen annan har röstat på det (båda gäller endast medan perioden är öppen).
- Ärlighetsbaserat gränset: en helt ny webbläsarprofil eller cookie-rensning ger ett nytt ID (och därmed en ny röst). IP används avsiktligt **inte** – på campusnät delar alla studenter samma NAT-IP, vilket skulle utesluta rätt personer.

## Data & återställning

Allt ligger i `db.json` i rotmappen, en post per grupp:

```json
{
  "courses": {
    "GDB_WUH": {
      "currentPeriod": { "id": "<periodstart ISO>", "topics": [ { "id": "…", "title": "…", "voters": ["<slump-ID>", "…"] } ] },
      "archive": [ { "id": "…", "closedAt": "…", "topics": [ "…" ] } ]
    }
  }
}
```

(Gammalt, grupperlöst `db.json` migreras automatiskt till den första gruppen i `COURSES`.)
```

Att nollställa: stäng servern, radera `db.json`, starta igen.

## Testa

```bash
npm test   # kör test/smoke.js (lokal server: stegtar veckan, alla lägen + arkivering,
           # inkl. anpassat schema via .env-variabler + validering av felaktiga tider)
           # + test/function.js (Netlify-funktionen med en minnes-store)
```

`test/function.js` kräver inga beroenden; appen har **inga npm-paket alls** – Netlify-funktionen talar med Upstash via dess REST-API (global fetch, Node 18+).

### Demo av valfri tidpunkt

Miljövariabeln `OVR_NOW` låser "nu" till ett valt ISO-tid (endast för test/demo):

```bash
OVR_NOW='2026-09-15T12:00:00' node server.js   # tisdag 12:00 → ny period öppnar
OVR_NOW='2026-09-16T13:00:00' node server.js   # onsdag → enbart resultat
```

## Struktur

```
core.js            # delad kärna: tidsschema, tillstånd, db-operationer (lagringsobehjälp)
server.js          # lokal server: statisk frontend + API mot db.json
store-upstash.js   # Upstash-Redis-store (Netlify) med lås för skrivningar
load-env.js        # .env-läsare (lokal körning)
netlify/functions/api.js  # Netlify-funktion: API för alla /api/*
netlify.toml       # Netlify-konfiguration: publish, omdirigeringar, sidhuvuden
scripts/import-db.js      # engångsimport: db.json → Upstash
public/index.html  # en-sidigt gränssnitt
public/style.css   # stil (ljus/mörk mode, responsiv)
public/app.js      # polling, rendering, anonym klient-ID
db.json            # lokal databas (skapas vid första körning)
test/smoke.js      # smoke-test mot lokal servern: hela veckocykeln + anpassat schema
test/function.js   # testar Netlify-funktionen (minnes-store, utan nätverk)
```

## Demo-läge (postersession 17 dec 2026)

För att röstningen ska vara öppen under hela demodagen sattes i Netlify
`PERIOD_B_CLOSE_DOW=4` och `PERIOD_B_CLOSE_TIME=15:59` (svensk tid via `TZ`), så att
röstningen är öppen tis 12:00 → tors 15:59 och nästa period öppnar tors 16:00.
Ta bort variablerna efteråt för att återgå till standardschemat.

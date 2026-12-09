<div align="center">
  <img src="public/logo.png" alt="Logo" width="128" />
  <h1>Ekosystem Worker</h1>
  <p><strong><a href="https://ekosystem-worker.lukedzwoniarek.workers.dev/">ekosystem-worker.lukedzwoniarek.workers.dev</a></strong></p>
</div>

An **unofficial** Cloudflare Worker that serves `.ics` calendar feeds for Wrocław:

- **Garbage pickup schedule** from [ekosystem.wroc.pl](https://ekosystem.wroc.pl/gospodarowanie-odpadami/harmonogram-wywozu-odpadow/)
- **Planned power outages** from [tauron-dystrybucja.pl](https://www.tauron-dystrybucja.pl/wylaczenia)
- **Planned water outages** from [geoportal.mpwik.wroc.pl](https://geoportal.mpwik.wroc.pl/portal/apps/webappviewer/index.html?id=2d0dcc6b15c5448ab0d6c360a1eceb70)

> **Disclaimer:** This is an independent tool, not affiliated with or endorsed by Ekosystem Sp. z o.o., Tauron Dystrybucja S.A., or MPWiK S.A. we Wrocławiu. Data is cached and converted to `.ics`; always verify critical dates on the official websites.

## Local development

Requires Node.js 20+ and npm.

```bash
npm install
npm run dev        # wrangler dev on http://localhost:8787, with a local EKOSYSTEM_CACHE KV
npm test           # vitest
npm run typecheck  # tsc --noEmit
```

If wrangler asks whether to use a local or remote KV namespace, choose local.

Open `http://localhost:8787` for the configuration UI. Example feeds:

- Waste calendar:
  ```
  http://localhost:8787/v1/calendar.ics?id_numeru=669750&id_ulicy=953&types=papier-zmieszane
  ```
- Outages (alone or combined with waste). Outage data comes from cron-populated snapshots, so start with `npx wrangler dev --test-scheduled` and visit `http://localhost:8787/__scheduled` once first:
  ```
  http://localhost:8787/v1/calendar.ics?ulic=16961&nr=54&outages=t-m&oalarm=prev18
  ```

The legacy `/calendar.ics` endpoint is still fully supported.

To refresh the merged Wrocław EMUiA (TERYT) + Ekosystem street list in `public/streets.json` (about once a year):

```bash
node scripts/build-streets.mjs
```

## Deployment

Deploys go through Cloudflare's native GitHub integration — no GitHub Actions, no tokens in the repo. Every push to `master` is built and published by Cloudflare.

On a new Cloudflare account, connect the Worker to the repo in the dashboard: **Settings → Builds & Deployments → Connect to GitHub**.

Manual deploy: `npx wrangler login`, then `npm run deploy`.

## Architecture notes

### Caching and rate limiting

The upstream Ekosystem endpoint is slow (often >5 s; see [investigation.md](investigation.md)). To keep calendar apps from timing out and to avoid hammering the source, responses are cached in Cloudflare KV (`EKOSYSTEM_CACHE`) for 24 h, with stale-while-revalidate, a global circuit breaker stored in KV, and cold-miss rate limiters configured under `ratelimits` in `wrangler.jsonc`.

When moving to a new Cloudflare account:

1. Create the namespace: `npx wrangler kv namespace create EKOSYSTEM_CACHE`
2. Put the new `id` in `wrangler.jsonc`.
3. Make sure the `ratelimits` `namespace_id` values (`1001`–`1003`) don't collide with other Workers on that account.

### Outage cron

Two cron triggers refresh outage snapshots every 2 hours: `0 */2 * * *` fetches Tauron and `5 */2 * * *` fetches MPWiK. They run separately so each gets its own CPU budget on the Free plan. A manual `/__scheduled` run refreshes both. See `src/outages/cron.ts`.

### Dependency on ekosystem.wroc.pl

The Worker POSTs to the site's undocumented WordPress endpoint `https://ekosystem.wroc.pl/wp-admin/admin-ajax.php`. It returns JSON wrapping raw HTML (the schedule table), which is parsed with regexes in `parseEkosystemHtml` (`src/ekosystem/parser.ts`). If Ekosystem changes the page or table structure, that parser will stop finding dates and need rewriting.

### Google Calendar URL encoding bug

When subscribing through a web button, Google Calendar can double-encode special characters across redirects (e.g. `,` becomes `%252C`). Workarounds:

- The UI generates `/v1/calendar.ics` links with hyphen-separated values (`types=papier-zmieszane`) so the parameters contain no special characters.
- The backend still accepts commas and deliberately runs `decodeURIComponent()` so older `/calendar.ics` links keep working.
- The "Dodaj do Google Calendar" button (`public/app.js`) swaps `https://` for `webcal://`, which Google handles much more reliably.

## License

No license is granted. The source is public for reference only; all rights reserved.

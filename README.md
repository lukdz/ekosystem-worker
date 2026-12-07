<div align="center">
  <img src="public/logo.png" alt="Logo" width="128" />
  <h1>Ekosystem Worker</h1>
</div>

This project is an **unofficial** Cloudflare Worker that generates `.ics` calendar feeds for Wrocław's **garbage pickup schedule** ([ekosystem.wroc.pl](https://ekosystem.wroc.pl/gospodarowanie-odpadami/harmonogram-wywozu-odpadow/)) and **planned power & water outages** ([tauron-dystrybucja.pl](https://www.tauron-dystrybucja.pl/wylaczenia) + [geoportal.mpwik.wroc.pl](https://geoportal.mpwik.wroc.pl/portal/apps/webappviewer/index.html?id=2d0dcc6b15c5448ab0d6c360a1eceb70)).

> **Disclaimer:** This is an independent, unofficial tool and is not affiliated with or endorsed by Ekosystem Sp. z o.o., Tauron Dystrybucja S.A., or MPWiK S.A. we Wrocławiu. Schedule and outage data is cached and converted into `.ics` format; always verify critical dates on the official source websites.

## Prerequisites
- Node.js (v20+)
- npm

## How to run and test locally

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Start the local development server:**
   ```bash
   npm run dev
   ```
   This will spin up an instance of `wrangler dev` that simulates the Cloudflare edge environment, including a local instance of the `EKOSYSTEM_CACHE` KV namespace. 
   
   *Note: If you get a prompt asking whether to continue with a local KV namespace or connect to a remote one, choose the local option.*

3. **Test the UI:**
   Open your browser and navigate to the URL provided by wrangler (usually `http://localhost:8787`). You should see the configuration interface.

4. **Test the ICS & Cron endpoints:**
   - Waste calendar (legacy `/calendar.ics` remains 100% supported):
     ```
     http://localhost:8787/v1/calendar.ics?id_numeru=669750&id_ulicy=953&types=papier-zmieszane
     ```
   - Outages-only or combined calendar (run `npx wrangler dev --test-scheduled` and visit `http://localhost:8787/__scheduled` to populate local outage snapshots first):
     ```
     http://localhost:8787/v1/calendar.ics?ulic=16961&nr=54&outages=t-m&oalarm=prev18
     ```
   - Run unit tests & typecheck:
     ```bash
     npm test
     npm run typecheck
     ```
   - Refresh the merged Wrocław EMUiA (TERYT) + Ekosystem street list (recommended once per year):
     ```bash
     node scripts/build-streets.mjs
     ```

## Wdrożenie (CI/CD)

Projekt używa natywnej integracji **Cloudflare z GitHubem**. 
Nie używamy tu GitHub Actions ani nie przechowujemy tokenów w repozytorium. Każdy `git push` do głównej gałęzi sprawia, że Cloudflare sam pobiera kod z GitHuba, buduje aplikację i publikuje nową wersję na krawędzi (Edge).

Aby CI/CD działało poprawnie na nowym koncie Cloudflare (np. w przypadku sklonowania projektu), musisz po prostu połączyć swojego Workera z repozytorium GitHub bezpośrednio z poziomu panelu (zakładka "Settings" -> "Builds & Deployments" -> "Connect to GitHub").

*(Wdrożenie manualne z nowego komputera wymaga uprzedniego zalogowania komendą `npx wrangler login` oraz odpalenia `npm run deploy`).*

## Ważny Kontekst Architektoniczny (Dla przyszłego Ciebie)

Aby łatwiej było wrócić do tego projektu za kilka miesięcy, oto kluczowe założenia:

### 1. Cloudflare KV (Cache) i Rate Limiting
Publiczny endpoint formularza na stronie `ekosystem.wroc.pl` potrafi odpowiadać bardzo wolno (nawet >5 sekund). Aby zapobiec błędom odświeżania w aplikacjach kalendarzy i nie obciążać źródłowego serwera, Worker używa bazy **Cloudflare KV** (`EKOSYSTEM_CACHE`) do buforowania odpowiedzi przez 24 godziny (z obsługą stale-while-revalidate, globalnego circuit breakera w KV oraz per-lokalizacyjnego limitu cold-missów przez `ratelimits` w `wrangler.jsonc`).
- Środowisko lokalne (`npm run dev`) automatycznie emuluje bazę KV.
- Gdybyś przenosił projekt do nowej przestrzeni Cloudflare, utwórz nową bazę poleceniem `npx wrangler kv:namespace create EKOSYSTEM_CACHE`, zaktualizuj pole `id` w pliku `wrangler.jsonc` i upewnij się, że wartości `namespace_id` (`1001` / `1002`) w sekcji `ratelimits` nie kolidują z innymi Workerami na tym samym koncie.

### 2. Zależność od strony ekosystem.wroc.pl
Worker wysyła żądanie POST na nieudokumentowany wewnętrzny endpoint formularza WordPress `https://ekosystem.wroc.pl/wp-admin/admin-ajax.php`. Zwracane dane to JSON zawierający surowy kod HTML (tabela z terminami), który następnie parsujemy za pomocą wyrażeń regularnych.
**Uwaga:** Jeśli Ekosystem kiedykolwiek zmieni strukturę swojej strony/tabeli, funkcja `parseEkosystemHtml` w pliku `src/index.ts` przestanie znajdować daty i będzie wymagała przepisania!

### 3. Znane Bugi – Google Calendar
Google Calendar posiada błąd przy automatycznym subskrybowaniu kalendarzy za pomocą przycisków na stronie, gdy link zawiera wiele parametrów oddzielonych przecinkami. Przeglądarka przy przekierowaniach potrafi podwójnie zakodować znaki specjalne (np. `,` staje się `%252C`).
- Nowe linki generowane przez UI (`/v1/calendar.ics`) używają myślnika (`types=papier-zmieszane`) zamiast przecinka, dzięki czemu parametr nie zawiera znaków specjalnych.
- W kodzie backendowym Workera (`src/index.ts`) nadal obsługujemy również przecinki (`,`) i celowe `decodeURIComponent()` dla pełnej kompatybilności wstecznej ze starszymi linkami `/calendar.ics`.
- W kodzie frontendowym `index.html`, w przycisku "Dodaj do Google Calendar" podmieniamy celowo protokół URL z `https://` na `webcal://`, ponieważ serwery Google znoszą ten drugi dużo lepiej.

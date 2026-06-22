<div align="center">
  <img src="public/logo.png" alt="Logo" width="128" />
  <h1>Ekosystem Worker</h1>
</div>

This project is a Cloudflare Worker that generates an `.ics` calendar feed for Wrocław's garbage pickup schedule based on the official Ekosystem API.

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

4. **Test the ICS endpoint:**
   Navigate to the `/calendar.ics` endpoint with appropriate parameters to verify the generated calendar feed. For example:
   ```
   http://localhost:8787/calendar.ics?id_numeru=669750&id_ulicy=953&types=papier,zmieszane
   ```

## Wdrożenie (CI/CD)

Projekt używa natywnej integracji **Cloudflare z GitHubem**. 
Nie używamy tu GitHub Actions ani nie przechowujemy tokenów w repozytorium. Każdy `git push` do głównej gałęzi sprawia, że Cloudflare sam pobiera kod z GitHuba, buduje aplikację i publikuje nową wersję na krawędzi (Edge).

Aby CI/CD działało poprawnie na nowym koncie Cloudflare (np. w przypadku sklonowania projektu), musisz po prostu połączyć swojego Workera z repozytorium GitHub bezpośrednio z poziomu panelu (zakładka "Settings" -> "Builds & Deployments" -> "Connect to GitHub").

*(Wdrożenie manualne z nowego komputera wymaga uprzedniego zalogowania komendą `npx wrangler login` oraz odpalenia `npm run deploy`).*

## Ważny Kontekst Architektoniczny (Dla przyszłego Ciebie)

Aby łatwiej było wrócić do tego projektu za kilka miesięcy, oto kluczowe założenia:

### 1. Cloudflare KV (Cache)
Oficjalne API Ekosystemu potrafi odpowiadać bardzo wolno (nawet >5 sekund). Aby zapobiec błędom odświeżania w aplikacjach kalendarzy, Worker używa bazy **Cloudflare KV** (`EKOSYSTEM_CACHE`) do buforowania odpowiedzi przez 24 godziny. 
- Środowisko lokalne (`npm run dev`) automatycznie emuluje bazę KV.
- Gdybyś przenosił projekt do nowej przestrzeni Cloudflare, musisz utworzyć nową bazę poleceniem `npx wrangler kv:namespace create EKOSYSTEM_CACHE` i zaktualizować pole `id` w pliku `wrangler.jsonc`.

### 2. Zależność od API Ekosystemu
Worker działa jako proxy wysyłające POST na adres `https://ekosystem.wroc.pl/wp-admin/admin-ajax.php`. Zwracane przez nich dane to JSON zawierający surowy kod HTML (tabela z terminami), który następnie "wyciągamy" za pomocą wyrażeń regularnych. 
**Uwaga:** Jeśli Ekosystem kiedykolwiek zmieni strukturę swojej strony/tabeli, funkcja `parseEkosystemHtml` w pliku `src/index.ts` przestanie znajdować daty i będzie wymagała przepisania!

### 3. Znanane Bugi – Google Calendar
Google Calendar posiada błąd przy automatycznym subskrybowaniu kalendarzy za pomocą przycisków na stronie, gdy link zawiera wiele parametrów oddzielonych przecinkami. Przeglądarka przy przekierowaniach potrafi podwójnie zakodować znaki specjalne (np. `,` staje się `%252C`). 
- W kodzie backendowym Workera w pliku `index.ts` znajduje się celowy `decodeURIComponent()` jako bezpiecznik.
- W kodzie frontendowym `index.html`, w przycisku "Dodaj do Google Calendar" podmieniamy celowo protokół URL z `https://` na `webcal://`, ponieważ serwery Google parsery znoszą ten drugi dużo lepiej.


```bash
curl 'https://ekosystem.wroc.pl/wp-admin/admin-ajax.php' \
  --data-raw 'action=waste_disposal_form_get_schedule_direct&id_numeru=669750&id_ulicy=953'
```

### Observation: API Response Times
Tested the API endpoint response times over 5 iterations:
- **Average Response Time:** ~5.2 seconds

**Conclusion:** The API is significantly slow. While it technically works, a 5+ second latency is risky for Calendar URL Subscriptions. It creates a poor user experience during initial setup (causing Apple Calendar or Google Calendar to hang), risks background sync timeouts, and could overwhelm the external PHP API if multiple users sync simultaneously.

### Decision: Caching Strategy
To mitigate the slow API response and prevent excessive load on the upstream server, we will implement **caching** within the Cloudflare Worker.

**Strategy:**
Given that garbage collection schedules change infrequently (e.g., annually), we will cache the generated ICS feed using **Cloudflare KV**. 
- **Cache Key:** A combination of `id_numeru` and `id_ulicy`.
- **TTL (Time-To-Live):** 24 to 48 hours.
- **Benefit:** The slow PHP API is only queried once per day per address globally. All subsequent calendar syncs and initial setups will be served almost instantaneously (~50ms) from the Edge via the KV cache.

### Decision: Web UI Flow
To minimize friction and avoid building a complex street/address autocomplete, the Worker will serve a single-page Web UI with the following flow:
1. **Instruction:** Direct the user to open the official Ekosystem website to find their address.
2. **URL Input:** The user copies the URL from the Ekosystem site (which contains `lokalizacja` and `ulica` parameters) and pastes it into our form.
3. **Customization (Single Page Form):**
   - **Garbage Types:** Checkboxes for all waste types (all checked by default).
   - **Calendar Selection:** User selects their target calendar (Google Calendar or Apple Calendar).
     - *Google Calendar:* Shows a how-to guide for enabling reminders within Google Calendar's own settings (since Google ignores ICS alarms).
     - *Apple Calendar:* Unhides a dropdown to configure ICS-native reminders (e.g., "Day before at 18:00") via the `VALARM` property.
4. **Subscription:** Provides direct action buttons based on the chosen calendar:
   - "Add to Apple Calendar" (`webcal://...`)
   - "Add to Google Calendar" (`https://calendar.google.com/calendar/r?cid=...`)
   - "Copy Link" fallback.
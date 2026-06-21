---
name: ics-calendar-integration
description: Guidelines for generating dynamically updating iCalendar (ICS) feeds from Cloudflare Workers, handling ICS format specifications, and ensuring compatibility with Google Calendar and Apple Calendar URL subscriptions.
---

# iCalendar (ICS) Generation & Subscription Integration

This skill provides instructions on generating valid iCalendar (.ics) format feeds dynamically from a Cloudflare Worker and optimizing them for URL subscription in clients like Google Calendar and Apple Calendar.

## 1. ICS Format Specification & Rules

When writing code to output ICS formats, you MUST follow these strict iCalendar (RFC 5545) formatting rules:

- **Line Endings:** Every line MUST end with `\r\n` (CRLF), not just `\n`.
- **Line Folding:** Lines should not exceed 75 octets. If a line is longer, it MUST be folded. The folded line must end with `\r\n` and the next line must start with a single whitespace character (space or tab). In practice, it's often safer to carefully manage description lengths or use a robust library if complex text is involved.
- **Date/Time Formats:** 
  - UTC times must end with `Z` (e.g., `DTSTART:20231024T120000Z`).
  - Local times with a timezone must use the `TZID` parameter (e.g., `DTSTART;TZID=Europe/Warsaw:20231024T120000`).

## 2. Global Calendar Properties (VCALENDAR)

The root of the document must define several crucial parameters to ensure calendar clients name and sync the calendar correctly:

```ics
BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Your Organization//Your Product//EN
CALSCALE:GREGORIAN
METHOD:PUBLISH
X-WR-CALNAME:Your Calendar Name
X-WR-TIMEZONE:Europe/Warsaw
X-WR-CALDESC:A description of the calendar
X-PUBLISHED-TTL:PT12H
REFRESH-INTERVAL;VALUE=DURATION:PT12H
```

- `X-WR-CALNAME` and `X-WR-CALDESC`: Provides the default name and description when the user subscribes.
- `X-PUBLISHED-TTL` and `REFRESH-INTERVAL`: Hints for Apple Calendar and other clients on how often to sync (e.g., `PT12H` means every 12 hours). Note: Google Calendar mostly ignores this and syncs approximately every 12-24 hours.

## 3. Event Properties (VEVENT)

Each event must have consistent and unique identifiers:

```ics
BEGIN:VEVENT
UID:unique-and-persistent-id@yourdomain.com
DTSTAMP:20231001T000000Z
DTSTART;VALUE=DATE:20231024
DTEND;VALUE=DATE:20231025
SUMMARY:Garbage Pickup: Mixed
DESCRIPTION:Remember to put the bins out.
END:VEVENT
```

- **`UID` is CRITICAL:** The `UID` must be **persistent** and **unique** for each specific event. If the event details change (like the date), the `UID` must remain the same so calendar clients update the existing event rather than duplicating it. Construct `UID`s logically (e.g., `hash(date + type)@yourdomain.com` or an ID from your PHP backend).
- **`DTSTAMP`:** Represents when the ICS file was generated (usually `new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z'`).
- **All-Day Events:** Use `VALUE=DATE` and format as `YYYYMMDD`. `DTEND` is exclusive, so an event on `20231024` should have `DTEND` as `20231025`.

## 4. Cloudflare Worker Implementation

When returning the ICS feed from a Cloudflare Worker, set the correct HTTP headers to prevent aggressive caching by intermediaries and signal the correct content type:

```javascript
return new Response(icsContent, {
  headers: {
    'Content-Type': 'text/calendar; charset=utf-8',
    'Content-Disposition': 'attachment; filename="calendar.ics"',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0'
  }
});
```

## 5. Web UI and Setup Flow

To guide a user through subscribing:
1. **Provide a Direct Link:** Display the URL to the worker endpoint (e.g., `https://your-worker.dev/calendar.ics?user=123`).
2. **Provide a `webcal://` link:** For Apple device users (macOS/iOS), prefix the URL with `webcal://` instead of `https://` (e.g., `webcal://your-worker.dev/calendar.ics?...`). Clicking this will immediately prompt Apple Calendar to subscribe.
3. **Google Calendar Instructions:** Provide a specific button or instructions:
   - "Copy this URL"
   - "Open Google Calendar -> Add other calendars (+) -> From URL -> Paste and Add Calendar"
4. **Visual Cues:** Since the user will only subscribe once, the UI should clearly indicate that updates will flow automatically.

## 6. Integrations to Keep in Mind
- **PHP API Integration:** The worker will fetch JSON from the PHP API, map the dates and types of garbage to event structures, and dynamically construct the `VCALENDAR` text string.
- **Edge Caching:** While you return `Cache-Control: no-cache` to the client, you can optionally cache the parsed PHP response internally within the Worker using `caches.default` or Cloudflare KV to prevent hammering the PHP API if multiple clients request the ICS simultaneously.

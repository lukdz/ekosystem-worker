import { handleLegacyCalendarRequest } from './ekosystem/handler';
import html from './index.html';
import { refreshOutagesCron } from './outages/cron';
import { Env } from './types';
import { handlePreviewRequest, handleStreetNumbersRequest } from './v1/api';
import { handleV1CalendarRequest } from './v1/calendar';

export type { Env };

const HTML_SECURITY_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';",
};

function methodNotAllowed(): Response {
  return new Response('Method Not Allowed', {
    status: 405,
    headers: { Allow: 'GET, HEAD', 'X-Content-Type-Options': 'nosniff' },
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const isReadMethod = request.method === 'GET' || request.method === 'HEAD';

    if (url.pathname === '/') {
      if (!isReadMethod) return methodNotAllowed();
      return new Response(request.method === 'HEAD' ? null : html, {
        headers: HTML_SECURITY_HEADERS,
      });
    }

    if (url.pathname === '/calendar.ics') {
      if (!isReadMethod) return methodNotAllowed();
      return handleLegacyCalendarRequest(request, env, ctx);
    }

    if (url.pathname === '/v1/calendar.ics') {
      if (!isReadMethod) return methodNotAllowed();
      return handleV1CalendarRequest(request, env, ctx);
    }

    if (url.pathname === '/v1/api/street-numbers') {
      if (request.method !== 'GET') return methodNotAllowed();
      return handleStreetNumbersRequest(request, env, ctx);
    }

    if (url.pathname === '/v1/api/preview') {
      if (request.method !== 'GET') return methodNotAllowed();
      return handlePreviewRequest(request, env);
    }

    return new Response('Not found', {
      status: 404,
      headers: { 'X-Content-Type-Options': 'nosniff' },
    });
  },

  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    // Stagger Tauron ("0 */2 * * *") and MPWiK ("5 */2 * * *") into separate invocations so each
    // gets its own full 10ms Free-plan CPU budget; manual /__scheduled runs both.
    const onlySource =
      controller.cron === '0 */2 * * *'
        ? 'tauron'
        : controller.cron === '5 */2 * * *'
          ? 'mpwik'
          : undefined;
    await refreshOutagesCron(env, controller.scheduledTime || Date.now(), onlySource);
  },
};

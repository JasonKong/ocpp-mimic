/**
 * Without an API token, the engine's API and the built-in CSMS's control API
 * trust anyone who reaches them, and on 127.0.0.1 that is only this machine.
 * A web page open in a browser on this machine reaches them too:
 *
 * - by a cross-site request (a form or fetch to http://127.0.0.1:7300/api/...);
 * - by DNS rebinding: a host name the attacker first points at its own server,
 *   then at 127.0.0.1, so the page's requests and reads count as same-origin.
 *
 * So without a token, a request must name this machine by address in its Host
 * (an IP address or localhost), and a request a browser marks with an Origin
 * must come from that same host. Non-browser clients send no Origin and are
 * not affected. With a token nothing is checked here: a page cannot send it.
 */
import type { IncomingMessage } from 'node:http';

/** The host name of a Host header: `127.0.0.1:7300` → `127.0.0.1`, `[::1]:7300` → `::1`. */
export function hostNameOf(host: string): string {
  if (host.startsWith('['))
    return host.slice(1, host.indexOf(']') < 0 ? undefined : host.indexOf(']'));
  const colon = host.lastIndexOf(':');
  return (colon < 0 ? host : host.slice(0, colon)).toLowerCase();
}

/** Whether a Host names this machine the way DNS rebinding cannot: an address, or localhost. */
export function namesMachineByAddress(host: string): boolean {
  const name = hostNameOf(host);
  return (
    name === 'localhost' ||
    name.endsWith('.localhost') ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(name) ||
    (name.includes(':') && /^[0-9a-f:.]+$/i.test(name))
  );
}

/**
 * A check for requests to an API without a token: the reason to refuse one
 * (answered with 403), or undefined to let it through. Always undefined when
 * a token is set.
 */
export function createBrowserGuard(
  token: string | undefined,
): (req: IncomingMessage) => string | undefined {
  if (token !== undefined && token !== '') return () => undefined;
  return (req) => {
    const host = req.headers.host;
    if (host !== undefined && !namesMachineByAddress(host)) {
      return `Host ${host} is not an address of this machine: without an API token, use an IP address or localhost, or set a token`;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && host !== undefined) {
      const same = origin === `http://${host}` || origin === `https://${host}`;
      if (!same) {
        return `a request from ${origin} to a server without an API token is refused: set a token to allow other origins`;
      }
    }
    return undefined;
  };
}

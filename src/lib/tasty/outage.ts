/**
 * Telling "Tastytrade is down" apart from every other feed failure.
 *
 * A 502, 503 or 504 comes from the gateway in front of Tastytrade's API: it
 * could not serve anyone, so neither the credentials nor this site is at fault
 * and the reconnect loop in `./dxlink` recovers unaided. A 4xx is about our
 * request, and a plain 500 can be one bad symbol, so both keep the raw status.
 *
 * No imports: the server throws these messages and client panels recognise them.
 */

export const TASTY_STATUS_URL = 'https://status.tastytrade.com/';

const OUTAGE_PREFIX = 'Tastytrade is down on their side';
const GATEWAY_STATUSES = new Set([502, 503, 504]);

/** The message for a failed Tastytrade HTTP call; `what` names the endpoint, e.g. `OAuth`. */
export function tastyHttpError(what: string, status: number): string {
  return GATEWAY_STATUSES.has(status)
    ? `${OUTAGE_PREFIX} (${what} answered ${status}).`
    : `Tastytrade ${what} answered ${status}.`;
}

export function isTastyOutage(error: string | null | undefined): boolean {
  return Boolean(error?.startsWith(OUTAGE_PREFIX));
}

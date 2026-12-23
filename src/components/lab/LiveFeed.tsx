import { AutoRefresh } from '@/components/AutoRefresh';
import { formatPrice } from '@/lib/format';
import type { LiveGammaReading } from '@/lib/tasty';
import { isTastyOutage } from '@/lib/tasty/outage';
import { TastyOutageNote } from './TastyOutageNote';
import { LiveAsOf } from './LiveAsOf';

/**
 * Small pieces shared by the `/lab` tabs when they render on the Tastytrade
 * source. Server components; the ticking stamp is the only client part.
 */

/** How often a `/lab` tab re-renders on the server to re-read the feed. */
export const LIVE_STAMP_REFRESH_MS = 15_000;

/** The label every mock reading carries, so it is never read as market data. */
export function MockBadge() {
  return (
    <span className="inline-block border border-flip px-1.5 py-0.5 text-2xs font-bold uppercase tracking-[0.14em] text-flip">
      MOCK — not live
    </span>
  );
}

/** The note on a panel that cannot run off a live options stream. */
export function LiveFeedNa({ reason }: { reason: string }) {
  return (
    <p className="mt-1.5 text-2xs text-term-faint">
      <span className="font-bold">live-feed: n/a</span> — {reason}
    </p>
  );
}

/**
 * The banner that refuses to let a broken or synthetic feed read as normal.
 *
 * Two states get it: the live feed is configured but produced no positioning
 * (socket down, auth refused, nothing received), and the source is the mock.
 * In both, the gamma panels below are unavailable or synthetic — never quietly
 * filled from the public delayed snapshot — and the chart's candles are the
 * 15-minute-delayed bar feed on every page, so that is stated here as well.
 */
export function FeedStatusBanner({ reading }: { reading: LiveGammaReading }) {
  const down = reading.mode === 'live' && !reading.positioning;
  if (!down && reading.mode === 'live' && reading.delayed) return <DelayedFeedBanner reading={reading} />;
  if (!down && reading.mode !== 'mock') return null;
  // The stream is up and the book is still filling (lib/tasty/dxlink liveSnapshot): not an outage.
  const filling = down && Boolean(reading.error?.startsWith('Waiting for the feed'));
  const outage = down && isTastyOutage(reading.error);
  const error = reading.error?.replace(/\.+$/, '');
  return (
    <div
      role="alert"
      data-testid="lab-feed-status"
      data-state={filling ? 'filling' : outage ? 'outage' : down ? 'down' : 'mock'}
      className={`border-2 px-3.5 py-2.5 text-xs leading-relaxed ${
        down && !filling ? 'border-bear bg-bear/10 text-bear' : 'border-flip bg-flip/10 text-flip'
      }`}
    >
      <p className="text-sm font-bold uppercase tracking-[0.14em]">
        {filling
          ? 'Live options book still loading — no live gamma yet'
          : outage
            ? 'Tastytrade is down — no live gamma on this tab'
          : down
            ? 'Live feed down — no live gamma on this tab'
            : 'Mock feed — not live market data'}
      </p>
      <p className="mt-1 text-term-dim">
        {outage
          ? <><TastyOutageNote error={reading.error} /> The levels and exposure panels stay unavailable until then rather than being filled from the 15-min-delayed public snapshot. The chart&rsquo;s candles are always the delayed bar feed.</>
          : down
          ? <>{filling ? 'Tastytrade dxLink has not delivered a complete book' : 'Tastytrade dxLink returned nothing usable'} for {reading.symbol}{error ? <>: <span className={filling ? 'text-flip' : 'text-bear'}>{error}</span></> : null}. The levels and exposure panels are shown as unavailable rather than filled from the 15-min-delayed public snapshot. The chart&rsquo;s candles are always the delayed bar feed. This page re-reads the feed every {LIVE_STAMP_REFRESH_MS / 1000}s.</>
          : <>TASTY_SOURCE is not set to <code>live</code> on this deployment, so every gamma number below is synthetic, anchored on the delayed Cboe spot. Set TASTY_SOURCE=live with the Tastytrade credentials to read dxLink.</>}
      </p>
    </div>
  );
}

/**
 * A feed that streams fine but is not current. Tastytrade's `demo` data level
 * replays the market ~15 minutes late; every number on the tab is then that
 * old, and nothing else on the page would say so.
 */
function DelayedFeedBanner({ reading }: { reading: LiveGammaReading }) {
  const minutes = reading.delayMs !== null ? Math.round(reading.delayMs / 60_000) : null;
  if (reading.spotSource === 'yahoo') {
    return (
      <div
        role="status"
        data-testid="lab-feed-status"
        data-state="yahoo-spot"
        className="border border-flip/60 bg-flip/5 px-3.5 py-2 text-xs leading-relaxed text-flip"
      >
        <p className="font-bold uppercase tracking-[0.14em]">
          Spot live from Yahoo · option IV delayed{minutes !== null ? ` ~${minutes} min` : ''} (Tastytrade)
        </p>
        <p className="mt-1 text-term-dim">
          Your Tastytrade stream is delayed (data level <code>{reading.feedLevel ?? 'unknown'}</code>), so the
          underlying price comes from Yahoo&rsquo;s real-time quote instead. Levels, the flip, magnets and the exposure
          tables are recomputed at that live price; each option&rsquo;s IV is still the delayed Tastytrade value and open
          interest is the daily figure. Chart candles are Yahoo bars. Fully live needs real-time quotes enabled on the
          Tastytrade account.
        </p>
      </div>
    );
  }
  return (
    <div
      role="alert"
      data-testid="lab-feed-status"
      data-state="delayed"
      className="border-2 border-flip bg-flip/10 px-3.5 py-2.5 text-xs leading-relaxed text-flip"
    >
      <p className="text-sm font-bold uppercase tracking-[0.14em]">
        Tastytrade feed is delayed{minutes !== null ? ` ~${minutes} min` : ''} — not live
      </p>
      <p className="mt-1 text-term-dim">
        dxLink is connected and streaming, but its prices trail the market
        {reading.feedLevel ? <> (data level <code>{reading.feedLevel}</code>)</> : null}. Spot, levels, exposure tables
        and candles on this tab are all from that delayed stream. Real-time needs real-time market data enabled on the
        Tastytrade account behind these API credentials — it is not a setting on this site.
      </p>
    </div>
  );
}

/**
 * The one line `/lab` adds above a replica tab: where its gamma panels come
 * from, how fresh they are, and the honesty notes that travel with them. Every
 * panel below it is the public page's own.
 */
export function LabSourceStrip({
  reading,
  gammaPanels,
}: {
  reading: LiveGammaReading;
  /** Which panels on this tab read the feed, e.g. `regime hero and gamma map`. */
  gammaPanels: string;
}) {
  const s = reading.summary;
  // Heaviest |net GEX| strike in the displayed book, as the public level map ranks it.
  const max = reading.positioning?.rows.reduce<{ strike: number; gex: number } | null>(
    (best, r) => (!best || Math.abs(r.total.gex) > Math.abs(best.gex) ? { strike: r.strike, gex: r.total.gex } : best),
    null,
  );
  return (
    <>
    <FeedStatusBanner reading={reading} />
    <section
      className={`panel border-l-2 px-3.5 py-2 text-2xs leading-relaxed ${
        reading.mode === 'mock' || (reading.delayed && reading.spotSource !== 'yahoo') ? 'border-l-flip' : 'border-l-pos/60'
      }`}
      data-testid="lab-source-strip"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {reading.mode === 'mock' && <MockBadge />}
        <span className="text-term-dim">
          {reading.symbol} {gammaPanels}:{' '}
          {reading.mode === 'mock' ? 'mock Tastytrade feed' : reading.sourceLabel}
          {reading.spot !== null && ` · spot ${formatPrice(reading.spot)}`}
          {s && ` · zero gamma ${s.flipLevel === null ? 'none in range' : formatPrice(s.flipLevel)}`}
          {max && ` · max-GEX strike ${max.strike}`}
          {' · '}
        </span>
        <LiveAsOf
          asOfMs={reading.asOfMs}
          label={reading.asOfLabel}
          delayMs={reading.delayed && reading.spotSource !== 'yahoo' ? reading.delayMs : null}
        />
        <span className="ml-auto">
          <AutoRefresh intervalMs={LIVE_STAMP_REFRESH_MS} />
        </span>
      </div>
      {reading.error && <p className="mt-1 text-bear">Feed: {reading.error}</p>}
      <p className="mt-1 text-term-faint">
        Same GEX model as the public pages — dealer long calls / short puts,
        dollars of delta per 1% move, the same flip search and strike scope —
        run on the feed&rsquo;s IV (Greeks events), open interest (Summary
        events) and spot (quote mid). A strike here differs from the same strike
        on /decision only because the inputs are live rather than delayed;
        vanna and charm come from the same model. Every other panel reads the same production
        source as the public page (live-feed: n/a). Educational only — never a
        recommendation to buy or sell.
      </p>
    </section>
    </>
  );
}

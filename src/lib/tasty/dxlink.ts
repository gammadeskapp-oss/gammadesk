import 'server-only';

import { marketStatus } from '../marketPhase';
import type { FeedHealth } from '../decision/exposureGate';
import { daysToExpiry, isExpired } from '../time';
import { tastyHttpError } from './outage';
import { getAccessToken, getStreamerToken, invalidateStreamerToken, TASTY_API_BASE } from './tokens';
import { applyCandle, candleBars, emptyCandleBook, type CandleBook } from './candleBook';
import { HEADLINE_MAX_DTE, NEAR_MONEY_PCT, recordTrade, WIDE_MAX_DTE, WIDE_STRIKE_PCT, type FlowTally } from './flow';
import { contractSettled, summariseBook } from './gex';
import type { DxCandle, DxEvent, FeedSnapshot, OptionRef, SymbolState } from './types';

/**
 * The dxLink websocket client behind `TASTY_SOURCE=live`. Server-only.
 *
 * ## Handshake
 *
 * SETUP → (server AUTH_STATE UNAUTHORIZED) → AUTH with the streamer token →
 * (AUTHORIZED) → CHANNEL_REQUEST for a FEED channel with contract AUTO →
 * (CHANNEL_OPENED) → FEED_SETUP → FEED_SUBSCRIPTION. Every server KEEPALIVE
 * is answered, and one is sent unprompted every 30 s besides.
 *
 * ## Lifetime on a serverless host
 *
 * One client per server instance, held in module scope, reconnecting with a
 * 5 s → 60 s doubling backoff whenever the socket drops. On Vercel the instance
 * can be frozen between requests, which kills the socket; the next request
 * finds it closed and the reconnect path brings it back. That is the
 * "background worker" this host allows — there is no process that outlives
 * every request. An instance nobody has asked for anything in ten minutes
 * closes its socket rather than holding a licensed stream open for no reader.
 *
 * ## What leaves this file
 *
 * A `FeedSnapshot` of plain numbers for `gex.ts`. Tokens, URLs and raw frames
 * stay here.
 */

const FEED_CHANNEL = 1;
const BACKOFF_START_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;
const KEEPALIVE_EVERY_MS = 30_000;
const IDLE_CLOSE_MS = 10 * 60_000;
const MAX_UNDERLYINGS = 4;
const CHAIN_TTL_MS = 30 * 60_000;
/**
 * Stall watchdog. During the session SPY's quote changes many times a second,
 * so a stream that delivers no market data for `DATA_STALL_MS` while it holds
 * subscriptions has stalled even if the socket still looks open (a half-dead
 * TCP connection never fires `onclose`). The first step re-requests the
 * underlyings; if nothing arrives within `STALL_RECOVER_MS` of that, the socket
 * is torn down and rebuilt. Outside the session only total silence counts —
 * dxLink keepalives arrive at least every 30 s, so `SILENT_SOCKET_MS` with
 * nothing at all is a dead socket.
 */
const WATCHDOG_EVERY_MS = 5_000;
const DATA_STALL_MS = 20_000;
const STALL_RECOVER_MS = 15_000;
const SILENT_SOCKET_MS = 75_000;
/** A socket that opened but never reached CHANNEL_OPENED within this is retried. */
const HANDSHAKE_TIMEOUT_MS = 30_000;
/** Missing Summary/Greeks for an underlying are re-requested at most this often. */
const REREQUEST_EVERY_MS = 20_000;
/** Candle series (symbol × period) held at once; least recently read is dropped. */
const MAX_CANDLE_SERIES = 6;

const EVENT_FIELDS: Record<string, string[]> = {
  Quote: ['eventType', 'eventSymbol', 'bidPrice', 'askPrice', 'bidSize', 'askSize', 'bidTime', 'askTime'],
  Trade: ['eventType', 'eventSymbol', 'price', 'size', 'dayVolume', 'time'],
  Greeks: ['eventType', 'eventSymbol', 'price', 'volatility', 'delta', 'gamma', 'theta', 'rho', 'vega', 'time'],
  Summary: ['eventType', 'eventSymbol', 'dayOpenPrice', 'dayHighPrice', 'dayLowPrice', 'prevDayClosePrice', 'openInterest'],
  Candle: ['eventType', 'eventSymbol', 'eventFlags', 'time', 'open', 'high', 'low', 'close', 'volume'],
};

/** `fromTime` (epoch ms) only on a Candle subscription: how far back the history starts. */
type Sub = { type: keyof typeof EVENT_FIELDS; symbol: string; fromTime?: number };

function num(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return Number(v);
  return Number.NaN;
}

/** One raw record (FULL object or a COMPACT row zipped with its field list) → typed event. */
function toEvent(raw: Record<string, unknown>): DxEvent | null {
  const symbol = typeof raw.eventSymbol === 'string' ? raw.eventSymbol : null;
  if (!symbol) return null;
  switch (raw.eventType) {
    case 'Quote': {
      const t = Math.max(num(raw.bidTime) || 0, num(raw.askTime) || 0);
      return {
        eventType: 'Quote',
        eventSymbol: symbol,
        bidPrice: num(raw.bidPrice),
        askPrice: num(raw.askPrice),
        bidSize: num(raw.bidSize),
        askSize: num(raw.askSize),
        time: t > 0 ? t : Date.now(),
      };
    }
    case 'Trade':
      return {
        eventType: 'Trade',
        eventSymbol: symbol,
        price: num(raw.price),
        size: num(raw.size),
        dayVolume: num(raw.dayVolume),
        time: num(raw.time) || Date.now(),
      };
    case 'Greeks':
      return {
        eventType: 'Greeks',
        eventSymbol: symbol,
        price: num(raw.price),
        volatility: num(raw.volatility),
        delta: num(raw.delta),
        gamma: num(raw.gamma),
        theta: num(raw.theta),
        rho: num(raw.rho),
        vega: num(raw.vega),
        time: num(raw.time) || Date.now(),
      };
    case 'Summary':
      return {
        eventType: 'Summary',
        eventSymbol: symbol,
        dayOpenPrice: num(raw.dayOpenPrice),
        dayHighPrice: num(raw.dayHighPrice),
        dayLowPrice: num(raw.dayLowPrice),
        prevDayClosePrice: num(raw.prevDayClosePrice),
        openInterest: num(raw.openInterest),
      };
    default:
      return null;
  }
}

/**
 * dxLink's real-time server refuses subscriptions sent too fast ("BAD_ACTION:
 * Your subscription rate is too high"); the delayed demo server never did.
 * Measured 2026-11-09, it behaves as a leaky bucket of ~10,000 items that
 * drains at ~170/s (~10,000 a minute): a 6,000 burst passes, 12,000 at once
 * fails, a steady 800/s first fails at 12,800 items and 400/s at 17,400.
 * Sends go through a token bucket kept under that. One ticker on /lab is
 * ~4,200 items (SPY), so two fresh tickers load at once and a third waits.
 */
const SUB_FRAME_ITEMS = 200;
const SUB_BURST_ITEMS = 8_000;
const SUB_ITEMS_PER_SEC = 150;
/** After a rate rejection: wait this long, and re-send frames sent within RESEND_WINDOW_MS. */
const SUB_RATE_PAUSE_MS = 10_000;
const SUB_RESEND_WINDOW_MS = 5_000;

/**
 * `background` frames (the put/call flow's full chain, ~37k items for SPY) are
 * sent only when nothing else is waiting, so they never hold up a gamma book.
 */
type SubFrame = { op: 'add' | 'remove' | 'readd'; items: Sub[]; priority?: boolean; background?: boolean };

/**
 * Is `s` still wanted by a queued frame? Adds: only if still held. Removes:
 * only if released since. `readd` (remove then add, so dxLink sends a fresh
 * snapshot of a subscription it already has): only if still held. A plain
 * remove of a held key is dropped as stale — which is why a re-request must be
 * one `readd` frame and never a remove frame followed by an add frame: the
 * remove would be filtered out and dxLink ignores an add it already holds.
 */
function frameWants(op: SubFrame['op'], held: boolean): boolean {
  return op === 'remove' ? !held : held;
}
/** Frames this small (an underlying, a candle series) skip the option backlog. */
const SUB_PRIORITY_MAX_ITEMS = 4;
/** How far below zero priority frames may take the bucket. */
const SUB_PRIORITY_DEBT = 100;
/**
 * Background frames leave this much of the bucket untouched, so a gamma book
 * asked for while the flow's chain is still loading (SPY's is ~4,200 items)
 * goes out at once instead of waiting for the bucket to refill. Throughput of
 * the background lane is unchanged — it just runs at a higher floor.
 */
const SUB_BACKGROUND_RESERVE = 4_500;
/**
 * dxLink refuses a connection's subscriptions past ~25,000 items ("BAD_ACTION:
 * Your subscription size is too big", measured 2026-11-19 at ~24.9k). The
 * background lane never takes the total past this; the foreground (gamma books,
 * candles) is not capped here.
 */
const SUB_MAX_ITEMS = 23_000;

class DxLinkFeed {
  readonly states = new Map<string, SymbolState>();
  readonly candles = new Map<string, CandleBook>();
  /** Per-option running delta-weighted volume, folded in on every Trade (see `./flow`). */
  readonly flow = new Map<string, FlowTally>();
  private readonly subs = new Map<string, Sub>();
  /** Keys (`type:symbol`) held on the background lane; re-sent there on reconnect. */
  private readonly backgroundKeys = new Set<string>();
  private ws: WebSocket | null = null;
  private ready = false;
  private backoffMs = BACKOFF_START_MS;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private openedAt = 0;
  private stallNudgedAt = 0;
  /** Epoch ms of the last FEED_DATA frame (market data, not keepalives); 0 before one. */
  lastDataAt = 0;
  /** Sockets this client tore down itself because the stream stalled. */
  forcedReconnects = 0;
  lastReconnectReason: string | null = null;
  private compactFields: Record<string, string[]> = {};
  private lastUsed = Date.now();
  private connecting = false;
  lastError: string | null = null;
  lastMessageAt = 0;
  /** Epoch ms of the last "subscription rate too high" rejection (recovered from, not an error). */
  lastRateLimitAt = 0;
  private subQueue: SubFrame[] = [];
  private bgQueue: SubFrame[] = [];
  private recentFrames: Array<{ at: number; frame: SubFrame }> = [];
  private bucket = SUB_BURST_ITEMS;
  private bucketAt = Date.now();
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;

  get isReady(): boolean {
    return this.ready;
  }

  /**
   * Drop the streamer token and the socket, and reconnect with a fresh token.
   *
   * The token's data level is fixed when Tastytrade issues it: a token issued
   * while the account had delayed quotes keeps pointing at the demo (15-min)
   * server for its whole ~24 h life, even after real-time is switched on. Held
   * subscriptions are re-sent on CHANNEL_OPENED, so readers see the new
   * stream's events on their next read. Old events are cleared so no delayed
   * price is mixed into the first live reading.
   */
  restart(): void {
    invalidateStreamerToken();
    this.lastUsed = Date.now();
    this.backoffMs = BACKOFF_START_MS;
    this.states.clear();
    this.candles.clear();
    this.flow.clear();
    if (this.ws) {
      this.ws.close(); // onclose reconnects (BACKOFF_START_MS) with a fresh token
    } else if (!this.reconnectTimer && !this.connecting) {
      void this.connect();
    }
  }

  touch(): void {
    this.lastUsed = Date.now();
    if (!this.ws && !this.reconnectTimer && !this.connecting) void this.connect();
  }

  private send(message: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  private async connect(): Promise<void> {
    this.reconnectTimer = null;
    this.connecting = true;
    let token: string;
    let url: string;
    try {
      ({ token, url } = await getStreamerToken());
    } catch (error) {
      this.connecting = false;
      this.lastError = error instanceof Error ? error.message : String(error);
      this.scheduleReconnect();
      return;
    }

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (error) {
      this.connecting = false;
      this.lastError = error instanceof Error ? error.message : String(error);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.connecting = false;
    this.ready = false;

    ws.onopen = () => {
      this.openedAt = Date.now();
      this.lastMessageAt = Date.now();
      this.startWatchdog();
      this.send({ type: 'SETUP', channel: 0, version: '0.1-DXF-JS/0.3.0', keepaliveTimeout: 60, acceptKeepaliveTimeout: 60 });
      this.keepaliveTimer = setInterval(() => this.send({ type: 'KEEPALIVE', channel: 0 }), KEEPALIVE_EVERY_MS);
    };
    ws.onmessage = (msg) => {
      this.lastMessageAt = Date.now();
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(typeof msg.data === 'string' ? msg.data : String(msg.data));
      } catch {
        return;
      }
      this.handle(data, token);
    };
    ws.onerror = () => {
      this.lastError = 'dxLink socket error';
    };
    ws.onclose = () => {
      if (this.ws !== ws) return; // a socket the watchdog already abandoned
      this.teardown();
      if (Date.now() - this.lastUsed < IDLE_CLOSE_MS) this.scheduleReconnect();
    };
  }

  private teardown(): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
    this.ws = null;
    this.ready = false;
    this.stallNudgedAt = 0;
    this.resetSubQueue();
  }

  /**
   * Abandon the current socket and build a new one. Its handlers are detached
   * first: on a half-dead connection `close()` can take a minute to fire
   * `onclose`, and nothing would reconnect in the meantime. Held subscriptions
   * are re-sent on CHANNEL_OPENED, which makes dxLink send a fresh Summary
   * (open interest) snapshot for every option, so the book repopulates.
   */
  private forceReconnect(reason: string): void {
    const ws = this.ws;
    this.forcedReconnects += 1;
    this.lastReconnectReason = reason;
    this.lastError = `dxLink stream stalled (${reason}); reconnecting`;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // already gone
      }
    }
    this.teardown();
    this.backoffMs = BACKOFF_START_MS;
    if (!this.reconnectTimer && !this.connecting) {
      this.reconnectTimer = setTimeout(() => void this.connect(), 1_000);
      (this.reconnectTimer as { unref?: () => void }).unref?.();
    }
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => this.watchdog(), WATCHDOG_EVERY_MS);
    (this.watchdogTimer as { unref?: () => void }).unref?.();
  }

  private watchdog(): void {
    const now = Date.now();
    if (!this.ws || now - this.lastUsed > IDLE_CLOSE_MS) return;
    if (!this.ready) {
      if (this.openedAt && now - this.openedAt > HANDSHAKE_TIMEOUT_MS) this.forceReconnect('handshake did not complete');
      return;
    }
    if (now - this.lastMessageAt > SILENT_SOCKET_MS) {
      this.forceReconnect(`nothing from the socket for ${Math.round((now - this.lastMessageAt) / 1000)}s`);
      return;
    }
    if (this.subs.size === 0 || !marketStatus(new Date(now)).open) return;
    const since = Math.max(this.lastDataAt, this.openedAt);
    if (now - since <= DATA_STALL_MS) {
      this.stallNudgedAt = 0;
      return;
    }
    if (!this.stallNudgedAt) {
      // Step one: ask again for the underlyings' quotes and trades.
      this.stallNudgedAt = now;
      const underlyings = [...this.subs.values()].filter(
        (s) => (s.type === 'Quote' || s.type === 'Trade') && !s.symbol.startsWith('.'),
      );
      this.sendSubscription(underlyings, 'readd');
      return;
    }
    if (now - this.stallNudgedAt > STALL_RECOVER_MS) {
      this.forceReconnect(`no market data for ${Math.round((now - since) / 1000)}s`);
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const wait = this.backoffMs;
    this.backoffMs = Math.min(BACKOFF_MAX_MS, this.backoffMs * 2);
    this.reconnectTimer = setTimeout(() => void this.connect(), wait);
    // Never keep a process alive just to reconnect.
    (this.reconnectTimer as { unref?: () => void }).unref?.();
  }

  private handle(msg: Record<string, unknown>, token: string): void {
    switch (msg.type) {
      case 'KEEPALIVE':
        this.send({ type: 'KEEPALIVE', channel: 0 });
        if (Date.now() - this.lastUsed > IDLE_CLOSE_MS) this.ws?.close();
        return;
      case 'AUTH_STATE':
        if (msg.state === 'UNAUTHORIZED') {
          this.send({ type: 'AUTH', channel: 0, token });
        } else if (msg.state === 'AUTHORIZED') {
          this.send({ type: 'CHANNEL_REQUEST', channel: FEED_CHANNEL, service: 'FEED', parameters: { contract: 'AUTO' } });
        }
        return;
      case 'CHANNEL_OPENED':
        if (msg.channel !== FEED_CHANNEL) return;
        this.send({
          type: 'FEED_SETUP',
          channel: FEED_CHANNEL,
          acceptAggregationPeriod: 0.5,
          acceptDataFormat: 'FULL',
          acceptEventFields: EVENT_FIELDS,
        });
        this.ready = true;
        this.backoffMs = BACKOFF_START_MS;
        this.lastError = null;
        this.resetSubQueue();
        {
          const held = [...this.subs.entries()];
          this.sendSubscription(held.filter(([k]) => !this.backgroundKeys.has(k)).map(([, s]) => s), 'add');
          this.sendSubscription(held.filter(([k]) => this.backgroundKeys.has(k)).map(([, s]) => s), 'add', true);
        }
        return;
      case 'FEED_CONFIG':
        if (msg.eventFields && typeof msg.eventFields === 'object') {
          this.compactFields = msg.eventFields as Record<string, string[]>;
        }
        return;
      case 'FEED_DATA':
        this.lastDataAt = Date.now();
        this.stallNudgedAt = 0;
        this.ingest(msg.data);
        return;
      case 'ERROR':
        if (msg.error === 'BAD_ACTION' && /size is too big/i.test(String(msg.message ?? ''))) {
          // A frame went past the per-connection cap; the readers see it as incomplete coverage.
          this.lastSizeLimitAt = Date.now();
          return;
        }
        if (msg.error === 'BAD_ACTION' && /rate/i.test(String(msg.message ?? ''))) {
          // Not fatal: back off and re-send what may have been dropped.
          this.onRateLimited();
          return;
        }
        this.lastError = `dxLink error: ${String(msg.error ?? 'unknown')}${msg.message ? ` (${String(msg.message)})` : ''}`;
        if (msg.error === 'UNAUTHORIZED') {
          invalidateStreamerToken();
          this.ws?.close();
        }
        return;
      default:
        return;
    }
  }

  private ingest(data: unknown): void {
    if (!Array.isArray(data)) return;
    const records: Record<string, unknown>[] = [];
    // COMPACT: ["Quote", [v, v, v, ...], "Greeks", [...]]; FULL: [{...}, {...}].
    if (typeof data[0] === 'string') {
      for (let i = 0; i + 1 < data.length; i += 2) {
        const type = String(data[i]);
        const values = data[i + 1];
        const fields = this.compactFields[type] ?? EVENT_FIELDS[type];
        if (!Array.isArray(values) || !fields) continue;
        for (let j = 0; j + fields.length <= values.length; j += fields.length) {
          const rec: Record<string, unknown> = { eventType: type };
          fields.forEach((f, k) => (rec[f] = values[j + k]));
          rec.eventType = type;
          records.push(rec);
        }
      }
    } else {
      for (const item of data) if (item && typeof item === 'object') records.push(item as Record<string, unknown>);
    }

    const now = Date.now();
    for (const raw of records) {
      if (raw.eventType === 'Candle') {
        const symbol = typeof raw.eventSymbol === 'string' ? raw.eventSymbol : null;
        if (!symbol) continue;
        let book = this.candles.get(symbol);
        if (!book) {
          book = emptyCandleBook();
          this.candles.set(symbol, book);
        }
        applyCandle(book, raw, now);
        continue;
      }
      const event = toEvent(raw);
      if (!event) continue;
      const state = this.states.get(event.eventSymbol) ?? { receivedAt: now };
      if (event.eventType === 'Quote') state.quote = event;
      else if (event.eventType === 'Trade') state.trade = event;
      else if (event.eventType === 'Greeks') state.greeks = event;
      else state.summary = event;
      state.receivedAt = now;
      this.states.set(event.eventSymbol, state);
      // Options only (dxFeed option symbols start with "."): weight each Trade's
      // new contracts by the delta held right now; a Greeks event settles any
      // volume that traded before a delta was known.
      if (event.eventSymbol.startsWith('.')) {
        const delta = state.greeks && Number.isFinite(state.greeks.delta) ? state.greeks.delta : null;
        const tally = this.flow.get(event.eventSymbol);
        if (event.eventType === 'Trade') {
          const next = recordTrade(tally, event.dayVolume, delta, now);
          if (next) this.flow.set(event.eventSymbol, next);
        } else if (event.eventType === 'Greeks' && tally && tally.pending > 0) {
          const next = recordTrade(tally, tally.dayVolume, delta, now);
          if (next) this.flow.set(event.eventSymbol, next);
        }
      }
    }
  }

  private sendSubscription(items: Sub[], op: SubFrame['op'], background = false): void {
    if (!this.ready || items.length === 0) return;
    if (background) {
      for (let i = 0; i < items.length; i += SUB_FRAME_ITEMS) {
        this.bgQueue.push({ op, items: items.slice(i, i + SUB_FRAME_ITEMS), background: true });
      }
    } else if (items.length <= SUB_PRIORITY_MAX_ITEMS) {
      // An underlying's quote or a candle series: ahead of any option backlog,
      // and allowed slightly into debt so it never waits behind one.
      this.subQueue.unshift({ op, items, priority: true });
    } else {
      for (let i = 0; i < items.length; i += SUB_FRAME_ITEMS) {
        this.subQueue.push({ op, items: items.slice(i, i + SUB_FRAME_ITEMS) });
      }
    }
    this.pump();
  }

  /** Subscription items still waiting for rate budget (foreground lane). */
  get queuedSubscriptions(): number {
    return this.subQueue.reduce((n, f) => n + f.items.length, 0);
  }

  /** Background-lane items still waiting (the flow's full chain). */
  get queuedBackground(): number {
    return this.bgQueue.reduce((n, f) => n + f.items.length, 0);
  }

  private resetSubQueue(): void {
    this.subQueue = [];
    this.bgQueue = [];
    this.recentFrames = [];
    this.bucket = SUB_BURST_ITEMS;
    this.bucketAt = Date.now();
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.pumpTimer = null;
  }

  /** Send queued frames as the token bucket allows; schedule itself for the rest. */
  private pump(): void {
    if (this.pumpTimer) return;
    const now = Date.now();
    this.bucket = Math.min(SUB_BURST_ITEMS, this.bucket + ((now - this.bucketAt) / 1000) * SUB_ITEMS_PER_SEC);
    this.bucketAt = now;
    const nextQueue = () => (this.subQueue.length > 0 ? this.subQueue : this.bgQueue);
    while (nextQueue().length > 0 && this.ready) {
      const queue = nextQueue();
      const queued = queue[0];
      // Skip what changed while queued: adds since released, removes since re-held.
      const frame: SubFrame = {
        op: queued.op,
        priority: queued.priority,
        background: queued.background,
        items: queued.items.filter((s) => frameWants(queued.op, this.subs.has(`${s.type}:${s.symbol}`))),
      };
      if (frame.items.length === 0) {
        queue.shift();
        continue;
      }
      // A readd is two operations against the rate limit.
      const cost = frame.op === 'readd' ? frame.items.length * 2 : frame.items.length;
      const floor = frame.priority ? -SUB_PRIORITY_DEBT : frame.background ? SUB_BACKGROUND_RESERVE : 0;
      if (this.bucket - cost < floor) break;
      queue.shift();
      this.bucket -= cost;
      if (frame.op === 'readd') {
        this.send({ type: 'FEED_SUBSCRIPTION', channel: FEED_CHANNEL, remove: frame.items });
        this.send({ type: 'FEED_SUBSCRIPTION', channel: FEED_CHANNEL, add: frame.items });
      } else {
        this.send({ type: 'FEED_SUBSCRIPTION', channel: FEED_CHANNEL, [frame.op]: frame.items });
      }
      this.recentFrames.push({ at: now, frame });
    }
    this.recentFrames = this.recentFrames.filter((r) => now - r.at < SUB_RESEND_WINDOW_MS);
    if (nextQueue().length === 0 || !this.ready) return;
    const head = nextQueue()[0];
    const need = Math.max(1, head.items.length + (head.background ? SUB_BACKGROUND_RESERVE : 0) - this.bucket);
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null;
      this.pump();
    }, Math.max(50, Math.ceil((need / SUB_ITEMS_PER_SEC) * 1000)));
    (this.pumpTimer as { unref?: () => void }).unref?.();
  }

  private onRateLimited(): void {
    const now = Date.now();
    this.lastRateLimitAt = now;
    // Re-send recent frames still wanted (adds of held subs; removes of released ones).
    const resend = this.recentFrames
      .filter((r) => now - r.at < SUB_RESEND_WINDOW_MS)
      .map((r) => r.frame)
      .map((f) => ({
        op: f.op,
        background: f.background,
        items: f.items.filter((s) => frameWants(f.op, this.subs.has(`${s.type}:${s.symbol}`))),
      }))
      .filter((f) => f.items.length > 0);
    this.recentFrames = [];
    this.subQueue = [...resend.filter((f) => !f.background), ...this.subQueue];
    this.bgQueue = [...resend.filter((f) => f.background), ...this.bgQueue];
    this.bucket = 0;
    this.bucketAt = now + SUB_RATE_PAUSE_MS; // refill starts after the pause
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null;
      this.pump();
    }, SUB_RATE_PAUSE_MS);
    (this.pumpTimer as { unref?: () => void }).unref?.();
  }

  /** Background items refused because the connection was at `SUB_MAX_ITEMS`. */
  backgroundRefused = 0;
  /** Epoch ms dxLink last answered "subscription size is too big". */
  lastSizeLimitAt = 0;

  /** `background`: send behind every other waiting subscription (see `SubFrame`), within `SUB_MAX_ITEMS`. */
  subscribe(items: Sub[], background = false): void {
    let fresh = items.filter((s) => !this.subs.has(`${s.type}:${s.symbol}`));
    if (background) {
      const room = Math.max(0, SUB_MAX_ITEMS - this.subs.size);
      this.backgroundRefused = Math.max(0, fresh.length - room);
      fresh = fresh.slice(0, room);
    } else {
      /*
       * A gamma book outranks the flow's wide chain. Once the flow has filled
       * the connection to its cap, a new ticker's ~4k items would take it past
       * dxLink's ~25k limit; dxLink then refuses them ("size is too big") and
       * their Summary (open interest) never arrives. Make room by letting go
       * of the flow's lowest-priority items — the last subscribed, farthest
       * from the money — which the flow then reports as refused coverage.
       */
      const overflow = this.subs.size + fresh.length - SUB_MAX_ITEMS;
      if (overflow > 0) {
        const wanted = new Set(items.map((s) => `${s.type}:${s.symbol}`));
        const shed = [...this.backgroundKeys]
          .reverse()
          .filter((k) => !wanted.has(k))
          .slice(0, overflow)
          .map((k) => this.subs.get(k))
          .filter((s): s is Sub => Boolean(s));
        if (shed.length > 0) this.release(shed);
      }
    }
    for (const s of fresh) {
      const key = `${s.type}:${s.symbol}`;
      this.subs.set(key, s);
      if (background) this.backgroundKeys.add(key);
    }
    this.sendSubscription(fresh, 'add', background);
  }

  /**
   * Fresh events for exactly `items`: whatever the state holds for those event
   * types is dropped, and the subscriptions are removed and re-added so dxLink
   * sends a new snapshot of each. Anything in the state afterwards arrived
   * after this call. Returns the items that were not subscribed before, which
   * are the ones the caller should `release` when done — a subscription some
   * other reader holds is refreshed but left in place.
   */
  refresh(items: Sub[]): Sub[] {
    for (const s of items) {
      const state = this.states.get(s.symbol);
      if (!state) continue;
      if (s.type === 'Summary') state.summary = undefined;
      else if (s.type === 'Trade') state.trade = undefined;
      else if (s.type === 'Greeks') state.greeks = undefined;
      else if (s.type === 'Quote') state.quote = undefined;
    }
    const held = items.filter((s) => this.subs.has(`${s.type}:${s.symbol}`));
    this.sendSubscription(held, 'readd');
    const fresh = items.filter((s) => !this.subs.has(`${s.type}:${s.symbol}`));
    this.subscribe(fresh);
    return fresh;
  }

  /** Drop these exact subscriptions (not every type on the symbol, unlike `unsubscribe`). */
  release(items: Sub[]): void {
    const gone = items.filter((s) => this.subs.delete(`${s.type}:${s.symbol}`));
    for (const s of gone) this.backgroundKeys.delete(`${s.type}:${s.symbol}`);
    this.sendSubscription(gone, 'remove');
    const stillHeld = new Set([...this.subs.values()].map((s) => s.symbol));
    for (const s of gone) {
      if (stillHeld.has(s.symbol)) continue;
      this.states.delete(s.symbol);
      this.candles.delete(s.symbol);
      this.flow.delete(s.symbol);
    }
  }

  /** True while the socket is down or has not finished its handshake. */
  get reconnecting(): boolean {
    return !this.ready;
  }

  unsubscribe(symbols: Set<string>): void {
    const gone = [...this.subs.entries()].filter(([, s]) => symbols.has(s.symbol));
    for (const [key] of gone) {
      this.subs.delete(key);
      this.backgroundKeys.delete(key);
    }
    for (const s of symbols) {
      this.states.delete(s);
      this.flow.delete(s);
    }
    this.sendSubscription(gone.map(([, s]) => s), 'remove');
  }
}

const globalKey = Symbol.for('gammadesk.tasty.dxlink');
type Holder = {
  feed?: DxLinkFeed;
  chains: Map<string, { at: number; refs: OptionRef[] }>;
  order: string[];
  /** Candle symbols, most recently read first. */
  candleOrder?: string[];
  /** Epoch ms of the last restart for a fresh (non-delayed) token. */
  lastTokenRestart?: number;
  /** The put/call flow's whole chain (every expiration), for its one underlying. */
  flowChain?: { underlying: string; at: number; refs: OptionRef[] };
  /** Per underlying, when missing open interest was last re-requested. */
  rerequestedAt?: Map<string, number>;
};
const holder: Holder = ((globalThis as Record<symbol, unknown>)[globalKey] as Holder | undefined) ?? {
  chains: new Map(),
  order: [],
};
(globalThis as Record<symbol, unknown>)[globalKey] = holder;

function feed(): DxLinkFeed {
  holder.feed ??= new DxLinkFeed();
  holder.feed.touch();
  return holder.feed;
}

interface NestedChain {
  data?: {
    items?: Array<{
      expirations?: Array<{
        'expiration-date'?: string;
        strikes?: Array<{ 'strike-price'?: string; 'call-streamer-symbol'?: string; 'put-streamer-symbol'?: string }>;
      }>;
    }>;
  };
}

/**
 * Every live contract on `underlying`'s chain (metadata only — symbols and
 * strikes, no prices), straight from Tastytrade with no cache. Contracts are
 * dropped by the shared expiry rule, so a 0DTE contract is gone after 16:00 ET.
 */
export async function fetchChain(underlying: string, now: Date = new Date()): Promise<OptionRef[]> {
  const bearer = await getAccessToken();
  const res = await fetch(`${TASTY_API_BASE}/option-chains/${encodeURIComponent(underlying)}/nested`, {
    headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' },
    cache: 'no-store',
  });
  if (res.status === 404) throw new Error('No option chain on Tastytrade for this symbol.');
  if (!res.ok) throw new Error(tastyHttpError('option chain', res.status));
  const json = (await res.json()) as NestedChain;
  const refs: OptionRef[] = [];
  for (const e of json.data?.items?.[0]?.expirations ?? []) {
    const expiration = e['expiration-date'];
    if (!expiration || isExpired(expiration, now)) continue;
    for (const s of e.strikes ?? []) {
      const strike = Number(s['strike-price']);
      if (!Number.isFinite(strike)) continue;
      if (s['call-streamer-symbol']) refs.push({ streamerSymbol: s['call-streamer-symbol'], type: 'call', strike, expiration });
      if (s['put-streamer-symbol']) refs.push({ streamerSymbol: s['put-streamer-symbol'], type: 'put', strike, expiration });
    }
  }
  return refs.sort((a, b) => (a.expiration < b.expiration ? -1 : a.expiration > b.expiration ? 1 : a.strike - b.strike));
}

/** The first seven expirations of the chain, for the gamma tabs. Cached 30 min. */
async function chainRefs(underlying: string): Promise<OptionRef[]> {
  const cached = holder.chains.get(underlying);
  if (cached && Date.now() - cached.at < CHAIN_TTL_MS) return cached.refs;
  const all = await fetchChain(underlying);
  const kept = new Set([...new Set(all.map((r) => r.expiration))].slice(0, 7));
  const refs = all.filter((r) => kept.has(r.expiration));
  holder.chains.set(underlying, { at: Date.now(), refs });
  return refs;
}

export async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return check();
}

/**
 * Subscribe `underlying` and the options within ±7% of its spot, wait (bounded)
 * for the events to arrive, and hand back what is there.
 */
export async function liveSnapshot(
  underlying: string,
): Promise<{ snapshot: FeedSnapshot; error: string | null; health: FeedHealth | null }> {
  const f = feed();
  const symbol = underlying.toUpperCase();

  // Least-recently-viewed underlyings are dropped so the subscription set stays bounded.
  holder.order = [symbol, ...holder.order.filter((s) => s !== symbol)];
  // Never evict what the put/call flow holds: the same type:symbol keys back both.
  const flowHeld = flowHeldSymbols();
  for (const old of holder.order.splice(MAX_UNDERLYINGS)) {
    const refs = holder.chains.get(old)?.refs ?? [];
    f.unsubscribe(new Set([old, ...refs.map((r) => r.streamerSymbol)].filter((s) => !flowHeld.has(s))));
  }

  f.subscribe([
    { type: 'Quote', symbol },
    { type: 'Trade', symbol },
  ]);

  const empty = (): FeedSnapshot => ({ underlying: symbol, options: [], states: f.states });
  const noBook = (): FeedHealth => bookHealth(f, [], false);

  let all: OptionRef[];
  try {
    all = await chainRefs(symbol);
  } catch (error) {
    return { snapshot: empty(), error: error instanceof Error ? error.message : String(error), health: noBook() };
  }

  const spotOf = () => {
    const s = f.states.get(symbol);
    const q = s?.quote;
    if (q && q.bidPrice > 0 && q.askPrice > 0) return (q.bidPrice + q.askPrice) / 2;
    return s?.trade && s.trade.price > 0 ? s.trade.price : null;
  };
  await waitFor(() => spotOf() !== null, 5_000);
  const spot = spotOf();
  if (spot === null) {
    return {
      snapshot: empty(),
      error: f.lastError ?? 'No underlying quote arrived from dxLink in time.',
      health: noBook(),
    };
  }

  const options = all.filter((r) => Math.abs(r.strike - spot) / spot <= 0.07);
  f.subscribe(
    options.flatMap((r) => [
      { type: 'Greeks' as const, symbol: r.streamerSymbol },
      { type: 'Summary' as const, symbol: r.streamerSymbol },
      // Trade for the volume view. No option Quote: nothing reads it, and the
      // real-time server rate-limits subscriptions (see SUB_ITEMS_PER_SEC).
      { type: 'Trade' as const, symbol: r.streamerSymbol },
    ]),
  );

  // Settled = IV and OI, or OI 0 with no Greeks (a fresh listing dxFeed never prices; see contractSettled).
  const missing = () => options.filter((r) => !contractSettled(f.states.get(r.streamerSymbol)));
  const enough = () => options.length > 0 && options.length - missing().length >= options.length * 0.9;
  await waitFor(enough, 6_000);

  /*
   * Nothing queued and still incomplete: the requests went out and the events
   * did not come back — refused at the size cap, dropped across a reconnect,
   * or a stream that stalled. Ask again for exactly what is missing (a
   * remove + add makes dxLink resend the snapshot), at most every 20 s per
   * underlying, and give it a moment.
   */
  let rerequested = false;
  if (!enough() && f.queuedSubscriptions === 0 && f.isReady) {
    holder.rerequestedAt ??= new Map();
    const last = holder.rerequestedAt.get(symbol) ?? 0;
    if (Date.now() - last > REREQUEST_EVERY_MS) {
      holder.rerequestedAt.set(symbol, Date.now());
      // Only the event each contract lacks: refresh clears what it re-asks for.
      f.refresh(
        missing().flatMap((r) => {
          const s = f.states.get(r.streamerSymbol);
          return [
            ...(s?.greeks ? [] : [{ type: 'Greeks' as const, symbol: r.streamerSymbol }]),
            ...(s?.summary ? [] : [{ type: 'Summary' as const, symbol: r.streamerSymbol }]),
          ];
        }),
      );
      rerequested = true;
      await waitFor(enough, 4_000);
    }
  }

  const health = bookHealth(f, options, rerequested);
  if (!enough()) {
    // A partial book draws wrong levels (measured: a 410-of-1,436 SPY book put
    // the flip at 742.49 against 747.16 complete), so no options go out until
    // it fills; the spot still does.
    const have = options.length - missing().length;
    const waitS = Math.ceil(f.queuedSubscriptions / SUB_ITEMS_PER_SEC);
    const why = f.reconnecting
      ? 'the stream is reconnecting'
      : f.queuedSubscriptions > 0
        ? `dxLink limits how fast symbols can be added; complete in about ${waitS} s`
        : 'the missing contracts were re-requested from the stream';
    return {
      snapshot: { underlying: symbol, options: [], states: f.states },
      error: `Waiting for the feed: IV and open interest have arrived for ${have} of ${options.length} contracts — ${why}.`,
      health,
    };
  }

  return { snapshot: { underlying: symbol, options, states: f.states }, error: f.lastError, health };
}

/** The stream's state for one book, as `FeedHealth` (lib/decision/exposureGate). */
function bookHealth(f: DxLinkFeed, options: OptionRef[], rerequested: boolean): FeedHealth {
  const book = summariseBook(options, f.states);
  return {
    optionsExpected: book.optionsExpected,
    optionsComplete: book.optionsComplete,
    openInterest: book.openInterest,
    volume: book.volume,
    dataAgeMs: f.lastDataAt ? Date.now() - f.lastDataAt : null,
    reconnecting: f.reconnecting,
    loading: f.queuedSubscriptions > 0,
    lastReconnectReason: f.lastReconnectReason,
    rerequested,
  };
}

/** Option symbols the put/call flow holds subscriptions on, so the gamma eviction leaves them. */
function flowHeldSymbols(): Set<string> {
  const flow = holder.flowChain;
  if (!flow) return new Set();
  return new Set([flow.underlying, ...flow.refs.map((r) => r.streamerSymbol)]);
}

/** What `liveFlow` hands the flow reading: the feed's state for the whole chain. */
export interface LiveFlowFeed {
  underlying: string;
  /** Every listed contract, every expiration. Empty when the chain could not be read. */
  refs: OptionRef[];
  states: Map<string, SymbolState>;
  flow: Map<string, FlowTally>;
  /** Flow subscription items still waiting behind the rate limit. */
  queued: number;
  /** Flow items not subscribed because the connection was at its cap. */
  refused: number;
  /** Epoch ms of the last frame of any kind from dxLink (keepalives included); 0 before one. */
  lastMessageAt: number;
  ready: boolean;
  error: string | null;
}

/**
 * Subscribe `underlying`'s wide chain — strikes within ±10% of spot,
 * expirations within 90 days (see `WIDE_STRIKE_PCT`; the whole chain does not
 * fit under dxLink's subscription cap) — for Trade, Greeks and Summary on the
 * background lane, and hand back what the feed holds now. Never waits for the
 * options: SPY's ~3.4k contracts (~10.3k items) fill in about a minute at
 * ~150 items/s, the headline scope first. `refs` is that window; the caller
 * judges coverage.
 */
export async function liveFlow(underlying: string): Promise<LiveFlowFeed> {
  const f = feed();
  const symbol = underlying.toUpperCase();
  const base = (refs: OptionRef[], error: string | null): LiveFlowFeed => ({
    underlying: symbol,
    refs,
    states: f.states,
    flow: f.flow,
    queued: f.queuedBackground,
    refused: f.backgroundRefused,
    lastMessageAt: f.lastMessageAt,
    ready: f.isReady,
    error: error ?? f.lastError,
  });

  f.subscribe([
    { type: 'Quote', symbol },
    { type: 'Trade', symbol },
  ]);

  let refs: OptionRef[];
  const cached = holder.flowChain;
  if (cached && cached.underlying === symbol && Date.now() - cached.at < CHAIN_TTL_MS) {
    refs = cached.refs;
  } else {
    try {
      refs = await fetchChain(symbol);
    } catch (error) {
      if (cached?.underlying === symbol) refs = cached.refs;
      else return base([], error instanceof Error ? error.message : String(error));
    }
    if (cached && cached.underlying !== symbol) {
      // One flow underlying at a time; let go of the old one's chain.
      const keep = new Set(holder.order.flatMap((u) => [u, ...(holder.chains.get(u)?.refs ?? []).map((r) => r.streamerSymbol)]));
      f.unsubscribe(new Set([cached.underlying, ...cached.refs.map((r) => r.streamerSymbol)].filter((s) => !keep.has(s))));
    }
    holder.flowChain = { underlying: symbol, at: Date.now(), refs };
  }

  const spotOf = () => {
    const s = f.states.get(symbol);
    const q = s?.quote;
    if (q && q.bidPrice > 0 && q.askPrice > 0) return (q.bidPrice + q.askPrice) / 2;
    return s?.trade && s.trade.price > 0 ? s.trade.price : null;
  };
  await waitFor(() => spotOf() !== null, 5_000);
  const spot = spotOf();
  if (spot === null) return base(refs, f.lastError ?? 'No underlying quote arrived from dxLink in time.');

  // Nearest the money and soonest first; `subscribe` skips what is already held.
  const now = new Date();
  refs = refs.filter(
    (r) => Math.abs(r.strike - spot) / spot <= WIDE_STRIKE_PCT && daysToExpiry(r.expiration, now) <= WIDE_MAX_DTE,
  );
  const lane = (r: OptionRef) =>
    Math.abs(r.strike - spot) / spot <= NEAR_MONEY_PCT && daysToExpiry(r.expiration, now) <= HEADLINE_MAX_DTE ? 0 : 1;
  const ordered = [...refs].sort((a, b) => {
    const da = lane(a);
    const db = lane(b);
    if (da !== db) return da - db;
    if (a.expiration !== b.expiration) return a.expiration < b.expiration ? -1 : 1;
    return Math.abs(a.strike - spot) - Math.abs(b.strike - spot);
  });
  f.subscribe(
    ordered.flatMap((r) => [
      { type: 'Trade' as const, symbol: r.streamerSymbol },
      { type: 'Greeks' as const, symbol: r.streamerSymbol },
      { type: 'Summary' as const, symbol: r.streamerSymbol },
    ]),
    true,
  );
  return base(refs, null);
}

/**
 * The candle history for one dxFeed candle symbol (`SPY{=5m,tho=true}`),
 * oldest first, from `fromTime` on.
 *
 * The first read subscribes and waits (bounded) for the history snapshot; the
 * subscription then stays open, so later reads return at once with the live
 * bar updated in place. At most `MAX_CANDLE_SERIES` series are held.
 */
export async function liveCandles(
  candleSymbol: string,
  fromTime: number,
): Promise<{ bars: DxCandle[]; lastEventMs: number | null; error: string | null }> {
  const f = feed();

  const order = [candleSymbol, ...(holder.candleOrder ?? []).filter((s) => s !== candleSymbol)];
  const dropped = order.splice(MAX_CANDLE_SERIES);
  holder.candleOrder = order;
  if (dropped.length > 0) f.release(dropped.map((symbol) => ({ type: 'Candle' as const, symbol })));

  f.subscribe([{ type: 'Candle', symbol: candleSymbol, fromTime }]);

  const settled = () => {
    const book = f.candles.get(candleSymbol);
    if (!book) return false;
    // A complete snapshot, or bars that have stopped arriving for a moment —
    // some feeds never flag the end, and the read must not hang on that.
    return book.complete || (book.bars.size > 0 && Date.now() - book.lastAt > 800);
  };
  await waitFor(settled, 8_000);

  const book = f.candles.get(candleSymbol);
  const bars = candleBars(book, fromTime);
  if (bars.length === 0) {
    return { bars, lastEventMs: null, error: f.lastError ?? 'No candles arrived from dxLink in time.' };
  }
  return { bars, lastEventMs: book?.lastAt ?? null, error: null };
}

/** Never re-issue the token more often than this while it stays on a delayed level. */
const DELAYED_TOKEN_RECHECK_MS = 5 * 60_000;

/**
 * Re-issue the streamer token when it is on a delayed data level and at least
 * five minutes old, so switching the account to real-time quotes reaches this
 * server within minutes instead of when the ~24 h token expires. Returns true
 * when a restart was started.
 */
export function refreshDelayedToken(level: string | null, tokenAgeMs: number): boolean {
  if (!level || !/demo|delay/i.test(level)) return false;
  if (tokenAgeMs < DELAYED_TOKEN_RECHECK_MS) return false;
  const last = holder.lastTokenRestart ?? 0;
  if (Date.now() - last < DELAYED_TOKEN_RECHECK_MS) return false;
  holder.lastTokenRestart = Date.now();
  holder.feed?.restart();
  return true;
}

/** The shared client, connecting if it is not, for readers outside this file. */
export function dxFeed(): Pick<DxLinkFeed, 'states' | 'isReady' | 'lastError' | 'refresh' | 'release'> {
  return feed();
}

export type { Sub as DxSub };

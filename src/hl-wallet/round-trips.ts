import type { FillRow } from "./csv";

/**
 * Flat-to-flat perp round trips per coin, with the same rules as the web
 * wallet page (alphafox-web server/hl-wallet-history/derive.ts): a fill that
 * starts from a non-zero position opens a carried-in trip, a fill that crosses
 * zero closes one trip and opens the opposite. Fills must arrive in archive
 * order; within one millisecond that order is the venue sequence, and a
 * re-sort by trade id breaks the start_position chain.
 */

const SCALE_DIGITS = 10;
const ZERO = BigInt(0);
const SCALE = BigInt(10) ** BigInt(SCALE_DIGITS);

export function toScaled(value: string): bigint {
  const negative = value.startsWith("-");
  const [whole = "0", fraction = ""] = (negative ? value.slice(1) : value).split(
    "."
  );
  const units =
    BigInt(whole) * SCALE +
    BigInt(fraction.slice(0, SCALE_DIGITS).padEnd(SCALE_DIGITS, "0"));
  return negative ? -units : units;
}

function scaledToString(value: bigint): string {
  const negative = value < ZERO;
  const abs = negative ? -value : value;
  const whole = abs / SCALE;
  const fraction = (abs % SCALE).toString().padStart(SCALE_DIGITS, "0").replace(/0+$/u, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

export interface RoundTrip {
  readonly coin: string;
  readonly direction: "long" | "short";
  readonly status: "closed" | "open" | "carried_in";
  readonly openTime: string | null;
  readonly closeTime: string | null;
  readonly maxPosition: string;
  readonly notional: number;
  readonly realizedPnl: number;
  readonly fees: number;
  readonly fills: number;
  readonly orders: number;
  /** Fills whose start_position did not continue the previous fill's end. */
  readonly discontinuities: number;
}

interface OpenTrip {
  readonly coin: string;
  readonly direction: "long" | "short";
  readonly carriedIn: boolean;
  readonly openTime: string | null;
  maxPosition: bigint;
  notional: number;
  realizedPnl: number;
  fees: number;
  fills: number;
  discontinuities: number;
  readonly orders: Set<string>;
}

// Archive start positions carry float noise in the last digits
// (4348589.2999999998 after an end of 4348589.3000000002). A start continues
// the previous end within 1e-8 absolute or 1e-12 relative; flat detection
// stays exact, because noise does not appear at zero.
const TOLERANCE_UNITS = BigInt(100);
const RELATIVE_DIVISOR = BigInt(10) ** BigInt(12);
function continues(previous: bigint, start: bigint): boolean {
  const diff = absBigint(previous - start);
  const relative = absBigint(previous) / RELATIVE_DIVISOR;
  return diff <= (relative > TOLERANCE_UNITS ? relative : TOLERANCE_UNITS);
}
function absBigint(value: bigint): bigint {
  return value < ZERO ? -value : value;
}

const num = (value: string | undefined): number =>
  value === undefined ? 0 : Number(value);
const absBig = (value: bigint): bigint => (value < ZERO ? -value : value);

function newTrip(
  coin: string,
  direction: "long" | "short",
  carriedIn: boolean,
  openTime: string | null,
  maxPosition: bigint
): OpenTrip {
  return {
    coin,
    direction,
    carriedIn,
    openTime,
    maxPosition,
    notional: 0,
    realizedPnl: 0,
    fees: 0,
    fills: 0,
    discontinuities: 0,
    orders: new Set(),
  };
}

function finish(trip: OpenTrip, closeTime: string | null): RoundTrip {
  return {
    coin: trip.coin,
    direction: trip.direction,
    status: trip.carriedIn
      ? "carried_in"
      : closeTime === null
        ? "open"
        : "closed",
    openTime: trip.openTime,
    closeTime,
    maxPosition: scaledToString(trip.maxPosition),
    notional: trip.notional,
    realizedPnl: trip.realizedPnl,
    fees: trip.fees,
    fills: trip.fills,
    orders: trip.orders.size,
    discontinuities: trip.discontinuities,
  };
}

/** Streams fills in archive order; call add() per fill, then finish(). */
export class RoundTripBuilder {
  private readonly open = new Map<string, OpenTrip>();
  private readonly lastEnd = new Map<string, bigint>();
  private readonly done: RoundTrip[] = [];
  discontinuities = 0;

  add(fill: FillRow): void {
    if (fill.asset_class !== "perp" || fill.start_position === undefined) return;
    if (!fill.coin || !fill.size || !fill.event_time) return;
    const coin = fill.coin;
    const start = toScaled(fill.start_position);
    const size = toScaled(fill.size);
    const end = start + (fill.side === "buy" ? size : -size);
    const previous = this.lastEnd.get(coin);
    const broken = previous !== undefined && !continues(previous, start);
    if (broken) this.discontinuities += 1;
    this.lastEnd.set(coin, end);
    let trip = this.open.get(coin);
    if (trip && broken) trip.discontinuities += 1;
    if (!trip) {
      if (start === ZERO && end === ZERO) return;
      trip = newTrip(
        coin,
        (start === ZERO ? end : start) > ZERO ? "long" : "short",
        start !== ZERO,
        start === ZERO ? fill.event_time : null,
        absBig(start)
      );
      if (broken) trip.discontinuities += 1;
      this.open.set(coin, trip);
    }
    trip.fills += 1;
    trip.notional += num(fill.price) * num(fill.size);
    trip.realizedPnl += num(fill.realized_pnl);
    trip.fees += num(fill.fee);
    trip.orders.add(fill.order_id ?? `${fill.event_time}:${trip.fills}`);
    const flipped = (start > ZERO && end < ZERO) || (start < ZERO && end > ZERO);
    for (const candidate of [absBig(start), flipped ? absBig(start) : absBig(end)]) {
      if (candidate > trip.maxPosition) trip.maxPosition = candidate;
    }
    if (end === ZERO || flipped) {
      this.done.push(finish(trip, fill.event_time));
      this.open.delete(coin);
    }
    if (flipped) {
      this.open.set(
        coin,
        newTrip(coin, end > ZERO ? "long" : "short", false, fill.event_time, absBig(end))
      );
    }
  }

  finish(): RoundTrip[] {
    const trips = [...this.done];
    for (const trip of this.open.values()) trips.push(finish(trip, null));
    this.open.clear();
    return trips.sort((a, b) =>
      (a.openTime ?? a.closeTime ?? "") < (b.openTime ?? b.closeTime ?? "") ? -1 : 1
    );
  }
}

export const ROUND_TRIP_COLUMNS = [
  "coin",
  "direction",
  "status",
  "open_time",
  "close_time",
  "max_position",
  "notional",
  "realized_pnl",
  "fees",
  "net_pnl",
  "fills",
  "orders",
  "discontinuities",
] as const;

export function roundTripValues(trip: RoundTrip): unknown[] {
  return [
    trip.coin,
    trip.direction,
    trip.status,
    trip.openTime ?? "",
    trip.closeTime ?? "",
    trip.maxPosition,
    trip.notional,
    trip.realizedPnl,
    trip.fees,
    trip.realizedPnl - trip.fees,
    trip.fills,
    trip.orders,
    trip.discontinuities,
  ];
}

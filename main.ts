// Pump.fun 6H paper bot — a deterministic replay trader for agent-fun/replay/v2.
//
// The bot speaks the replay protocol on stdin/stdout: the harness sends one JSON
// line per message (hello, then one batch per slot that carries events, then done)
// and expects exactly one reply per batch. Everything below is a fresh
// implementation of that wire format, written for this entry.
//
// Strategy (see the README for the evidence): two tiers share the five
// position slots.
//
//   * Gradual growers (the alpha tier). A coin that climbs to 10 SOL of real
//     reserve through many small trades — a small crossing trade, and a buy
//     share of traded SOL between 60% and 90% — is bought once for 0.10 SOL
//     and held for a big move: take profit +70%, stop loss -5%, or sell when
//     the coin goes quiet. Coins that spike to 10 SOL in one big trade are
//     skipped: the 2-slot fill latency means the bot would buy the top of the
//     spike, and on the dev window those fills lose.
//   * Sniper-lite (the breadth tier). A coin crossing 1 SOL of real reserve
//     is bought once for 0.01 SOL, just enough for a guardrail round trip,
//     and exited fast (take profit +15%, stop loss -10%, at most 300 slots
//     held, or when it goes quiet). It exists only to meet the
//     20-distinct-mints guardrail: it stops after 25 breadth coins, so its
//     bleed stays small and the alpha tier gets the slots.
//
// A position is sold whole. Sells go out with wide slippage so a fast exit is
// never refused for the price moving in the 2-slot latency; alpha buys use a
// 5% slippage cap so a buy whose price ran away in the latency is refused
// for free instead of filled at the top. No clock, no randomness, no network:
// the only inputs are the batches, and iteration order is insertion order
// (positions are sorted by mint), so two runs produce byte-identical logs.

const LAMPORTS_PER_SOL = 1_000_000_000n;
const BPS = 10_000n;
const PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/;
const MAX_LINE_BYTES = 1_048_576;

// ---------------------------------------------------------------------------
// Tuned parameters (chosen on the dev window; see README for the sweep).
// ---------------------------------------------------------------------------

const PARAMS = {
  // Alpha tier: buy once a curve's real SOL reserve crosses this (lamports).
  alphaMinRealSol: 10_000_000_000n,
  // The crossing trade must be smaller than this (lamports): gradual growth.
  alphaMaxCrossSol: 500_000_000n,
  // At the crossing the coin's buy share of traded SOL must sit in this band
  // (a mix of buys and sells, not a pure pump).
  alphaMinBuyRatio: 0.6,
  alphaMaxBuyRatio: 0.9,
  // Alpha stake per coin (lamports); also capped at 1% of real reserve.
  alphaStakeLamports: 100_000_000n,
  // Alpha exits.
  alphaTakeProfit: 0.7,
  alphaStopLoss: 0.05,
  alphaBuySlippageBps: 500,
  // Breadth tier: buy once a curve's real SOL reserve crosses this.
  breadthMinRealSol: 1_000_000_000n,
  breadthStakeLamports: 10_000_000n,
  breadthTakeProfit: 0.15,
  breadthStopLoss: 0.1,
  breadthMaxHoldSlots: 300,
  breadthBuySlippageBps: 10_000,
  // Exits shared by both tiers.
  sellSlippageBps: 10_000,
  // Sell when no trade has hit the coin for this many slots.
  quietSlots: 1500,
  // After a sell, ignore the coin for this many slots (breadth only; an
  // alpha entry may still top a breadth position up).
  cooldownSlots: 300,
  // Most alpha and breadth positions open at once (5 total, the harness cap).
  maxAlpha: 4,
  maxBreadth: 2,
  // Breadth exists only to meet the guardrail: stop opening breadth entries
  // once this many breadth coins have been entered. The alpha tier then has
  // the slots, and the breadth bleed stops growing.
  maxBreadthCoins: 25,
  // Most new entries per batch (keeps the reply under the order cap).
  maxEntriesPerBatch: 4,
};

// ---------------------------------------------------------------------------
// Wire types (agent-fun/replay/v2, as described by protocol.schema.json).
// ---------------------------------------------------------------------------

type U64 = string;

interface Hello {
  type: "hello";
  protocol: string;
  seed: U64;
  universe: unknown;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}

interface ChainMeta {
  slot: number;
  signature: string;
  block_time: number | null;
  chain_seq: number;
}

interface TradeEvent extends ChainMeta {
  event: "TradeEvent";
  mint: string;
  sol_amount: U64;
  token_amount: U64;
  is_buy: boolean;
  user: string;
  timestamp: string;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
  real_sol_reserves: U64;
  real_token_reserves: U64;
  fee_basis_points: U64;
  creator_fee_basis_points: U64;
  virtual_quote_reserves: U64;
  real_quote_reserves: U64;
}

interface CreateEvent extends ChainMeta {
  event: "CreateEvent";
  name: string;
  symbol: string;
  uri: string;
  mint: string;
  bonding_curve: string;
  user: string;
  creator: string;
  timestamp: string;
  virtual_token_reserves: U64;
  virtual_sol_reserves: U64;
  real_token_reserves: U64;
  token_total_supply: U64;
  token_program: string;
  is_mayhem_mode: boolean;
  is_cashback_enabled: boolean;
  quote_mint: string;
  virtual_quote_reserves: U64;
  creator_fee_bps: U64;
  is_holder_reward: boolean;
  depth: number;
}

interface CompleteEvent extends ChainMeta {
  event: "CompleteEvent";
  user: string;
  mint: string;
  bonding_curve: string;
  timestamp: string;
  quote_mint: string;
}

type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface Position {
  mint: string;
  token_amount: U64;
  cost_lamports: U64;
}

interface Fill {
  client_id: string;
  mint: string;
  side: "buy" | "sell";
  status: "filled" | "rejected" | "failed";
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

interface Batch {
  type: "batch";
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: { cash_lamports: U64; positions: Position[] };
}

interface Done {
  type: "done";
  seq: number;
  reason: "end_of_data" | "aborted";
  account: { cash_lamports: U64; positions: Position[] };
}

type HarnessMessage = Hello | Batch | Done;

interface BuyOrder {
  side: "buy";
  client_id: string;
  mint: string;
  quote_lamports: U64;
  max_slippage_bps: number;
}

interface SellOrder {
  side: "sell";
  client_id: string;
  mint: string;
  token_amount: U64;
  max_slippage_bps: number;
}

type Order = BuyOrder | SellOrder;

// ---------------------------------------------------------------------------
// State kept current from the batches.
// ---------------------------------------------------------------------------

interface Curve {
  mint: string;
  createdSlot: number | null;
  virtualToken: bigint;
  virtualQuote: bigint;
  realToken: bigint;
  realQuote: bigint;
  reservesSlot: number;
  complete: boolean;
}

interface Holding {
  tokens: bigint;
  cost: bigint;
}

interface Pending {
  side: "buy" | "sell";
  mint: string;
  amount: bigint;
}

class State {
  hello!: Hello;
  seq = -1;
  slot = -1;
  cash = 0n;
  positions = new Map<string, Holding>();
  curves = new Map<string, Curve>();
  pending = new Map<string, Pending>();
  private usedIds = new Set<string>();
  private nextId = 1;

  txFee(): bigint {
    return (
      BigInt(this.hello.fees.base_fee_lamports) +
      BigInt(this.hello.fees.priority_fee_lamports)
    );
  }

  clientId(): string {
    for (;;) {
      const id = `o${this.nextId++}`;
      if (!this.usedIds.has(id)) {
        this.usedIds.add(id);
        return id;
      }
    }
  }

  /** Most this batch's buys on a mint may spend together (1% of real reserve). */
  maxBuy(mint: string): bigint {
    const c = this.curves.get(mint);
    if (c === undefined || c.complete) return 0n;
    return (
      (c.realQuote * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) /
      BPS
    );
  }

  committedPositions(): number {
    const mints = new Set<string>(this.positions.keys());
    for (const p of this.pending.values()) {
      if (p.side === "buy") mints.add(p.mint);
    }
    return mints.size;
  }

  freeCash(): bigint {
    const tx = this.txFee();
    let free = this.cash;
    for (const p of this.pending.values()) {
      free -= tx;
      if (p.side === "buy") free -= p.amount;
    }
    return free;
  }

  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const f of batch.fills) this.pending.delete(f.client_id);
    this.cash = BigInt(batch.account.cash_lamports);
    this.positions.clear();
    for (const p of batch.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) {
        this.positions.set(p.mint, {
          tokens,
          cost: BigInt(p.cost_lamports),
        });
      }
    }
    for (const m of batch.marks) {
      const c = this.curves.get(m.mint);
      if (c === undefined || m.slot < c.reservesSlot) continue;
      c.virtualToken = BigInt(m.virtual_token_reserves);
      c.virtualQuote = BigInt(m.virtual_quote_reserves);
      c.realToken = BigInt(m.real_token_reserves);
      c.realQuote = BigInt(m.real_quote_reserves);
      c.reservesSlot = m.slot;
    }
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        const c = this.newCurve(e.mint, e.slot, e.slot);
        c.virtualToken = BigInt(e.virtual_token_reserves);
        c.virtualQuote = BigInt(e.virtual_quote_reserves);
        c.realToken = BigInt(e.real_token_reserves);
        c.realQuote = 0n;
      } else if (e.event === "TradeEvent") {
        const c = this.curves.get(e.mint) ?? this.newCurve(e.mint, null, e.slot);
        c.virtualToken = BigInt(e.virtual_token_reserves);
        c.virtualQuote = BigInt(e.virtual_quote_reserves);
        c.realToken = BigInt(e.real_token_reserves);
        c.realQuote = BigInt(e.real_quote_reserves);
        c.reservesSlot = e.slot;
      } else {
        const c = this.curves.get(e.mint) ?? this.newCurve(e.mint, null, e.slot);
        c.complete = true;
      }
    }
  }

  recordOrders(orders: readonly Order[]): void {
    for (const o of orders) {
      this.usedIds.add(o.client_id);
      this.pending.set(o.client_id, {
        side: o.side,
        mint: o.mint,
        amount:
          o.side === "buy" ? BigInt(o.quote_lamports) : BigInt(o.token_amount),
      });
    }
  }

  private newCurve(mint: string, created: number | null, slot: number): Curve {
    const c: Curve = {
      mint,
      createdSlot: created,
      virtualToken: 0n,
      virtualQuote: 0n,
      realToken: 0n,
      realQuote: 0n,
      reservesSlot: slot,
      complete: false,
    };
    this.curves.set(mint, c);
    return c;
  }
}

// ---------------------------------------------------------------------------
// Strategy.
// ---------------------------------------------------------------------------

/** Curve fee on a trade: protocol 95 bps + creator 30 bps = 125 bps, ceil. */
function curveFee(q: bigint, protocolBps: bigint, creatorBps: bigint): bigint {
  const fee = (q * protocolBps + BPS - 1n) / BPS;
  const creator = (q * creatorBps + BPS - 1n) / BPS;
  return fee + creator;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(
  tokens: bigint,
  vq: bigint,
  vt: bigint,
  protocolBps: bigint,
  creatorBps: bigint,
): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - curveFee(q, protocolBps, creatorBps);
}

/** Everything the strategy remembers about one coin. */
interface CoinBook {
  /** Distinct wallets that bought the coin so far. */
  buyers: Set<string>;
  /** SOL bought and sold on the coin so far (lamports). */
  buySol: bigint;
  sellSol: bigint;
  /** Trades seen on the coin. */
  trades: number;
  /** Slot of the coin's last trade. */
  lastTradeSlot: number;
  /** The coin already crossed the breadth / alpha reserve thresholds. */
  crossedBreadth: boolean;
  crossedAlpha: boolean;
  /** The coin already holds a breadth / alpha entry. */
  breadthEntered: boolean;
  alphaEntered: boolean;
  /** Slot until which the coin is ignored after a breadth exit. */
  coolUntil: number;
  /** Tier of the open position, if any. */
  tier: "alpha" | "breadth" | null;
  /** Slot the open position was first bought. */
  entrySlot: number;
  /** Best gain the open position has seen (fraction over cost). */
  peakGain: number;
  /** A sell is in flight: do not send another. */
  exiting: boolean;
  /** The coin completed: never touch it again. */
  done: boolean;
}

const books = new Map<string, CoinBook>();
/** Breadth coins entered so far (the breadth tier stops at maxBreadthCoins). */
let breadthCoinsEntered = 0;

function bookOf(mint: string): CoinBook {
  let b = books.get(mint);
  if (b === undefined) {
    b = {
      buyers: new Set(),
      buySol: 0n,
      sellSol: 0n,
      trades: 0,
      lastTradeSlot: -1,
      crossedBreadth: false,
      crossedAlpha: false,
      breadthEntered: false,
      alphaEntered: false,
      coolUntil: -1,
      tier: null,
      entrySlot: -1,
      peakGain: 0,
      exiting: false,
      done: false,
    };
    books.set(mint, b);
  }
  return b;
}

function validateOrder(o: Order): void {
  if (!PUBKEY_RE.test(o.mint)) throw new Error(`bad mint ${o.mint}`);
  if (!CLIENT_ID_RE.test(o.client_id)) {
    throw new Error(`bad client_id ${o.client_id}`);
  }
  if (
    !Number.isInteger(o.max_slippage_bps) ||
    o.max_slippage_bps < 0 ||
    o.max_slippage_bps > 10_000
  ) {
    throw new Error(`bad slippage ${o.max_slippage_bps}`);
  }
  const amount = o.side === "buy" ? o.quote_lamports : o.token_amount;
  if (!/^(0|[1-9][0-9]{0,19})$/.test(amount)) {
    throw new Error(`bad amount ${amount}`);
  }
}

function onBatch(state: State, batch: Batch): Order[] {
  const slot = batch.slot;
  const p = PARAMS;
  const protocolBps = BigInt(state.hello.fees.protocol_bps_fallback);
  const creatorBps = BigInt(state.hello.fees.creator_bps_fallback);
  const tx = state.txFee();
  const cap = state.hello.caps.max_orders_per_batch;
  const orders: Order[] = [];

  // Fills that resolved: clear exit flags, note closed positions.
  for (const f of batch.fills) {
    const b = books.get(f.mint);
    if (b === undefined) continue;
    if (f.client_id.startsWith("_")) {
      // A harness close (completion or flatten): the coin is done.
      b.tier = null;
      b.exiting = false;
      b.done = true;
      continue;
    }
    if (f.side === "sell") {
      b.exiting = false;
      if (!state.positions.has(f.mint)) {
        if (b.tier === "breadth") b.coolUntil = slot + p.cooldownSlots;
        b.tier = null;
      }
    } else if (f.status === "filled" && f.side === "buy") {
      if (b.entrySlot < 0) b.entrySlot = f.slot;
    } else if (f.status !== "filled" && !state.positions.has(f.mint)) {
      // The opening buy never filled: forget the entry so it can retry later.
      let stillPending = false;
      for (const po of state.pending.values()) {
        if (po.mint === f.mint) {
          stillPending = true;
          break;
        }
      }
      if (!stillPending) {
        if (b.tier === "breadth") b.breadthEntered = false;
        if (b.tier === "alpha") b.alphaEntered = false;
        b.tier = null;
        b.entrySlot = -1;
      }
    }
  }

  // Fold this batch's events into the per-coin tapes, and note crossings.
  // A crossing is decided on the trade that first takes the real reserve over
  // a threshold; the tape counts that trade, so the filter reads the coin as
  // it stands at the crossing.
  const alphaCrosses: string[] = [];
  const breadthCrosses: string[] = [];
  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      bookOf(e.mint);
      continue;
    }
    if (e.event === "CompleteEvent") {
      bookOf(e.mint).done = true;
      continue;
    }
    const b = bookOf(e.mint);
    const sol = BigInt(e.sol_amount);
    b.trades += 1;
    b.lastTradeSlot = e.slot;
    if (e.is_buy) {
      b.buySol += sol;
      b.buyers.add(e.user);
    } else {
      b.sellSol += sol;
    }
    const rq = BigInt(e.real_quote_reserves);
    if (!b.crossedBreadth && rq >= p.breadthMinRealSol) {
      b.crossedBreadth = true;
      breadthCrosses.push(e.mint);
    }
    if (!b.crossedAlpha && rq >= p.alphaMinRealSol) {
      b.crossedAlpha = true;
      alphaCrosses.push(e.mint);
    }
  }

  const marks = new Map<string, Mark>();
  for (const m of batch.marks) marks.set(m.mint, m);
  const pendingMints = new Set<string>();
  for (const po of state.pending.values()) pendingMints.add(po.mint);

  // 1. Exits on held positions, in mint order (deterministic).
  for (const mint of [...state.positions.keys()].sort()) {
    if (orders.length >= cap) break;
    const pos = state.positions.get(mint)!;
    const b = bookOf(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (b.exiting || pendingMints.has(mint)) continue;
    const mk = marks.get(mint);
    const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtualQuote;
    const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtualToken;
    const value = sellValue(pos.tokens, vq, vt, protocolBps, creatorBps) - tx;
    const cost = pos.cost;
    if (cost <= 0n) continue;
    const gain = Number(value - cost) / Number(cost);
    if (gain > b.peakGain) b.peakGain = gain;
    const tier = b.tier ?? "breadth";
    const tp = tier === "alpha" ? p.alphaTakeProfit : p.breadthTakeProfit;
    const sl = tier === "alpha" ? p.alphaStopLoss : p.breadthStopLoss;
    const entrySlot = b.entrySlot < 0 ? slot : b.entrySlot;
    const stale =
      tier === "breadth" && slot - entrySlot >= p.breadthMaxHoldSlots;
    const quiet = slot - b.lastTradeSlot >= p.quietSlots;
    if (gain >= tp || gain <= -sl || stale || quiet) {
      orders.push({
        side: "sell",
        client_id: state.clientId(),
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: p.sellSlippageBps,
      });
      b.exiting = true;
    }
  }

  // 2. Alpha entries and top-ups, then breadth entries.
  let alphaOpen = 0;
  let breadthOpen = 0;
  for (const [mint, pos] of state.positions) {
    if (bookOf(mint).tier === "alpha") alphaOpen++;
    else breadthOpen++;
  }
  for (const po of state.pending.values()) {
    if (po.side !== "buy") continue;
    if (bookOf(po.mint).tier === "alpha") alphaOpen++;
    else breadthOpen++;
  }
  let entries = 0;
  let free = state.freeCash();

  const tryBuy = (
    mint: string,
    amount: bigint,
    slippage: number,
    tier: "alpha" | "breadth",
  ): boolean => {
    if (orders.length >= cap || entries >= p.maxEntriesPerBatch) return false;
    if (amount <= 0n) return false;
    const sizeCap = state.maxBuy(mint);
    if (amount > sizeCap) amount = sizeCap;
    if (amount < p.breadthStakeLamports) return false;
    if (free < amount + tx) return false;
    orders.push({
      side: "buy",
      client_id: state.clientId(),
      mint,
      quote_lamports: amount.toString(),
      max_slippage_bps: slippage,
    });
    free -= amount + tx;
    entries++;
    return true;
  };

  // Alpha entries: a gradual grower crossing 10 SOL. A coin already held
  // (e.g. as breadth) is not topped up: the alpha edge was measured on fresh
  // entries at the crossing price, and adding at a higher price dilutes it.
  for (const mint of alphaCrosses) {
    if (orders.length >= cap || entries >= p.maxEntriesPerBatch) break;
    const b = bookOf(mint);
    if (b.done || b.alphaEntered) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    // The crossing trade must be small: the coin crept up, it did not spike.
    const cross = batch.events.find(
      (e): e is TradeEvent =>
        e.event === "TradeEvent" &&
        e.mint === mint &&
        BigInt(e.real_quote_reserves) >= p.alphaMinRealSol,
    );
    if (cross === undefined) continue;
    if (BigInt(cross.sol_amount) >= p.alphaMaxCrossSol) continue;
    const total = b.buySol + b.sellSol;
    if (total <= 0n) continue;
    const ratio = Number(b.buySol) / Number(total);
    if (ratio < p.alphaMinBuyRatio || ratio > p.alphaMaxBuyRatio) continue;
    if (state.positions.has(mint) || pendingMints.has(mint)) continue;
    if (alphaOpen >= p.maxAlpha) continue;
    if (state.committedPositions() >= state.hello.caps.max_open_positions)
      continue;
    if (
      tryBuy(mint, p.alphaStakeLamports, p.alphaBuySlippageBps, "alpha")
    ) {
      b.alphaEntered = true;
      b.tier = "alpha";
      b.peakGain = 0;
      alphaOpen++;
    }
  }

  // Breadth: a coin crossing 1 SOL, one small buy each.
  for (const mint of breadthCrosses) {
    if (orders.length >= cap || entries >= p.maxEntriesPerBatch) break;
    if (breadthCoinsEntered >= p.maxBreadthCoins) break;
    const b = bookOf(mint);
    if (b.done || b.breadthEntered || b.alphaEntered) continue;
    if (slot < b.coolUntil) continue;
    if (state.positions.has(mint) || pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (breadthOpen >= p.maxBreadth) continue;
    if (state.committedPositions() >= state.hello.caps.max_open_positions)
      continue;
    if (
      tryBuy(mint, p.breadthStakeLamports, p.breadthBuySlippageBps, "breadth")
    ) {
      b.breadthEntered = true;
      b.tier = "breadth";
      b.peakGain = 0;
      breadthOpen++;
      breadthCoinsEntered++;
    }
  }

  for (const o of orders) validateOrder(o);
  return orders;
}

// ---------------------------------------------------------------------------
// Line loop: read NDJSON from stdin, write one reply per batch to stdout.
// ---------------------------------------------------------------------------

async function* readLines(
  input: AsyncIterable<Uint8Array | string>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();
  let parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
    let start = 0;
    for (;;) {
      const nl = bytes.indexOf(0x0a, start);
      if (nl === -1) break;
      const piece = bytes.subarray(start, nl);
      if (size + piece.byteLength > MAX_LINE_BYTES) {
        throw new Error("input line over the size limit");
      }
      size += piece.byteLength;
      let line: Uint8Array = piece;
      if (parts.length > 0) {
        line = new Uint8Array(size);
        let at = 0;
        for (const part of [...parts, piece]) {
          line.set(part, at);
          at += part.byteLength;
        }
      }
      parts = [];
      size = 0;
      let text = decoder.decode(line);
      if (text.endsWith("\r")) text = text.slice(0, -1);
      yield text;
      start = nl + 1;
    }
    if (start < bytes.byteLength) {
      const rest = new Uint8Array(bytes.subarray(start));
      size += rest.byteLength;
      if (size > MAX_LINE_BYTES) throw new Error("input line over the size limit");
      parts.push(rest);
    }
  }
  if (size > 0) {
    const line = new Uint8Array(size);
    let at = 0;
    for (const part of parts) {
      line.set(part, at);
      at += part.byteLength;
    }
    let text = decoder.decode(line);
    if (text.endsWith("\r")) text = text.slice(0, -1);
    yield text;
  }
}

async function main(): Promise<void> {
  const state = new State();
  let batches = 0;
  for await (const line of readLines(process.stdin)) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line) as HarnessMessage;
    if (msg.type === "hello") {
      if (msg.protocol !== "agent-fun/replay/v2") {
        throw new Error(`unsupported protocol ${msg.protocol}`);
      }
      state.hello = msg;
      state.cash = BigInt(msg.capital.lamports);
    } else if (msg.type === "batch") {
      const batch = msg as Batch;
      state.applyBatch(batch);
      const orders = onBatch(state, batch);
      if (orders.length > state.hello.caps.max_orders_per_batch) {
        throw new Error(
          `batch ${batch.seq}: ${orders.length} orders over the cap ${state.hello.caps.max_orders_per_batch}`,
        );
      }
      const reply = JSON.stringify({ type: "reply", seq: batch.seq, orders });
      if (new TextEncoder().encode(reply).byteLength > 65_536) {
        throw new Error(`batch ${batch.seq}: reply over the size limit`);
      }
      state.recordOrders(orders);
      process.stdout.write(`${reply}\n`);
      batches++;
    } else if (msg.type === "done") {
      return;
    } else {
      throw new Error(`unknown message type ${(msg as { type?: unknown }).type}`);
    }
  }
  throw new Error(`input ended before done (after ${batches} batches)`);
}

await main();

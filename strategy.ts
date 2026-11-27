// Cleanest Sharpe bot for the Pump.fun Sharpe Sprint (agent-fun/replay/v2).
//
// Design goal: hourly Sharpe ratio over a 6h forward window, not PnL. That means
// small, repeatable edges with tight risk control — many small trades, each loss
// capped, winners banked quickly — instead of a few big bets on runners. The dev
// window shows why: the momentum pilot (2 SOL stakes, 20% stop, no take-profit)
// loses -9.39 SOL of 10 SOL capital with a 95% drawdown on this data. Most
// pump.fun curves go to zero; surviving means sizing so one bad coin cannot hurt
// and exiting before a fade becomes a wipeout.
//
// Entry (all conditions, evaluated per batch on the curve's own tape):
//   - mature curve: >= minAge slots since CreateEvent, real SOL in [minRqSol, maxRqSol]
//     (fresh curves are mostly bundled launches; huge curves are already crowded).
//   - accelerating buy pressure over `window` slots: net SOL in, >= minBuys buys from
//     >= minBuyers distinct wallets, price up minPriceUp..maxPriceUp, price within
//     nearHigh of the window high, and newer-half net inflow >= accel x older half.
//   - broad-based, not one whale: the largest single buyer's share of window buy
//     SOL <= maxBuyerShare, and sell SOL <= maxSellShare of buy SOL.
//   - one entry per curve ever (maxEntries 1): no re-buying a coin that already
//     stopped us out.
//
// Sizing: first buy initialSol, pyramid with addSol only while the position is up
// (addIfUp), the price stepped up addStep from the last buy, and inflow persists —
// up to stakeSol total. Total exposure across all positions is capped at
// maxExposureSol, so a correlated rug day cannot draw the account down far.
//
// Exits (whole position, first trigger wins): stop-loss vs cost, take-profit vs
// cost, trailing stop armed once up trailArm, fade exit when short-window net
// flow turns negative, big-sell exit on a single large sell, and a time limit
// (waived while the position is up holdIfUp). A completed curve is closed by
// the replay itself.
//
// Guardrail pacing: the entry must end with >= 20 distinct mints in round trips
// of >= 0.01 SOL. If our own filled-coin count lags the pace (targetCoins scaled
// by elapsed block time over paceSecs), we open at most maxScouts tiny scout
// positions on the most liquid recently-traded curves; scouts use the same exit
// machinery, so they are real trades, not churn. Scouts only fire late in the
// window (pace >= scoutAfter), never at the start.
//
// Deterministic: no clock, no randomness; iteration only over insertion-ordered
// maps fed by the batch stream. No network, no files, no env — everything the
// bot needs is in this repo.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far in one window. */
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Sell SOL at most this share of buy SOL over the window. */
  maxSellShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** SOL to put into one position in total. */
  stakeSol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Add only while the position's close value is at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Add only while net SOL over the entry window is at least this. */
  addNetSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits. */
  stopLoss: number;
  takeProfit: number;
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Fade window (slots) and exit threshold (net SOL below this exits). */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Guardrail pacing: target distinct coins over paceSecs of block time. */
  targetCoins: number;
  paceSecs: number;
  /** Scouts only once this share of the pace has elapsed. */
  scoutAfter: number;
  /** Scout buy size (SOL, >= 0.01 so the round trip counts). */
  scoutSol: number;
  /** Most scout positions open at once. */
  maxScouts: number;
}

// v2 settings: selective long-window entry + boosted scouts. Round-1 replay
// showed a short 45-slot window buys tops that fade (10/67 wins, net -0.128
// SOL); a 120-slot window on curves aged >= 1500 slots with the run-up capped
// at 15% trades far less often but loses far less (net -0.034 SOL, dd 0.43%,
// 37 coins / 24h). Because the final window is only 6h, the selective entry
// alone lands near the 20-coin guardrail, so scouts start earlier (pace 0.33)
// and run two at a time to top the coin count up safely. See BUILD_LOG.md.
export const DEFAULT_PARAMS: Params = {
  window: 120,
  minNetSol: 0.4,
  minBuys: 5,
  minBuyers: 6,
  minPriceUp: 0,
  maxPriceUp: 0.15,
  accel: 1.5,
  nearHigh: 0.97,
  maxBuyerShare: 0.35,
  maxSellShare: 0.4,
  minRqSol: 5,
  maxRqSol: 45,
  minAge: 1500,
  stakeSol: 0.09,
  initialSol: 0.03,
  addSol: 0.03,
  addStep: 0.03,
  addIfUp: 0.02,
  addNetSol: 0.2,
  minBuySol: 0.01,
  buySlipBps: 800,
  stopLoss: 0.06,
  takeProfit: 0.12,
  trail: 0.12,
  trailArm: 0.08,
  fadeWindow: 20,
  fadeNetSol: -0.2,
  bigSellSol: 0.5,
  maxHold: 1200,
  holdIfUp: 0.1,
  cooldown: 600,
  maxEntries: 1,
  maxMain: 5,
  maxExposureSol: 0.45,
  targetCoins: 30,
  paceSecs: 21600,
  scoutAfter: 0.33,
  scoutSol: 0.02,
  maxScouts: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Recorded price when the last buy was decided. */
  lastAddPrice: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
  /** True for a guardrail scout position (same exits, smaller size). */
  scout: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (sellSol > p.maxSellShare * buySol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: whole position on the first trigger.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value > cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < p.fadeNetSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      let scoutsOpen = 0;
      for (const h of held.values()) if (h.scout) scoutsOpen++;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          // Pyramid into strength only: position up, price stepped up from the
          // last add, and inflow still positive. Scouts never pyramid.
          if (h.scout || h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * (1 + p.addIfUp)) continue;
          if (flow(t, now, p.window) < p.addNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
            scout: false,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: open a scout when our distinct-coin count lags the pace
      // and we are at least halfway through the window. Scouts are small real
      // trades on the most liquid recently-traded curves, exited by the same rules.
      if (
        scoutsOpen < p.maxScouts &&
        slotsLeft > 0 &&
        firstTime !== null &&
        lastTime !== null
      ) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (pace >= p.scoutAfter && myCoins.size < Math.ceil(p.targetCoins * pace)) {
          const minRq = (p.scoutSol * BPS_PER_UNIT) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap) break;
            if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (tapeOf(mint).entries >= p.maxEntries) continue;
            if (free < p.scoutSol + 2 * tx) break;
            const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
            const amount = Math.min(capSol, p.scoutSol, p.maxExposureSol - exposure);
            if (amount < p.minBuySol) continue;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
            held.set(mint, {
              opened: now,
              peakValue: 0,
              invested: amount,
              exiting: false,
              filled: false,
              lastAddPrice: price,
              lastValue: 0,
              scout: true,
            });
            tapeOf(mint).entries++;
            free -= amount + tx;
            exposure += amount;
            slotsLeft--;
            break;
          }
        }
      }
      return orders;
    },
  };
}

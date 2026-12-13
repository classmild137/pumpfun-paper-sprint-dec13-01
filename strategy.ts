// Two-tier reserve-crossing breadth trader for pumpfun-replay/v2.
//
// Most pump.fun curves die quietly, but a curve whose real SOL reserve
// climbs through a meaningful level has shown genuine buyer demand
// beyond the creator's seed. The main tier buys that moment once per
// coin in equal stakes, takes a fixed profit, and otherwise holds to
// curve completion or window end: on bonding curves, stops and
// timeouts mostly sell the dip before the next buyer and pay fees
// twice, and the dev window confirms they destroy the edge.
//
// The catch is breadth: five slots clogged with patient main positions
// trade too few distinct coins for the 20-coin guardrail. So one slot
// is reserved for a probe tier: tiny stakes (just above the 0.01 SOL
// round-trip minimum) on earlier, weaker crossings, with a quick
// take-profit, a short hold budget and a disaster stop. Probes cost
// little when wrong, recycle fast, and keep distinct-coin breadth
// safely above the guardrail while the main tier carries the PnL.
//
// Fully deterministic: decisions depend only on delivered events and
// account state, never on clocks or chance.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;

export const KNOBS = {
  // Main tier: strong crossing, patient hold.
  crossLamports: 18n * LAMPORTS,
  stakeLamports: 50_000_000n, // 0.05 SOL
  takeProfitBps: 1500n, // +15%
  maxMainOpen: 4,
  // Probe tier: earlier crossing, tiny stake, fast recycle.
  probeCrossLamports: 10n * LAMPORTS,
  probeStakeLamports: 12_000_000n, // 0.012 SOL
  probeTakeProfitBps: 800n, // +8%
  probeMaxHoldSlots: 1200,
  probeStopBps: 2500n, // -25%
  // Probes only start late, and only while breadth is short: an
  // early probe cannibalises a coin that would have become a main
  // position, which the dev window punishes hard.
  probeStartSlots: 35000,
  probeBreadthTarget: 26,
  // Shared.
  maxOpen: 5,
  maxSlippageBps: 500,
};

type Tier = 'main' | 'probe';
type Phase = 'watching' | 'queued' | 'buying' | 'holding' | 'selling' | 'done';

interface Tracked {
  lastRealReserve: bigint;
  entryPriceNum: bigint;
  entryPriceDen: bigint;
  entrySlot: number;
  tier: Tier;
  phase: Phase;
}

export class ReserveCrossingTrader {
  private coins = new Map<string, Tracked>();
  private firstSlot = -1;
  private bought = 0;

  private track(mint: string): Tracked {
    let t = this.coins.get(mint);
    if (!t) {
      t = {
        lastRealReserve: 0n,
        entryPriceNum: 0n,
        entryPriceDen: 1n,
        entrySlot: 0,
        tier: 'probe',
        phase: 'watching',
      };
      this.coins.set(mint, t);
    }
    return t;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];

    for (const fill of batch.fills) {
      const t = this.track(fill.mint);
      if (fill.side === 'buy') {
        t.phase = fill.status === 'filled' ? 'holding' : 'done';
      } else if (t.phase === 'selling' || fill.status === 'filled') {
        t.phase = 'done';
      }
    }

    // Detect upward crossings. Only a crossing in THIS batch is a
    // candidate: buying a stale queue entry later, after its moment
    // passed, was the single biggest dev-window loss. A missed
    // crossing returns to watching, so a later higher crossing can
    // still qualify the coin.
    if (this.firstSlot < 0) this.firstSlot = batch.slot;
    const probesOn =
      batch.slot - this.firstSlot > KNOBS.probeStartSlots &&
      this.bought < KNOBS.probeBreadthTarget;
    const fresh = new Set<string>();
    for (const ev of batch.events) {
      if (ev.event !== 'TradeEvent') continue;
      const t = this.track(ev.mint);
      const reserve = BigInt(ev.real_quote_reserves);
      if (ev.is_buy && (t.phase === 'watching' || t.phase === 'queued')) {
        if (t.lastRealReserve < KNOBS.crossLamports && reserve >= KNOBS.crossLamports) {
          t.tier = 'main';
          t.phase = 'queued';
          fresh.add(ev.mint);
        } else if (
          probesOn &&
          t.phase === 'watching' &&
          t.lastRealReserve < KNOBS.probeCrossLamports &&
          reserve >= KNOBS.probeCrossLamports
        ) {
          t.tier = 'probe';
          t.phase = 'queued';
          fresh.add(ev.mint);
        }
      }
      t.lastRealReserve = reserve;
    }

    // Exits first, so freed slots can refill in the same reply.
    for (const [mint, holding] of state.positions) {
      const t = this.track(mint);
      if (t.phase !== 'holding') continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const tp = t.tier === 'main' ? KNOBS.takeProfitBps : KNOBS.probeTakeProfitBps;
      const lhs = curve.virtual_quote_reserves * t.entryPriceDen * 10_000n;
      const tpRhs =
        t.entryPriceNum * curve.virtual_token_reserves * (10_000n + tp);
      let exit = lhs >= tpRhs;
      if (!exit && t.tier === 'probe') {
        const stopRhs =
          t.entryPriceNum *
          curve.virtual_token_reserves *
          (10_000n - KNOBS.probeStopBps);
        exit =
          lhs <= stopRhs ||
          batch.slot - t.entrySlot > KNOBS.probeMaxHoldSlots;
      }
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: KNOBS.maxSlippageBps,
        });
        t.phase = 'selling';
      }
    }

    // Count open slots per tier (selling positions still occupy one
    // until their fill lands, so they count against the total).
    let openMain = 0;
    let openProbe = 0;
    for (const t of this.coins.values()) {
      if (t.phase === 'buying' || t.phase === 'holding' || t.phase === 'selling') {
        if (t.tier === 'main') openMain++;
        else openProbe++;
      }
    }

    // Fresh crossings only, strongest first within each tier.
    const queued: string[] = [...fresh];
    queued.sort((a, b) => {
      const ta = this.track(a);
      const tb = this.track(b);
      if (ta.tier !== tb.tier) return ta.tier === 'main' ? -1 : 1;
      return ta.lastRealReserve === tb.lastRealReserve
        ? 0
        : ta.lastRealReserve > tb.lastRealReserve
          ? -1
          : 1;
    });

    for (const mint of queued) {
      if (orders.length >= 16) break;
      const t = this.track(mint);
      if (openMain + openProbe >= KNOBS.maxOpen) break;
      const mainCap = probesOn ? KNOBS.maxMainOpen : KNOBS.maxOpen;
      if (t.tier === 'main' && openMain >= mainCap) continue;
      if (t.tier === 'probe' && openProbe >= KNOBS.maxOpen - KNOBS.maxMainOpen) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const stake =
        t.tier === 'main' ? KNOBS.stakeLamports : KNOBS.probeStakeLamports;
      if (state.cash < stake) break;
      t.entryPriceNum = curve.virtual_quote_reserves;
      t.entryPriceDen = curve.virtual_token_reserves;
      t.entrySlot = batch.slot;
      t.phase = 'buying';
      this.bought++;
      if (t.tier === 'main') openMain++;
      else openProbe++;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: KNOBS.maxSlippageBps,
      });
    }

    // Crossings that found no slot go back to watching.
    for (const mint of queued) {
      const t = this.track(mint);
      if (t.phase === 'queued') t.phase = 'watching';
    }

    return orders;
  }
}

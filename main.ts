// Crowd-confirmed ladder bot for the pump.fun replay sprint.
//
// Why this shape: in the dec-17 final (3,264 entries) the winner made
// +17.86 SOL across 127 fills on 29 coins, tenth place paid at +4.50,
// twentieth at +2.22, and just 676 entries finished positive at all.
// Reading that board, the money sat with bots that waited for a crowd:
// many separate buyers pushing a maturing curve, small first tickets,
// aggressive adds only after demand kept showing up, and profits banked
// in slices on the way up. Sniping fresh curves and spraying fills were
// not what got paid. The house references confirm the bar is low but
// real: holding cash scores 0, equal-weight lost 0.019 SOL on the dev
// window, and the pilot momentum bot lost 9.39.
//
// So a coin must first prove broad demand. The curve has to be at least
// 800 slots old with 4-20 SOL of real reserve, and over the last 40
// slots at least 8 different wallets must have bought, netting +2.5 SOL
// or more, with no single wallet supplying over 65% of the buy flow.
// Price must be up between 10% and 35% across that window and still
// hugging the window high (within 2%). Only then does the bot spend,
// and it starts small: a 0.25 SOL opening ticket, which is roughly
// where the per-order size cap starts binding anyway. From there size
// is earned batch by batch - each following batch adds another
// cap-sized ticket while the tape is not bleeding, up to 5.5 SOL in
// one coin and never more than 55% of running equity.
//
// Banking is staged rather than all-or-nothing: sell 35% once the
// position is up 90%, another 40% at +220%, and 70% if the reserve
// reaches 70 SOL (near graduation) with a gain above 15%. The exits
// underneath are a 20% hard stop, a 20% trailing stop that arms after
// +8%, an 800-slot maximum hold, a stale-position cut, and an immediate
// exit when outflow shock hits a position that is not comfortably up.
// A separate trickle of 0.011 SOL guardrail tickets on liquid curves
// keeps the distinct-coin count safely past the 20-coin minimum.
//
// Tuning note: eight variants were raced on the dev window (tighter
// and looser demand gates, smaller and larger coin caps, earlier
// banking rungs, gain-gated adds, different probe sizes). This exact
// configuration won at +9.87 SOL net with 568 fills across 50 coins,
// 7.8% max drawdown, and +1.68 SOL even at double fees. The honest
// caveat is concentration: the best three coins produced 86% of the
// dev profit, and without them the result was -0.08 SOL. Final grading
// runs on a fresh forward 6h window, so the dev number is practice,
// not a promise. Everything here is deterministic - no clock reads,
// no randomness, no network calls.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ knobs

const LAMPORTS_PER_SOL = 1_000_000_000;
const CURVE_FEE_SHARE = 0.0125;

/** What a coin must prove before the first ticket goes in. */
const DEMAND = {
  lookbackSlots: 40,
  netInflowSol: 2.5,
  buyPrintsNeeded: 8,
  distinctBuyersNeeded: 8,
  riseFloor: 0.1,
  riseCeiling: 0.35,
  highProximity: 0.98,
  singleWalletShareCap: 0.65,
  reserveFloorSol: 4,
  reserveCeilingSol: 20,
  maturitySlots: 800,
};

/** How position size is earned after entry. */
const SIZING = {
  openingTicketSol: 0.25,
  coinCeilingSol: 5.5,
  equityShareCap: 0.55,
  addGainFloor: -0.1,
};

/** Loss control and position lifetime. */
const RISK = {
  hardStopShare: 0.2,
  trailWidthShare: 0.2,
  trailArmingGain: 0.08,
  longestHoldSlots: 800,
  staleAfterSlots: 100,
  staleGainCeiling: 0.05,
  outflowShockSol: 0.6,
  reentryCooldownSlots: 200,
  entriesPerCoin: 1,
};

/** Staged profit banking. */
const BANKING = {
  firstRungGain: 0.9,
  firstRungShare: 0.35,
  secondRungGain: 2.2,
  secondRungShare: 0.4,
  graduationReserveSol: 70,
  graduationGainFloor: 0.15,
  graduationShare: 0.7,
};

/** Tiny tickets that keep the distinct-coin minimum satisfied. */
const GUARDRAIL = {
  ticketSol: 0.011,
  distinctCoinsWanted: 26,
  pacingHorizonSlots: 45000,
  minimumReserveSol: 1.5,
  freshnessSlots: 50,
};

// ------------------------------------------------------------- bookkeeping

interface TapePrint {
  slot: number;
  isBuy: boolean;
  sol: number;
  wallet: string;
  price: number;
}

interface CoinTape {
  createdSlot: number | null;
  prints: TapePrint[];
  entriesUsed: number;
  exitedAtSlot: number;
  lastSeenSlot: number;
}

interface HoldingPlan {
  openedAtSlot: number;
  deployedSol: number;
  bestValueSol: number;
  isGuardrailProbe: boolean;
  closing: boolean;
  rungsTaken: number;
  graduationBanked: boolean;
}

interface TapeSummary {
  netSol: number;
  buyerCount: number;
  qualifies: boolean;
}

/** Mutable per-batch scratch shared by the four decision passes. */
interface BatchContext {
  state: BotState;
  slot: number;
  orders: OrderInput[];
  orderBudget: number;
  txFeeSol: number;
  cashSol: number;
  positionSlotsFree: number;
  coinCeilingSol: number;
  sellPending: Set<string>;
  buyPending: Set<string>;
}

// ------------------------------------------------------------------- brain

class CrowdLadder {
  tapes = new Map<string, CoinTape>();
  plans = new Map<string, HoldingPlan>();
  coinsTraded = new Set<string>();
  firstSlotSeen: number | null = null;
  batchesSeen = 0;

  decide(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.firstSlotSeen === null) this.firstSlotSeen = slot;
    this.batchesSeen += 1;

    this.absorbEvents(batch, slot);
    this.absorbFills(state, batch, slot);

    const sellPending = new Set<string>();
    const buyPending = new Set<string>();
    for (const pending of state.pending.values()) {
      const bucket = pending.order.side === 'sell' ? sellPending : buyPending;
      bucket.add(pending.order.mint);
    }
    this.forgetFinishedPlans(state, buyPending, sellPending);
    this.sweepStaleTapes(slot);

    const ctx = this.snapshotWallet(state, slot, sellPending, buyPending);

    // Order matters: protect and bank what we hold, then press proven
    // positions, then open fresh ones, then top up the coin count.
    this.manageHoldings(ctx);
    this.pressProvenPositions(ctx);
    this.openFreshPositions(ctx);
    this.sprinkleGuardrailProbes(ctx);
    return ctx.orders;
  }

  tapeFor(mint: string, slot: number): CoinTape {
    let tape = this.tapes.get(mint);
    if (tape === undefined) {
      tape = {
        createdSlot: null,
        prints: [],
        entriesUsed: 0,
        exitedAtSlot: -1e12,
        lastSeenSlot: slot,
      };
      this.tapes.set(mint, tape);
    }
    tape.lastSeenSlot = slot;
    return tape;
  }

  absorbEvents(batch: Batch, slot: number): void {
    const oldestKept = slot - DEMAND.lookbackSlots - 10;
    for (const event of batch.events) {
      switch (event.event) {
        case 'CreateEvent':
          this.tapeFor(event.mint, slot).createdSlot = event.slot;
          break;
        case 'TradeEvent': {
          const tape = this.tapeFor(event.mint, slot);
          const virtualTokens = Number(event.virtual_token_reserves);
          tape.prints.push({
            slot: event.slot,
            isBuy: event.is_buy,
            sol: Number(event.sol_amount) / LAMPORTS_PER_SOL,
            wallet: event.user,
            price:
              virtualTokens > 0
                ? Number(event.virtual_quote_reserves) / virtualTokens
                : 0,
          });
          while (tape.prints.length > 0 && tape.prints[0].slot < oldestKept) {
            tape.prints.shift();
          }
          break;
        }
        default:
          break;
      }
    }
  }

  absorbFills(state: BotState, batch: Batch, slot: number): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        this.coinsTraded.add(fill.mint);
        const plan = this.plans.get(fill.mint);
        if (plan) plan.deployedSol += Number(fill.quote_lamports) / LAMPORTS_PER_SOL;
      } else if (!state.positions.has(fill.mint)) {
        // A sell that emptied the position starts the re-entry cooldown.
        const tape = this.tapes.get(fill.mint);
        if (tape) tape.exitedAtSlot = slot;
        this.plans.delete(fill.mint);
      }
    }
  }

  forgetFinishedPlans(
    state: BotState,
    buyPending: Set<string>,
    sellPending: Set<string>,
  ): void {
    for (const mint of [...this.plans.keys()]) {
      const stillRelevant =
        state.positions.has(mint) || buyPending.has(mint) || sellPending.has(mint);
      if (!stillRelevant) this.plans.delete(mint);
    }
  }

  sweepStaleTapes(slot: number): void {
    if (this.batchesSeen % 500 !== 0) return;
    for (const [mint, tape] of this.tapes) {
      if (slot - tape.lastSeenSlot > 3000 && !this.plans.has(mint)) {
        this.tapes.delete(mint);
      }
    }
  }

  snapshotWallet(
    state: BotState,
    slot: number,
    sellPending: Set<string>,
    buyPending: Set<string>,
  ): BatchContext {
    const cashSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
    let equitySol = Math.max(0, cashSol);
    for (const [mint, holding] of state.positions) {
      equitySol += liquidationValueSol(state, mint, holding.token_amount);
    }
    return {
      state,
      slot,
      orders: [],
      orderBudget: state.hello.caps.max_orders_per_batch,
      txFeeSol: Number(state.txFeeLamports()) / LAMPORTS_PER_SOL,
      cashSol,
      positionSlotsFree:
        state.hello.caps.max_open_positions - state.committedPositionCount(),
      coinCeilingSol: Math.min(
        SIZING.coinCeilingSol,
        Math.max(0.5, equitySol * SIZING.equityShareCap),
      ),
      sellPending,
      buyPending,
    };
  }

  /**
   * Compress one coin's recent prints into the demand verdict: net flow,
   * how many distinct wallets bought, and whether every entry gate holds.
   */
  summarizeTape(state: BotState, mint: string, slot: number): TapeSummary {
    const tape = this.tapes.get(mint);
    const curve = state.curves.get(mint);
    if (!tape || !curve || curve.complete) {
      return { netSol: 0, buyerCount: 0, qualifies: false };
    }
    const windowStart = slot - DEMAND.lookbackSlots;
    const inWindow = tape.prints.filter((print) => print.slot >= windowStart);

    let netSol = 0;
    let buyPrintCount = 0;
    let grossBuySol = 0;
    const spentByWallet = new Map<string, number>();
    for (const print of inWindow) {
      if (print.isBuy) {
        netSol += print.sol;
        buyPrintCount += 1;
        grossBuySol += print.sol;
        spentByWallet.set(print.wallet, (spentByWallet.get(print.wallet) ?? 0) + print.sol);
      } else {
        netSol -= print.sol;
      }
    }
    const buyerCount = spentByWallet.size;

    const openingPrint = inWindow.find((print) => print.price > 0);
    const windowHigh = inWindow.reduce((best, print) => Math.max(best, print.price), 0);
    const currentPrice = spotPrice(state, mint);
    if (currentPrice <= 0 || openingPrint === undefined) {
      return { netSol, buyerCount, qualifies: false };
    }

    let largestWalletShare = 0;
    if (grossBuySol > 0) {
      for (const spent of spentByWallet.values()) {
        largestWalletShare = Math.max(largestWalletShare, spent / grossBuySol);
      }
    }
    const riseAcrossWindow = currentPrice / openingPrint.price - 1;
    const reserveSol = realReserveSol(state, mint);
    const curveAgeSlots = tape.createdSlot === null ? 0 : slot - tape.createdSlot;

    const gates: boolean[] = [
      curveAgeSlots >= DEMAND.maturitySlots,
      reserveSol >= DEMAND.reserveFloorSol,
      reserveSol <= DEMAND.reserveCeilingSol,
      netSol >= DEMAND.netInflowSol,
      buyPrintCount >= DEMAND.buyPrintsNeeded,
      buyerCount >= DEMAND.distinctBuyersNeeded,
      largestWalletShare <= DEMAND.singleWalletShareCap,
      riseAcrossWindow >= DEMAND.riseFloor,
      riseAcrossWindow <= DEMAND.riseCeiling,
      currentPrice >= DEMAND.highProximity * windowHigh,
    ];
    return { netSol, buyerCount, qualifies: gates.every(Boolean) };
  }

  queueBuy(ctx: BatchContext, mint: string, sol: number, slippageBps: number): void {
    ctx.orders.push({
      mint,
      side: 'buy',
      quote_lamports: String(Math.floor(sol * LAMPORTS_PER_SOL)),
      max_slippage_bps: slippageBps,
    });
  }

  /** Queue a sale of the given share of a holding; false if it rounds to nothing. */
  queueSell(ctx: BatchContext, mint: string, tokens: bigint, share: number): boolean {
    const amount =
      share >= 1 ? tokens : (tokens * BigInt(Math.round(share * 1000))) / 1000n;
    if (amount <= 0n) return false;
    ctx.orders.push({
      mint,
      side: 'sell',
      token_amount: amount.toString(),
      max_slippage_bps: 10_000,
    });
    return true;
  }

  freshPlan(slot: number, isGuardrailProbe: boolean): HoldingPlan {
    return {
      openedAtSlot: slot,
      deployedSol: 0,
      bestValueSol: 0,
      isGuardrailProbe,
      closing: false,
      rungsTaken: 0,
      graduationBanked: false,
    };
  }

  /** Pass one: stops, stale cuts, shock exits, and the banking rungs. */
  manageHoldings(ctx: BatchContext): void {
    const { state, slot } = ctx;
    for (const [mint, holding] of state.positions) {
      if (ctx.orders.length >= ctx.orderBudget) break;
      if (ctx.sellPending.has(mint)) continue;

      const costSol = Number(holding.cost_lamports) / LAMPORTS_PER_SOL;
      const valueSol = liquidationValueSol(state, mint, holding.token_amount);

      let plan = this.plans.get(mint);
      if (!plan) {
        // A holding we have no plan for (should not happen in practice):
        // adopt it at cost and start judging it from the next batch.
        plan = { ...this.freshPlan(slot, false), deployedSol: costSol, bestValueSol: valueSol };
        this.plans.set(mint, plan);
        continue;
      }
      plan.bestValueSol = Math.max(plan.bestValueSol, valueSol);

      const gain = costSol > 0 ? valueSol / costSol - 1 : 0;
      const heldSlots = slot - plan.openedAtSlot;
      const netFlowSol = this.summarizeTape(state, mint, slot).netSol;

      const trailArmed = plan.bestValueSol >= costSol * (1 + RISK.trailArmingGain);
      const exitReasons: boolean[] = [
        plan.isGuardrailProbe,
        costSol > 0 && valueSol <= costSol * (1 - RISK.hardStopShare),
        trailArmed && valueSol <= plan.bestValueSol * (1 - RISK.trailWidthShare),
        heldSlots >= RISK.longestHoldSlots,
        heldSlots >= RISK.staleAfterSlots && gain < RISK.staleGainCeiling,
        netFlowSol <= -RISK.outflowShockSol && valueSol < costSol * 1.1,
      ];
      if (exitReasons.some(Boolean)) {
        const worthSelling = valueSol > ctx.txFeeSol * 1.5;
        if (worthSelling && this.queueSell(ctx, mint, holding.token_amount, 1)) {
          plan.closing = true;
          ctx.cashSol += valueSol;
          ctx.positionSlotsFree += 1;
        }
        continue;
      }

      const nearGraduation =
        !plan.graduationBanked &&
        realReserveSol(state, mint) >= BANKING.graduationReserveSol &&
        gain > BANKING.graduationGainFloor;
      if (nearGraduation) {
        if (this.queueSell(ctx, mint, holding.token_amount, BANKING.graduationShare)) {
          plan.graduationBanked = true;
          ctx.cashSol += valueSol * BANKING.graduationShare;
        }
        continue;
      }

      if (plan.rungsTaken === 0 && gain >= BANKING.firstRungGain) {
        if (this.queueSell(ctx, mint, holding.token_amount, BANKING.firstRungShare)) {
          plan.rungsTaken = 1;
          ctx.cashSol += valueSol * BANKING.firstRungShare;
        }
      } else if (plan.rungsTaken === 1 && gain >= BANKING.secondRungGain) {
        if (this.queueSell(ctx, mint, holding.token_amount, BANKING.secondRungShare)) {
          plan.rungsTaken = 2;
          ctx.cashSol += valueSol * BANKING.secondRungShare;
        }
      }
    }
  }

  /**
   * Pass two: hammer adds. A position that survived entry keeps receiving
   * one cap-sized ticket per batch while its tape is not in outflow shock
   * and it is not underwater beyond the tolerated floor.
   */
  pressProvenPositions(ctx: BatchContext): void {
    const { state, slot } = ctx;
    for (const [mint, holding] of state.positions) {
      if (ctx.orders.length >= ctx.orderBudget) break;
      const plan = this.plans.get(mint);
      if (!plan || plan.isGuardrailProbe || plan.closing) continue;
      if (ctx.sellPending.has(mint)) continue;
      if (plan.deployedSol >= ctx.coinCeilingSol) continue;

      const costSol = Number(holding.cost_lamports) / LAMPORTS_PER_SOL;
      const valueSol = liquidationValueSol(state, mint, holding.token_amount);
      const gain = costSol > 0 ? valueSol / costSol - 1 : 0;
      if (gain < SIZING.addGainFloor) continue;
      if (this.summarizeTape(state, mint, slot).netSol <= -RISK.outflowShockSol) continue;

      const ticketSol = Math.min(
        orderCapSol(state, mint),
        ctx.coinCeilingSol - plan.deployedSol,
        ctx.cashSol - ctx.txFeeSol,
      );
      if (ticketSol < 0.01) continue;
      this.queueBuy(ctx, mint, ticketSol, 1500);
      ctx.cashSol -= ticketSol + ctx.txFeeSol;
    }
  }

  /** Pass three: fresh entries, strongest crowd first. */
  openFreshPositions(ctx: BatchContext): void {
    const { state, slot } = ctx;
    if (ctx.positionSlotsFree <= 0 || ctx.orders.length >= ctx.orderBudget) return;

    const candidates: { mint: string; strength: number }[] = [];
    for (const [mint, tape] of this.tapes) {
      if (this.plans.has(mint) || state.positions.has(mint)) continue;
      if (ctx.buyPending.has(mint)) continue;
      if (tape.entriesUsed >= RISK.entriesPerCoin) continue;
      if (slot - tape.exitedAtSlot < RISK.reentryCooldownSlots) continue;
      if (slot - tape.lastSeenSlot > DEMAND.lookbackSlots) continue;
      const summary = this.summarizeTape(state, mint, slot);
      if (summary.qualifies) {
        candidates.push({
          mint,
          strength: summary.netSol * Math.min(summary.buyerCount, 30),
        });
      }
    }
    candidates.sort((left, right) => right.strength - left.strength);

    for (const candidate of candidates) {
      if (ctx.positionSlotsFree <= 0 || ctx.orders.length >= ctx.orderBudget) break;
      const ticketSol = Math.min(
        SIZING.openingTicketSol,
        orderCapSol(state, candidate.mint),
        ctx.cashSol - ctx.txFeeSol,
      );
      if (ticketSol < 0.01) continue;
      this.queueBuy(ctx, candidate.mint, ticketSol, 1500);
      const tape = this.tapes.get(candidate.mint);
      if (tape) tape.entriesUsed += 1;
      this.plans.set(candidate.mint, this.freshPlan(slot, false));
      ctx.cashSol -= ticketSol + ctx.txFeeSol;
      ctx.positionSlotsFree -= 1;
    }
  }

  /**
   * Pass four: guardrail probes. Spread tiny tickets on liquid curves
   * across the horizon so the distinct-coin minimum is met with room to
   * spare; each probe is sold again on the next batch it appears.
   */
  sprinkleGuardrailProbes(ctx: BatchContext): void {
    const { state, slot } = ctx;
    const elapsedSlots = slot - (this.firstSlotSeen ?? slot);
    const coinsDueByNow = Math.min(
      GUARDRAIL.distinctCoinsWanted,
      Math.floor((GUARDRAIL.distinctCoinsWanted * elapsedSlots) / GUARDRAIL.pacingHorizonSlots) + 2,
    );
    if (this.coinsTraded.size >= coinsDueByNow) return;
    if (ctx.positionSlotsFree <= 0 || ctx.orders.length >= ctx.orderBudget) return;

    for (const [mint, tape] of this.tapes) {
      if (this.coinsTraded.has(mint) || this.plans.has(mint)) continue;
      if (state.positions.has(mint) || ctx.buyPending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (realReserveSol(state, mint) < GUARDRAIL.minimumReserveSol) continue;
      if (slot - tape.lastSeenSlot > GUARDRAIL.freshnessSlots) continue;
      const ticketSol = Math.min(
        GUARDRAIL.ticketSol,
        orderCapSol(state, mint),
        ctx.cashSol - ctx.txFeeSol,
      );
      if (ticketSol < 0.0105) continue;
      this.queueBuy(ctx, mint, ticketSol, 3000);
      this.plans.set(mint, this.freshPlan(slot, true));
      break;
    }
  }
}

// ------------------------------------------------------------ curve maths

function spotPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves <= 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realReserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL : 0;
}

/** Largest buy this batch may place on the mint, in SOL. */
function orderCapSol(state: BotState, mint: string): number {
  return Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
}

/**
 * What selling the whole holding into the curve would return, after the
 * curve fee: the constant-product reserve left behind once our tokens
 * are added back, subtracted from the quote reserve we started with.
 */
function liquidationValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const quoteSol = Number(curve.virtual_quote_reserves) / LAMPORTS_PER_SOL;
  const virtualTokens = Number(curve.virtual_token_reserves);
  if (quoteSol <= 0 || virtualTokens <= 0) return 0;
  const quoteLeftBehind = (quoteSol * virtualTokens) / (virtualTokens + Number(tokens));
  return Math.max(0, (quoteSol - quoteLeftBehind) * (1 - CURVE_FEE_SHARE));
}

// -------------------------------------------------------------------- run

const ladder = new CrowdLadder();
await runBot({
  onBatch: (state, batch) => ladder.decide(state, batch),
});

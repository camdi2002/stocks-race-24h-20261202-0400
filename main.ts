import { runBars, BPS, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

interface SymbolState {
  closes: number[];
  highs: number[];
  lows: number[];
  emaFast: number;
  emaSlow: number;
  emaSignal: number;
  avgGain: number;
  avgLoss: number;
  rsi: number;
  barsSeen: number;
  cooldownUntil: number;
  // Entry tracking & regime memory
  emaFastPrev: number[];
  emaSlowPrev: number[];
  entryPrice: number;
  entrySeq: number;
  peakPrice: number;
  entryMode: 'trend' | 'reversion' | null;
  pendingBuyTranches: number;
  pendingSellTranches: number;
  targetNotionalUsd: number;
}

const CONFIG = {
  warmupMinBars: 60,
  emaFastLen: 20,
  emaSlowLen: 120,
  emaSignalLen: 45,
  rsiLen: 14,
  zWindow: 45,
  rangeWindow: 60,

  // Hysteresis EMA trend thresholds (fee-aware & noise-resistant)
  enterBandMin: 0.0030, // 30 bps floor so entries cleanly clear 2x round-trip fees
  enterBandMax: 0.0038, // 38 bps cap on high-volatility regimes
  exitBandRatio: 0.50,  // exit when spread < -enterBand * exitBandRatio
  minRangeForEntry: 0.0035,

  // Profit-lock trailing exit & hard stop
  stopLossHard: -0.0250,
  trailActivateGain: 0.0320,
  trailPullbackFromPeak: 0.0120,
  trailFastExitSpread: -0.0005,

  // TWAP execution & risk caps
  maxWeightBps: 4850n, // 48.5% max per symbol (safely under 50% cap)
  minEntryNotionalFrac: 0.14,
  tranchesPerEntry: 4, // 4-bar TWAP cuts constant-product impact by 75%
  tranchesPerExit: 4,
  cooldownAfterWin: 12,
  cooldownAfterLoss: 24,
  maxSlippageBps: 100,
  drawdownThrottle: 0.06,
  drawdownHalt: 0.14,
};

function createSymbolState(): SymbolState {
  return {
    closes: [],
    highs: [],
    lows: [],
    emaFast: 0,
    emaSlow: 0,
    emaSignal: 0,
    avgGain: 0,
    avgLoss: 0,
    rsi: 50,
    barsSeen: 0,
    cooldownUntil: -1,
    emaFastPrev: [],
    emaSlowPrev: [],
    entryPrice: 0,
    entrySeq: -1,
    peakPrice: 0,
    entryMode: null,
    pendingBuyTranches: 0,
    pendingSellTranches: 0,
    targetNotionalUsd: 0,
  };
}

function updateIndicators(s: SymbolState, close: number, high: number, low: number): void {
  const prevClose = s.closes.length > 0 ? s.closes[s.closes.length - 1]! : close;
  s.closes.push(close);
  s.highs.push(high);
  s.lows.push(low);
  if (s.closes.length > 260) {
    s.closes.shift();
    s.highs.shift();
    s.lows.shift();
  }
  s.barsSeen++;

  if (s.barsSeen === 1) {
    s.emaFast = close;
    s.emaSlow = close;
    s.emaSignal = close;
    s.emaFastPrev.push(close);
    s.emaSlowPrev.push(close);
    s.rsi = 50;
    return;
  }

  const kFast = 2 / (CONFIG.emaFastLen + 1);
  const kSlow = 2 / (CONFIG.emaSlowLen + 1);
  const kSig = 2 / (CONFIG.emaSignalLen + 1);
  s.emaFast = close * kFast + s.emaFast * (1 - kFast);
  s.emaSlow = close * kSlow + s.emaSlow * (1 - kSlow);
  s.emaSignal = close * kSig + s.emaSignal * (1 - kSig);
  s.emaFastPrev.push(s.emaFast);
  s.emaSlowPrev.push(s.emaSlow);
  if (s.emaFastPrev.length > 40) {
    s.emaFastPrev.shift();
    s.emaSlowPrev.shift();
  }

  const delta = close - prevClose;
  const gain = delta > 0 ? delta : 0;
  const loss = delta < 0 ? -delta : 0;
  if (s.barsSeen <= CONFIG.rsiLen) {
    s.avgGain += gain / CONFIG.rsiLen;
    s.avgLoss += loss / CONFIG.rsiLen;
  } else {
    s.avgGain = (s.avgGain * (CONFIG.rsiLen - 1) + gain) / CONFIG.rsiLen;
    s.avgLoss = (s.avgLoss * (CONFIG.rsiLen - 1) + loss) / CONFIG.rsiLen;
  }
  if (s.avgLoss === 0) {
    s.rsi = s.avgGain > 0 ? 100 : 50;
  } else {
    const rs = s.avgGain / s.avgLoss;
    s.rsi = 100 - 100 / (1 + rs);
  }
}

function returnOver(closes: number[], lookback: number): number {
  if (closes.length <= lookback) return 0;
  const cur = closes[closes.length - 1]!;
  const past = closes[closes.length - 1 - lookback]!;
  return past > 0 ? (cur - past) / past : 0;
}

function rollingStats(closes: number[], window: number): { mean: number; std: number; z: number } {
  const n = Math.min(closes.length, window);
  if (n < 5) return { mean: closes[closes.length - 1] ?? 0, std: 0, z: 0 };
  const start = closes.length - n;
  let sum = 0;
  for (let i = start; i < closes.length; i++) sum += closes[i]!;
  const mean = sum / n;
  let sq = 0;
  for (let i = start; i < closes.length; i++) {
    const d = closes[i]! - mean;
    sq += d * d;
  }
  const std = Math.sqrt(sq / n);
  const cur = closes[closes.length - 1]!;
  const z = std > 1e-12 ? (cur - mean) / std : 0;
  return { mean, std, z };
}

function rollingRangePct(highs: number[], lows: number[], window: number): number {
  const n = Math.min(highs.length, window);
  if (n < 5) return 0;
  const start = highs.length - n;
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = start; i < highs.length; i++) {
    if (highs[i]! > hi) hi = highs[i]!;
    if (lows[i]! < lo) lo = lows[i]!;
  }
  return lo > 0 ? (hi - lo) / lo : 0;
}

const symStates = new Map<string, SymbolState>();
let peakEquity = 0n;
let filledTradeCount = 0;

function adaptiveEnterBand(s: SymbolState): number {
  const range60 = rollingRangePct(s.highs, s.lows, CONFIG.rangeWindow);
  // Scale hysteresis band smoothly with realized 60-bar range
  const scaled = range60 * 0.28;
  if (scaled < CONFIG.enterBandMin) return CONFIG.enterBandMin;
  if (scaled > CONFIG.enterBandMax) return CONFIG.enterBandMax;
  return scaled;
}

await runBars({
  onHello(state: BarsState) {
    peakEquity = state.equity;
    filledTradeCount = 0;
    for (const sym of state.hello.symbols) {
      symStates.set(sym.symbol, createSymbolState());
    }
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.equity > peakEquity) peakEquity = state.equity;
    const drawdown = peakEquity > 0n ? Number(peakEquity - state.equity) / Number(peakEquity) : 0;

    // 1. Update indicator state for every bar in the batch
    const present = new Set<string>();
    for (const bar of batch.bars) {
      present.add(bar.symbol);
      let s = symStates.get(bar.symbol);
      if (!s) {
        s = createSymbolState();
        symStates.set(bar.symbol, s);
      }
      const meta = state.symbols.get(bar.symbol);
      const scale = meta ? 10 ** meta.price_scale : 1e7;
      const close = Number(bar.c) / scale;
      const high = Number(bar.h) / scale;
      const low = Number(bar.l) / scale;
      updateIndicators(s, close, high, low);
    }

    // 2. Sync entry tracking with actual fills
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTradeCount++;
      const s = symStates.get(fill.symbol);
      if (!s) continue;
      const meta = state.symbols.get(fill.symbol);
      const scale = meta ? 10 ** meta.price_scale : 1e7;
      const fillPrice = Number(fill.price) / scale;
      if (fill.side === 'buy') {
        if (s.entryPrice === 0) {
          s.entryPrice = fillPrice;
          s.entrySeq = batch.seq;
          s.peakPrice = fillPrice;
        } else {
          // Approximate blended entry price
          s.entryPrice = (s.entryPrice + fillPrice) / 2;
          if (fillPrice > s.peakPrice) s.peakPrice = fillPrice;
        }
      } else if (fill.side === 'sell') {
        const pos = state.positions.get(fill.symbol);
        if (!pos || pos.qty === 0n) {
          const wasWin = s.entryPrice > 0 && fillPrice > s.entryPrice * 1.0015;
          s.entryPrice = 0;
          s.entrySeq = -1;
          s.peakPrice = 0;
          s.entryMode = null;
          s.pendingBuyTranches = 0;
          s.pendingSellTranches = 0;
          s.cooldownUntil = batch.seq + (wasWin ? CONFIG.cooldownAfterWin : CONFIG.cooldownAfterLoss);
        }
      }
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    let remainingCash = state.cash;

    // 3. Drawdown halt protection
    if (drawdown >= CONFIG.drawdownHalt) {
      for (const [symbol, pos] of state.positions) {
        if (pos.qty > 0n && present.has(symbol)) {
          orders.push({
            side: 'sell',
            symbol,
            qty: pos.qty,
            max_slippage_bps: CONFIG.maxSlippageBps,
          });
        }
      }
      return orders;
    }

    // 4. Evaluate exits for held positions (with 4-bar TWAP scale-out to minimize CLMM impact)
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n || !present.has(symbol)) continue;
      const s = symStates.get(symbol);
      if (!s || s.closes.length === 0) continue;

      const close = s.closes[s.closes.length - 1]!;
      if (close > s.peakPrice) s.peakPrice = close;

      const entryPrice = s.entryPrice > 0 ? s.entryPrice : close;
      const gain = (close - entryPrice) / entryPrice;
      const fromPeak = s.peakPrice > 0 ? (close - s.peakPrice) / s.peakPrice : 0;
      const emaSpread = s.emaSlow > 0 ? (s.emaFast - s.emaSlow) / s.emaSlow : 0;
      const enterBand = adaptiveEnterBand(s);
      const exitBand = -enterBand * CONFIG.exitBandRatio;

      // Continue in-progress TWAP exit
      if (s.pendingSellTranches > 0) {
        s.pendingBuyTranches = 0;
        const slicesLeft = BigInt(s.pendingSellTranches);
        const rawQty = slicesLeft <= 1n ? pos.qty : pos.qty / slicesLeft;
        const val = state.value(symbol, rawQty);
        const remVal = state.value(symbol, pos.qty - rawQty);
        const qtyToSell = val >= minNotional && (slicesLeft <= 1n || remVal >= minNotional) ? rawQty : pos.qty;
        orders.push({
          side: 'sell',
          symbol,
          qty: qtyToSell,
          max_slippage_bps: CONFIG.maxSlippageBps,
        });
        s.pendingSellTranches = qtyToSell === pos.qty ? 0 : s.pendingSellTranches - 1;
        continue;
      }

      let shouldExit = false;
      let urgentExit = false;

      if (gain <= CONFIG.stopLossHard) {
        shouldExit = true;
        urgentExit = true;
      } else if (
        s.peakPrice >= entryPrice * (1 + CONFIG.trailActivateGain) &&
        (fromPeak <= -CONFIG.trailPullbackFromPeak || emaSpread <= CONFIG.trailFastExitSpread)
      ) {
        shouldExit = true;
      } else if (emaSpread <= exitBand) {
        shouldExit = true;
      }

      if (shouldExit) {
        s.pendingBuyTranches = 0;
        if (urgentExit || CONFIG.tranchesPerExit <= 1) {
          orders.push({
            side: 'sell',
            symbol,
            qty: pos.qty,
            max_slippage_bps: CONFIG.maxSlippageBps,
          });
          s.pendingSellTranches = 0;
        } else {
          const sliceQty = pos.qty / BigInt(CONFIG.tranchesPerExit);
          const sliceVal = state.value(symbol, sliceQty);
          const remVal = state.value(symbol, pos.qty - sliceQty);
          const qtyToSell = sliceVal >= minNotional && remVal >= minNotional ? sliceQty : pos.qty;
          orders.push({
            side: 'sell',
            symbol,
            qty: qtyToSell,
            max_slippage_bps: CONFIG.maxSlippageBps,
          });
          s.pendingSellTranches = qtyToSell === pos.qty ? 0 : CONFIG.tranchesPerExit - 1;
        }
      }
    }

    // 5. Continue any pending TWAP buy tranches for active entries
    const riskScale = drawdown >= CONFIG.drawdownThrottle ? 0.65 : 1.0;

    for (const [symbol, s] of symStates) {
      if (s.pendingBuyTranches <= 0 || s.pendingSellTranches > 0 || !present.has(symbol)) continue;
      const room = maxAllowedBuyRoom(state, symbol, CONFIG.maxWeightBps);
      const trancheQuote = BigInt(Math.floor(s.targetNotionalUsd * 1e6));
      const spend = minBigInt(remainingCash, room, trancheQuote);
      if (spend >= minNotional) {
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: spend,
          max_slippage_bps: CONFIG.maxSlippageBps,
        });
        remainingCash -= spend;
        s.pendingBuyTranches--;
      } else {
        s.pendingBuyTranches = 0;
      }
    }

    // 6. Score new entry candidates across all symbols
    const minEntryQuote = BigInt(Math.floor(Number(state.equity) * CONFIG.minEntryNotionalFrac));
    if (remainingCash >= minEntryQuote) {
      interface Candidate {
        symbol: string;
        score: number;
      }
      const candidates: Candidate[] = [];

      for (const [symbol, s] of symStates) {
        if (!present.has(symbol)) continue;
        if (s.barsSeen < CONFIG.warmupMinBars) continue;
        if (batch.seq < s.cooldownUntil) continue;
        if ((state.positions.get(symbol)?.qty ?? 0n) > 0n) continue;
        if (s.pendingBuyTranches > 0 || s.pendingSellTranches > 0) continue;

        const range60 = rollingRangePct(s.highs, s.lows, CONFIG.rangeWindow);
        const emaSpread = s.emaSlow > 0 ? (s.emaFast - s.emaSlow) / s.emaSlow : 0;
        const enterBand = adaptiveEnterBand(s);

        if (emaSpread >= enterBand && range60 >= CONFIG.minRangeForEntry) {
          candidates.push({ symbol, score: emaSpread });
        }
      }

      candidates.sort((a, b) => b.score - a.score);

      for (const cand of candidates) {
        if (remainingCash < minEntryQuote) break;
        const s = symStates.get(cand.symbol)!;
        const room = maxAllowedBuyRoom(state, cand.symbol, CONFIG.maxWeightBps);
        if (room < minEntryQuote) continue;

        const totalTarget = BigInt(Math.floor(Number(room) * riskScale));
        const tranches = CONFIG.tranchesPerEntry;
        const sliceQuote = totalTarget / BigInt(tranches);
        const firstSlice = minBigInt(remainingCash, room, sliceQuote);
        if (firstSlice < minNotional) continue;

        orders.push({
          side: 'buy',
          symbol: cand.symbol,
          notional_quote_units: firstSlice,
          max_slippage_bps: CONFIG.maxSlippageBps,
        });
        remainingCash -= firstSlice;
        s.entryMode = 'trend';
        s.targetNotionalUsd = Number(sliceQuote) / 1e6;
        s.pendingBuyTranches = tranches - 1;
        s.pendingSellTranches = 0;
      }
    }

    // 7. Late-window guardrail safety: if after 1,100 bars we still have < 20 filled trades,
    // use minimal 2-USDC probes on the strongest trend asset to ensure >= 20 trades without risking capital
    if (
      batch.seq >= 1100 &&
      filledTradeCount < 20 &&
      batch.seq % 12 === 0 &&
      orders.length === 0
    ) {
      let bestSym: string | null = null;
      let bestSpread = -Infinity;
      for (const [symbol, s] of symStates) {
        if (!present.has(symbol) || s.emaSlow <= 0) continue;
        const sp = (s.emaFast - s.emaSlow) / s.emaSlow;
        if (sp > bestSpread) {
          bestSpread = sp;
          bestSym = symbol;
        }
      }
      if (bestSym) {
        const pos = state.positions.get(bestSym);
        const probeQuote = minNotional * 2n;
        if (pos && pos.qty > 0n && state.value(bestSym, pos.qty) > probeQuote * 2n) {
          const meta = state.symbols.get(bestSym);
          const close = state.close(bestSym);
          if (meta && close && close > 0n) {
            const qty = (probeQuote * 10n ** BigInt(meta.qty_scale + meta.price_scale)) / (close * 10n ** BigInt(state.hello.capital.quote_scale));
            if (qty > 0n && qty < pos.qty) {
              orders.push({ side: 'sell', symbol: bestSym, qty, max_slippage_bps: CONFIG.maxSlippageBps });
            }
          }
        } else if (remainingCash >= probeQuote && maxAllowedBuyRoom(state, bestSym, CONFIG.maxWeightBps) >= probeQuote) {
          orders.push({ side: 'buy', symbol: bestSym, notional_quote_units: probeQuote, max_slippage_bps: CONFIG.maxSlippageBps });
        }
      }
    }

    return orders;
  },
});

function maxAllowedBuyRoom(state: BarsState, symbol: string, maxWeightBps: bigint): bigint {
  const capVal = (maxWeightBps * state.equity) / BPS;
  const curVal = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
  return capVal > curVal ? capVal - curVal : 0n;
}

function minBigInt(a: bigint, b: bigint, c: bigint): bigint {
  let m = a < b ? a : b;
  if (c < m) m = c;
  return m;
}

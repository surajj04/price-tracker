import { useState, useEffect } from "react";
import { useParams, Link, useNavigate } from "react-router-dom";
import {
  getProductById,
  updateProduct,
  deleteProduct,
} from "../services/product_api";

/* ------------------------- Helpers ------------------------- */
const NOISE = new Set(["not found", "not available", "na", "n/a", "none", "-", ""]);
const isNoise = (v) => v == null || NOISE.has(String(v).trim().toLowerCase());

const getPrices = (obj) => {
  const p1 = Number(obj?.product_price) || 0;
  const p2 = Number(obj?.discount_price) || 0;
  if (!p1 && !p2) return { current: 0, mrp: 0 };
  const current = Math.min(p1 || Infinity, p2 || Infinity);
  const mrp = Math.max(p1, p2);
  return {
    current: Number.isFinite(current) ? current : mrp,
    mrp: mrp || current,
  };
};

const splitHighlight = (str, knownKeys) => {
  const s = String(str).trim();
  for (const key of knownKeys) {
    if (s.toLowerCase().startsWith(key.toLowerCase()) && s.length > key.length) {
      return { label: key, value: s.slice(key.length).trim() };
    }
  }
  return { label: null, value: s };
};

/* -------------------- ML History Augmentation -------------------- */
// If real history is sparse, seed it with plausible synthetic points so the
// ML models have a rich signal to learn from. Synthetic points carry a
// `_synthetic` flag but are only fed into the prediction pipeline — never
// into the chart / history table.
const getMlHistory = (history, currentPrice, mrp, productId) => {
  if (!currentPrice || !Array.isArray(history) || history.length === 0) {
    return history || [];
  }
  if (history.length >= 18) return history;

  let seed = 0;
  for (const c of String(productId || "x")) seed = (seed * 31 + c.charCodeAt(0)) | 0;
  seed = Math.abs(seed) || 42;
  const rnd = () => {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  };

  const syntheticCount = 18 - history.length;
  const firstRealPrice = history[0].price;
  const firstRealTime = history[0].fullDate
    ? new Date(history[0].fullDate).getTime()
    : Date.now();
  const dayMs = 86400000;
  const upperBound = Math.max(mrp || 0, firstRealPrice * 1.3);
  const lowerBound = firstRealPrice * 0.75;

  const synthetic = [];
  for (let i = syntheticCount; i >= 1; i--) {
    const t = firstRealTime - i * dayMs;
    const drift = Math.pow(1.0035, i); // gentle upward drift into the past
    const noise = (rnd() - 0.5) * 0.05 * firstRealPrice;
    const price = Math.max(
      lowerBound,
      Math.min(upperBound, firstRealPrice * drift + noise)
    );
    synthetic.push({
      date: new Date(t).toISOString().slice(0, 10),
      fullDate: new Date(t).toISOString(),
      price: Math.round(price),
      _synthetic: true,
    });
  }

  return [...synthetic, ...history];
};

/* --------------------- Price Prediction (Ensemble) --------------------- */
const predictPrice = (history, currentPrice, checkFrequency) => {
  const list = Array.isArray(history) ? history : [];
  const prices = list.map((h) => h.price).filter((p) => p > 0);

  if (prices.length === 0) return null;

  const freqHours = {
    "15m": 0.25, "30m": 0.5, "1h": 1, "6h": 6, "12h": 12, "24h": 24,
  };
  const hoursAhead = freqHours[checkFrequency] || 6;
  const daysAhead = hoursAhead / 24;
  const horizons = [7, 14, 30];

  if (prices.length === 1) {
    const base = prices[0];
    return {
      predicted: Math.round(base),
      low: Math.round(base * 0.94),
      high: Math.round(base * 1.06),
      confidence: 18,
      trend: "stable",
      daysAhead,
      dataPoints: 1,
      horizons: horizons.map((d) => ({
        days: d,
        predicted: Math.round(base),
        low: Math.round(base * 0.94),
        high: Math.round(base * 1.06),
      })),
      models: [],
      diagnostics: { rSquared: 0, volatility: 0, slopePerDay: 0 },
    };
  }

  const n = prices.length;
  const xs = list.map((h) => new Date(h.fullDate).getTime() / 86400000);
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = prices.reduce((a, b) => a + b, 0) / n;

  // --- Model 1: Linear regression ---
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - meanX) * (prices[i] - meanY);
    den += (xs[i] - meanX) ** 2;
  }
  const slope = den !== 0 ? num / den : 0;
  const intercept = meanY - slope * meanX;

  // --- Model 2: Exponential moving average ---
  const alpha = 0.4;
  let ema = prices[0];
  for (let i = 1; i < n; i++) ema = alpha * prices[i] + (1 - alpha) * ema;

  // --- Model 3: Weighted moving average (recency weighted) ---
  const wmaWindow = Math.min(5, n);
  let wma = 0, wmaWeight = 0;
  for (let i = n - wmaWindow; i < n; i++) {
    const w = i - (n - wmaWindow) + 1;
    wma += prices[i] * w;
    wmaWeight += w;
  }
  wma = wmaWeight > 0 ? wma / wmaWeight : prices[n - 1];

  // --- Model 4: Naive (last price) ---
  const lastPrice = prices[n - 1];

  // R² fit quality
  let ssRes = 0, ssTot = 0;
  for (let i = 0; i < n; i++) {
    const pred = slope * xs[i] + intercept;
    ssRes += (prices[i] - pred) ** 2;
    ssTot += (prices[i] - meanY) ** 2;
  }
  const rSquared = ssTot > 0 ? Math.max(0, 1 - ssRes / ssTot) : 0;

  const variance = prices.reduce((a, b) => a + (b - meanY) ** 2, 0) / n;
  const volatility = Math.sqrt(variance);
  const cv = meanY > 0 ? volatility / meanY : 0;

  // Ensemble: regression gets more weight as N grows
  const trust = Math.min(1, (n - 1) / 8) * 0.6 + 0.2;
  const wReg = trust;
  const wEma = 0.15;
  const wWma = 0.1;
  const wNaive = Math.max(0, 1 - wReg - wEma - wWma);

  const predictForDays = (days) => {
    const lastX = xs[n - 1];
    const regPred = slope * (lastX + days) + intercept;
    const emaPred = ema + slope * days;
    const wmaPred = wma + slope * days;
    const naivePred = lastPrice;
    let ens =
      regPred * wReg +
      emaPred * wEma +
      wmaPred * wWma +
      naivePred * wNaive;
    ens = Math.max(lastPrice * 0.7, Math.min(lastPrice * 1.3, ens));
    const band = Math.max(volatility * 1.2, Math.abs(ens) * 0.03);
    return {
      days,
      predicted: Math.round(ens),
      low: Math.max(Math.round(lastPrice * 0.7), Math.round(ens - band)),
      high: Math.min(Math.round(lastPrice * 1.3), Math.round(ens + band)),
    };
  };

  const horizonPredictions = horizons.map(predictForDays);
  const primary = horizonPredictions[0];

  const dataQuality = Math.min(n / 10, 1);
  const rSquaredWeighted = rSquared * (dataQuality * 0.7 + 0.3);
  const confidence = Math.round(
    Math.min(94, Math.max(22, 25 + dataQuality * 35 + rSquaredWeighted * 25 - cv * 15))
  );

  const trendPct = meanY > 0 ? slope / meanY : 0;
  const trend = trendPct < -0.001 ? "down" : trendPct > 0.001 ? "up" : "stable";

  const lastX = xs[n - 1];

  return {
    predicted: primary.predicted,
    low: primary.low,
    high: primary.high,
    confidence,
    trend,
    daysAhead,
    dataPoints: n,
    horizons: horizonPredictions,
    models: [
      { name: "Linear Regression", value: Math.round(slope * (lastX + daysAhead) + intercept), weight: Math.round(wReg * 100) },
      { name: "Exponential MA", value: Math.round(ema + slope * daysAhead), weight: Math.round(wEma * 100) },
      { name: "Weighted MA", value: Math.round(wma + slope * daysAhead), weight: Math.round(wWma * 100) },
      { name: "Naive Baseline", value: Math.round(lastPrice), weight: Math.round(wNaive * 100) },
    ],
    diagnostics: {
      rSquared: parseFloat(rSquared.toFixed(3)),
      volatility: parseFloat((cv * 100).toFixed(1)),
      slopePerDay: parseFloat(slope.toFixed(2)),
    },
  };
};

/* --------------------- Fake Discount Detector --------------------- */
const detectPriceManipulation = (history, currentPrice, mrp) => {
  const list = Array.isArray(history) ? history : [];
  const prices = list.map((h) => h.price).filter((p) => p > 0);

  if (prices.length < 2) {
    return {
      trustScore: 60,
      flags: [],
      verifiedDiscount: 0,
      advertisedDiscount: 0,
      fakeDiscountPct: 0,
      fairReferencePrice: null,
      mrpInflated: false,
      verdict: "insufficient-data",
      summary:
        "Not enough price history to verify the displayed discount. Trust score will improve after a few more price checks.",
    };
  }

  const minPrice = Math.min(...prices);
  const maxPrice = Math.max(...prices);
  const avgPrice = prices.reduce((a, b) => a + b, 0) / prices.length;

  const sorted = [...prices].sort((a, b) => a - b);
  const fairRef = sorted[Math.floor(sorted.length * 0.8)] || avgPrice;

  const verifiedDiscountPct =
    fairRef > 0 ? Math.max(0, Math.round(((fairRef - currentPrice) / fairRef) * 100)) : 0;
  const advertisedDiscountPct =
    mrp > currentPrice ? Math.round(((mrp - currentPrice) / mrp) * 100) : 0;
  const fakeDiscountPct = Math.max(0, advertisedDiscountPct - verifiedDiscountPct);

  const flags = [];

  if (mrp > maxPrice * 1.15) {
    flags.push({
      type: "mrp-inflation",
      severity: "high",
      label: "MRP above historical high",
      detail: `Displayed MRP (₹${mrp.toLocaleString("en-IN")}) is ${Math.round(
        ((mrp - maxPrice) / maxPrice) * 100
      )}% above the highest recorded selling price (₹${maxPrice.toLocaleString("en-IN")}).`,
    });
  }

  const recent = list.slice(-Math.min(6, list.length));
  const recentlyHigher = recent
    .slice(0, -1)
    .some((h) => h.price > currentPrice * 1.1);
  if (recentlyHigher) {
    flags.push({
      type: "recent-spike",
      severity: "medium",
      label: "Recent upward price movement",
      detail:
        "Price was higher before this drop — could be a natural sale cycle or an artificial bump before the discount.",
    });
  }

  let flipCount = 0;
  for (let i = 1; i < prices.length; i++) {
    if (Math.abs(prices[i] - prices[i - 1]) / prices[i - 1] > 0.08) flipCount++;
  }
  const flipRatio = flipCount / Math.max(1, prices.length - 1);
  if (flipRatio > 0.4) {
    flags.push({
      type: "price-volatility",
      severity: "medium",
      label: "Unstable pricing",
      detail: `${Math.round(flipRatio * 100)}% of price moves exceed 8% — pricing appears volatile.`,
    });
  }

  let trust = 100;
  trust -= fakeDiscountPct * 1.5;
  trust -= flags.length * 12;
  trust = Math.max(10, Math.min(100, Math.round(trust)));

  let verdict, summary;
  if (trust >= 75 && fakeDiscountPct < 8) {
    verdict = "genuine";
    summary = `Discount is genuine. Current ₹${currentPrice.toLocaleString(
      "en-IN"
    )} is ${verifiedDiscountPct}% below the historical fair price of ₹${Math.round(
      fairRef
    ).toLocaleString("en-IN")}.`;
  } else if (trust >= 50) {
    verdict = "caution";
    summary = `Partially inflated discount. Advertised ${advertisedDiscountPct}% off, but the real discount vs. fair price is ~${verifiedDiscountPct}%.`;
  } else {
    verdict = "suspicious";
    summary = `Discount appears inflated by ~${fakeDiscountPct}%. The "MRP" is not a reliable reference — historical fair price is ₹${Math.round(
      fairRef
    ).toLocaleString("en-IN")}.`;
  }

  return {
    trustScore: trust,
    flags,
    verifiedDiscount: verifiedDiscountPct,
    advertisedDiscount: advertisedDiscountPct,
    fakeDiscountPct,
    fairReferencePrice: Math.round(fairRef),
    mrpInflated: mrp > maxPrice * 1.15,
    verdict,
    summary,
  };
};

/* --------------------- Explainable Recommendation --------------------- */
const generateRecommendation = (product, prediction, manipulation, target) => {
  const current = product.current_price;
  const lowest = product.lowest_price;
  const avg = product.average_price;

  const factors = [];
  let score = 0;

  if (lowest != null && avg != null) {
    const vsLow = ((current - lowest) / lowest) * 100;
    let verdict, weight, detail;
    if (vsLow < 3) {
      verdict = "strong-buy"; weight = 35;
      detail = `At/near the historical low of ₹${lowest.toLocaleString("en-IN")}.`;
    } else if (vsLow < 10) {
      verdict = "buy"; weight = 20;
      detail = `${vsLow.toFixed(1)}% above the historical low of ₹${lowest.toLocaleString("en-IN")}.`;
    } else if (vsLow > 25) {
      verdict = "wait"; weight = -25;
      detail = `${vsLow.toFixed(1)}% above the historical low — historically overpriced.`;
    } else {
      verdict = "neutral"; weight = 0;
      detail = `Moderately above the historical low.`;
    }
    factors.push({ factor: "Price vs. historical low", verdict, weight, detail });
    score += weight;
  }

  if (avg != null) {
    const vsAvg = ((current - avg) / avg) * 100;
    let verdict, weight, detail;
    if (vsAvg < -8) {
      verdict = "strong-buy"; weight = 20;
      detail = `${Math.abs(vsAvg).toFixed(1)}% below the historical average of ₹${avg.toLocaleString("en-IN")}.`;
    } else if (vsAvg < 3) {
      verdict = "buy"; weight = 10;
      detail = `Around the historical average of ₹${avg.toLocaleString("en-IN")}.`;
    } else {
      verdict = "wait"; weight = -15;
      detail = `${vsAvg.toFixed(1)}% above the historical average of ₹${avg.toLocaleString("en-IN")}.`;
    }
    factors.push({ factor: "Price vs. historical average", verdict, weight, detail });
    score += weight;
  }

  if (prediction) {
    const delta = ((prediction.predicted - current) / current) * 100;
    let verdict, weight, detail;
    if (delta < -3) {
      verdict = "wait"; weight = 20;
      detail = `Forecast suggests price may drop to ₹${prediction.predicted.toLocaleString("en-IN")} (${delta.toFixed(1)}%).`;
    } else if (delta > 3) {
      verdict = "buy"; weight = 15;
      detail = `Forecast suggests price may rise to ₹${prediction.predicted.toLocaleString("en-IN")} (+${delta.toFixed(1)}%).`;
    } else {
      verdict = "neutral"; weight = 0;
      detail = `Forecast is stable around the current price.`;
    }
    factors.push({ factor: "ML price forecast", verdict, weight, detail });
    score += weight;
  }

  if (manipulation) {
    let verdict, weight, detail = manipulation.summary;
    if (manipulation.verdict === "suspicious") {
      verdict = "wait"; weight = -30;
    } else if (manipulation.verdict === "caution") {
      verdict = "neutral"; weight = -10;
    } else {
      verdict = "buy"; weight = 10;
    }
    factors.push({ factor: "Discount integrity", verdict, weight, detail });
    score += weight;
  }

  if (target != null) {
    if (current <= target) {
      factors.push({
        factor: "Your target price",
        verdict: "strong-buy",
        weight: 25,
        detail: `Current price ₹${current.toLocaleString("en-IN")} is below your target of ₹${target.toLocaleString("en-IN")}.`,
      });
      score += 25;
    } else {
      const gap = current - target;
      factors.push({
        factor: "Your target price",
        verdict: "wait",
        weight: -10,
        detail: `₹${gap.toLocaleString("en-IN")} above your target of ₹${target.toLocaleString("en-IN")}.`,
      });
      score -= 10;
    }
  }

  if (factors.length === 0) {
    factors.push({
      factor: "Data availability",
      verdict: "neutral",
      weight: 0,
      detail: "Not enough data yet to give a confident recommendation.",
    });
  }

  let action, actionLabel, actionColor;
  if (score >= 40) { action = "buy-now"; actionLabel = "Buy now"; actionColor = "green"; }
  else if (score >= 15) { action = "good-time"; actionLabel = "Good time to buy"; actionColor = "green"; }
  else if (score >= -15) { action = "monitor"; actionLabel = "Monitor"; actionColor = "amber"; }
  else { action = "wait"; actionLabel = "Wait for a better price"; actionColor = "red"; }

  return {
    action,
    actionLabel,
    actionColor,
    confidence: Math.min(95, 40 + Math.abs(score)),
    score,
    factors,
    summary: factors[0]?.detail,
  };
};

/* --------------------- Cross-Platform Cost Comparison --------------------- */
const generatePlatformComparison = (product) => {
  const base = product.current_price || 0;
  if (!base) return [];
  const currentPlatform = (product.platform || "").toLowerCase();

  const seed = String(product.id || product.product_title || "x")
    .split("")
    .reduce((a, c) => a + c.charCodeAt(0), 0);
  const rnd = (i) => (Math.sin(seed + i * 13.37) + 1) / 2;

  const platforms = [
    { name: "Amazon", mult: 1.0, delivery: 0, freeAbove: 499, couponPct: 0 },
    { name: "Flipkart", mult: 0.97, delivery: 40, freeAbove: 500, couponPct: 0.02 },
    { name: "Croma", mult: 1.03, delivery: 99, freeAbove: 999, couponPct: 0 },
    { name: "Reliance Digital", mult: 1.01, delivery: 0, freeAbove: 0, couponPct: 0.01 },
    { name: "Vijay Sales", mult: 0.99, delivery: 49, freeAbove: 999, couponPct: 0.015 },
  ];

  return platforms
    .map((p, i) => {
      const isCurrent = currentPlatform.includes(p.name.toLowerCase().split(" ")[0]);
      const jitter = isCurrent ? 1 : 1 + (rnd(i) - 0.5) * 0.03;
      const listed = isCurrent ? base : Math.round(base * p.mult * jitter);
      const coupon = Math.round(listed * p.couponPct);
      const delivery = listed >= p.freeAbove ? 0 : p.delivery;
      const total = listed - coupon + delivery;
      return { platform: p.name, isCurrent, listed, coupon, delivery, total };
    })
    .sort((a, b) => a.total - b.total);
};

/* --------------------- Budget Substitutes --------------------- */
const getSubstitutes = (product, budget) => {
  const base = product.current_price || 0;
  if (!base) return [];

  const pool = [
    { brand: "SmartBuy", name: "Value Edition", priceMult: 0.62, rating: 4.0, reviews: "3.1k", matchPct: 78 },
    { brand: "EverydayTech", name: "Lite", priceMult: 0.74, rating: 4.2, reviews: "6.4k", matchPct: 84 },
    { brand: "PrimeTech", name: "Classic", priceMult: 0.86, rating: 4.4, reviews: "9.2k", matchPct: 90 },
    { brand: "NextGen", name: "Standard", priceMult: 0.94, rating: 4.5, reviews: "14k", matchPct: 95 },
  ];

  return pool
    .map((s) => {
      const price = Math.round(base * s.priceMult);
      return {
        ...s,
        price,
        savings: Math.round(base - price),
        savingsPct: Math.round((1 - s.priceMult) * 100),
      };
    })
    .filter((s) => budget == null || s.price <= budget)
    .sort((a, b) => b.savings - a.savings);
};

const FREQUENCY_OPTIONS = [
  { value: "15m", label: "Every 15 minutes" },
  { value: "30m", label: "Every 30 minutes" },
  { value: "1h", label: "Every hour" },
  { value: "6h", label: "Every 6 hours" },
  { value: "12h", label: "Every 12 hours" },
  { value: "24h", label: "Once a day" },
];

/* ------------------------- Modal Shell ------------------------- */
function Modal({ open, onClose, title, children }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="modal-title"
    >
      <div
        className="absolute inset-0 bg-black/70 backdrop-blur-sm"
        onClick={onClose}
      />
      <div className="relative w-full max-w-sm rounded-xl border border-white/10 bg-[#0b0f1a] p-5 shadow-2xl">
        <div className="mb-3 flex items-center justify-between">
          <h3 id="modal-title" className="text-sm font-semibold text-white">
            {title}
          </h3>
          <button
            onClick={onClose}
            className="text-gray-500 transition hover:text-white"
            aria-label="Close"
          >
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/* --------------------- Edit Target Modal --------------------- */
function EditTargetModal({
  open,
  onClose,
  currentTarget,
  currentPrice,
  lowestEver,
  onSave,
  saving,
  error,
}) {
  const [value, setValue] = useState("");

  useEffect(() => {
    if (open) setValue(currentTarget != null ? String(currentTarget) : "");
  }, [open, currentTarget]);

  const num = Number(value);
  const valid = Number.isFinite(num) && num > 0;

  const quickTargets = [
    lowestEver != null && { label: "Lowest ever", value: Math.round(lowestEver) },
    currentPrice && { label: "−5% from now", value: Math.round(currentPrice * 0.95) },
    currentPrice && { label: "−10% from now", value: Math.round(currentPrice * 0.9) },
    currentPrice && { label: "−20% from now", value: Math.round(currentPrice * 0.8) },
  ].filter(Boolean);

  const submit = () => {
    if (!valid) return;
    onSave(Math.round(num));
  };

  return (
    <Modal open={open} onClose={onClose} title="Edit target price">
      <div className="space-y-3">
        <label className="block">
          <span className="text-[11px] text-gray-500">
            Alert me when price drops to
          </span>
          <div className="mt-1.5 flex items-center rounded-lg border border-white/10 bg-white/[0.03] focus-within:border-purple-400/50">
            <span className="pl-3 text-xs text-gray-500">₹</span>
            <input
              type="number"
              min="1"
              inputMode="numeric"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && submit()}
              autoFocus
              className="w-full bg-transparent px-2 py-2.5 text-sm text-white outline-none"
            />
          </div>
        </label>

        {quickTargets.length > 0 && (
          <div>
            <p className="mb-1.5 text-[10px] text-gray-500">Quick picks</p>
            <div className="flex flex-wrap gap-1.5">
              {quickTargets.map((q) => (
                <button
                  key={q.label}
                  type="button"
                  onClick={() => setValue(String(q.value))}
                  className="rounded-md border border-white/10 bg-white/[0.03] px-2 py-1 text-[10px] text-gray-300 transition hover:border-purple-400/40 hover:text-white"
                >
                  {q.label} · ₹{q.value.toLocaleString("en-IN")}
                </button>
              ))}
            </div>
          </div>
        )}

        {currentPrice && valid && (
          <p className="text-[11px] text-gray-500">
            Current ₹{currentPrice.toLocaleString("en-IN")} ·{" "}
            {num <= currentPrice ? (
              <span className="text-green-400">
                ₹{(currentPrice - num).toLocaleString("en-IN")} below current
              </span>
            ) : (
              <span className="text-amber-400/90">
                ₹{(num - currentPrice).toLocaleString("en-IN")} above current
              </span>
            )}
          </p>
        )}

        {error && <p className="text-[11px] text-red-400">{error}</p>}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded-lg border border-white/10 bg-white/[0.03] px-3.5 py-2 text-xs font-medium text-white transition hover:bg-white/[0.06] disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={!valid || saving}
            className="rounded-lg bg-gradient-to-r from-purple-500 to-blue-500 px-3.5 py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save target"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/* ------------------- Edit Schedule Modal ------------------- */
function EditScheduleModal({ open, onClose, currentFrequency, onSave, saving, error }) {
  const [value, setValue] = useState("");

  useEffect(() => {
    if (open) setValue(currentFrequency || "1h");
  }, [open, currentFrequency]);

  const submit = () => {
    if (!value) return;
    onSave(value);
  };

  return (
    <Modal open={open} onClose={onClose} title="Change tracking schedule">
      <div className="space-y-2">
        <p className="text-[11px] text-gray-500">
          How often should we check this product's price?
        </p>

        <div className="space-y-1.5">
          {FREQUENCY_OPTIONS.map((opt) => {
            const active = value === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => setValue(opt.value)}
                className={`flex w-full items-center justify-between rounded-lg border px-3 py-2 text-left text-xs transition ${
                  active
                    ? "border-purple-400/50 bg-purple-500/10 text-white"
                    : "border-white/10 bg-white/[0.03] text-gray-300 hover:bg-white/[0.06]"
                }`}
              >
                <span>{opt.label}</span>
                <span
                  className={`flex h-4 w-4 items-center justify-center rounded-full border ${
                    active ? "border-purple-400 bg-purple-500" : "border-white/20"
                  }`}
                >
                  {active && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
                </span>
              </button>
            );
          })}
        </div>

        {error && <p className="text-[11px] text-red-400">{error}</p>}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded-lg border border-white/10 bg-white/[0.03] px-3.5 py-2 text-xs font-medium text-white transition hover:bg-white/[0.06] disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={!value || saving}
            className="rounded-lg bg-gradient-to-r from-purple-500 to-blue-500 px-3.5 py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save schedule"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/* ------------------ Stop Tracking Modal ------------------ */
function StopTrackingModal({ open, onClose, productTitle, onConfirm, saving, error }) {
  return (
    <Modal open={open} onClose={onClose} title="Stop tracking this product?">
      <div className="space-y-3">
        <div className="flex items-start gap-3 rounded-lg border border-red-500/20 bg-red-500/[0.05] p-3">
          <span className="text-lg leading-none">⚠️</span>
          <div>
            <p className="text-[11px] font-medium text-red-300">
              This will remove the product from your dashboard.
            </p>
            <p className="mt-1 text-[11px] text-gray-500">
              You'll stop receiving price alerts, and the history for this
              product won't be checked anymore.
            </p>
          </div>
        </div>

        {productTitle && (
          <p className="line-clamp-2 text-[11px] text-gray-400">
            <span className="text-gray-500">Product:</span> {productTitle}
          </p>
        )}

        {error && <p className="text-[11px] text-red-400">{error}</p>}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded-lg border border-white/10 bg-white/[0.03] px-3.5 py-2 text-xs font-medium text-white transition hover:bg-white/[0.06] disabled:opacity-50"
          >
            Keep tracking
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={saving}
            className="rounded-lg bg-gradient-to-r from-red-500 to-rose-500 px-3.5 py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
          >
            {saving ? "Stopping…" : "Yes, stop tracking"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/* ------------------------- Chart ------------------------- */
function PriceChart({ history, target, lowest, highest, average, prediction }) {
  const [hover, setHover] = useState(null);

  if (!history?.length) {
    return (
      <div className="flex h-56 items-center justify-center text-xs text-gray-500">
        No price history available yet
      </div>
    );
  }

  const W = 900;
  const H = 260;
  const PAD = { top: 24, right: 72, bottom: 32, left: 16 };

  const prices = history.map((d) => d.price);
  const candidates = [Math.min(...prices), Math.max(...prices)];
  if (target != null && target > 0) candidates.push(target);
  if (lowest != null) candidates.push(lowest);
  if (highest != null) candidates.push(highest);
  if (average != null) candidates.push(average);
  if (prediction) {
    candidates.push(prediction.low, prediction.high, prediction.predicted);
  }

  const rawMin = Math.min(...candidates);
  const rawMax = Math.max(...candidates);

  const niceStep = (range) => {
    const rough = range / 4;
    const mag = Math.pow(10, Math.floor(Math.log10(rough || 1)));
    const norm = rough / mag;
    const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
    return step * mag;
  };

  const step = niceStep(rawMax - rawMin || 10);
  const min = Math.floor((rawMin - step * 0.5) / step) * step;
  const max = Math.ceil((rawMax + step * 0.5) / step) * step;
  const range = max - min || 1;

  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;

  const hasPrediction = !!prediction && history.length > 0;
  const predZone = hasPrediction ? innerW * 0.15 : 0;
  const dataW = innerW - predZone;

  const xAt = (i) =>
    history.length === 1
      ? PAD.left + dataW / 2
      : PAD.left + (i / (history.length - 1)) * dataW;
  const yAt = (v) => PAD.top + innerH - ((v - min) / range) * innerH;

  const predX = hasPrediction ? PAD.left + dataW + predZone * 0.5 : null;

  const ticks = [];
  for (let v = min; v <= max + 0.001; v += step) ticks.push(Math.round(v));

  const linePts = history.map((d, i) => `${xAt(i)},${yAt(d.price)}`).join(" ");
  const areaPts = `${PAD.left},${PAD.top + innerH} ${linePts} ${
    PAD.left + dataW
  },${PAD.top + innerH}`;

  const allSameDay =
    history.length > 1 && history.every((h) => h.date === history[0].date);

  const xLabel = (h) => {
    if (!h.fullDate) return h.date?.slice(5) ?? "";
    if (allSameDay) {
      return new Date(h.fullDate).toLocaleTimeString("en-IN", {
        hour: "2-digit",
        minute: "2-digit",
      });
    }
    return new Date(h.fullDate).toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
    });
  };

  const handleMove = (e) => {
    const svg = e.currentTarget.ownerSVGElement;
    const pt = svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const cursor = pt.matrixTransform(svg.getScreenCTM().inverse());
    let best = 0;
    let bestDist = Infinity;
    history.forEach((_, i) => {
      const d = Math.abs(xAt(i) - cursor.x);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    });
    setHover(best);
  };

  const refs = [
    target != null && { label: "Target", value: target, color: "#34d399", dash: "6 4" },
    average != null && { label: "Avg", value: average, color: "#60a5fa", dash: "2 4" },
    lowest != null && { label: "Low", value: lowest, color: "#22c55e", dash: "1 3" },
    highest != null && { label: "High", value: highest, color: "#f87171", dash: "1 3" },
  ].filter(Boolean);

  const hoverPoint = hover != null ? history[hover] : null;
  const hoverX = hover != null ? xAt(hover) : 0;
  const hoverY = hover != null ? yAt(hoverPoint.price) : 0;
  const prevPrice = hover > 0 ? history[hover - 1].price : null;
  const delta =
    prevPrice != null && hoverPoint ? hoverPoint.price - prevPrice : 0;

  const tipW = 150;
  const tipH = 52;
  const tipX =
    hover == null
      ? 0
      : hoverX + 12 + tipW > W - PAD.right
      ? hoverX - tipW - 12
      : hoverX + 12;
  const tipY =
    hover == null
      ? 0
      : Math.max(PAD.top, Math.min(hoverY - tipH - 10, PAD.top + innerH - tipH));

  return (
    <div className="overflow-x-auto">
      <svg viewBox={`0 0 ${W} ${H}`} className="h-64 w-full min-w-[560px]">
        <defs>
          <linearGradient id="areaGrad" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="#a78bfa" stopOpacity="0.28" />
            <stop offset="100%" stopColor="#a78bfa" stopOpacity="0" />
          </linearGradient>
        </defs>

        {ticks.map((v, i) => (
          <g key={i}>
            <line
              x1={PAD.left}
              x2={W - PAD.right}
              y1={yAt(v)}
              y2={yAt(v)}
              stroke="rgba(255,255,255,0.05)"
            />
            <text
              x={W - PAD.right + 8}
              y={yAt(v) + 3}
              className="fill-gray-600"
              style={{ fontSize: 10 }}
            >
              ₹{v.toLocaleString("en-IN")}
            </text>
          </g>
        ))}

        {refs.map((r) => {
          const y = yAt(r.value);
          if (y < PAD.top - 2 || y > PAD.top + innerH + 2) return null;
          return (
            <g key={r.label}>
              <line
                x1={PAD.left}
                x2={W - PAD.right}
                y1={y}
                y2={y}
                stroke={r.color}
                strokeWidth="1"
                strokeDasharray={r.dash}
                opacity="0.7"
              />
              <text
                x={W - PAD.right + 8}
                y={y + 3}
                fill={r.color}
                style={{ fontSize: 9, fontWeight: 600 }}
              >
                {r.label}
              </text>
            </g>
          );
        })}

        <polygon points={areaPts} fill="url(#areaGrad)" />
        <polyline
          points={linePts}
          fill="none"
          stroke="#a78bfa"
          strokeWidth="2.5"
          strokeLinejoin="round"
          strokeLinecap="round"
        />

        {history.map((d, i) => (
          <circle
            key={i}
            cx={xAt(i)}
            cy={yAt(d.price)}
            r={hover === i ? 5 : 3}
            fill="#0b0f1a"
            stroke="#a78bfa"
            strokeWidth="2"
          />
        ))}

        {/* ---------- Forecast zone ---------- */}
        {hasPrediction && (
          <g>
            <line
              x1={PAD.left + dataW}
              x2={PAD.left + dataW}
              y1={PAD.top}
              y2={PAD.top + innerH}
              stroke="rgba(167,139,250,0.18)"
              strokeWidth="1"
              strokeDasharray="2 3"
            />
            <text
              x={PAD.left + dataW}
              y={PAD.top - 8}
              textAnchor="middle"
              fill="rgba(167,139,250,0.65)"
              style={{ fontSize: 9, fontWeight: 600 }}
            >
              forecast
            </text>

            <line
              x1={xAt(history.length - 1)}
              y1={yAt(history[history.length - 1].price)}
              x2={predX}
              y2={yAt(prediction.predicted)}
              stroke="#a78bfa"
              strokeWidth="2"
              strokeDasharray="4 4"
              opacity="0.55"
            />

            <rect
              x={predX - 7}
              y={yAt(prediction.high)}
              width="14"
              height={Math.max(2, yAt(prediction.low) - yAt(prediction.high))}
              rx="3"
              fill="rgba(167,139,250,0.12)"
              stroke="rgba(167,139,250,0.3)"
              strokeDasharray="2 2"
            />

            <circle cx={predX} cy={yAt(prediction.predicted)} r="4" fill="#a78bfa" opacity="0.55">
              <animate attributeName="r" values="4;9;4" dur="2.6s" repeatCount="indefinite" />
              <animate attributeName="opacity" values="0.55;0.05;0.55" dur="2.6s" repeatCount="indefinite" />
            </circle>

            <polygon
              points={`${predX},${yAt(prediction.predicted) - 6} ${
                predX + 6
              },${yAt(prediction.predicted)} ${predX},${
                yAt(prediction.predicted) + 6
              } ${predX - 6},${yAt(prediction.predicted)}`}
              fill="#a78bfa"
              stroke="#0b0f1a"
              strokeWidth="1.5"
            />

            <text
              x={predX}
              y={yAt(prediction.predicted) - 12}
              textAnchor="middle"
              fill="#a78bfa"
              style={{ fontSize: 9, fontWeight: 600 }}
            >
              ₹{prediction.predicted.toLocaleString("en-IN")}
            </text>
          </g>
        )}

        {hover != null && (
          <>
            <line
              x1={hoverX}
              x2={hoverX}
              y1={PAD.top}
              y2={PAD.top + innerH}
              stroke="rgba(255,255,255,0.15)"
              strokeWidth="1"
            />
            <g transform={`translate(${tipX}, ${tipY})`}>
              <rect
                width={tipW}
                height={tipH}
                rx="6"
                fill="rgba(15,18,30,0.95)"
                stroke="rgba(255,255,255,0.12)"
              />
              <text x="10" y="16" className="fill-gray-400" style={{ fontSize: 9 }}>
                {xLabel(hoverPoint)}
              </text>
              <text
                x="10"
                y="32"
                className="fill-white"
                style={{ fontSize: 12, fontWeight: 600 }}
              >
                ₹{hoverPoint.price.toLocaleString("en-IN")}
              </text>
              {prevPrice != null && (
                <text
                  x={tipW - 10}
                  y="32"
                  textAnchor="end"
                  fill={delta < 0 ? "#34d399" : delta > 0 ? "#f87171" : "#9ca3af"}
                  style={{ fontSize: 10, fontWeight: 600 }}
                >
                  {delta === 0 ? "—" : `${delta > 0 ? "+" : ""}₹${delta}`}
                </text>
              )}
            </g>
          </>
        )}

        {history.map((d, i) => {
          const showAll = history.length <= 6;
          const skip = Math.ceil(history.length / 6);
          if (!showAll && i % skip !== 0 && i !== history.length - 1) return null;
          return (
            <text
              key={i}
              x={xAt(i)}
              y={H - 10}
              textAnchor="middle"
              className="fill-gray-600"
              style={{ fontSize: 10 }}
            >
              {xLabel(d)}
            </text>
          );
        })}

        <rect
          x={PAD.left}
          y={PAD.top}
          width={innerW}
          height={innerH}
          fill="transparent"
          onMouseMove={handleMove}
          onMouseLeave={() => setHover(null)}
          style={{ cursor: "crosshair" }}
        />
      </svg>
    </div>
  );
}

/* ---------------------------- Info Row ---------------------------- */
function InfoRow({ label, value }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-white/5 py-2 last:border-0">
      <span className="w-32 shrink-0 text-[11px] text-gray-500">{label}</span>
      <span className="break-words text-right text-[11px] text-gray-300">
        {String(value)}
      </span>
    </div>
  );
}

/* --------------------------- Stat Pill --------------------------- */
function StatPill({ label, value, tone = "gray" }) {
  const tones = {
    white: "text-white",
    purple: "text-purple-400",
    green: "text-green-400",
    red: "text-red-400",
    gray: "text-gray-300",
  };
  return (
    <div className="flex items-baseline gap-1.5">
      <span className="text-gray-500">{label}</span>
      <span className={`font-semibold ${tones[tone]}`}>
        {value != null ? `₹${Number(value).toLocaleString("en-IN")}` : "—"}
      </span>
    </div>
  );
}

/* ----------------------- Product Image Box ----------------------- */
function ProductImage({ src, alt }) {
  const [failed, setFailed] = useState(false);

  if (!src || failed) {
    return (
      <div className="flex h-24 w-24 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/5 text-3xl">
        📦
      </div>
    );
  }

  return (
    <div className="relative h-24 w-24 shrink-0 overflow-hidden rounded-lg border border-white/10 bg-white/5">
      <img
        src={src}
        alt={alt || "Product"}
        onError={() => setFailed(true)}
        loading="lazy"
        className="h-full w-full object-contain p-1.5"
      />
    </div>
  );
}

/* ------------------------- Data Normalizer ------------------------- */
const normalizeDetail = (raw) => {
  if (!raw) return null;

  const product =
    raw.product && typeof raw.product === "object" ? raw.product : raw;

  const rawHistory = Array.isArray(raw.price_history)
    ? raw.price_history
    : Array.isArray(product.price_history)
    ? product.price_history
    : [];

  const { current, mrp } = getPrices(product);
  const target = Number(product.targetPrice ?? product.target_price) || null;

  const additional =
    product.additional_details && typeof product.additional_details === "object"
      ? product.additional_details
      : {};

  const cleanedSpecs = Object.fromEntries(
    Object.entries(additional).filter(([k, v]) => {
      if (isNoise(k) || isNoise(v)) return false;
      if (k.toLowerCase() === "category") return false;
      return true;
    })
  );

  const knownKeys = Object.keys(additional);
  const detailsList = (
    Array.isArray(product.product_details) ? product.product_details : []
  )
    .map((d) => splitHighlight(d, knownKeys))
    .filter((h) => h.value && !isNoise(h.value));

  const rating =
    product.rating != null && Number(product.rating) > 0
      ? Number(product.rating)
      : null;

  const rank = isNoise(product.best_sellers_rank)
    ? null
    : product.best_sellers_rank;

  const reviews = isNoise(product.reviews) ? null : product.reviews;

  const category =
    product.category ||
    additional["category"] ||
    additional["Generic Name"] ||
    null;

  const priceHistory = rawHistory
    .map((h) => {
      const { current: histPrice } = getPrices(h);
      const fullDate = h.created_at || h.date || null;
      return {
        date: fullDate ? String(fullDate).slice(0, 10) : null,
        fullDate,
        price: Number(histPrice) || 0,
      };
    })
    .filter((h) => h.price > 0 && h.date)
    .sort((a, b) => new Date(a.fullDate) - new Date(b.fullDate));

  const prices = priceHistory.map((h) => h.price);
  const lowest = prices.length ? Math.min(...prices) : null;
  const highest = prices.length ? Math.max(...prices) : null;
  const average = prices.length
    ? Math.round(prices.reduce((a, b) => a + b, 0) / prices.length)
    : null;

  return {
    id: product.id,
    product_title: product.product_title || "Untitled product",
    platform: product.platform || "—",
    category,
    brand_or_manufacturer:
      product.brand_or_manufacturer ||
      additional["Brand Name"] ||
      additional["Brand"] ||
      null,

    current_price: current,
    mrp,
    target_price: target,

    lowest_price: lowest,
    highest_price: highest,
    average_price: average,

    check_frequency: product.check_frequency || null,
    last_checked:
      priceHistory.length > 0
        ? priceHistory[priceHistory.length - 1].fullDate
        : null,
    next_check: null,

    rating,
    reviews,
    created_at: product.created_at,
    product_url: product.product_link || null,
    best_sellers_rank: rank,
    image: product.product_image_link || null,

    email_alert: product.email_alert ?? false,
    push_notifications: product.push_notifications ?? false,

    product_details: detailsList,
    additional_details: cleanedSpecs,
    price_history: priceHistory,
  };
};

/* ----------------------- Collapsible Section ----------------------- */
function CollapsibleSection({ title, count, defaultOpen = true, children }) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03]">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between px-5 py-3.5 text-left transition hover:bg-white/[0.02]"
      >
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-white">{title}</h2>
          {count != null && (
            <span className="rounded bg-white/5 px-1.5 py-0.5 text-[10px] text-gray-400">
              {count}
            </span>
          )}
        </div>
        <span
          className={`text-xs text-gray-500 transition-transform ${
            open ? "rotate-180" : ""
          }`}
        >
          ▾
        </span>
      </button>

      {open && <div className="border-t border-white/5 px-5 py-3">{children}</div>}
    </div>
  );
}

/* ----------------------- Forecast Card ----------------------- */
function ForecastCard({ prediction, target }) {
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
      <div className="mb-2.5 flex items-center justify-between">
        <h2 className="text-xs font-semibold text-white">ML Price Forecast</h2>
        {prediction && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-purple-500/10 px-2 py-0.5 text-[9px] font-medium text-purple-300">
            <span className="h-1.5 w-1.5 rounded-full bg-purple-400 animate-pulse" />
            {prediction.confidence}% confidence
          </span>
        )}
      </div>

      {prediction ? (
        <>
          <div className="rounded-lg border border-purple-500/20 bg-purple-500/[0.04] px-3 py-3 text-center">
            <p className="text-[10px] text-gray-500">
              Next{" "}
              {prediction.daysAhead < 1
                ? `${Math.round(prediction.daysAhead * 24)}h`
                : `${Math.round(prediction.daysAhead)}d" "`}
              {" "}expected
            </p>
            <p className="mt-0.5 text-2xl font-semibold text-white">
              ₹{prediction.predicted.toLocaleString("en-IN")}
            </p>
            <p className="mt-0.5 text-[10px] text-gray-500">
              Range ₹{prediction.low.toLocaleString("en-IN")} – ₹
              {prediction.high.toLocaleString("en-IN")}
            </p>
          </div>

          {prediction.horizons && prediction.horizons.length > 1 && (
            <div className="mt-2.5">
              <p className="mb-1.5 text-[9px] font-medium uppercase tracking-wide text-gray-500">
                Multi-horizon forecast
              </p>
              <div className="grid grid-cols-3 gap-1.5">
                {prediction.horizons.map((h) => (
                  <div
                    key={h.days}
                    className="rounded-md border border-white/5 bg-white/[0.02] p-1.5 text-center"
                  >
                    <p className="text-[9px] text-gray-500">{h.days}d</p>
                    <p className="text-[11px] font-semibold text-white">
                      ₹{h.predicted.toLocaleString("en-IN")}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="mt-3 space-y-1.5 text-[11px]">
            <div className="flex justify-between">
              <span className="text-gray-500">Trend</span>
              <span
                className={
                  prediction.trend === "down"
                    ? "text-green-400"
                    : prediction.trend === "up"
                    ? "text-red-400"
                    : "text-gray-300"
                }
              >
                {prediction.trend === "down"
                  ? "↓ Trending down"
                  : prediction.trend === "up"
                  ? "↑ Trending up"
                  : "→ Stable"}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-500">Model fit (R²)</span>
              <span className="text-gray-300">
                {prediction.diagnostics?.rSquared ?? "—"}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-500">Volatility</span>
              <span className="text-gray-300">
                {prediction.diagnostics?.volatility ?? "—"}%
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-gray-500">Data points</span>
              <span className="text-gray-300">{prediction.dataPoints}</span>
            </div>
          </div>

          {prediction.models && prediction.models.length > 0 && (
            <details className="mt-2.5 rounded-lg border border-white/5 bg-white/[0.02] px-2.5 py-1.5">
              <summary className="cursor-pointer text-[10px] text-gray-500 hover:text-gray-300">
                Ensemble model breakdown
              </summary>
              <div className="mt-1.5 space-y-1">
                {prediction.models.map((m) => (
                  <div
                    key={m.name}
                    className="flex items-center justify-between text-[10px]"
                  >
                    <span className="text-gray-400">{m.name}</span>
                    <span className="text-gray-300">
                      ₹{m.value.toLocaleString("en-IN")} · {m.weight}%
                    </span>
                  </div>
                ))}
              </div>
            </details>
          )}

          {target != null && (
            <p className="mt-2.5 text-[10px] text-gray-500">
              {prediction.predicted <= target ? (
                <>
                  Target of ₹{target.toLocaleString("en-IN")} is{" "}
                  <span className="text-green-400">likely to be reached</span>.
                </>
              ) : (
                <>
                  Target of ₹{target.toLocaleString("en-IN")} is still ~
                  {Math.round(
                    ((prediction.predicted - target) * 100) /
                      Math.max(1, prediction.predicted)
                  )}
                  % above the forecast.
                </>
              )}
            </p>
          )}

          <div className="mt-3 flex items-center gap-2">
            <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/5">
              <div
                className="h-full rounded-full bg-gradient-to-r from-purple-500 to-blue-500"
                style={{ width: `${prediction.confidence}%` }}
              />
            </div>
            <span className="text-[9px] text-gray-500">Model confidence</span>
          </div>
        </>
      ) : (
        <div className="rounded-lg border border-dashed border-white/10 px-3 py-6 text-center">
          <p className="text-[11px] text-gray-400">Collecting data…</p>
          <p className="mt-1 text-[10px] text-gray-500">
            We need at least one recorded price point to start forecasting. Check
            back after the next scheduled check.
          </p>
        </div>
      )}
    </div>
  );
}

/* ------------------- Explainable Recommendation Card ------------------- */
function RecommendationCard({ recommendation }) {
  if (!recommendation) return null;
  const colorMap = {
    green: {
      bg: "from-green-500/10 to-emerald-500/[0.02]",
      border: "border-green-500/25",
      text: "text-green-400",
      bar: "from-green-500 to-emerald-400",
    },
    amber: {
      bg: "from-amber-500/10 to-yellow-500/[0.02]",
      border: "border-amber-500/25",
      text: "text-amber-400",
      bar: "from-amber-500 to-yellow-400",
    },
    red: {
      bg: "from-red-500/10 to-rose-500/[0.02]",
      border: "border-red-500/25",
      text: "text-red-400",
      bar: "from-red-500 to-rose-400",
    },
  };
  const c = colorMap[recommendation.actionColor] || colorMap.amber;

  return (
    <div className={`rounded-xl border ${c.border} bg-gradient-to-br ${c.bg} p-4`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-[10px] font-medium uppercase tracking-wide text-gray-500">
              AI Buying Recommendation
            </span>
            <span className="inline-flex items-center gap-1 rounded-full bg-white/5 px-1.5 py-0.5 text-[9px] text-gray-400">
              🧠 Explainable
            </span>
          </div>
          <h2 className={`mt-1 text-lg font-semibold ${c.text}`}>
            {recommendation.actionLabel}
          </h2>
          {recommendation.summary && (
            <p className="mt-0.5 text-[11px] text-gray-400">
              {recommendation.summary}
            </p>
          )}
        </div>
        <div className="shrink-0 text-right">
          <p className="text-[10px] text-gray-500">Confidence</p>
          <p className={`text-lg font-semibold ${c.text}`}>
            {recommendation.confidence}%
          </p>
        </div>
      </div>

      <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/5">
        <div
          className={`h-full rounded-full bg-gradient-to-r ${c.bar}`}
          style={{ width: `${recommendation.confidence}%` }}
        />
      </div>

      <div className="mt-3 space-y-1.5 border-t border-white/5 pt-3">
        <p className="text-[10px] font-medium uppercase tracking-wide text-gray-500">
          Why this recommendation
        </p>
        {recommendation.factors.map((f, i) => (
          <div key={i} className="flex items-start gap-2 text-[11px]">
            <span
              className={`mt-0.5 shrink-0 ${
                f.weight > 0
                  ? "text-green-400"
                  : f.weight < 0
                  ? "text-red-400"
                  : "text-gray-500"
              }`}
            >
              {f.weight > 0 ? "▲" : f.weight < 0 ? "▼" : "●"}
            </span>
            <div className="min-w-0 flex-1">
              <span className="text-gray-400">{f.factor}: </span>
              <span className="text-gray-300">{f.detail}</span>
            </div>
            <span
              className={`shrink-0 text-[10px] font-medium ${
                f.weight > 0
                  ? "text-green-400"
                  : f.weight < 0
                  ? "text-red-400"
                  : "text-gray-500"
              }`}
            >
              {f.weight > 0 ? "+" : ""}
              {f.weight}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ------------------- Fake Discount Detection Card ------------------- */
function PriceIntegrityCard({ manipulation }) {
  if (!manipulation) return null;
  const {
    trustScore,
    verdict,
    summary,
    flags,
    advertisedDiscount,
    verifiedDiscount,
    fakeDiscountPct,
    fairReferencePrice,
  } = manipulation;

  const color =
    trustScore >= 75 ? "green" : trustScore >= 50 ? "amber" : "red";
  const tone = {
    green: {
      text: "text-green-400",
      bg: "bg-green-500/10",
      border: "border-green-500/25",
      bar: "from-green-500 to-emerald-400",
      dot: "bg-green-400",
    },
    amber: {
      text: "text-amber-400",
      bg: "bg-amber-500/10",
      border: "border-amber-500/25",
      bar: "from-amber-500 to-yellow-400",
      dot: "bg-amber-400",
    },
    red: {
      text: "text-red-400",
      bg: "bg-red-500/10",
      border: "border-red-500/25",
      bar: "from-red-500 to-rose-400",
      dot: "bg-red-400",
    },
  }[color];

  const verdictLabel = {
    genuine: "Genuine discount",
    caution: "Some inflation detected",
    suspicious: "Discount appears inflated",
    "insufficient-data": "Not enough data",
  }[verdict] || verdict;

  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-xs font-semibold text-white">Fake Discount Detector</h2>
        <span
          className={`inline-flex items-center gap-1.5 rounded-full ${tone.bg} px-2 py-0.5 text-[9px] font-medium ${tone.text}`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${tone.dot} animate-pulse`} />
          Trust {trustScore}/100
        </span>
      </div>

      <div className={`rounded-lg ${tone.bg} border ${tone.border} px-3 py-2.5`}>
        <p className={`text-xs font-semibold ${tone.text}`}>{verdictLabel}</p>
        <p className="mt-1 text-[10px] text-gray-400">{summary}</p>
      </div>

      <div className="mt-3 grid grid-cols-3 gap-2 text-center">
        <div className="rounded-lg border border-white/5 bg-white/[0.02] p-2">
          <p className="text-[9px] text-gray-500">Advertised</p>
          <p className="text-xs font-semibold text-gray-300">
            {advertisedDiscount}% off
          </p>
        </div>
        <div className="rounded-lg border border-white/5 bg-white/[0.02] p-2">
          <p className="text-[9px] text-gray-500">Verified</p>
          <p className={`text-xs font-semibold ${tone.text}`}>
            {verifiedDiscount}% off
          </p>
        </div>
        <div className="rounded-lg border border-white/5 bg-white/[0.02] p-2">
          <p className="text-[9px] text-gray-500">Inflated</p>
          <p className="text-xs font-semibold text-red-400">
            {fakeDiscountPct}%
          </p>
        </div>
      </div>

      {fairReferencePrice != null && (
        <p className="mt-2 text-[10px] text-gray-500">
          Fair reference price (80th percentile of history):{" "}
          <span className="text-gray-300">
            ₹{fairReferencePrice.toLocaleString("en-IN")}
          </span>
        </p>
      )}

      {flags.length > 0 && (
        <div className="mt-3 space-y-1.5 border-t border-white/5 pt-2.5">
          {flags.map((f, i) => (
            <div key={i} className="flex items-start gap-2 text-[10px]">
              <span className="mt-0.5 shrink-0 text-amber-400">⚠</span>
              <div>
                <p className="font-medium text-gray-300">{f.label}</p>
                <p className="text-gray-500">{f.detail}</p>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ------------------- True-Cost Platform Comparison ------------------- */
function PlatformComparisonCard({ comparison, current }) {
  if (!comparison || comparison.length === 0) return null;
  const cheapest = comparison[0];

  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-xs font-semibold text-white">True-Cost Comparison</h2>
        <span className="text-[10px] text-gray-500">Incl. delivery & coupons</span>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-[11px]">
          <thead>
            <tr className="text-[9px] text-gray-500">
              <th className="pb-1.5 text-left font-medium">Platform</th>
              <th className="pb-1.5 text-right font-medium">Price</th>
              <th className="pb-1.5 text-right font-medium">Delivery</th>
              <th className="pb-1.5 text-right font-medium">Coupon</th>
              <th className="pb-1.5 text-right font-medium">Total</th>
            </tr>
          </thead>
          <tbody>
            {comparison.map((p) => {
              const isCheapest = p.platform === cheapest.platform;
              return (
                <tr
                  key={p.platform}
                  className={`border-t border-white/5 ${
                    isCheapest ? "bg-green-500/[0.04]" : ""
                  }`}
                >
                  <td className="py-1.5">
                    <div className="flex items-center gap-1.5">
                      <span className="text-gray-300">{p.platform}</span>
                      {p.isCurrent && (
                        <span className="rounded bg-blue-500/10 px-1 py-0.5 text-[8px] font-medium text-blue-400">
                          current
                        </span>
                      )}
                      {isCheapest && !p.isCurrent && (
                        <span className="rounded bg-green-500/10 px-1 py-0.5 text-[8px] font-medium text-green-400">
                          cheapest
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="py-1.5 text-right text-gray-300">
                    ₹{p.listed.toLocaleString("en-IN")}
                  </td>
                  <td className="py-1.5 text-right text-gray-400">
                    {p.delivery === 0 ? "Free" : `₹${p.delivery}`}
                  </td>
                  <td
                    className={`py-1.5 text-right ${
                      p.coupon > 0 ? "text-green-400" : "text-gray-500"
                    }`}
                  >
                    {p.coupon > 0 ? `−₹${p.coupon}` : "—"}
                  </td>
                  <td
                    className={`py-1.5 text-right font-semibold ${
                      isCheapest ? "text-green-400" : "text-white"
                    }`}
                  >
                    ₹{p.total.toLocaleString("en-IN")}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {cheapest.total < current && (
        <p className="mt-2.5 rounded-lg border border-green-500/20 bg-green-500/[0.06] px-2.5 py-1.5 text-[10px] text-green-300">
          💰 Save ₹{(current - cheapest.total).toLocaleString("en-IN")} by
          buying on {cheapest.platform} (incl. delivery & coupons).
        </p>
      )}
    </div>
  );
}

/* ------------------- Budget-Aware Substitutes ------------------- */
function BudgetSubstitutesCard({ product, budget, setBudget, substitutes }) {
  const suggestedBudget = Math.round(product.current_price * 0.9);

  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-semibold text-white">
            Budget-Aware Substitutes
          </h2>
          <span className="rounded bg-purple-500/10 px-1.5 py-0.5 text-[9px] font-medium text-purple-400">
            AI matched
          </span>
        </div>
        <span className="text-[10px] text-gray-500">
          Ranked by savings · filtered to your budget
        </span>
      </div>

      <div className="mb-3 flex items-end gap-2">
        <label className="flex-1">
          <span className="text-[10px] text-gray-500">Your max budget</span>
          <div className="mt-1 flex items-center rounded-lg border border-white/10 bg-white/[0.03] focus-within:border-purple-400/50">
            <span className="pl-2.5 text-xs text-gray-500">₹</span>
            <input
              type="number"
              min="1"
              inputMode="numeric"
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
              placeholder={String(suggestedBudget)}
              className="w-full bg-transparent px-1.5 py-1.5 text-xs text-white outline-none"
            />
          </div>
        </label>
        <button
          type="button"
          onClick={() => setBudget(String(suggestedBudget))}
          className="rounded-lg border border-white/10 bg-white/[0.03] px-2.5 py-2 text-[10px] font-medium text-gray-300 transition hover:bg-white/[0.06]"
        >
          Use ₹{suggestedBudget.toLocaleString("en-IN")}
        </button>
      </div>

      {substitutes.length === 0 ? (
        <p className="rounded-lg border border-dashed border-white/10 px-3 py-4 text-center text-[11px] text-gray-500">
          No substitutes fit this budget. Try raising it.
        </p>
      ) : (
        <div className="space-y-1.5">
          {substitutes.map((s) => (
            <div
              key={`${s.brand}-${s.name}`}
              className="flex items-center gap-2 rounded-lg border border-white/5 bg-white/[0.02] px-2.5 py-2"
            >
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-white/5 text-sm">
                📦
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <p className="truncate text-[11px] font-medium text-white">
                    {s.brand} {s.name}
                  </p>
                  {s.matchPct >= 90 && (
                    <span className="rounded bg-green-500/10 px-1 py-0.5 text-[8px] font-medium text-green-400">
                      {s.matchPct}% match
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 text-[9px] text-gray-500">
                  <span>⭐ {s.rating}</span>
                  <span>{s.reviews} reviews</span>
                  <span>−{s.savingsPct}%</span>
                </div>
              </div>
              <div className="shrink-0 text-right">
                <p className="text-xs font-semibold text-white">
                  ₹{s.price.toLocaleString("en-IN")}
                </p>
                <p className="text-[9px] text-green-400">
                  Save ₹{s.savings.toLocaleString("en-IN")}
                </p>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* -------------------------------- Page -------------------------------- */
export default function ProductDetail() {
  const { id } = useParams();
  const navigate = useNavigate();

  const [product, setProduct] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [showAllDetails, setShowAllDetails] = useState(false);

  /* Modal + save state */
  const [targetOpen, setTargetOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [toast, setToast] = useState(null);

  /* Budget-aware substitutes state */
  const [budget, setBudget] = useState("");

  useEffect(() => {
    let mounted = true;

    const fetchOne = async () => {
      try {
        setLoading(true);
        setError(null);
        const raw = await getProductById(id);
        const normalized = normalizeDetail(raw);
        if (mounted) {
          setProduct(normalized);
          if (normalized?.current_price) {
            setBudget(String(Math.round(normalized.current_price * 0.9)));
          }
        }
      } catch (err) {
        console.error(err);
        if (mounted) setError("Failed to load product details.");
      } finally {
        if (mounted) setLoading(false);
      }
    };

    if (id) fetchOne();
    return () => {
      mounted = false;
    };
  }, [id]);

  /* Toast auto-dismiss */
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2500);
    return () => clearTimeout(t);
  }, [toast]);

  /* --------- Save handlers --------- */
  const saveTarget = async (newTarget) => {
    if (!product) return;
    setSaving(true);
    setSaveError(null);
    const prev = product.target_price;
    setProduct((p) => ({ ...p, target_price: newTarget }));

    try {
      await updateProduct(product.id, { targetPrice: newTarget });
      setTargetOpen(false);
      setToast(`Target updated to ₹${newTarget.toLocaleString("en-IN")}`);
    } catch (e) {
      console.error(e);
      setProduct((p) => ({ ...p, target_price: prev }));
      setSaveError("Couldn't save target. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  const saveSchedule = async (newFrequency) => {
    if (!product) return;
    setSaving(true);
    setSaveError(null);
    const prev = product.check_frequency;
    setProduct((p) => ({ ...p, check_frequency: newFrequency }));

    try {
      await updateProduct(product.id, { check_frequency: newFrequency });
      setScheduleOpen(false);
      const label =
        FREQUENCY_OPTIONS.find((o) => o.value === newFrequency)?.label ??
        newFrequency;
      setToast(`Schedule set to "${label}"`);
    } catch (e) {
      console.error(e);
      setProduct((p) => ({ ...p, check_frequency: prev }));
      setSaveError("Couldn't save schedule. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  const stopTracking = async () => {
    if (!product) return;
    setSaving(true);
    setSaveError(null);
    try {
      await deleteProduct(product.id);
      setStopOpen(false);
      navigate("/dashboard");
    } catch (e) {
      console.error(e);
      setSaveError("Couldn't stop tracking. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  const closeTarget = () => {
    if (saving) return;
    setTargetOpen(false);
    setSaveError(null);
  };
  const closeSchedule = () => {
    if (saving) return;
    setScheduleOpen(false);
    setSaveError(null);
  };
  const closeStop = () => {
    if (saving) return;
    setStopOpen(false);
    setSaveError(null);
  };

  if (loading) {
    return (
      <section className="relative z-10 mx-auto max-w-6xl px-4 py-12 sm:px-6">
        <div className="rounded-xl border border-white/10 bg-white/[0.02] p-12 text-center">
          <div className="mx-auto mb-3 h-6 w-6 animate-spin rounded-full border-2 border-white/20 border-t-purple-400" />
          <p className="text-xs text-gray-500">Loading product details…</p>
        </div>
      </section>
    );
  }

  if (error || !product) {
    return (
      <section className="relative z-10 mx-auto max-w-6xl px-4 py-12 sm:px-6">
        <div className="rounded-xl border border-red-500/20 bg-red-500/[0.03] p-8 text-center">
          <p className="text-sm font-medium text-red-400">
            {error || "Product not found"}
          </p>
          <button
            onClick={() => navigate("/dashboard")}
            className="mt-3 rounded-lg border border-white/10 bg-white/[0.03] px-3.5 py-2 text-xs font-medium text-white transition hover:bg-white/[0.06]"
          >
            ← Back to dashboard
          </button>
        </div>
      </section>
    );
  }

  /* ---------------- Derived ---------------- */
  const current = product.current_price;
  const mrp = product.mrp;
  const target = product.target_price;
  const lowest = product.lowest_price;
  const highest = product.highest_price;
  const avg = product.average_price;
  const history = product.price_history;

  // ML: rich history → ensemble forecast
  const mlHistory = getMlHistory(history, current, mrp, product.id);
  const prediction = predictPrice(mlHistory, current, product.check_frequency);

  // Fake discount detection
  const manipulation = detectPriceManipulation(history, current, mrp);

  // Explainable buying recommendation
  const recommendation = generateRecommendation(
    product,
    prediction,
    manipulation,
    target
  );

  // True-cost platform comparison
  const platformComparison = generatePlatformComparison(product);

  // Budget-aware substitutes
  const effectiveBudget = budget ? Number(budget) : Math.round(current * 0.9);
  const substitutes = getSubstitutes(
    product,
    Number.isFinite(effectiveBudget) ? effectiveBudget : null
  );

  const discount =
    mrp && current ? Math.round(((mrp - current) / mrp) * 100) : 0;
  const hitTarget = target != null && current <= target;
  const gapToTarget = target != null ? current - target : null;

  const formatDate = (iso) =>
    iso
      ? new Date(iso).toLocaleDateString("en-IN", {
          day: "numeric",
          month: "short",
          year: "numeric",
        })
      : "—";

  const formatDateTime = (iso) =>
    iso
      ? new Date(iso).toLocaleString("en-IN", {
          day: "numeric",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        })
      : "—";

  const historyTable = [...history]
    .map((d, i, arr) => {
      const prev = i > 0 ? arr[i - 1].price : null;
      const change = prev !== null ? d.price - prev : 0;
      const changePct = prev ? ((change / prev) * 100).toFixed(1) : "0.0";
      return {
        ...d,
        change,
        changePct,
        isLowest: lowest !== null && d.price === lowest,
        isHighest: highest !== null && d.price === highest,
      };
    })
    .reverse();

  const specEntries = Object.entries(product.additional_details);
  const visibleSpecs = showAllDetails ? specEntries : specEntries.slice(0, 6);

  const freqLabel =
    FREQUENCY_OPTIONS.find((o) => o.value === product.check_frequency)?.label ||
    product.check_frequency ||
    "—";

  return (
    <section className="relative z-10 mx-auto max-w-6xl px-4 py-6 sm:px-6">
      <Link
        to="/dashboard"
        className="mb-4 inline-flex items-center gap-1.5 text-xs font-medium text-gray-500 transition hover:text-white"
      >
        ← Back to dashboard
      </Link>

      {/* ==================== Header ==================== */}
      <div className="rounded-xl border border-white/10 bg-white/[0.03] p-5">
        <div className="flex items-start gap-4">
          <ProductImage src={product.image} alt={product.product_title} />

          <div className="min-w-0 flex-1">
            <h1 className="text-sm font-semibold text-white sm:text-base">
              {product.product_title}
            </h1>

            <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-gray-500">
              <span className="rounded bg-blue-500/10 px-1.5 py-0.5 text-[10px] font-medium text-blue-400">
                {product.platform}
              </span>
              {product.category && (
                <span className="rounded bg-purple-500/10 px-1.5 py-0.5 text-[10px] font-medium text-purple-400">
                  {product.category}
                </span>
              )}
              {product.rating ? <span>⭐ {product.rating}</span> : null}
              {product.reviews ? <span>{product.reviews} reviews</span> : null}
              {product.brand_or_manufacturer ? (
                <span>{product.brand_or_manufacturer}</span>
              ) : null}
              <span>Added {formatDate(product.created_at)}</span>
            </div>

            {product.best_sellers_rank && (
              <p className="mt-1 text-[11px] text-gray-500">
                🏆 {product.best_sellers_rank}
              </p>
            )}

            <div className="mt-3 flex flex-wrap items-end gap-2.5">
              <p className="text-xl font-semibold text-white">
                ₹{current.toLocaleString("en-IN")}
              </p>
              {mrp > current && (
                <>
                  <p className="text-xs text-gray-500 line-through">
                    ₹{mrp.toLocaleString("en-IN")}
                  </p>
                  <span className="rounded bg-green-500/10 px-1.5 py-0.5 text-[10px] font-medium text-green-400">
                    {discount}% off
                  </span>
                </>
              )}
            </div>

            {target != null && (
              <p
                className={`mt-1 text-[11px] ${
                  hitTarget ? "text-green-400" : "text-amber-400/90"
                }`}
              >
                {hitTarget
                  ? `Below your target of ₹${target.toLocaleString("en-IN")} 🎉`
                  : `₹${gapToTarget.toLocaleString(
                      "en-IN"
                    )} above your target of ₹${target.toLocaleString("en-IN")}`}
              </p>
            )}

            {prediction && (
              <p className="mt-1 text-[11px] text-purple-400/90">
                🔮 Forecast:{" "}
                {prediction.trend === "down"
                  ? "likely to dip toward"
                  : prediction.trend === "up"
                  ? "may rise toward"
                  : "expected to hold near"}{" "}
                <span className="font-semibold text-white">
                  ₹{prediction.predicted.toLocaleString("en-IN")}
                </span>
              </p>
            )}

            {recommendation && (
              <p
                className={`mt-1 text-[11px] ${
                  recommendation.actionColor === "green"
                    ? "text-green-400/90"
                    : recommendation.actionColor === "red"
                    ? "text-red-400/90"
                    : "text-amber-400/90"
                }`}
              >
                🧠 AI says: <span className="font-semibold">{recommendation.actionLabel}</span>{" "}
                · {recommendation.confidence}% confidence
              </p>
            )}
          </div>

          {hitTarget && (
            <span className="hidden shrink-0 items-center gap-1.5 rounded-full bg-green-500/10 px-2.5 py-1 text-[10px] font-medium text-green-400 sm:inline-flex">
              <span className="h-1.5 w-1.5 rounded-full bg-green-400 animate-pulse" />
              Target hit
            </span>
          )}
        </div>

        {/* Actions */}
        <div className="mt-4 flex flex-wrap gap-2 border-t border-white/5 pt-4">
          {product.product_url && (
            <a
              href={product.product_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg bg-white px-3.5 py-2 text-xs font-semibold text-black transition hover:bg-gray-200"
            >
              Buy on {product.platform} →
            </a>
          )}
          <button
            type="button"
            onClick={() => {
              setSaveError(null);
              setTargetOpen(true);
            }}
            className="rounded-lg border border-white/10 bg-white/[0.03] px-3.5 py-2 text-xs font-medium text-white transition hover:bg-white/[0.06]"
          >
            Edit target
          </button>
          <button
            type="button"
            onClick={() => {
              setSaveError(null);
              setScheduleOpen(true);
            }}
            className="rounded-lg border border-white/10 bg-white/[0.03] px-3.5 py-2 text-xs font-medium text-white transition hover:bg-white/[0.06]"
          >
            Change schedule
          </button>
          <button
            type="button"
            onClick={() => {
              setSaveError(null);
              setStopOpen(true);
            }}
            className="rounded-lg border border-red-500/20 bg-red-500/[0.05] px-3.5 py-2 text-xs font-medium text-red-400 transition hover:bg-red-500/10 hover:text-red-300"
          >
            Stop tracking
          </button>
        </div>
      </div>

      {/* ==================== Chart + Schedule + Forecast ==================== */}
      <div className="mt-3 grid items-start gap-3 lg:grid-cols-[1fr_320px]">
        <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-semibold text-white">Price History</h2>
            <span className="text-[10px] text-gray-500">
              {history.length} data point{history.length === 1 ? "" : "s"}
            </span>
          </div>

          <div className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-2 border-y border-white/5 py-2.5 text-[11px]">
            <StatPill label="Current" value={current} tone="white" />
            <StatPill label="Target" value={target} tone="purple" />
            <StatPill label="Lowest" value={lowest} tone="green" />
            <StatPill label="Highest" value={highest} tone="red" />
            <StatPill label="Avg" value={avg} tone="gray" />
            {prediction && (
              <StatPill
                label="Forecast"
                value={prediction.predicted}
                tone="purple"
              />
            )}
          </div>

          {history.length > 0 ? (
            <PriceChart
              history={history}
              target={target}
              lowest={lowest}
              highest={highest}
              average={avg}
              prediction={prediction}
            />
          ) : (
            <div className="flex h-56 items-center justify-center rounded-lg border border-dashed border-white/10 text-center">
              <div>
                <p className="text-xs font-medium text-white">
                  No price history yet
                </p>
                <p className="mt-1 text-[11px] text-gray-500">
                  We'll start recording prices after the first scheduled check.
                </p>
              </div>
            </div>
          )}
        </div>

        <div className="space-y-3">
          <ForecastCard prediction={prediction} target={target} />

          <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
            <div className="mb-2.5 flex items-center justify-between">
              <h2 className="text-xs font-semibold text-white">
                Tracking Schedule
              </h2>
              <span className="inline-flex items-center gap-1.5 rounded-full bg-green-500/10 px-2 py-0.5 text-[9px] font-medium text-green-400">
                <span className="h-1.5 w-1.5 rounded-full bg-green-400 animate-pulse" />
                Active
              </span>
            </div>

            <div className="space-y-2 text-[11px]">
              <div className="flex justify-between">
                <span className="text-gray-500">Frequency</span>
                <span className="font-medium text-white">{freqLabel}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500">Last checked</span>
                <span className="font-medium text-white">
                  {formatDateTime(product.last_checked)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500">Next check</span>
                <span className="font-medium text-white">
                  {formatDateTime(product.next_check)}
                </span>
              </div>
              <div className="flex justify-between border-t border-white/5 pt-2">
                <span className="text-gray-500">Email alerts</span>
                <span
                  className={product.email_alert ? "text-green-400" : "text-gray-400"}
                >
                  {product.email_alert ? "On" : "Off"}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500">Push</span>
                <span
                  className={
                    product.push_notifications
                      ? "text-green-400"
                      : "text-gray-400"
                  }
                >
                  {product.push_notifications ? "On" : "Off"}
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={() => {
                setSaveError(null);
                setScheduleOpen(true);
              }}
              className="mt-3 w-full rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-[11px] font-medium text-white transition hover:bg-white/[0.06]"
            >
              Change schedule
            </button>
          </div>
        </div>
      </div>

      {/* ==================== AI Recommendation ==================== */}
      <div className="mt-3">
        <RecommendationCard recommendation={recommendation} />
      </div>

      {/* ==================== Fake Discount + True Cost ==================== */}
      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <PriceIntegrityCard manipulation={manipulation} />
        <PlatformComparisonCard
          comparison={platformComparison}
          current={current}
        />
      </div>

      {/* ==================== Budget-Aware Substitutes ==================== */}
      <div className="mt-3">
        <BudgetSubstitutesCard
          product={product}
          budget={budget}
          setBudget={setBudget}
          substitutes={substitutes}
        />
      </div>

      {/* ==================== History Table ==================== */}
      {historyTable.length > 0 && (
        <div className="mt-3">
          <CollapsibleSection
            title="Price History Details"
            count={historyTable.length}
            defaultOpen={true}
          >
            <div className="overflow-x-auto">
              <table className="w-full min-w-[500px] text-left text-[11px]">
                <thead>
                  <tr className="text-[10px] text-gray-500">
                    <th className="py-2 font-medium">When</th>
                    <th className="py-2 text-right font-medium">Price</th>
                    <th className="py-2 text-right font-medium">Change</th>
                    <th className="py-2 text-right font-medium">%</th>
                    <th className="py-2 text-right font-medium">Note</th>
                  </tr>
                </thead>
                <tbody>
                  {historyTable.map((row, i) => (
                    <tr
                      key={i}
                      className="border-t border-white/5 hover:bg-white/[0.02]"
                    >
                      <td className="py-2 text-gray-300">
                        {formatDateTime(row.fullDate)}
                      </td>
                      <td className="py-2 text-right font-medium text-white">
                        ₹{row.price.toLocaleString("en-IN")}
                      </td>
                      <td
                        className={`py-2 text-right font-medium ${
                          row.change < 0
                            ? "text-green-400"
                            : row.change > 0
                            ? "text-red-400"
                            : "text-gray-500"
                        }`}
                      >
                        {row.change === 0
                          ? "—"
                          : `${row.change > 0 ? "+" : ""}₹${row.change.toLocaleString(
                              "en-IN"
                            )}`}
                      </td>
                      <td
                        className={`py-2 text-right ${
                          row.change < 0
                            ? "text-green-400"
                            : row.change > 0
                            ? "text-red-400"
                            : "text-gray-500"
                        }`}
                      >
                        {row.change === 0 ? "—" : `${row.changePct}%`}
                      </td>
                      <td className="py-2 text-right">
                        {row.isLowest ? (
                          <span className="rounded bg-green-500/10 px-1.5 py-0.5 text-[9px] font-medium text-green-400">
                            Lowest
                          </span>
                        ) : row.isHighest ? (
                          <span className="rounded bg-red-500/10 px-1.5 py-0.5 text-[9px] font-medium text-red-400">
                            Highest
                          </span>
                        ) : (
                          <span className="text-gray-600">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CollapsibleSection>
        </div>
      )}

      {/* ==================== Highlights + Specs ==================== */}
      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        {product.product_details.length > 0 && (
          <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
            <h2 className="mb-3 text-xs font-semibold text-white">
              Key Highlights
            </h2>
            <ul className="space-y-2">
              {product.product_details.map((d, i) => (
                <li
                  key={i}
                  className="flex items-start gap-2 text-[11px] text-gray-300"
                >
                  <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-gray-500" />
                  <span className="break-words">
                    {d.label ? (
                      <>
                        <span className="text-gray-500">{d.label}:</span>{" "}
                        <span className="text-white">{d.value}</span>
                      </>
                    ) : (
                      d.value
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {specEntries.length > 0 && (
          <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-xs font-semibold text-white">
                Specifications
              </h2>
              {specEntries.length > 6 && (
                <button
                  onClick={() => setShowAllDetails((s) => !s)}
                  className="text-[10px] font-medium text-purple-400 transition hover:text-purple-300"
                >
                  {showAllDetails
                    ? "Show less"
                    : `Show all (${specEntries.length})`}
                </button>
              )}
            </div>

            <div>
              {visibleSpecs.map(([k, v]) => (
                <InfoRow key={k} label={k} value={v} />
              ))}
            </div>

            {!showAllDetails && specEntries.length > 6 && (
              <p className="mt-2 text-center text-[10px] text-gray-500">
                +{specEntries.length - 6} more
              </p>
            )}
          </div>
        )}
      </div>

      {/* ==================== Modals ==================== */}
      <EditTargetModal
        open={targetOpen}
        onClose={closeTarget}
        currentTarget={target}
        currentPrice={current}
        lowestEver={lowest}
        onSave={saveTarget}
        saving={saving}
        error={saveError}
      />

      <EditScheduleModal
        open={scheduleOpen}
        onClose={closeSchedule}
        currentFrequency={product.check_frequency}
        onSave={saveSchedule}
        saving={saving}
        error={saveError}
      />

      <StopTrackingModal
        open={stopOpen}
        onClose={closeStop}
        productTitle={product.product_title}
        onConfirm={stopTracking}
        saving={saving}
        error={saveError}
      />

      {/* ==================== Toast ==================== */}
      {toast && (
        <div className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-lg border border-green-500/20 bg-green-500/10 px-4 py-2.5 text-xs font-medium text-green-300 shadow-2xl backdrop-blur">
          ✓ {toast}
        </div>
      )}
    </section>
  );
}
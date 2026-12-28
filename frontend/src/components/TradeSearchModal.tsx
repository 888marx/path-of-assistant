"use client";

import { useEffect, useState } from "react";
import {
  ExternalLink,
  Loader2,
  MessageSquare,
  Search,
  Shield,
  Sparkles,
  Swords,
  X,
} from "lucide-react";
import {
  TieredTradeSearchResponse,
  TradePriceTier,
  openTradeLink,
  runTieredTradeSearch,
} from "@/lib/api";

interface TradeSearchModalProps {
  isOpen: boolean;
  onClose: () => void;
  sessionId: string | null;
  hasBuild: boolean;
  onAskAssistant: (prompt: string) => void;
}

const SLOTS = [
  "Weapon 1",
  "Weapon 2",
  "Helmet",
  "Body Armour",
  "Gloves",
  "Boots",
  "Amulet",
  "Belt",
  "Ring 1",
  "Ring 2",
];

const DEFAULT_TIERS: TradePriceTier[] = [
  { label: "Budget", max_price: 15, currency: "exalted" },
  { label: "Mid-Tier", max_price: 2, currency: "divine" },
  { label: "Endgame", max_price: 10, currency: "divine" },
];

const STORAGE_KEY = "poa_trade_tiers_v1";

function loadSavedTiers(): TradePriceTier[] {
  if (typeof window === "undefined") return DEFAULT_TIERS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_TIERS;
    const parsed = JSON.parse(raw) as TradePriceTier[];
    if (Array.isArray(parsed) && parsed.length === 3) {
      return parsed.map((t, i) => ({
        label: String(t.label || DEFAULT_TIERS[i].label),
        max_price: Number(t.max_price) > 0 ? Number(t.max_price) : DEFAULT_TIERS[i].max_price,
        currency:
          t.currency === "divine" || t.currency === "chaos" || t.currency === "exalted"
            ? t.currency
            : DEFAULT_TIERS[i].currency,
      }));
    }
  } catch {
    // ignore corrupt storage
  }
  return DEFAULT_TIERS;
}

function focusIcon(focus: string) {
  if (focus === "offense") return <Swords className="h-3.5 w-3.5 text-[#c4b5fd]" />;
  if (focus === "defence") return <Shield className="h-3.5 w-3.5 text-emerald-400" />;
  return <Sparkles className="h-3.5 w-3.5 text-[#a78bfa]" />;
}

export default function TradeSearchModal({
  isOpen,
  onClose,
  sessionId,
  hasBuild,
  onAskAssistant,
}: TradeSearchModalProps) {
  const [slot, setSlot] = useState("Weapon 1");
  const [tiers, setTiers] = useState<TradePriceTier[]>(DEFAULT_TIERS);
  const [league, setLeague] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<TieredTradeSearchResponse | null>(null);

  useEffect(() => {
    setTiers(loadSavedTiers());
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const updateTier = (idx: number, patch: Partial<TradePriceTier>) => {
    setTiers((prev) => {
      const next = prev.map((t, i) => (i === idx ? { ...t, ...patch } : t));
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const handleSearch = async () => {
    if (!sessionId || !hasBuild || loading) return;
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const cleanTiers = tiers.map((t) => ({
        ...t,
        max_price: Math.max(1, Number(t.max_price) || 1),
      }));
      const res = await runTieredTradeSearch({
        session_id: sessionId,
        slot,
        tiers: cleanTiers,
        league: league.trim() || null,
      });
      if (!res.ok) {
        setError(res.message || "Could not build trade searches for this slot.");
      } else {
        setResult(res);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Trade search failed.");
    } finally {
      setLoading(false);
    }
  };

  const handleOpen = (e: React.MouseEvent, url: string | null) => {
    if (!url) return;
    void openTradeLink(e, url);
  };

  const handleAskSummary = () => {
    if (!result?.tiers) return;
    const summary = result.tiers
      .map((t) => `${t.label} (≤ ${t.max_price} ${t.currency})`)
      .join(", ");
    onAskAssistant(
      `Help me pick the best ${result.slot} upgrade across these price tiers (${summary}). Top PoB2-weighted mods: ${(result.top_mods || []).slice(0, 6).join("; ")}. Which prefixes/suffixes should I prioritize first?`
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-[#2a2a36] bg-[#111116] shadow-[0_24px_64px_rgba(0,0,0,0.85)]">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[#22222a] px-4 py-3">
          <div className="flex items-center gap-2">
            <Search className="h-4 w-4 text-[#a78bfa]" />
            <h2 className="text-sm font-semibold text-[#eae8e3]">
              Smart Trade Search (3 Price Ranges × 3 Possibilities)
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-[#8e8d98] hover:bg-[#1e1e28] hover:text-[#eae8e3]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Controls */}
        <div className="space-y-3 border-b border-[#22222a] bg-[#0d0d12] p-4">
          <div className="flex flex-wrap items-end gap-2.5">
            <label className="flex flex-col gap-1 text-[11px] text-[#9c9ba6]">
              Gear Slot
              <select
                value={slot}
                onChange={(e) => setSlot(e.target.value)}
                className="rounded-md border border-[#282834] bg-[#141418] px-2.5 py-1.5 text-xs text-[#eae8e3] focus:border-[#8b5cf6] focus:outline-none"
              >
                {SLOTS.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1 text-[11px] text-[#9c9ba6]">
              League (optional)
              <input
                value={league}
                onChange={(e) => setLeague(e.target.value)}
                placeholder="Auto-detect"
                className="w-36 rounded-md border border-[#282834] bg-[#141418] px-2.5 py-1.5 text-xs text-[#eae8e3] placeholder:text-[#666672] focus:border-[#8b5cf6] focus:outline-none"
              />
            </label>

            <button
              type="button"
              disabled={!hasBuild || !sessionId || loading}
              onClick={() => void handleSearch()}
              className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-[#8b5cf6] px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-[#7c3aed] disabled:opacity-40"
            >
              {loading ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Weighing in PoB2...
                </>
              ) : (
                <>
                  <Search className="h-3.5 w-3.5" />
                  Find Upgrades
                </>
              )}
            </button>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {tiers.map((tier, idx) => (
              <div
                key={idx}
                className="flex flex-col gap-1.5 rounded-lg border border-[#22222a] bg-[#141418] p-2.5"
              >
                <input
                  value={tier.label}
                  onChange={(e) => updateTier(idx, { label: e.target.value })}
                  className="bg-transparent text-[11px] font-semibold text-[#c4b5fd] focus:outline-none"
                />
                <div className="flex items-center gap-1.5">
                  <span className="text-[10px] text-[#7c7b88]">≤</span>
                  <input
                    type="number"
                    min={1}
                    step="any"
                    value={tier.max_price}
                    onChange={(e) =>
                      updateTier(idx, { max_price: Math.max(1, Number(e.target.value) || 1) })
                    }
                    className="w-16 rounded border border-[#282834] bg-[#0c0c10] px-1.5 py-1 font-mono text-xs text-[#eae8e3] focus:border-[#8b5cf6] focus:outline-none"
                  />
                  <select
                    value={tier.currency}
                    onChange={(e) =>
                      updateTier(idx, {
                        currency: e.target.value as "exalted" | "divine" | "chaos",
                      })
                    }
                    className="flex-1 rounded border border-[#282834] bg-[#0c0c10] px-1.5 py-1 text-[11px] text-[#eae8e3] focus:border-[#8b5cf6] focus:outline-none"
                  >
                    <option value="exalted">exalted</option>
                    <option value="divine">divine</option>
                    <option value="chaos">chaos</option>
                  </select>
                </div>
              </div>
            ))}
          </div>

          {!hasBuild && (
            <div className="rounded-md border border-[#3d2d5c] bg-[#191426] px-3 py-1.5 text-xs text-[#c4b5fd]">
              Load or sync a PoB2 character build first so PoB2 can weigh the exact prefixes & suffixes for your slot.
            </div>
          )}
          {error && (
            <div className="rounded-md border border-rose-500/40 bg-rose-950/30 px-3 py-1.5 text-xs text-rose-300">
              {error}
            </div>
          )}
        </div>

        {/* Results */}
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          {!result && !loading && (
            <div className="py-10 text-center text-xs text-[#8e8d98]">
              Pick a gear slot and set your 3 price ranges, then click{" "}
              <strong className="text-[#c4b5fd]">Find Upgrades</strong>. PoB2 will weigh the best
              prefixes & suffixes for your exact build and generate 3 tailored searches per price range.
            </div>
          )}

          {result?.ok && (
            <>
              {result.top_mods && result.top_mods.length > 0 && (
                <div className="rounded-lg border border-[#22222a] bg-[#141418] p-3">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-[#a78bfa]">
                      Top PoB2-Weighted Mods for {result.slot}
                    </span>
                    <button
                      type="button"
                      onClick={handleAskSummary}
                      className="inline-flex items-center gap-1 rounded border border-[#3d2d5c] bg-[#1b1629] px-2 py-0.5 text-[10.5px] font-medium text-[#c4b5fd] hover:border-[#8b5cf6]"
                    >
                      <MessageSquare className="h-3 w-3" />
                      Ask Assistant
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {result.top_mods.map((mod) => (
                      <span
                        key={mod}
                        className="rounded border border-[#282834] bg-[#0e0e13] px-2 py-0.5 text-[10.5px] text-[#d6d5dd]"
                      >
                        {mod}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {(result.tiers || []).map((tier) => (
                <div key={tier.label} className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-[#eae8e3]">{tier.label}</h3>
                    <span className="rounded-full border border-[#3d2d5c] bg-[#191426] px-2.5 py-0.5 font-mono text-[10.5px] font-medium text-[#c4b5fd]">
                      ≤ {tier.max_price} {tier.currency}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
                    {tier.possibilities.map((poss) => (
                      <div
                        key={`${tier.label}-${poss.id}`}
                        className="flex flex-col justify-between gap-2.5 rounded-lg border border-[#22222a] bg-[#141418] p-3"
                      >
                        <div className="space-y-1.5">
                          <div className="flex items-center gap-1.5 text-xs font-semibold text-[#eae8e3]">
                            {focusIcon(poss.focus)}
                            <span>{poss.title}</span>
                          </div>
                          <ul className="space-y-0.5 text-[10.5px] text-[#b4b3be]">
                            {poss.target_mods.slice(0, 4).map((m, i) => (
                              <li key={i} className="truncate" title={m}>
                                · {m}
                              </li>
                            ))}
                          </ul>
                        </div>
                        {poss.url ? (
                          <button
                            type="button"
                            onClick={(e) => handleOpen(e, poss.url)}
                            className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-[#3d2d5c] bg-[#1b1629] px-2.5 py-1.5 text-[11px] font-medium text-[#c4b5fd] transition hover:border-[#8b5cf6] hover:bg-[#241c38]"
                          >
                            <ExternalLink className="h-3 w-3" />
                            Open Trade
                          </button>
                        ) : (
                          <div className="text-[10.5px] text-rose-300">
                            {poss.message || "Search link unavailable."}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

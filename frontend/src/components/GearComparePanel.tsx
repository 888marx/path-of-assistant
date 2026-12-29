"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeftRight,
  Check,
  Copy,
  ExternalLink,
  Loader2,
  Lock,
  Sparkles,
  Square,
  Target,
  User,
  Wand2,
} from "lucide-react";
import {
  ItemRating,
  MobalyticsItem,
  RankedLiveListing,
  StagedLoadoutItem,
  VirtualLoadoutStatsResponse,
  evaluateVirtualLoadout,
  getSavedItemRatings,
  openTradeLink,
  rankLiveTradeListings,
} from "@/lib/api";

const POB_SLOT_MAP: Record<string, string> = {
  mainHand: "Weapon 1",
  offHand: "Weapon 2",
  helmet: "Helmet",
  body: "Body Armour",
  gloves: "Gloves",
  boots: "Boots",
  amulet: "Amulet",
  belt: "Belt",
  leftRing: "Ring 1",
  rightRing: "Ring 2",
};

const COMPARE_SLOTS = Object.keys(POB_SLOT_MAP);

const RATING_PRIORITY: Record<string, number> = {
  WEAK: 0,
  POOR: 0,
  REPLACE: 0,
  OK: 1,
  FAIR: 1,
  AVERAGE: 1,
  DECENT: 2,
  GOOD: 2,
  STRONG: 3,
  GREAT: 3,
  EXCELLENT: 4,
};

const BUDGET_WEIGHTS: Record<string, number> = {
  mainHand: 0.45,
  body: 0.14,
  amulet: 0.12,
  offHand: 0.08,
  helmet: 0.06,
  boots: 0.05,
  gloves: 0.04,
  rightRing: 0.03,
  leftRing: 0.02,
  belt: 0.01,
};

const CURRENCY_LABEL: Record<"divine" | "exalted" | "chaos", string> = {
  divine: "div",
  exalted: "ex",
  chaos: "chaos",
};

function slotSupports(slotKey: string, baseType?: string): { canQuality: boolean; maxSockets: number; canCatalyst: boolean; canAnoint: boolean } {
  const hint = (baseType || "").toLowerCase();
  if (slotKey === "amulet") return { canQuality: false, maxSockets: 0, canCatalyst: true, canAnoint: true };
  if (slotKey === "leftRing" || slotKey === "rightRing") return { canQuality: false, maxSockets: 0, canCatalyst: true, canAnoint: false };
  if (slotKey === "belt" || hint.includes("quiver")) return { canQuality: false, maxSockets: 0, canCatalyst: false, canAnoint: false };
  if (slotKey === "body") return { canQuality: true, maxSockets: 2, canCatalyst: false, canAnoint: false };
  if (slotKey === "helmet" || slotKey === "gloves" || slotKey === "boots") return { canQuality: true, maxSockets: 1, canCatalyst: false, canAnoint: false };
  if (slotKey === "offHand") {
    if (hint.includes("shield") || hint.includes("buckler") || hint.includes("focus") || hint.includes("targe")) {
      return { canQuality: true, maxSockets: 1, canCatalyst: false, canAnoint: false };
    }
    return { canQuality: false, maxSockets: 0, canCatalyst: false, canAnoint: false };
  }
  if (slotKey === "mainHand") {
    const isTwoHand = ["bow", "crossbow", "quarterstaff", "staff", "spear", "two", "great"].some((t) => hint.includes(t));
    return { canQuality: true, maxSockets: isTwoHand ? 2 : 1, canCatalyst: false, canAnoint: false };
  }
  return { canQuality: false, maxSockets: 0, canCatalyst: false, canAnoint: false };
}

function formatNum(val: number | null | undefined): string {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  return Math.round(val).toLocaleString("en-US");
}

function formatPct(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || Number.isNaN(pct)) return "—";
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

function pctColor(pct: number | null | undefined): string {
  if (pct === null || pct === undefined || pct === 0) return "text-[#92919c]";
  return pct > 0 ? "text-[#34d399]" : "text-[#f87171]";
}

function rarityClass(rarity: string | undefined): string {
  const r = (rarity || "").toLowerCase();
  if (r.includes("unique")) return "text-[#f29f4b]";
  if (r.includes("rare")) return "text-[#f2de9b]";
  if (r.includes("magic")) return "text-[#88aaff]";
  return "text-[#eae8e3]";
}

function ratingBadgeStyle(rating: string | null | undefined): string {
  const key = (rating || "").toUpperCase();
  if (key.includes("EXCELLENT") || key.includes("GREAT")) return "border-[#1f5c43] bg-[#0f291e] text-[#6ee7b7]";
  if (key.includes("GOOD") || key.includes("STRONG")) return "border-[#3f6b47] bg-[#162619] text-[#a7f3d0]";
  if (key.includes("FAIR") || key.includes("OK") || key.includes("AVERAGE")) return "border-[#6b5230] bg-[#241c10] text-[#fcd34d]";
  if (key.includes("POOR") || key.includes("WEAK") || key.includes("REPLACE")) return "border-[#6b2f2f] bg-[#241212] text-[#fca5a5]";
  return "border-[#2a2a35] bg-[#14141a] text-[#92919c]";
}

function SocketPips({ filled, max }: { filled: number; max: number }) {
  if (max <= 0) return null;
  return (
    <span className="inline-flex items-center gap-1" title={`${filled}/${max} rune sockets`}>
      {Array.from({ length: max }).map((_, idx) => (
        <span
          key={idx}
          className={`inline-block h-2.5 w-2.5 rounded-full border ${
            idx < filled ? "border-[#a78bfa] bg-[#7c3aed]" : "border-[#646273] bg-transparent"
          }`}
        />
      ))}
    </span>
  );
}

interface SlotSimCache {
  listings: RankedLiveListing[];
  url?: string | null;
  total?: number | null;
  fetchedCount?: number;
  evaluatedCount?: number;
  partial?: boolean;
  error?: string | null;
  errorCode?: string | null;
  retryAfter?: number;
}

interface GearComparePanelProps {
  sessionId: string | null;
  equippedItems: MobalyticsItem[];
  initialSlot?: string | null;
  initialListings?: RankedLiveListing[];
  initialSelectedId?: string | null;
}

export default function GearComparePanel({
  sessionId,
  equippedItems,
  initialSlot,
  initialListings,
  initialSelectedId,
}: GearComparePanelProps) {
  const availableItems = useMemo(
    () => equippedItems.filter((it) => COMPARE_SLOTS.includes(it.slot)),
    [equippedItems]
  );

  const [slot, setSlot] = useState<string>(() => {
    if (initialSlot && COMPARE_SLOTS.includes(initialSlot)) return initialSlot;
    return availableItems[0]?.slot ?? "rightRing";
  });
  const [focus, setFocus] = useState<"balanced" | "offense" | "defence">("balanced");
  const [totalBudget, setTotalBudget] = useState<number>(200);
  const [currency, setCurrency] = useState<"divine" | "exalted" | "chaos">("divine");
  const [scanDepth, setScanDepth] = useState<10 | 20 | 30 | 50>(20);
  const [showAllRanked, setShowAllRanked] = useState(false);
  const [goalContext, setGoalContext] = useState<string>("");

  // Virtual optimization toggles (ALL ON by default)
  const [assumeMaxQuality, setAssumeMaxQuality] = useState(true);
  const [assumeMaxSockets, setAssumeMaxSockets] = useState(true);
  const [assumeAutoRunes, setAssumeAutoRunes] = useState(true);

  const [ratingsBySlot, setRatingsBySlot] = useState<Record<string, ItemRating>>({});
  const [simCache, setSimCache] = useState<Record<string, SlotSimCache>>({});
  const [selectedBySlot, setSelectedBySlot] = useState<Record<string, string>>({});
  const [stagedBySlot, setStagedBySlot] = useState<Record<string, RankedLiveListing>>({});
  const [loadoutStats, setLoadoutStats] = useState<VirtualLoadoutStatsResponse | null>(null);
  const [loadoutBusy, setLoadoutBusy] = useState(false);

  const [simmingSlot, setSimmingSlot] = useState<string | null>(null);
  const [fullSimStatus, setFullSimStatus] = useState<string | null>(null);
  const cancelFullRef = useRef(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [partnerSlot, setPartnerSlot] = useState<string>("rightRing");

  // Load saved build goal context per session
  useEffect(() => {
    if (typeof window === "undefined" || !sessionId) return;
    try {
      setGoalContext(window.localStorage.getItem(`poa_compare_goal_${sessionId}`) ?? "");
    } catch {
      // localStorage blocked
    }
  }, [sessionId]);

  const updateGoalContext = (value: string) => {
    setGoalContext(value);
    if (typeof window === "undefined" || !sessionId) return;
    try {
      window.localStorage.setItem(`poa_compare_goal_${sessionId}`, value);
    } catch {
      // localStorage blocked
    }
  };

  // Load saved item ratings to detect EXCELLENT vs upgradeable slots
  useEffect(() => {
    if (!sessionId) {
      setRatingsBySlot({});
      return;
    }
    let cancelled = false;
    getSavedItemRatings(sessionId)
      .then((rows) => {
        if (cancelled || !rows) return;
        const map: Record<string, ItemRating> = {};
        for (const r of rows) {
          map[r.slot] = r;
          for (const [pd, pob] of Object.entries(POB_SLOT_MAP)) {
            if (pob.toLowerCase() === (r.slot || "").toLowerCase()) {
              map[pd] = r;
            }
          }
        }
        setRatingsBySlot(map);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  // Reset Top 10 expansion when changing slots
  useEffect(() => {
    setShowAllRanked(false);
  }, [slot]);

  // Seed initial slot/listings when coming from ItemAdvicePopover
  useEffect(() => {
    if (initialSlot && COMPARE_SLOTS.includes(initialSlot)) {
      setSlot(initialSlot);
      if (initialListings && initialListings.length > 0) {
        setSimCache((prev) => ({
          ...prev,
          [initialSlot]: { listings: initialListings, error: null },
        }));
        setSelectedBySlot((prev) => ({
          ...prev,
          [initialSlot]: initialSelectedId ?? initialListings[0].id,
        }));
      }
    }
  }, [initialSlot, initialListings, initialSelectedId]);

  // Recalculate true combined Virtual Loadout stats whenever staged items change
  useEffect(() => {
    if (!sessionId) {
      setLoadoutStats(null);
      return;
    }
    const stagedPayload: StagedLoadoutItem[] = Object.entries(stagedBySlot)
      .filter(([, item]) => Boolean(item.pob_text))
      .map(([pdSlot, item]) => ({
        slot: POB_SLOT_MAP[pdSlot] ?? pdSlot,
        pob_text: item.pob_text as string,
      }));
    if (stagedPayload.length === 0) {
      setLoadoutStats(null);
      return;
    }
    let cancelled = false;
    setLoadoutBusy(true);
    evaluateVirtualLoadout({ session_id: sessionId, staged_items: stagedPayload })
      .then((res) => {
        if (!cancelled && res.ok) setLoadoutStats(res);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadoutBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, stagedBySlot]);

  // Compute smart budget split skipping EXCELLENT slots (unless all are EXCELLENT)
  const budgetAllocation = useMemo(() => {
    const upgradeable = COMPARE_SLOTS.filter((s) => {
      const r = (ratingsBySlot[s]?.rating || "").toUpperCase();
      return !r.includes("EXCELLENT");
    });
    const activeSlots = upgradeable.length > 0 ? upgradeable : COMPARE_SLOTS;
    const totalWeight = activeSlots.reduce((acc, s) => acc + (BUDGET_WEIGHTS[s] ?? 0.05), 0);
    const map: Record<string, { share: number; amount: number; skipped: boolean }> = {};
    for (const s of COMPARE_SLOTS) {
      if (!activeSlots.includes(s)) {
        map[s] = { share: 0, amount: 0, skipped: true };
      } else {
        const share = (BUDGET_WEIGHTS[s] ?? 0.05) / totalWeight;
        map[s] = { share, amount: Math.max(1, Math.round(share * totalBudget)), skipped: false };
      }
    }
    return { activeSlots, map };
  }, [ratingsBySlot, totalBudget]);

  const stagedList = useMemo(() => Object.values(stagedBySlot), [stagedBySlot]);
  const stagedCost = useMemo(() => {
    let total = 0;
    for (const it of stagedList) {
      const amt = Number(it.price?.amount ?? 0);
      const itemCur = (it.price?.currency || "").toLowerCase();
      if (itemCur === currency) total += amt;
      total += it.virtual_edits?.rune_cost_div ?? 0;
    }
    return total;
  }, [stagedList, currency]);

  const stagedPayloadFor = (excludeSlot: string): StagedLoadoutItem[] =>
    Object.entries(stagedBySlot)
      .filter(([s, item]) => s !== excludeSlot && Boolean(item.pob_text))
      .map(([s, item]) => ({
        slot: POB_SLOT_MAP[s] ?? s,
        pob_text: item.pob_text as string,
      }));

  const simSingleSlot = async (
    targetSlot: string,
    maxPrice: number,
    options?: { stagedOverride?: StagedLoadoutItem[]; requiredStats?: string[] }
  ): Promise<SlotSimCache> => {
    if (!sessionId) {
      return { listings: [], error: "Load a PoB2 build first to simulate live market items." };
    }
    setSimmingSlot(targetSlot);
    try {
      const res = await rankLiveTradeListings({
        session_id: sessionId,
        slot: POB_SLOT_MAP[targetSlot] ?? targetSlot,
        focus,
        max_price: Math.max(1, maxPrice),
        currency,
        max_listings: scanDepth,
        goal_context: goalContext.trim() || null,
        staged_items: options?.stagedOverride ?? stagedPayloadFor(targetSlot),
        required_stats: options?.requiredStats,
        assume_max_quality: assumeMaxQuality,
        assume_max_sockets: assumeMaxSockets,
        assume_auto_runes: assumeAutoRunes,
      });
      if (!res.ok) {
        const entry: SlotSimCache = {
          listings: [],
          url: res.url ?? null,
          error: res.message || "Could not rank live trade listings.",
          errorCode: res.error ?? null,
          retryAfter: res.retry_after_seconds,
        };
        setSimCache((prev) => ({ ...prev, [targetSlot]: entry }));
        return entry;
      }
      const rows = res.ranked ?? [];
      const entry: SlotSimCache = {
        listings: rows,
        url: res.url ?? null,
        total: res.total ?? rows.length,
        fetchedCount: res.fetched_count ?? rows.length,
        evaluatedCount: res.evaluated_count ?? rows.length,
        partial: Boolean(res.partial),
        error: rows.length === 0 ? "No live listings found within that budget." : null,
      };
      setSimCache((prev) => ({ ...prev, [targetSlot]: entry }));
      if (rows[0]?.id) {
        setSelectedBySlot((prev) => ({ ...prev, [targetSlot]: rows[0].id }));
      }
      return entry;
    } catch (err) {
      const entry: SlotSimCache = {
        listings: [],
        error: err instanceof Error ? err.message : "Live market simulation failed.",
      };
      setSimCache((prev) => ({ ...prev, [targetSlot]: entry }));
      return entry;
    } finally {
      setSimmingSlot((prev) => (prev === targetSlot ? null : prev));
    }
  };

  const sleepWithCountdown = async (seconds: number, labelPrefix: string) => {
    const end = Date.now() + Math.max(0, seconds) * 1000;
    while (Date.now() < end && !cancelFullRef.current) {
      const left = Math.max(1, Math.ceil((end - Date.now()) / 1000));
      setFullSimStatus(`${labelPrefix} (${left}s)…`);
      await new Promise((r) => window.setTimeout(r, Math.min(1000, Math.max(50, end - Date.now()))));
    }
  };

  const runFullGearSim = async () => {
    if (!sessionId || fullSimStatus) return;
    cancelFullRef.current = false;
    const targets = [...budgetAllocation.activeSlots].sort((a, b) => {
      const ra = (ratingsBySlot[a]?.rating || "").toUpperCase();
      const rb = (ratingsBySlot[b]?.rating || "").toUpperCase();
      return (RATING_PRIORITY[ra] ?? 2.5) - (RATING_PRIORITY[rb] ?? 2.5);
    });
    if (targets.length === 0) return;

    let remaining = totalBudget;
    const nextStaged: Record<string, RankedLiveListing> = { ...stagedBySlot };

    for (let i = 0; i < targets.length; i++) {
      if (cancelFullRef.current) break;
      const s = targets[i];
      const slotLabel = POB_SLOT_MAP[s] ?? s;
      const remainingSlots = targets.length - i;
      const alloc = Math.min(remaining, Math.max(1, Math.round(remaining / remainingSlots)));

      if (i > 0) {
        await sleepWithCountdown(2.5, `Pacing trade API before ${slotLabel}`);
        if (cancelFullRef.current) break;
      }

      setFullSimStatus(`Simming ${slotLabel} (${i + 1}/${targets.length}, up to ${alloc} ${CURRENCY_LABEL[currency]})…`);

      const stagedArg: StagedLoadoutItem[] = Object.entries(nextStaged)
        .filter(([key, it]) => key !== s && Boolean(it.pob_text))
        .map(([key, it]) => ({ slot: POB_SLOT_MAP[key] ?? key, pob_text: it.pob_text as string }));

      let res = await simSingleSlot(s, alloc, { stagedOverride: stagedArg });
      // Auto-wait and retry once on short rate-limit responses instead of aborting.
      if (
        res.errorCode === "rate_limited" &&
        res.retryAfter &&
        res.retryAfter > 0 &&
        res.retryAfter <= 25 &&
        !cancelFullRef.current
      ) {
        await sleepWithCountdown(res.retryAfter + 1, `Cooling down trade API for ${slotLabel}`);
        if (cancelFullRef.current) break;
        setFullSimStatus(`Retrying ${slotLabel} (${i + 1}/${targets.length})…`);
        res = await simSingleSlot(s, alloc, { stagedOverride: stagedArg });
      }

      const top = res.listings[0];
      if (top && ((top.dps_pct ?? 0) + (top.ehp_pct ?? 0) > 0)) {
        nextStaged[s] = top;
        setStagedBySlot({ ...nextStaged });
        const itemCur = (top.price?.currency || "").toLowerCase();
        const spent = itemCur === currency ? Number(top.price?.amount ?? 0) : 0;
        remaining = Math.max(1, remaining - spent);
      }
    }
    setFullSimStatus(null);
  };

  const findPartnerFix = async (shortMap: Record<string, number | { has: number; needed: number }>) => {
    const reqStats: string[] = [];
    for (const [attr, raw] of Object.entries(shortMap)) {
      const missing =
        typeof raw === "object" && raw !== null && "has" in raw && "needed" in raw
          ? Math.max(1, raw.needed - raw.has)
          : Math.max(1, Number(raw) || 1);
      const label = attr === "Dex" ? "Dexterity" : attr === "Str" ? "Strength" : attr === "Int" ? "Intelligence" : attr;
      reqStats.push(`+${missing} to ${label}`);
    }
    if (reqStats.length === 0) return;
    const budget = budgetAllocation.map[partnerSlot]?.amount || Math.max(5, Math.round(totalBudget * 0.15));
    setSlot(partnerSlot);
    await simSingleSlot(partnerSlot, budget, { requiredStats: reqStats });
  };

  const copyWhisper = async (item: RankedLiveListing) => {
    if (!item.whisper) return;
    try {
      await navigator.clipboard.writeText(item.whisper);
      setCopiedId(item.id);
      window.setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 1800);
    } catch {
      // Clipboard blocked
    }
  };

  const equipped = useMemo(
    () => availableItems.find((it) => it.slot === slot) ?? null,
    [availableItems, slot]
  );
  const currentCache = simCache[slot];
  const listings = currentCache?.listings ?? [];
  const error = currentCache?.error ?? null;
  const searchUrl = currentCache?.url ?? null;
  const totalMatches = currentCache?.total ?? null;
  const selected = useMemo(() => {
    const wantedId = selectedBySlot[slot];
    return listings.find((l) => l.id === wantedId) ?? listings[0] ?? null;
  }, [listings, selectedBySlot, slot]);

  const equippedRules = useMemo(() => slotSupports(slot, equipped?.base_type || equipped?.item_class), [slot, equipped]);
  const equippedAnoint = useMemo(() => {
    const all = [...(equipped?.stats ?? []), ...(equipped?.modifiers ?? [])];
    const hit = all.find((line) => line.toLowerCase().startsWith("allocates "));
    return hit ? hit.replace(/^allocates\s+/i, "") : null;
  }, [equipped]);
  const equippedMods = useMemo(() => {
    if (!equipped) return [];
    const seen = new Set<string>(equipped.rune_mods ?? []);
    const out: string[] = [];
    for (const line of [...(equipped.stats ?? []), ...(equipped.modifiers ?? [])]) {
      const trimmed = line.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    return out;
  }, [equipped]);

  const isSelectedStaged = Boolean(selected && stagedBySlot[slot]?.id === selected.id);
  const unit = CURRENCY_LABEL[currency];
  const segColors = ["bg-[#7c3aed]", "bg-[#a78bfa]", "bg-[#34d399]", "bg-[#f0a35c]", "bg-[#60a5fa]", "bg-[#c084fc]"];

  const slotCapInfo = selected?.craft_rules;
  const edits = selected?.virtual_edits;
  const hasVirtualChanges = Boolean(edits?.applied_labels?.length);

  return (
    <div className="flex w-full flex-col gap-3.5">
      {/* Top Controls Card */}
      <section className="rounded-xl border border-[#22222a] bg-[#0e0e13] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2 min-w-0">
            <ArrowLeftRight className="h-4 w-4 shrink-0 text-[#a78bfa]" />
            <h2 className="text-sm font-semibold text-[#eae8e3]">
              Gear Compare — Full Build Optimizer (PoB2)
            </h2>
          </div>
          <div className="flex items-center gap-2">
            {searchUrl && (
              <a
                href={searchUrl}
                onClick={(e) => void openTradeLink(e, searchUrl)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-xs text-[#a78bfa] hover:underline"
              >
                Full Search {totalMatches != null ? `(${totalMatches})` : ""}
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
            {fullSimStatus ? (
              <button
                type="button"
                onClick={() => {
                  cancelFullRef.current = true;
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#6b2f2f] bg-[#241212] px-3 py-1.5 text-xs font-semibold text-[#fca5a5] hover:border-[#f87171]"
              >
                <Square className="h-3 w-3" /> Stop ({fullSimStatus})
              </button>
            ) : (
              <button
                type="button"
                disabled={simmingSlot !== null || !sessionId}
                onClick={() => void runFullGearSim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#7c3aed] px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-[#8b5cf6] disabled:opacity-50"
              >
                <Wand2 className="h-3.5 w-3.5" />
                Sim Full Gear ({budgetAllocation.activeSlots.length} Slots)
              </button>
            )}
          </div>
        </div>

        {/* Build Goal & Synced Total Budget */}
        <div className="grid grid-cols-1 gap-3 [@container(min-width:780px)]:grid-cols-[minmax(0,1fr)_360px] [@container(min-width:1280px)]:grid-cols-[minmax(0,1fr)_420px]">
          <label className="block space-y-1">
            <span className="flex items-center gap-1.5 text-[11px] font-medium text-[#c4b5fd]">
              <Target className="h-3 w-3" /> Build Goal / Context
            </span>
            <input
              type="text"
              value={goalContext}
              onChange={(e) => updateGoalContext(e.target.value)}
              placeholder="e.g. Max boss DPS, keep 75% ele / 85% chaos res, need +25 Spirit..."
              className="w-full rounded-lg border border-[#2f2546] bg-[#14141a] px-3 py-1.5 text-xs text-[#eae8e3] placeholder:text-[#666473] focus:border-[#a78bfa] focus:outline-none"
            />
          </label>

          <div className="space-y-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-medium text-[#92919c]">Total Budget</span>
              <span className="text-[#6d6b7a]">Includes cheaper chaos/ex deals</span>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="range"
                min={5}
                max={500}
                step={5}
                value={Math.min(500, totalBudget)}
                onChange={(e) => setTotalBudget(Math.max(1, Number(e.target.value) || 1))}
                className="min-w-0 flex-1 accent-[#a78bfa]"
              />
              <input
                type="number"
                min={1}
                step="any"
                value={totalBudget}
                onChange={(e) => setTotalBudget(Math.max(1, Number(e.target.value) || 1))}
                aria-label="Exact total budget"
                className="w-20 shrink-0 rounded-lg border border-[#2a2a35] bg-[#14141a] px-2 py-1.5 text-right font-mono text-xs text-[#eae8e3] focus:border-[#a78bfa] focus:outline-none"
              />
              <select
                value={currency}
                onChange={(e) => setCurrency(e.target.value as "divine" | "exalted" | "chaos")}
                className="shrink-0 rounded-lg border border-[#2a2a35] bg-[#14141a] px-2 py-1.5 text-xs text-[#eae8e3] focus:border-[#a78bfa] focus:outline-none"
              >
                <option value="divine">Div</option>
                <option value="exalted">Ex</option>
                <option value="chaos">Chaos</option>
              </select>
            </div>
          </div>
        </div>

        {/* Priority + 3 Virtual Optimization Toggles */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#1e1e26] pt-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-medium text-[#92919c]">Priority:</span>
            <div className="inline-flex overflow-hidden rounded-lg border border-[#2a2a35] bg-[#14141a]">
              {(["balanced", "offense", "defence"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setFocus(f)}
                  className={`px-2.5 py-1 text-xs font-medium transition ${
                    focus === f ? "bg-[#251b38] text-[#c4b5fd]" : "text-[#8e8d94] hover:text-[#eae8e3]"
                  }`}
                >
                  {f === "balanced" ? "Balanced" : f === "offense" ? "Max DPS" : "Defence"}
                </button>
              ))}
            </div>
            <span
              className="text-[11px] font-medium text-[#92919c]"
              title="10 listings per trade fetch batch; 50 best for single-slot deep scans"
            >
              Scan:
            </span>
            <div
              className="inline-flex overflow-hidden rounded-lg border border-[#2a2a35] bg-[#14141a]"
              title="10 listings per trade fetch batch; 50 best for single-slot deep scans"
            >
              {([10, 20, 30, 50] as const).map((depth) => (
                <button
                  key={depth}
                  type="button"
                  onClick={() => setScanDepth(depth)}
                  className={`px-2 py-1 font-mono text-xs font-medium transition ${
                    scanDepth === depth ? "bg-[#251b38] text-[#c4b5fd]" : "text-[#8e8d94] hover:text-[#eae8e3]"
                  }`}
                >
                  {depth}
                </button>
              ))}
            </div>
            <button
              type="button"
              disabled={simmingSlot !== null || fullSimStatus !== null || !sessionId}
              onClick={() => void simSingleSlot(slot, budgetAllocation.map[slot]?.amount || totalBudget)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#4c3575] bg-[#181324] px-3 py-1 text-xs font-medium text-[#e9d5ff] transition hover:border-[#a78bfa] disabled:opacity-50"
            >
              {simmingSlot === slot && !fullSimStatus ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Sparkles className="h-3 w-3 text-[#a78bfa]" />
              )}
              {simmingSlot === slot && !fullSimStatus
                ? "Simming (pacing trade API)…"
                : `Sim ${POB_SLOT_MAP[slot] ?? slot}`}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[#d6d4de]" title="Weapons & Armour only (uncorrupted)">
              <input type="checkbox" checked={assumeMaxQuality} onChange={(e) => setAssumeMaxQuality(e.target.checked)} className="h-3.5 w-3.5 accent-[#a78bfa]" />
              <span>Max 20% Quality</span>
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[#d6d4de]" title="Socketable Weapons & Armour only (uncorrupted)">
              <input type="checkbox" checked={assumeMaxSockets} onChange={(e) => setAssumeMaxSockets(e.target.checked)} className="h-3.5 w-3.5 accent-[#a78bfa]" />
              <span>Max Sockets (Artificer)</span>
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[#d6d4de]" title="Auto-fill/overwrite runes on uncorrupted socketable gear">
              <input type="checkbox" checked={assumeAutoRunes} onChange={(e) => setAssumeAutoRunes(e.target.checked)} className="h-3.5 w-3.5 accent-[#a78bfa]" />
              <span>Auto-Fill / Overwrite Runes</span>
            </label>
          </div>
        </div>

        {/* Smart Budget Split Bar */}
        <div className="space-y-1 pt-0.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#8e8d94]">
            <span>Smart split (skips <strong className="text-[#6ee7b7]">EXCELLENT</strong> slots; unused rolls over)</span>
            <span className="truncate font-mono text-[#c4b5fd]">
              {budgetAllocation.activeSlots
                .slice(0, 5)
                .map((s) => `${POB_SLOT_MAP[s]} ${budgetAllocation.map[s].amount}${unit}`)
                .join(" · ")}
            </span>
          </div>
          <div className="flex h-2 w-full overflow-hidden rounded-full border border-[#22222a] bg-[#14141a]">
            {budgetAllocation.activeSlots.map((s, idx) => (
              <div
                key={s}
                title={`${POB_SLOT_MAP[s]}: ${budgetAllocation.map[s].amount} ${unit}`}
                style={{ width: `${budgetAllocation.map[s].share * 100}%` }}
                className={`h-full border-r border-[#0e0e13] last:border-r-0 ${segColors[idx % segColors.length]}`}
              />
            ))}
          </div>
        </div>
      </section>

      {/* Virtual Loadout Summary Bar */}
      <section className="rounded-xl border border-[#2f2546] bg-[#120f1a] px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1.5 text-xs">
            <div>
              <div className="text-[10px] uppercase tracking-wide text-[#92919c]">Virtual Loadout</div>
              <div className="font-semibold text-[#eae8e3]">
                {stagedList.length} staged {stagedList.length === 1 ? "item" : "items"}
                {loadoutBusy && <Loader2 className="ml-1.5 inline h-3 w-3 animate-spin text-[#a78bfa]" />}
              </div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-wide text-[#92919c]">Combined DPS</div>
              <div className="font-mono font-semibold text-[#eae8e3]">
                {loadoutStats ? (
                  <>
                    {formatNum(loadoutStats.dps_before)} →{" "}
                    <span className={pctColor(loadoutStats.dps_pct)}>
                      {formatNum(loadoutStats.dps_after)} ({formatPct(loadoutStats.dps_pct)})
                    </span>
                  </>
                ) : (
                  <span className="text-[#8e8d94]">Stage items to combine</span>
                )}
              </div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-wide text-[#92919c]">Combined EHP</div>
              <div className="font-mono font-semibold text-[#eae8e3]">
                {loadoutStats ? (
                  <>
                    {formatNum(loadoutStats.ehp_before)} →{" "}
                    <span className={pctColor(loadoutStats.ehp_pct)}>
                      {formatNum(loadoutStats.ehp_after)} ({formatPct(loadoutStats.ehp_pct)})
                    </span>
                  </>
                ) : (
                  <span className="text-[#8e8d94]">—</span>
                )}
              </div>
            </div>
            <div>
              <div className="text-[10px] uppercase tracking-wide text-[#92919c]">Total Cost</div>
              <div className={`font-mono font-semibold ${stagedCost > totalBudget ? "text-[#fca5a5]" : "text-[#e9d5ff]"}`}>
                {stagedCost.toFixed(1).replace(/\.0$/, "")} / {totalBudget} {unit}
              </div>
            </div>
          </div>

          {stagedList.length > 0 && (
            <button
              type="button"
              onClick={() => setStagedBySlot({})}
              className="rounded-lg border border-[#2f2546] bg-[#181324] px-2.5 py-1 text-xs text-[#c4b5fd] hover:border-[#a78bfa]"
            >
              Clear Loadout
            </button>
          )}
        </div>

        {loadoutStats && (
          <div className="mt-2.5 space-y-2 border-t border-[#221b35] pt-2.5 font-mono text-[11px]">
            {loadoutStats.defences && (() => {
              const d = loadoutStats.defences;
              const pillTone = (delta: number) =>
                delta > 0
                  ? "border-[#1f5c43] bg-[#0f2419] text-[#6ee7b7]"
                  : delta < 0
                    ? "border-[#6b2f2f] bg-[#241212] text-[#fca5a5]"
                    : "border-[#2a2a35] bg-[#161422] text-[#eae8e3]";
              const fmtDelta = (val: number) => `${val > 0 ? "+" : ""}${formatNum(val)}`;
              const hasEvaPct = d.evade_chance.before > 0 || d.evade_chance.after > 0;
              return (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={`rounded border px-2 py-0.5 ${pillTone(d.life.delta)}`}>
                    <span className="font-sans text-[#f08b8b]">HP</span>{" "}
                    {d.life.delta !== 0
                      ? `${formatNum(d.life.before)} → ${formatNum(d.life.after)} (${fmtDelta(d.life.delta)})`
                      : formatNum(d.life.after)}
                  </span>
                  <span className={`rounded border px-2 py-0.5 ${pillTone(d.energy_shield.delta)}`}>
                    <span className="font-sans text-[#8fc7f8]">ES</span>{" "}
                    {d.energy_shield.delta !== 0
                      ? `${formatNum(d.energy_shield.before)} → ${formatNum(d.energy_shield.after)} (${fmtDelta(d.energy_shield.delta)})`
                      : formatNum(d.energy_shield.after)}
                  </span>
                  <span className={`rounded border px-2 py-0.5 ${pillTone(d.evasion.delta || d.evade_chance.delta)}`}>
                    <span className="font-sans text-[#6ee7b7]">Evasion</span>{" "}
                    {d.evasion.delta !== 0
                      ? `${formatNum(d.evasion.before)} → ${formatNum(d.evasion.after)}`
                      : formatNum(d.evasion.after)}
                    {hasEvaPct && (
                      <span className="opacity-85">
                        {" "}
                        ({d.evade_chance.delta !== 0
                          ? `${d.evade_chance.before}% → ${d.evade_chance.after}%`
                          : `${d.evade_chance.after}%`})
                      </span>
                    )}
                  </span>
                  <span
                    className={`rounded border px-2 py-0.5 ${pillTone(d.deflect_chance.delta || d.deflection_rating.delta)}`}
                    title={`Deflection Rating: ${formatNum(d.deflection_rating.before)} → ${formatNum(d.deflection_rating.after)}`}
                  >
                    <span className="font-sans text-[#c4b5fd]">Deflect</span>{" "}
                    {d.deflect_chance.delta !== 0
                      ? `${d.deflect_chance.before}% → ${d.deflect_chance.after}%`
                      : `${d.deflect_chance.after}%`}
                  </span>
                </div>
              );
            })()}
            <div className="flex flex-wrap items-center gap-1.5">
              {[
                { label: "Fire", val: `${loadoutStats.resists.fire}%`, ok: loadoutStats.resists.fire >= 75 },
                { label: "Cold", val: `${loadoutStats.resists.cold}%`, ok: loadoutStats.resists.cold >= 75 },
                { label: "Light", val: `${loadoutStats.resists.lightning}%`, ok: loadoutStats.resists.lightning >= 75 },
                { label: "Chaos", val: `${loadoutStats.resists.chaos}%`, ok: loadoutStats.resists.chaos >= 75 },
                { label: "Str", val: `${loadoutStats.attributes.str}/${loadoutStats.attributes.req_str}`, ok: loadoutStats.attributes.str >= loadoutStats.attributes.req_str },
                { label: "Dex", val: `${loadoutStats.attributes.dex}/${loadoutStats.attributes.req_dex}`, ok: loadoutStats.attributes.dex >= loadoutStats.attributes.req_dex },
                { label: "Int", val: `${loadoutStats.attributes.int}/${loadoutStats.attributes.req_int}`, ok: loadoutStats.attributes.int >= loadoutStats.attributes.req_int },
              ].map((p) => (
                <span
                  key={p.label}
                  className={`rounded border px-2 py-0.5 ${
                    p.ok
                      ? "border-[#1f5c43] bg-[#0f2419] text-[#6ee7b7]"
                      : "border-[#6b5230] bg-[#241c10] text-[#fcd34d]"
                  }`}
                >
                  {p.label} {p.val} {p.ok ? "✓" : "⚠"}
                </span>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Main Split: 10-Slot Sidebar + Right Comparison */}
      <div className="grid grid-cols-1 gap-3.5 [@container(min-width:860px)]:grid-cols-[260px_minmax(0,1fr)] [@container(min-width:1320px)]:grid-cols-[300px_minmax(0,1fr)]">
        <aside className="rounded-xl border border-[#22222a] bg-[#0e0e13] p-3">
          <div className="mb-2 flex items-center justify-between px-1">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-[#92919c]">
              Full Gear ({availableItems.length})
            </span>
          </div>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-1.5 [@container(min-width:860px)]:grid-cols-1">
            {COMPARE_SLOTS.map((slotKey) => {
              const it = availableItems.find((x) => x.slot === slotKey);
              const rating = ratingsBySlot[slotKey]?.rating;
              const alloc = budgetAllocation.map[slotKey];
              const isSelected = slotKey === slot;
              const stagedHere = Boolean(stagedBySlot[slotKey]);
              const cachedTop = simCache[slotKey]?.listings[0];
              return (
                <button
                  key={slotKey}
                  type="button"
                  onClick={() => setSlot(slotKey)}
                  className={`flex items-start gap-2.5 rounded-lg border p-2 text-left transition ${
                    isSelected
                      ? "border-[#a78bfa] bg-[#181226]"
                      : "border-[#1e1e26] bg-[#111117] hover:border-[#372952]"
                  }`}
                >
                  {it?.icon_url ? (
                    <img
                      src={it.icon_url}
                      alt={it.name}
                      className="h-9 w-9 shrink-0 rounded border border-[#2a2a35] bg-[#0a0a0f] object-contain p-0.5"
                    />
                  ) : (
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded border border-[#22222a] bg-[#0a0a0f] text-[10px] text-[#666473]">
                      —
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1">
                      <span className="text-[10px] font-medium uppercase text-[#8e8d94]">
                        {POB_SLOT_MAP[slotKey]}
                      </span>
                      {rating && (
                        <span className={`rounded border px-1 py-px text-[9px] font-semibold uppercase ${ratingBadgeStyle(rating)}`}>
                          {rating}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-1">
                      <span className={`truncate text-xs font-semibold ${it ? (it.is_unique ? "text-[#f29f4b]" : "text-[#f2de9b]") : "text-[#666473]"}`}>
                        {it ? it.name : "Empty"}
                      </span>
                      {stagedHere && <span className="shrink-0 text-[10px] font-semibold text-[#6ee7b7]">✓</span>}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] text-[#8e8d94]">
                      <span>{alloc?.skipped ? "Skipped" : `${alloc?.amount ?? 0}${unit}`}</span>
                      {simmingSlot === slotKey ? (
                        <span className="inline-flex items-center gap-1 text-[#c4b5fd]">
                          <Loader2 className="h-2.5 w-2.5 animate-spin" /> Sim
                        </span>
                      ) : cachedTop ? (
                        <span className={pctColor((cachedTop.dps_pct ?? 0) + (cachedTop.ehp_pct ?? 0))}>
                          {Math.abs(cachedTop.dps_pct ?? 0) >= Math.abs(cachedTop.ehp_pct ?? 0)
                            ? `${formatPct(cachedTop.dps_pct)} DPS`
                            : `${formatPct(cachedTop.ehp_pct)} EHP`}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </aside>

        {/* Right Detail Pane */}
        <div className="flex min-w-0 flex-col gap-3">
          {error && (
            <div className="rounded-lg border border-[#5c2b2b] bg-[#1e1010] px-3 py-2 text-xs text-[#fca5a5]">
              {error}
            </div>
          )}

          {/* Top Ranked Strip */}
          {listings.length > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#92919c]">
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    Evaluated <strong className="font-mono text-[#eae8e3]">{currentCache?.evaluatedCount ?? listings.length}</strong>{" "}
                    of <strong className="font-mono text-[#eae8e3]">{totalMatches ?? listings.length}</strong> live listings
                  </span>
                  {currentCache?.partial && (
                    <span className="rounded border border-[#6b5230] bg-[#241c10] px-1.5 py-0.5 text-[10px] font-medium text-[#fcd34d]">
                      · partial (rate limit)
                    </span>
                  )}
                </div>
                {listings.length > 5 && (
                  <button
                    type="button"
                    onClick={() => setShowAllRanked((prev) => !prev)}
                    className="rounded border border-[#2f2546] bg-[#181324] px-2 py-0.5 text-[11px] font-medium text-[#c4b5fd] transition hover:border-[#a78bfa]"
                  >
                    {showAllRanked ? "Show Top 5" : `Show #6–#${listings.length}`}
                  </button>
                )}
              </div>
              <div className="grid grid-cols-[repeat(auto-fit,minmax(165px,1fr))] gap-2">
                {(showAllRanked ? listings : listings.slice(0, 5)).map((item, idx) => {
                  const active = selected?.id === item.id;
                  const staged = stagedBySlot[slot]?.id === item.id;
                  return (
                    <button
                      key={item.id || `${item.name}-${idx}`}
                      type="button"
                      onClick={() => setSelectedBySlot((prev) => ({ ...prev, [slot]: item.id }))}
                      className={`flex flex-col gap-1 rounded-lg border p-2.5 text-left transition ${
                        active ? "border-[#a78bfa] bg-[#191326]" : "border-[#22222a] bg-[#0e0e13] hover:border-[#3d2d5c]"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1 text-[10px] text-[#92919c]">
                        <span className="font-semibold text-[#c4b5fd]">#{idx + 1} {staged ? "✓" : ""}</span>
                        <span className="rounded bg-[#1b1629] px-1.5 py-0.5 font-mono text-[#e9d5ff]">{item.price.text}</span>
                      </div>
                      <div className={`truncate text-xs font-semibold ${rarityClass(item.rarity)}`}>{item.name}</div>
                      <div className="truncate text-[10px] text-[#8e8d94]">
                        {item.seller || "Unknown"}
                        {item.craft_rules?.locked ? ` · ${item.craft_rules.lock_reason}` : ""}
                      </div>
                      <div className="mt-0.5 flex flex-wrap gap-1.5 font-mono text-[10px]">
                        <span className={pctColor(item.dps_pct)}>DPS {formatPct(item.dps_pct)}</span>
                        <span className={pctColor(item.ehp_pct)}>EHP {formatPct(item.ehp_pct)}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Deficit Alert + Partner Fix */}
          {selected?.attributes_short && Object.keys(selected.attributes_short).length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[#6b5230] bg-[#1e170e] px-4 py-2.5 text-xs">
              <div className="flex items-center gap-2 text-[#fcd34d]">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>
                  Deficit detected:{" "}
                  <strong>
                    {Object.entries(selected.attributes_short)
                      .map(([k, v]) =>
                        typeof v === "object" && v !== null && "has" in v && "needed" in v
                          ? `${k} (${v.has}/${v.needed})`
                          : `${k} -${v}`
                      )
                      .join(", ")}
                  </strong>
                </span>
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={partnerSlot}
                  onChange={(e) => setPartnerSlot(e.target.value)}
                  className="rounded-md border border-[#6b5230] bg-[#14100a] px-2 py-1 text-xs text-[#fcd34d]"
                >
                  {["rightRing", "leftRing", "amulet", "boots", "gloves", "helmet", "belt"]
                    .filter((s) => s !== slot)
                    .map((s) => (
                      <option key={s} value={s}>{POB_SLOT_MAP[s]}</option>
                    ))}
                </select>
                <button
                  type="button"
                  disabled={simmingSlot !== null}
                  onClick={() => void findPartnerFix(selected.attributes_short!)}
                  className="rounded-md bg-[#7c3aed] px-3 py-1 text-xs font-semibold text-white hover:bg-[#8b5cf6] disabled:opacity-50"
                >
                  Find Partner Fix
                </button>
              </div>
            </div>
          )}

          {/* Dynamic As-Listed vs Virtual Optimizations Bar */}
          {selected && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#2f2546] bg-[#120f1a] px-4 py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono">
                {slotCapInfo?.locked ? (
                  <>
                    <span className="inline-flex items-center gap-1 font-semibold text-[#fcd34d]">
                      <Lock className="h-3 w-3" /> {slotCapInfo.lock_reason} — Locked
                    </span>
                    <span className={pctColor(selected.dps_pct)}>DPS {formatPct(selected.dps_pct)}</span>
                    <span className={pctColor(selected.ehp_pct)}>EHP {formatPct(selected.ehp_pct)}</span>
                  </>
                ) : hasVirtualChanges ? (
                  <>
                    <span className="text-[#92919c]">
                      As listed: <strong className="text-[#eae8e3]">{formatPct(selected.raw_dps_pct)} DPS</strong>
                    </span>
                    <span className="text-[#6d6b7a]">→</span>
                    <span className="text-[#34d399]">
                      <strong>With {edits?.applied_labels.join(" + ")}: {formatPct(selected.dps_pct)} DPS</strong>
                    </span>
                    {(selected.ehp_pct ?? 0) !== 0 && (
                      <span className={pctColor(selected.ehp_pct)}>{formatPct(selected.ehp_pct)} EHP</span>
                    )}
                  </>
                ) : (
                  <>
                    <span className="text-[#92919c]">As listed (no virtual edits apply to {POB_SLOT_MAP[slot]}):</span>
                    <span className={pctColor(selected.dps_pct)}><strong>DPS {formatPct(selected.dps_pct)}</strong></span>
                    <span className={pctColor(selected.ehp_pct)}><strong>EHP {formatPct(selected.ehp_pct)}</strong></span>
                  </>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                {edits?.quality_to && (edits.quality_to > (edits.quality_from ?? 0)) && (
                  <span className="rounded border border-[#2f2546] bg-[#181324] px-2 py-0.5 text-[#c4b5fd]">
                    + {slotCapInfo?.quality_currency || "Quality"} {edits.quality_from ?? 0}% → {edits.quality_to}%
                  </span>
                )}
                {edits && edits.sockets_to > edits.sockets_from && (
                  <span className="rounded border border-[#2f2546] bg-[#181324] px-2 py-0.5 text-[#c4b5fd]">
                    + Artificer {edits.sockets_from} → {edits.sockets_to}
                  </span>
                )}
                {edits && edits.runes_added.length > 0 && (
                  <span className="rounded border border-[#7c3aed]/60 bg-[#251b38] px-2 py-0.5 text-[#e9d5ff]">
                    + {edits.runes_added.length} Rune{edits.runes_added.length > 1 ? "s" : ""}
                    {edits.rune_cost_div > 0 ? ` (~${edits.rune_cost_div} div)` : ""}
                  </span>
                )}
                {edits?.anoint_added && (
                  <span className="rounded border border-[#7c3aed]/60 bg-[#251b38] px-2 py-0.5 text-[#e9d5ff]">
                    + Anoint: {edits.anoint_added}
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Side-by-Side Comparison Cards */}
          <div className="grid grid-cols-1 gap-3.5 [@container(min-width:680px)]:grid-cols-2">
            {/* Left: Currently Equipped */}
            <section className="flex flex-col gap-3 rounded-xl border border-[#22222a] bg-[#0e0e13] p-4">
              <div className="flex items-center justify-between border-b border-[#1d1d26] pb-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-[#92919c]">
                  Currently Equipped · {POB_SLOT_MAP[slot]}
                </span>
                {ratingsBySlot[slot]?.rating && (
                  <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${ratingBadgeStyle(ratingsBySlot[slot].rating)}`}>
                    {ratingsBySlot[slot].rating}
                  </span>
                )}
              </div>
              {equipped ? (
                <>
                  <div className="flex items-center gap-3">
                    {equipped.icon_url && (
                      <img
                        src={equipped.icon_url}
                        alt={equipped.name}
                        className="h-12 w-12 shrink-0 rounded-lg border border-[#2a2a35] bg-[#14141a] object-contain p-1"
                      />
                    )}
                    <div className="min-w-0">
                      <div className={`truncate text-sm font-semibold ${equipped.is_unique ? "text-[#f29f4b]" : "text-[#f2de9b]"}`}>
                        {equipped.name}
                      </div>
                      <div className="truncate text-xs text-[#92919c]">
                        {equipped.base_type || equipped.item_class}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    {equippedRules.canQuality && (
                      <span className="rounded border border-[#2a2a35] bg-[#14141a] px-2 py-0.5 font-mono text-[#eae8e3]">
                        Quality: +{equipped.quality ?? 0}%
                      </span>
                    )}
                    {equippedRules.maxSockets > 0 && (
                      <span className="inline-flex items-center gap-1.5 rounded border border-[#2a2a35] bg-[#14141a] px-2 py-0.5 font-mono text-[#eae8e3]">
                        <SocketPips filled={equipped.sockets ?? 0} max={Math.max(equippedRules.maxSockets, equipped.sockets ?? 0)} />
                        {equipped.sockets ?? 0}/{Math.max(equippedRules.maxSockets, equipped.sockets ?? 0)} Sockets
                      </span>
                    )}
                    {equippedAnoint && (
                      <span className="rounded border border-[#2a2a35] bg-[#14141a] px-2 py-0.5 text-[#c4b5fd]">
                        Anoint: {equippedAnoint}
                      </span>
                    )}
                  </div>
                  <ul className="space-y-1 text-xs leading-relaxed text-[#d6d4de]">
                    {(equipped.rune_mods ?? []).map((rm, idx) => (
                      <li key={`rm-${idx}`} className="rounded border border-[#4c3575] bg-[#181324] px-2.5 py-1 text-[#e9d5ff]">
                        Rune: {rm}
                      </li>
                    ))}
                    {equippedMods.length > 0 ? (
                      equippedMods.map((mod, idx) => (
                        <li key={`${mod}-${idx}`} className="rounded bg-[#14141a] px-2.5 py-1">{mod}</li>
                      ))
                    ) : (
                      <li className="text-[#8e8d94]">No parsed modifiers on this item.</li>
                    )}
                  </ul>
                </>
              ) : (
                <p className="py-6 text-center text-xs text-[#8e8d94]">Nothing equipped in this slot.</p>
              )}
            </section>

            {/* Right: Live Market Upgrade */}
            <section className="flex flex-col gap-3 rounded-xl border border-[#3f6b47]/70 bg-[#0e1210] p-4">
              <div className="flex items-center justify-between border-b border-[#213325] pb-2">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-[#86d996]">
                  Live Market Upgrade
                </span>
                {selected && (
                  <span className="rounded bg-[#1b2b1e] px-2 py-0.5 font-mono text-[11px] font-semibold text-[#86d996]">
                    {selected.price.text}
                    {edits?.rune_cost_div ? ` + ~${edits.rune_cost_div}d runes` : ""}
                  </span>
                )}
              </div>

              {selected ? (
                <>
                  <div className="flex items-start gap-3">
                    {selected.icon && (
                      <img
                        src={selected.icon}
                        alt={selected.name}
                        className="h-12 w-12 shrink-0 rounded-lg border border-[#2b4230] bg-[#101712] object-contain p-1"
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className={`truncate text-sm font-semibold ${rarityClass(selected.rarity)}`}>
                        {selected.name}
                      </div>
                      <div className="truncate text-xs text-[#92919c]">
                        {selected.base_type}
                        {selected.ilvl ? ` · iLvl ${selected.ilvl}` : ""}
                        {selected.mirrored ? " · Mirrored" : selected.corrupted ? " · Corrupted" : ""}
                      </div>
                      <div className="mt-1 inline-flex items-center gap-1 rounded border border-[#2b4230] bg-[#131d15] px-2 py-0.5 text-[11px] text-[#c7eed0]">
                        <User className="h-3 w-3 text-[#86d996]" />
                        <span>{selected.seller || "Unknown seller"}</span>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    {slotCapInfo?.locked && (
                      <span className="inline-flex items-center gap-1 rounded border border-[#6b5230] bg-[#241c10] px-2 py-0.5 text-[#fcd34d]">
                        <Lock className="h-3 w-3" /> {slotCapInfo.lock_reason} — Locked
                      </span>
                    )}
                    {(slotCapInfo?.slot_supports_quality ?? slotCapInfo?.can_quality) && (
                      <span className="rounded border border-[#2b4230] bg-[#131d15] px-2 py-0.5 font-mono text-[#c7eed0]">
                        {edits?.quality_to && edits.quality_to > (edits.quality_from ?? 0)
                          ? `Quality: ${edits.quality_from ?? 0}% → +${edits.quality_to}%`
                          : `Quality: +${selected.quality ?? 0}%`}
                      </span>
                    )}
                    {(slotCapInfo?.slot_max_sockets ?? slotCapInfo?.max_craft_sockets ?? 0) > 0 && (
                      <span className="inline-flex items-center gap-1.5 rounded border border-[#2b4230] bg-[#131d15] px-2 py-0.5 font-mono text-[#c7eed0]">
                        <SocketPips
                          filled={edits?.sockets_to ?? selected.sockets ?? 0}
                          max={Math.max(slotCapInfo?.slot_max_sockets ?? 0, edits?.sockets_to ?? selected.sockets ?? 0)}
                        />
                        {edits && edits.sockets_to > edits.sockets_from
                          ? `${edits.sockets_from} → ${edits.sockets_to}/${slotCapInfo?.slot_max_sockets}`
                          : `${selected.sockets ?? 0}/${slotCapInfo?.slot_max_sockets} Sockets`}
                      </span>
                    )}
                    {slotCapInfo?.can_catalyst && !slotCapInfo.locked && (
                      <span className="rounded border border-[#2a2a35] bg-[#14141a] px-2 py-0.5 text-[#92919c]">
                        Catalysts optional
                      </span>
                    )}
                  </div>

                  {selected.why && (
                    <div className="rounded-lg border border-[#2b4230] bg-[#131d15] px-3 py-1.5 text-xs text-[#bbf7d0]">
                      {selected.why}
                    </div>
                  )}

                  <ul className="space-y-1 text-xs leading-relaxed text-[#e2ece4]">
                    {edits?.anoint_added && (
                      <li className="rounded border border-[#7c3aed]/60 bg-[#1e1630] px-2.5 py-1 text-[#e9d5ff]">
                        + Carry-over Anoint: Allocates {edits.anoint_added}
                      </li>
                    )}
                    {(edits?.runes_added ?? []).map((r, idx) => (
                      <li key={`vr-${idx}`} className="rounded border border-[#7c3aed]/60 bg-[#1e1630] px-2.5 py-1 text-[#e9d5ff]">
                        + Virtual Rune: {r}
                      </li>
                    ))}
                    {selected.mods.length > 0 ? (
                      selected.mods.map((mod, idx) => (
                        <li key={`${mod}-${idx}`} className="rounded bg-[#131d15] px-2.5 py-1">{mod}</li>
                      ))
                    ) : (
                      <li className="text-[#8e8d94]">No modifiers returned for this listing.</li>
                    )}
                  </ul>

                  <div className="mt-auto flex flex-wrap gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setStagedBySlot((prev) => {
                          const next = { ...prev };
                          if (isSelectedStaged) delete next[slot];
                          else next[slot] = selected;
                          return next;
                        });
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition ${
                        isSelectedStaged
                          ? "border border-[#4c3575] bg-[#181324] text-[#e9d5ff] hover:border-[#a78bfa]"
                          : "bg-[#7c3aed] text-white hover:bg-[#8b5cf6]"
                      }`}
                    >
                      {isSelectedStaged ? "Unstage from Loadout" : "Stage in Loadout"}
                    </button>
                    {selected.whisper && (
                      <button
                        type="button"
                        onClick={() => void copyWhisper(selected)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-[#3f6b47] bg-[#18291b] px-3 py-1.5 text-xs font-medium text-[#bbf7d0] transition hover:border-[#86d996]"
                      >
                        {copiedId === selected.id ? (
                          <><Check className="h-3.5 w-3.5" /> Copied</>
                        ) : (
                          <><Copy className="h-3.5 w-3.5" /> Copy Whisper</>
                        )}
                      </button>
                    )}
                    {selected.trade_url && (
                      <a
                        href={selected.trade_url}
                        onClick={(e) => void openTradeLink(e, selected.trade_url ?? undefined)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 rounded-md border border-[#6b5230] bg-[#1a1610] px-3 py-1.5 text-xs font-medium text-[#ecc987] transition hover:border-[#a78bfa]"
                      >
                        Open Seller&apos;s Item
                        <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    )}
                  </div>
                </>
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 py-10 text-center text-xs text-[#8e8d94]">
                  <Sparkles className="h-5 w-5 text-[#7c3aed]" />
                  <p>
                    Click <strong className="text-[#c4b5fd]">Sim {POB_SLOT_MAP[slot]}</strong> or{" "}
                    <strong className="text-[#c4b5fd]">Sim Full Gear</strong> to optimize your build within budget.
                  </p>
                </div>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}

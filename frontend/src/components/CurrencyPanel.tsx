"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeftRight,
  Coins,
  ExternalLink,
  Keyboard,
  Loader2,
  MessageSquare,
  RefreshCw,
  Search,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import {
  PoeNinjaCurrencyItem,
  PoeNinjaCurrencyOverview,
  PoeNinjaSearchResponse,
  fetchPoeNinjaCurrency,
  searchPoeNinjaAll,
} from "@/lib/api";
import {
  DEFAULT_CURRENCY_SHORTCUT,
  SHORTCUT_UPDATED_EVENT,
  formatKeyboardEventToCombo,
  isReservedEditingShortcut,
  loadCurrencyShortcut,
  saveCurrencyShortcut,
} from "@/lib/shortcuts";

interface CurrencyPanelProps {
  focusSearchTick?: number;
  onAskAssistant?: (prompt: string) => void;
}

type GroupId = "general" | "equipment" | "atlas";
type SortMode = "volume" | "price_desc" | "price_asc" | "change_desc";
type ConvertUnit = "divine" | "exalted" | "chaos";

interface CategoryDef {
  id: string;
  label: string;
  group: GroupId;
}

const GROUPS: Array<{ id: GroupId; label: string }> = [
  { id: "general", label: "General" },
  { id: "equipment", label: "Equipment" },
  { id: "atlas", label: "Atlas" },
];

const CATEGORIES: CategoryDef[] = [
  // General (15)
  { id: "Currency", label: "Currency", group: "general" },
  { id: "Fragments", label: "Fragments", group: "general" },
  { id: "Abyss", label: "Abyssal Bones", group: "general" },
  { id: "UncutGems", label: "Uncut Gems", group: "general" },
  { id: "LineageSupportGems", label: "Lineage Gems", group: "general" },
  { id: "Essences", label: "Essences", group: "general" },
  { id: "SoulCores", label: "Soul Cores", group: "general" },
  { id: "Idols", label: "Idols", group: "general" },
  { id: "Runes", label: "Runes", group: "general" },
  { id: "Ritual", label: "Omens", group: "general" },
  { id: "Expedition", label: "Expedition", group: "general" },
  { id: "Delirium", label: "Liquid Emotions", group: "general" },
  { id: "Breach", label: "Catalysts", group: "general" },
  { id: "Verisium", label: "Verisium", group: "general" },
  { id: "Forgemarks", label: "Forgemarks & Bloodlines", group: "general" },
  // Equipment (7)
  { id: "UniqueWeapons", label: "Unique Weapons", group: "equipment" },
  { id: "UniqueArmours", label: "Unique Armours", group: "equipment" },
  { id: "UniqueAccessories", label: "Unique Accessories", group: "equipment" },
  { id: "UniqueFlasks", label: "Unique Flasks", group: "equipment" },
  { id: "UniqueCharms", label: "Unique Charms", group: "equipment" },
  { id: "UniqueJewels", label: "Unique Jewels", group: "equipment" },
  { id: "UniqueSanctumRelics", label: "Unique Relics", group: "equipment" },
  // Atlas (2)
  { id: "UniqueTablets", label: "Unique Tablets", group: "atlas" },
  { id: "PrecursorTablets", label: "Precursor Tablets", group: "atlas" },
];

const CATEGORY_BY_ID = new Map(CATEGORIES.map((c) => [c.id, c]));

function fmtVal(value: number | undefined | null): string {
  if (value === undefined || value === null || Number.isNaN(value)) return "—";
  if (value >= 1000) return value.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (value >= 100) return value.toFixed(0);
  if (value >= 10) return value.toFixed(1);
  if (value >= 1) return value.toFixed(2);
  if (value >= 0.01) return value.toFixed(3);
  if (value > 0) return value.toFixed(4);
  return "0";
}

const AUTO_REFRESH_MS = 15 * 60 * 1000; // 15 minutes
const AUTO_REFRESH_S = 15 * 60;

function formatUpdatedAgo(fetchedAt: number | undefined | null, nowSec: number): string {
  if (!fetchedAt) return "";
  const diff = Math.max(0, nowSec - fetchedAt);
  if (diff < 60) return "Updated just now";
  if (diff < 3600) return `Updated ${Math.floor(diff / 60)}m ago`;
  return `Updated ${Math.floor(diff / 3600)}h ago`;
}

function fmtVolume(value: number | undefined | null): string {
  if (!value || Number.isNaN(value)) return "0";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return value.toFixed(0);
}

export default function CurrencyPanel({ focusSearchTick = 0, onAskAssistant }: CurrencyPanelProps) {
  const [group, setGroup] = useState<GroupId>("general");
  const [category, setCategory] = useState<string>("Currency");
  const [cache, setCache] = useState<Record<string, PoeNinjaCurrencyOverview>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [searchResult, setSearchResult] = useState<PoeNinjaSearchResponse | null>(null);
  const [searchingAll, setSearchingAll] = useState(false);
  const [sortMode, setSortMode] = useState<SortMode>("volume");
  const [userPickedSort, setUserPickedSort] = useState(false);

  const [convertAmount, setConvertAmount] = useState("1");
  const [convertUnit, setConvertUnit] = useState<ConvertUnit>("divine");
  const [nowSec, setNowSec] = useState<number>(() => Math.floor(Date.now() / 1000));
  const [lastSearchAt, setLastSearchAt] = useState<number | null>(null);

  const [shortcut, setShortcut] = useState<string>(DEFAULT_CURRENCY_SHORTCUT);
  const [recording, setRecording] = useState(false);
  const [shortcutHint, setShortcutHint] = useState<string | null>(null);

  const searchRef = useRef<HTMLInputElement>(null);
  const searchReqIdRef = useRef(0);

  const trimmedQuery = query.trim();
  const isSearchingAll = trimmedQuery.length > 0;

  useEffect(() => {
    setShortcut(loadCurrencyShortcut());
    const sync = () => setShortcut(loadCurrencyShortcut());
    window.addEventListener(SHORTCUT_UPDATED_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(SHORTCUT_UPDATED_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  useEffect(() => {
    if (!recording) return;
    document.body.dataset.recordingShortcut = "true";
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecording(false);
        setShortcutHint(null);
        return;
      }
      const combo = formatKeyboardEventToCombo(e);
      if (!combo) return;
      if (isReservedEditingShortcut(combo)) {
        setShortcutHint(`${combo} is reserved for editing.`);
        return;
      }
      saveCurrencyShortcut(combo);
      setShortcut(combo);
      setRecording(false);
      setShortcutHint(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      delete document.body.dataset.recordingShortcut;
    };
  }, [recording]);

  useEffect(() => {
    if (focusSearchTick > 0) {
      window.requestAnimationFrame(() => {
        searchRef.current?.focus();
        searchRef.current?.select();
      });
    }
  }, [focusSearchTick]);

  const loadCategory = useCallback(async (catId: string, refresh = false) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchPoeNinjaCurrency({ type: catId, refresh });
      if (!res?.ok) {
        setError(res?.message || "Could not load poe.ninja rates.");
        return;
      }
      setCache((prev) => ({ ...prev, [catId]: res }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load poe.ninja rates.");
    } finally {
      setLoading(false);
    }
  }, []);

  const runGlobalSearch = useCallback(async (q: string, refresh = false) => {
    const reqId = ++searchReqIdRef.current;
    setSearchingAll(true);
    setError(null);
    try {
      const res = await searchPoeNinjaAll({ q, limit: 120, refresh });
      if (reqId !== searchReqIdRef.current) return;
      if (!res?.ok) {
        setError(res?.message || "Could not search poe.ninja.");
        return;
      }
      setSearchResult(res);
      setLastSearchAt(Math.floor(Date.now() / 1000));
    } catch (err) {
      if (reqId !== searchReqIdRef.current) return;
      setError(err instanceof Error ? err.message : "Could not search poe.ninja.");
    } finally {
      if (reqId === searchReqIdRef.current) {
        setSearchingAll(false);
      }
    }
  }, []);

  // Tick relative "Updated Xm ago" label every 30s
  useEffect(() => {
    const id = window.setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 30_000);
    return () => window.clearInterval(id);
  }, []);

  // Load active category when missing from cache
  useEffect(() => {
    if (!cache[category]) {
      void loadCategory(category, false);
    }
  }, [category, cache, loadCategory]);

  // Background auto-refresh every 15m (and on returning to a visible tab if stale)
  const activeFetchedAt = isSearchingAll ? lastSearchAt : (cache[category]?.fetched_at ?? null);
  useEffect(() => {
    const refreshIfDue = (forceInterval: boolean) => {
      if (document.hidden) return;
      if (!forceInterval) {
        if (!activeFetchedAt) return;
        const ageSec = Math.floor(Date.now() / 1000) - activeFetchedAt;
        if (ageSec < AUTO_REFRESH_S) return;
      }
      if (isSearchingAll) {
        void runGlobalSearch(trimmedQuery, true);
      } else {
        void loadCategory(category, true);
      }
    };

    const intervalId = window.setInterval(() => refreshIfDue(true), AUTO_REFRESH_MS);
    const onVisibility = () => {
      if (!document.hidden) refreshIfDue(false);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [activeFetchedAt, category, isSearchingAll, loadCategory, runGlobalSearch, trimmedQuery]);

  // Debounced cross-category search across all 24 poe.ninja categories
  useEffect(() => {
    if (!trimmedQuery) {
      searchReqIdRef.current += 1;
      setSearchResult(null);
      setSearchingAll(false);
      return;
    }
    const timer = window.setTimeout(() => {
      void runGlobalSearch(trimmedQuery, false);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [trimmedQuery, runGlobalSearch]);

  const handleSelectGroup = (nextGroup: GroupId) => {
    setGroup(nextGroup);
    const first = CATEGORIES.find((c) => c.group === nextGroup);
    if (first && CATEGORY_BY_ID.get(category)?.group !== nextGroup) {
      setCategory(first.id);
      if (!userPickedSort) {
        setSortMode(nextGroup === "general" ? "volume" : "price_desc");
      }
    }
  };

  const handleSelectCategory = (cat: CategoryDef) => {
    setCategory(cat.id);
    setGroup(cat.group);
    if (!userPickedSort) {
      setSortMode(cat.group === "general" ? "volume" : "price_desc");
    }
  };

  const visibleCategories = useMemo(
    () => CATEGORIES.filter((c) => c.group === group),
    [group]
  );

  const currentData = cache[category] || null;
  const overview = (isSearchingAll ? searchResult : null) || currentData || cache.Currency || null;
  const coreRates = overview?.core_rates;

  const converted = useMemo(() => {
    const raw = Number.parseFloat(convertAmount);
    const amount = Number.isFinite(raw) && raw >= 0 ? raw : 0;
    const divToEx = coreRates?.divine_to_exalted || 0;
    const divToCh = coreRates?.divine_to_chaos || 0;
    if (divToEx <= 0 || divToCh <= 0) return null;

    let inDivine = 0;
    if (convertUnit === "divine") inDivine = amount;
    else if (convertUnit === "exalted") inDivine = amount / divToEx;
    else inDivine = amount / divToCh;

    return {
      divine: inDivine,
      exalted: inDivine * divToEx,
      chaos: inDivine * divToCh,
    };
  }, [convertAmount, convertUnit, coreRates]);

  const displayItems = useMemo(() => {
    const source = isSearchingAll
      ? searchResult?.items || []
      : currentData?.items || [];
    const list = [...source];

    list.sort((a, b) => {
      if (sortMode === "price_desc") return b.divine_value - a.divine_value;
      if (sortMode === "price_asc") return a.divine_value - b.divine_value;
      if (sortMode === "change_desc") return (b.change_7d_pct ?? -Infinity) - (a.change_7d_pct ?? -Infinity);
      // Volume sort: exchange items use volume_divine; stash items fall back to listing_count then divine_value.
      if (b.volume_divine !== a.volume_divine) return b.volume_divine - a.volume_divine;
      if ((b.listing_count ?? 0) !== (a.listing_count ?? 0)) {
        return (b.listing_count ?? 0) - (a.listing_count ?? 0);
      }
      return b.divine_value - a.divine_value;
    });
    return list;
  }, [isSearchingAll, searchResult, currentData, sortMode]);

  const buildItemPrompt = (item: PoeNinjaCurrencyItem) => {
    const league = overview?.league || "PoE 2";
    const basePart = item.base_type ? ` (${item.base_type})` : "";
    return `Check PoE 2 crafting/trade value for ${item.name}${basePart} in ${league} (currently ${fmtVal(item.exalted_value)} Ex / ${fmtVal(item.divine_value)} Div / ${fmtVal(item.chaos_value)} Chaos on poe.ninja).`;
  };

  return (
    <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-3 pb-6">
      {/* Header & Quick Converter */}
      <div className="space-y-2.5 rounded-md border border-[#22222a] bg-[#121218] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-[#eae8e3]">
              <Coins className="h-4 w-4 text-[#a78bfa]" />
              Quick Economy Check
            </span>
            {overview?.league && (
              <span className="rounded border border-[#3d2d5c] bg-[#1b1629] px-2 py-0.5 text-[10.5px] font-medium text-[#c4b5fd]">
                {overview.league}
              </span>
            )}
            {(isSearchingAll ? searchResult?.stale : currentData?.stale) && (
              <span className="rounded border border-amber-500/40 bg-amber-950/30 px-1.5 py-0.5 text-[10px] text-amber-300">
                cached offline
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setShortcutHint(null);
                setRecording((v) => !v);
              }}
              title="Click to change the quick Currency tab keyboard shortcut"
              className={`inline-flex items-center gap-1.5 rounded border px-2 py-1 text-[11px] font-medium transition ${
                recording
                  ? "border-[#a78bfa] bg-[#2a1f45] text-[#ede9fe]"
                  : "border-[#2a2a36] bg-[#141418] text-[#c4b5fd] hover:border-[#8b5cf6]"
              }`}
            >
              <Keyboard className="h-3.5 w-3.5 text-[#a78bfa]" />
              {recording ? "Press shortcut... (Esc)" : shortcut || "Set shortcut"}
            </button>

            {formatUpdatedAgo(activeFetchedAt, nowSec) && (
              <span
                className="text-[10.5px] text-[#8a8994]"
                title="Auto-refreshes every 15 minutes while open"
              >
                {formatUpdatedAgo(activeFetchedAt, nowSec)}
              </span>
            )}

            <button
              type="button"
              onClick={() =>
                void (isSearchingAll ? runGlobalSearch(trimmedQuery, true) : loadCategory(category, true))
              }
              disabled={loading || searchingAll}
              className="inline-flex items-center gap-1 rounded border border-[#2a2a36] bg-[#141418] px-2.5 py-1 text-[11px] font-medium text-[#d5d4dc] transition hover:border-[#8b5cf6] hover:text-white disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3 w-3 ${loading || searchingAll ? "animate-spin text-[#a78bfa]" : ""}`}
              />
              Refresh
            </button>

            {currentData?.source_url && !isSearchingAll && (
              <a
                href={currentData.source_url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded border border-[#3d2d5c] bg-[#1b1629] px-2.5 py-1 text-[11px] font-medium text-[#a78bfa] transition hover:border-[#a78bfa] hover:text-[#d8b4fe]"
              >
                poe.ninja
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
        </div>

        {shortcutHint && (
          <div className="rounded border border-rose-500/40 bg-rose-950/30 px-2.5 py-1 text-[11px] text-rose-300">
            {shortcutHint}
          </div>
        )}

        {/* Quick Converter Strip */}
        <div className="flex flex-wrap items-center gap-2 rounded border border-[#22222a] bg-[#0c0c10] px-2.5 py-2 text-xs">
          <div className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[#a78bfa]">
            <ArrowLeftRight className="h-3.5 w-3.5" />
            Convert
          </div>
          <input
            type="number"
            min="0"
            step="any"
            value={convertAmount}
            onChange={(e) => setConvertAmount(e.target.value)}
            className="w-20 rounded border border-[#2a2a36] bg-[#141418] px-2 py-1 text-xs text-[#eae8e3] focus:border-[#8b5cf6] focus:outline-none"
          />
          <select
            value={convertUnit}
            onChange={(e) => setConvertUnit(e.target.value as ConvertUnit)}
            className="rounded border border-[#2a2a36] bg-[#141418] px-2 py-1 text-xs text-[#eae8e3] focus:border-[#8b5cf6] focus:outline-none"
          >
            <option value="divine">Divine</option>
            <option value="exalted">Exalted</option>
            <option value="chaos">Chaos</option>
          </select>

          {converted ? (
            <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[#b4b3bd]">
              <span>=</span>
              <span className="rounded bg-[#1b1629] px-2 py-0.5 font-semibold text-[#ede9fe]">
                {fmtVal(converted.divine)} Div
              </span>
              <span className="rounded bg-[#181820] px-2 py-0.5 font-semibold text-[#eae8e3]">
                {fmtVal(converted.exalted)} Ex
              </span>
              <span className="rounded bg-[#181820] px-2 py-0.5 font-semibold text-[#eae8e3]">
                {fmtVal(converted.chaos)} Chaos
              </span>
              {coreRates && (
                <span className="ml-auto text-[10.5px] text-[#8a8994]">
                  1 Div = {fmtVal(coreRates.divine_to_exalted)} Ex · 1 Chaos = {fmtVal(coreRates.chaos_to_exalted)} Ex
                </span>
              )}
            </div>
          ) : (
            <span className="text-[11px] text-[#7a7984]">Waiting for live ratios...</span>
          )}
        </div>

        {/* Search + Sort Row */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#7a7984]" />
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search all 24 categories (currency, fragments, uniques, tablets, omens, runes...)"
              className="w-full rounded border border-[#2a2a36] bg-[#0c0c10] py-1.5 pl-8 pr-2.5 text-xs text-[#eae8e3] placeholder:text-[#6e6e7a] focus:border-[#8b5cf6] focus:outline-none"
            />
          </div>

          <select
            value={sortMode}
            onChange={(e) => {
              setUserPickedSort(true);
              setSortMode(e.target.value as SortMode);
            }}
            className="rounded border border-[#2a2a36] bg-[#0c0c10] px-2 py-1.5 text-xs text-[#d5d4dc] focus:border-[#8b5cf6] focus:outline-none"
          >
            <option value="volume">Sort: Volume / Listings</option>
            <option value="price_desc">Sort: Price (High → Low)</option>
            <option value="price_asc">Sort: Price (Low → High)</option>
            <option value="change_desc">Sort: 7d Change</option>
          </select>
        </div>

        {/* Group Tabs + Category Pills */}
        <div className="space-y-1.5 border-t border-[#1e1e26] pt-2">
          <div className="flex flex-wrap items-center gap-1">
            {GROUPS.map((g) => {
              const count = CATEGORIES.filter((c) => c.group === g.id).length;
              const active = group === g.id;
              return (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => handleSelectGroup(g.id)}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide transition ${
                    active
                      ? "bg-[#2a1f45] text-[#ede9fe]"
                      : "bg-[#141418] text-[#8a8994] hover:text-[#d5d4dc]"
                  }`}
                >
                  {g.label} <span className="text-[10px] font-normal opacity-75">({count})</span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-1">
            {visibleCategories.map((cat) => {
              const active = category === cat.id && !isSearchingAll;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => {
                    if (isSearchingAll) setQuery("");
                    handleSelectCategory(cat);
                  }}
                  className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition ${
                    active
                      ? "border-[#a78bfa]/50 bg-[#1b1629] text-[#c4b5fd]"
                      : "border-[#22222a] bg-[#0e0e13] text-[#9b9aa6] hover:border-[#3d2d5c] hover:text-[#eae8e3]"
                  }`}
                >
                  {cat.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {error && (
        <div className="rounded border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs text-rose-300">
          {error}
        </div>
      )}

      {isSearchingAll && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#3d2d5c] bg-[#1b1629]/70 px-2.5 py-1 text-[11px] text-[#c4b5fd]">
          <div className="inline-flex items-center gap-1.5">
            {searchingAll && <Loader2 className="h-3 w-3 animate-spin text-[#a78bfa]" />}
            <span>
              Searching all 24 categories ·{" "}
              <strong className="text-[#eae8e3]">
                {searchResult?.total_matches ?? displayItems.length}
              </strong>{" "}
              {(searchResult?.total_matches ?? displayItems.length) === 1 ? "result" : "results"}
              {searchResult?.matched_categories && searchResult.matched_categories.length > 0 && (
                <span className="text-[#9e94ba]">
                  {" "}
                  across {searchResult.matched_categories.length}{" "}
                  {searchResult.matched_categories.length === 1 ? "category" : "categories"}
                </span>
              )}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setQuery("")}
            className="text-[10.5px] font-medium text-[#a78bfa] transition hover:text-[#ede9fe]"
          >
            Clear
          </button>
        </div>
      )}

      {(isSearchingAll ? searchingAll && !searchResult : loading && !currentData) ? (
        <div className="flex items-center justify-center py-14 text-xs text-[#9b9aa6]">
          <Loader2 className="mr-2 h-4 w-4 animate-spin text-[#a78bfa]" />
          {isSearchingAll
            ? `Searching poe.ninja for "${trimmedQuery}"...`
            : `Loading live poe.ninja ${CATEGORY_BY_ID.get(category)?.label || category} prices...`}
        </div>
      ) : displayItems.length === 0 ? (
        <div className="rounded-md border border-[#22222a] bg-[#121218] px-4 py-10 text-center text-xs text-[#8a8994]">
          {isSearchingAll
            ? `No items match "${trimmedQuery}" across all 24 categories.`
            : "No items available in this category."}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2 [@container(min-width:560px)]:grid-cols-2 [@container(min-width:920px)]:grid-cols-3 [@container(min-width:1240px)]:grid-cols-4">
          {displayItems.map((item) => {
            const change = item.change_7d_pct ?? null;
            const positive = change !== null && change >= 0;
            const catLabel =
              item.category_label || CATEGORY_BY_ID.get(item.category_id || "")?.label || item.category;
            return (
              <div
                key={`${item.category_id || category}:${item.id}`}
                className="flex flex-col justify-between gap-2 rounded-md border border-[#22222a] bg-[#121218] p-2.5 transition hover:border-[#4c3575]"
              >
                <div className="flex items-start gap-2.5">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded border border-[#2a2a36] bg-[#0c0c10]">
                    {item.image ? (
                      <img
                        src={item.image}
                        alt={item.name}
                        className="h-7 w-7 object-contain"
                        loading="lazy"
                      />
                    ) : (
                      <Coins className="h-4 w-4 text-[#a78bfa]" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-semibold text-[#eae8e3]" title={item.name}>
                        {item.name}
                      </span>
                      {item.corrupted && (
                        <span className="shrink-0 rounded bg-rose-950/60 px-1 py-px text-[9px] font-medium text-rose-300">
                          Corrupted
                        </span>
                      )}
                    </div>
                    {(item.base_type || item.variant) && (
                      <div className="truncate text-[10px] text-[#9e94ba]">
                        {item.base_type}
                        {item.variant ? ` · ${item.variant}` : ""}
                      </div>
                    )}
                    <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-[#8a8994]">
                      <span className={isSearchingAll ? "text-[#c4b5fd]" : ""}>{catLabel}</span>
                      <span>·</span>
                      {item.listing_count !== null && item.listing_count !== undefined ? (
                        <span>{item.listing_count} listings</span>
                      ) : (
                        <span>Vol {fmtVolume(item.volume_divine)} Div</span>
                      )}
                    </div>
                  </div>
                  {change !== null && (
                    <span
                      className={`inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                        positive
                          ? "bg-emerald-950/50 text-emerald-300"
                          : "bg-rose-950/50 text-rose-300"
                      }`}
                    >
                      {positive ? <TrendingUp className="h-2.5 w-2.5" /> : <TrendingDown className="h-2.5 w-2.5" />}
                      {positive ? "+" : ""}
                      {change.toFixed(1)}%
                    </span>
                  )}
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-[#1e1e26] pt-2">
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px]">
                    <span className="font-semibold text-[#eae8e3]">
                      {fmtVal(item.exalted_value)} <span className="text-[10px] font-normal text-[#8e8d94]">Ex</span>
                    </span>
                    <span className="font-medium text-[#c4b5fd]">
                      {fmtVal(item.divine_value)} <span className="text-[10px] font-normal text-[#8e86a8]">Div</span>
                    </span>
                    <span className="text-[#b4b3bd]">
                      {fmtVal(item.chaos_value)} <span className="text-[10px] text-[#7a7984]">c</span>
                    </span>
                  </div>
                  {onAskAssistant && (
                    <button
                      type="button"
                      onClick={() => onAskAssistant(buildItemPrompt(item))}
                      className="inline-flex shrink-0 items-center gap-1 rounded border border-[#3d2d5c] bg-[#1b1629] px-1.5 py-0.5 text-[10px] font-medium text-[#c4b5fd] transition hover:border-[#8b5cf6]"
                      title={`Ask AI about ${item.name}`}
                    >
                      <MessageSquare className="h-2.5 w-2.5" />
                      Ask AI
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

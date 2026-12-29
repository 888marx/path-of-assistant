"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Crosshair,
  ExternalLink,
  FlaskConical,
  Hammer,
  Loader2,
  Lock,
  MessageSquare,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Swords,
  X,
} from "lucide-react";
import {
  CraftBase,
  CraftCurrencyTier,
  CraftEvaluateResponse,
  CraftItemState,
  CraftMod,
  CraftModGroup,
  CraftOddsResponse,
  CraftPoolResponse,
  MobalyticsBuild,
  MobalyticsVariant,
  OverlayLocalChangeResponse,
  PoeNinjaCurrencyOverview,
  applyCraftStep,
  calculateCraftOdds,
  equipOverlayItem,
  evaluateCraftedItem,
  fetchCraftBases,
  fetchCraftPool,
  fetchPoeNinjaCurrency,
} from "@/lib/api";

interface CraftingPanelProps {
  sessionId: string | null;
  build: MobalyticsBuild | null;
  activeVariant: MobalyticsVariant | null;
  onAskAssistant?: (prompt: string) => void;
  onEquipped?: (res: OverlayLocalChangeResponse) => void;
}

const CURRENCY_ACTIONS: Array<{ id: string; label: string; hint: string }> = [
  { id: "transmute", label: "Transmute", hint: "Normal → Magic (1 mod)" },
  { id: "augment", label: "Augment", hint: "Add 2nd mod to Magic" },
  { id: "regal", label: "Regal", hint: "Magic → Rare (+1 mod)" },
  { id: "alchemy", label: "Alchemy", hint: "Normal → Rare (4–6 mods)" },
  { id: "exalt", label: "Exalt", hint: "Add mod(s) to Rare" },
  { id: "chaos", label: "Chaos", hint: "Replace a mod on Rare" },
  { id: "annul", label: "Annul", hint: "Remove a random mod" },
  { id: "fracture", label: "Fracture", hint: "Lock 1 mod (needs 4+)" },
  { id: "desecrate", label: "Desecrate", hint: "Add a veiled/targeted mod" },
];

const ODDS_ACTIONS: Array<{ id: string; label: string }> = [
  { id: "exalt", label: "Exalt" },
  { id: "chaos", label: "Chaos" },
  { id: "regal", label: "Regal" },
  { id: "augment", label: "Augment" },
  { id: "transmute", label: "Transmute" },
  { id: "desecrate", label: "Desecrate" },
  { id: "essence", label: "Essence" },
];

const SLOT_LABEL_TO_POB: Record<string, string> = {
  mainhand: "Weapon 1",
  offhand: "Weapon 2",
  helmet: "Helmet",
  body: "Body Armour",
  gloves: "Gloves",
  boots: "Boots",
  amulet: "Amulet",
  belt: "Belt",
  leftring: "Ring 1",
  rightring: "Ring 2",
  extraring: "Ring 3",
};

function makeEmptyState(baseName: string, ilvl: number, quality = 20): CraftItemState {
  return {
    base_name: baseName,
    ilvl,
    quality,
    rarity: "normal",
    prefixes: [],
    suffixes: [],
    fractured_ids: [],
    history: [],
  };
}

function fmtPct(value: number | undefined | null): string {
  if (value === undefined || value === null || Number.isNaN(value)) return "—";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(1)}%`;
}

function rarityHeaderClass(rarity: CraftItemState["rarity"]): string {
  if (rarity === "rare") return "border-[#7c3aed]/70 bg-[#1f1830] text-[#d8b4fe]";
  if (rarity === "magic") return "border-[#4b6fa8]/70 bg-[#0d1624] text-[#92bbff]";
  return "border-[#4d4642]/70 bg-[#171514] text-[#d9d2cc]";
}

function ModGroupList({
  title,
  groups,
  selectedTargets,
  existingGroups,
  onToggleTarget,
  onAddMod,
}: {
  title: string;
  groups: CraftModGroup[];
  selectedTargets: Set<string>;
  existingGroups: Set<string>;
  onToggleTarget: (group: string) => void;
  onAddMod: (mod: CraftMod) => void;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  return (
    <div className="flex min-w-0 flex-col rounded border border-[#24242e] bg-[#101015]">
      <div className="flex items-center justify-between border-b border-[#22222a] px-2.5 py-1.5">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-[#a78bfa]">
          {title} ({groups.length})
        </span>
      </div>
      <div className="max-h-[340px] divide-y divide-[#1d1d26] overflow-y-auto">
        {groups.length === 0 ? (
          <div className="px-3 py-4 text-center text-[11px] text-[#7a6462]">
            No matching modifiers.
          </div>
        ) : (
          groups.map((grp) => {
            const isOpen = Boolean(expanded[grp.group]);
            const isTargeted = selectedTargets.has(grp.group);
            const alreadyOnItem = existingGroups.has(grp.group);
            const topMod = grp.tiers[0];
            return (
              <div key={grp.group} className="px-2 py-1.5 text-[11px]">
                <div className="flex items-start gap-1.5">
                  <button
                    type="button"
                    onClick={() => setExpanded((p) => ({ ...p, [grp.group]: !p[grp.group] }))}
                    className="mt-0.5 shrink-0 text-[#8f7673] hover:text-[#c4b5fd]"
                    title="Show tiers"
                  >
                    {isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  </button>
                  <div className="min-w-0 flex-1">
                    <div
                      className={`truncate font-medium ${
                        alreadyOnItem ? "text-[#7a6864] line-through" : "text-[#ede1d4]"
                      }`}
                      title={grp.top_text}
                    >
                      {grp.top_text.replace(/\n/g, " / ")}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10px] text-[#8d7975]">
                      <span>{grp.group}</span>
                      <span>•</span>
                      <span>{grp.tiers.length}T</span>
                      <span>•</span>
                      <span>iLvl≤{grp.max_level}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onToggleTarget(grp.group)}
                    className={`shrink-0 rounded border p-1 transition ${
                      isTargeted
                        ? "border-[#a78bfa] bg-[#261d3d] text-[#d8b4fe]"
                        : "border-[#282834] bg-[#15151b] text-[#82818c] hover:border-[#6d28d9] hover:text-[#c4b5fd]"
                    }`}
                    title={isTargeted ? "Remove from hit-odds target" : "Track in hit-odds calculator"}
                  >
                    <Crosshair className="h-3 w-3" />
                  </button>
                  {topMod && (
                    <button
                      type="button"
                      disabled={alreadyOnItem}
                      onClick={() => onAddMod(topMod)}
                      className="shrink-0 rounded border border-[#282834] bg-[#15151b] p-1 text-[#c9b29a] transition hover:border-[#a78bfa] hover:text-[#d8b4fe] disabled:opacity-35"
                      title={alreadyOnItem ? "Already on item" : `Add T1 (${topMod.text})`}
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                  )}
                </div>
                {isOpen && (
                  <div className="mt-1.5 space-y-1 pl-5">
                    {grp.tiers.map((tierMod) => (
                      <div
                        key={tierMod.id}
                        className="flex items-center justify-between gap-2 rounded border border-[#22222a] bg-[#14141a] px-2 py-1 text-[10px]"
                      >
                        <div className="min-w-0 flex-1">
                          <span className="mr-1.5 font-semibold text-[#a78bfa]">T{tierMod.tier}</span>
                          <span className="mr-1.5 text-[#8a7370]">L{tierMod.level}</span>
                          <span className="text-[#dfd3c7]">{tierMod.text.replace(/\n/g, " / ")}</span>
                        </div>
                        <button
                          type="button"
                          disabled={alreadyOnItem}
                          onClick={() => onAddMod(tierMod)}
                          className="shrink-0 rounded border border-[#282834] bg-[#1a0d0f] px-1.5 py-0.5 text-[10px] text-[#a78bfa] hover:border-[#a78bfa] disabled:opacity-35"
                          title="Add this tier to item"
                        >
                          +
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

export default function CraftingPanel({
  sessionId,
  build,
  activeVariant,
  onAskAssistant,
  onEquipped,
}: CraftingPanelProps) {
  const [bases, setBases] = useState<CraftBase[]>([]);
  const [basesLoading, setBasesLoading] = useState(true);
  const [basesError, setBasesError] = useState<string | null>(null);
  const [unavailableMsg, setUnavailableMsg] = useState<string | null>(null);

  const [baseSearch, setBaseSearch] = useState("");
  const [selectedBaseName, setSelectedBaseName] = useState("");
  const [selectedSlot, setSelectedSlot] = useState<string | null>(null);
  const [ilvl, setIlvl] = useState(82);
  const [quality, setQuality] = useState(20);

  const [pool, setPool] = useState<CraftPoolResponse | null>(null);
  const [poolLoading, setPoolLoading] = useState(false);

  const [itemState, setItemState] = useState<CraftItemState>(() => makeEmptyState("", 82, 20));
  const [currencyTier, setCurrencyTier] = useState<CraftCurrencyTier>("normal");
  const [selectedOmens, setSelectedOmens] = useState<string[]>([]);
  const [selectedEssenceId, setSelectedEssenceId] = useState<string>("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const [modFilter, setModFilter] = useState("");
  const [targetGroups, setTargetGroups] = useState<string[]>([]);
  const [oddsAction, setOddsAction] = useState("exalt");
  const [odds, setOdds] = useState<CraftOddsResponse | null>(null);

  const [evaluating, setEvaluating] = useState(false);
  const [evalResult, setEvalResult] = useState<CraftEvaluateResponse | null>(null);
  const [copiedText, setCopiedText] = useState(false);
  const [equipping, setEquipping] = useState(false);
  const [equipNotice, setEquipNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [economy, setEconomy] = useState<PoeNinjaCurrencyOverview | null>(null);

  // Load live poe.ninja PoE 2 currency rates once (silent fallback if offline)
  useEffect(() => {
    let active = true;
    fetchPoeNinjaCurrency({ type: "Currency", limit: 25 })
      .then((res) => {
        if (active && res?.ok) setEconomy(res);
      })
      .catch(() => {
        // Silent fallback when offline
      });
    return () => {
      active = false;
    };
  }, []);

  // Load craftable bases once
  useEffect(() => {
    let active = true;
    setBasesLoading(true);
    fetchCraftBases()
      .then((res) => {
        if (!active) return;
        if (!res.available) {
          setUnavailableMsg(res.message || "Path of Building 2 data was not found.");
          setBases([]);
          return;
        }
        setBases(res.bases);
        setUnavailableMsg(null);
        if (res.bases.length > 0 && !selectedBaseName) {
          const defaultBase =
            res.bases.find((b) => b.name.toLowerCase().includes("dualstring bow")) || res.bases[0];
          setSelectedBaseName(defaultBase.name);
          setSelectedSlot(defaultBase.slot_hint || null);
          setItemState(makeEmptyState(defaultBase.name, 82, 20));
        }
      })
      .catch((err) => {
        if (!active) return;
        setBasesError(err instanceof Error ? err.message : "Could not load crafting bases.");
      })
      .finally(() => {
        if (active) setBasesLoading(false);
      });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load mod pool when base or iLvl changes
  useEffect(() => {
    if (!selectedBaseName) return;
    let active = true;
    setPoolLoading(true);
    fetchCraftPool(selectedBaseName, ilvl)
      .then((res) => {
        if (!active) return;
        setPool(res);
        if (res.base?.slot_hint && !selectedSlot) {
          setSelectedSlot(res.base.slot_hint);
        }
        setSelectedEssenceId((prev) =>
          res.essences.some((e) => e.id === prev) ? prev : res.essences[0]?.id || ""
        );
      })
      .catch((err) => {
        if (!active) return;
        setFeedback({ ok: false, text: err instanceof Error ? err.message : "Failed to load mod pool." });
      })
      .finally(() => {
        if (active) setPoolLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedBaseName, ilvl, selectedSlot]);

  // Keep item state metadata synced with base/ilvl/quality selectors
  const handleSelectBase = useCallback(
    (name: string, slotOverride?: string | null) => {
      setSelectedBaseName(name);
      const found = bases.find((b) => b.name.toLowerCase() === name.toLowerCase());
      setSelectedSlot(slotOverride ?? found?.slot_hint ?? null);
      setItemState(makeEmptyState(name, ilvl, quality));
      setTargetGroups([]);
      setEvalResult(null);
      setFeedback(null);
      setOdds(null);
    },
    [bases, ilvl, quality]
  );

  // Recalculate hit odds whenever target groups, item state, tier, omens, or oddsAction change
  useEffect(() => {
    if (!selectedBaseName || targetGroups.length === 0) {
      setOdds(null);
      return;
    }
    let active = true;
    calculateCraftOdds({
      state: { ...itemState, base_name: selectedBaseName, ilvl, quality },
      action: oddsAction,
      target_groups: targetGroups.map((group) => ({ group })),
      tier: currencyTier,
      omens: selectedOmens,
      essence_id: oddsAction === "essence" ? selectedEssenceId : null,
    })
      .then((res) => {
        if (active) setOdds(res);
      })
      .catch(() => {
        if (active) setOdds(null);
      });
    return () => {
      active = false;
    };
  }, [selectedBaseName, ilvl, quality, itemState, targetGroups, oddsAction, currencyTier, selectedOmens, selectedEssenceId]);

  const filteredBases = useMemo(() => {
    const q = baseSearch.trim().toLowerCase();
    if (!q) return bases.slice(0, 150);
    return bases.filter(
      (b) => b.name.toLowerCase().includes(q) || b.type.toLowerCase().includes(q)
    ).slice(0, 150);
  }, [bases, baseSearch]);

  const equippedOptions = useMemo(() => {
    if (!activeVariant?.items) return [];
    return activeVariant.items.filter((it) => Boolean(it.base_type));
  }, [activeVariant]);

  const existingGroups = useMemo(() => {
    return new Set([...itemState.prefixes, ...itemState.suffixes].map((m) => m.group));
  }, [itemState.prefixes, itemState.suffixes]);

  const selectedTargetsSet = useMemo(() => new Set(targetGroups), [targetGroups]);

  const filteredPrefixes = useMemo(() => {
    const q = modFilter.trim().toLowerCase();
    const list = pool?.prefixes || [];
    if (!q) return list;
    return list.filter(
      (g) =>
        g.group.toLowerCase().includes(q) ||
        g.top_text.toLowerCase().includes(q) ||
        g.mod_tags.some((t) => t.toLowerCase().includes(q)) ||
        g.tiers.some((t) => t.text.toLowerCase().includes(q))
    );
  }, [pool?.prefixes, modFilter]);

  const filteredSuffixes = useMemo(() => {
    const q = modFilter.trim().toLowerCase();
    const list = pool?.suffixes || [];
    if (!q) return list;
    return list.filter(
      (g) =>
        g.group.toLowerCase().includes(q) ||
        g.top_text.toLowerCase().includes(q) ||
        g.mod_tags.some((t) => t.toLowerCase().includes(q)) ||
        g.tiers.some((t) => t.text.toLowerCase().includes(q))
    );
  }, [pool?.suffixes, modFilter]);

  const selectedEssence = useMemo(
    () => pool?.essences.find((e) => e.id === selectedEssenceId) || null,
    [pool?.essences, selectedEssenceId]
  );

  const runAction = async (action: string, extra?: { mod_id?: string; essence_id?: string }) => {
    if (!selectedBaseName || busyAction) return;
    setBusyAction(action);
    setEvalResult(null);
    try {
      const res = await applyCraftStep({
        state: { ...itemState, base_name: selectedBaseName, ilvl, quality },
        action,
        tier: currencyTier,
        omens: selectedOmens,
        essence_id: extra?.essence_id ?? (action === "essence" ? selectedEssenceId : null),
        mod_id: extra?.mod_id ?? null,
      });
      setItemState(res.state);
      setFeedback({ ok: res.ok, text: res.message });
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : "Action failed." });
    } finally {
      setBusyAction(null);
    }
  };

  const toggleOmen = (omenId: string) => {
    setSelectedOmens((prev) =>
      prev.includes(omenId) ? prev.filter((id) => id !== omenId) : [...prev, omenId]
    );
  };

  const toggleTargetGroup = (group: string) => {
    setTargetGroups((prev) =>
      prev.includes(group) ? prev.filter((g) => g !== group) : [...prev, group]
    );
  };

  const handleEvaluate = async () => {
    if (!sessionId || !selectedBaseName || evaluating) return;
    setEvaluating(true);
    try {
      const res = await evaluateCraftedItem({
        session_id: sessionId,
        state: { ...itemState, base_name: selectedBaseName, ilvl, quality },
        slot: selectedSlot,
      });
      setEvalResult(res);
    } catch (err) {
      setEvalResult({
        ok: false,
        item_text: "",
        message: err instanceof Error ? err.message : "Could not evaluate item in PoB2.",
      });
    } finally {
      setEvaluating(false);
    }
  };

  const handleCopyItemText = async () => {
    if (!evalResult?.item_text) return;
    try {
      await navigator.clipboard.writeText(evalResult.item_text);
      setCopiedText(true);
      window.setTimeout(() => setCopiedText(false), 2500);
    } catch {
      // Ignore clipboard failures
    }
  };

  const buildCraftPrompt = () => {
    const currentMods = [...itemState.prefixes, ...itemState.suffixes]
      .map((m) => `${m.type[0]}${m.tier ? `T${m.tier}` : ""}: ${m.text.replace(/\n/g, " / ")}`)
      .join("; ");
    const fracturedNames = [...itemState.prefixes, ...itemState.suffixes]
      .filter((m) => itemState.fractured_ids.includes(m.id))
      .map((m) => m.text.replace(/\n/g, " / "));
    const parts = [
      `Give me the cheapest step-by-step PoE 2 crafting path for a ${selectedBaseName} (iLvl ${ilvl}).`,
    ];
    if (currentMods) parts.push(`Current mods: ${currentMods}.`);
    if (fracturedNames.length > 0) parts.push(`Fractured/locked: ${fracturedNames.join(", ")}.`);
    if (targetGroups.length > 0) parts.push(`Target mod groups: ${targetGroups.join(", ")}.`);
    if (economy?.ok && economy.core_rates && economy.core_rates.divine_to_exalted > 0) {
      parts.push(
        `Live poe.ninja rates (${economy.league || "PoE 2"}): 1 Divine = ${economy.core_rates.divine_to_exalted} Exalted, 1 Chaos = ${economy.core_rates.chaos_to_exalted} Exalted.`
      );
    }
    parts.push("Include Essences, Omens, Exalts, Chaos/Whittling, and Desecration steps in order.");
    return parts.join(" ");
  };

  const handleEquipCrafted = async () => {
    if (!sessionId || !selectedBaseName || equipping) return;
    const modCount = itemState.prefixes.length + itemState.suffixes.length;
    if (modCount === 0) return;
    setEquipping(true);
    setEquipNotice(null);
    try {
      let itemText = evalResult?.item_text || "";
      if (!itemText) {
        const res = await evaluateCraftedItem({
          session_id: sessionId,
          state: { ...itemState, base_name: selectedBaseName, ilvl, quality },
          slot: selectedSlot,
        });
        setEvalResult(res);
        itemText = res.item_text;
      }
      if (!itemText) throw new Error("Could not format crafted item text.");
      const equipRes = await equipOverlayItem(sessionId, itemText, selectedSlot || "Weapon 1");
      if (onEquipped) {
        onEquipped(equipRes);
      }
      setEquipNotice({ ok: true, text: "Equipped in build — undo anytime from the toolbar." });
    } catch (err) {
      setEquipNotice({
        ok: false,
        text: err instanceof Error ? err.message : "Could not equip crafted item.",
      });
    } finally {
      setEquipping(false);
    }
  };

  if (basesLoading) {
    return (
      <div className="flex h-full items-center justify-center py-16 text-xs text-[#b8a59f]">
        <Loader2 className="mr-2 h-4 w-4 animate-spin text-[#a78bfa]" />
        Loading local PoB2 crafting tables...
      </div>
    );
  }

  if (basesError || unavailableMsg) {
    return (
      <div className="mx-auto my-10 max-w-md rounded border border-[#343442] bg-[#141418] p-5 text-center">
        <Hammer className="mx-auto mb-2 h-6 w-6 text-[#a78bfa]" />
        <h3 className="font-display text-sm font-semibold text-[#c4b5fd]">
          Offline Crafting Unavailable
        </h3>
        <p className="mt-1.5 text-xs text-[#a9928d]">
          {basesError || unavailableMsg}
        </p>
      </div>
    );
  }

  const canTestInPob = Boolean(sessionId && build?.pob_xml_path);
  const topResult = evalResult?.results?.[0];
  const fracturedSet = new Set(itemState.fractured_ids);

  return (
    <div className="flex w-full flex-col gap-3 pb-6">
      {/* Base & Item Controls */}
      <div className="space-y-2 rounded border border-[#262631] bg-[#121218] p-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[160px] flex-1">
            <Search className="pointer-events-none absolute left-2 top-2 h-3.5 w-3.5 text-[#7a7984]" />
            <input
              value={baseSearch}
              onChange={(e) => setBaseSearch(e.target.value)}
              placeholder="Filter bases (e.g. bow, ring, cuirass)..."
              className="w-full rounded border border-[#282834] bg-[#0c0c10] py-1.5 pl-7 pr-2 text-xs text-[#e6e4df] placeholder:text-[#6e6e7a] focus:border-[#a78bfa] focus:outline-none"
            />
          </div>
          <select
            value={selectedBaseName}
            onChange={(e) => handleSelectBase(e.target.value)}
            className="min-w-[180px] flex-1 rounded border border-[#282834] bg-[#0c0c10] px-2 py-1.5 text-xs text-[#eae8e3] focus:border-[#a78bfa] focus:outline-none"
          >
            {filteredBases.map((b) => (
              <option key={b.id} value={b.name}>
                {b.name} ({b.type}, L{b.req_level})
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {equippedOptions.length > 0 && (
            <select
              defaultValue=""
              onChange={(e) => {
                const picked = equippedOptions.find((it) => `${it.slot}:${it.base_type}` === e.target.value);
                if (!picked || !picked.base_type) return;
                const pobSlot = SLOT_LABEL_TO_POB[picked.slot.toLowerCase()] || null;
                handleSelectBase(picked.base_type, pobSlot);
                e.target.value = "";
              }}
              className="min-w-[170px] flex-1 rounded border border-[#282834] bg-[#15151b] px-2 py-1 text-[11px] text-[#a78bfa] focus:border-[#a78bfa] focus:outline-none"
            >
              <option value="">Load base from equipped gear...</option>
              {equippedOptions.map((it) => (
                <option key={`${it.slot}:${it.name}`} value={`${it.slot}:${it.base_type}`}>
                  {it.slot_label}: {it.base_type}
                </option>
              ))}
            </select>
          )}
          <label className="flex items-center gap-1 text-[11px] text-[#b49f99]">
            iLvl
            <input
              type="number"
              min={1}
              max={100}
              value={ilvl}
              onChange={(e) => {
                const v = Math.max(1, Math.min(100, Number(e.target.value) || 82));
                setIlvl(v);
                setItemState((prev) => ({ ...prev, ilvl: v }));
              }}
              className="w-14 rounded border border-[#282834] bg-[#0c0c10] px-1.5 py-1 text-center text-xs text-[#eae8e3] focus:border-[#a78bfa] focus:outline-none"
            />
          </label>
          <label className="flex items-center gap-1 text-[11px] text-[#b49f99]">
            Qual
            <input
              type="number"
              min={0}
              max={20}
              value={quality}
              onChange={(e) => {
                const v = Math.max(0, Math.min(20, Number(e.target.value) || 0));
                setQuality(v);
                setItemState((prev) => ({ ...prev, quality: v }));
              }}
              className="w-12 rounded border border-[#282834] bg-[#0c0c10] px-1.5 py-1 text-center text-xs text-[#eae8e3] focus:border-[#a78bfa] focus:outline-none"
            />
          </label>
          <button
            type="button"
            onClick={() => runAction("reset")}
            className="inline-flex items-center gap-1 rounded border border-[#2e2e3b] bg-[#181820] px-2.5 py-1 text-[11px] text-[#d5c3bc] transition hover:border-[#a78bfa] hover:text-[#d8b4fe]"
          >
            <RotateCcw className="h-3 w-3" />
            Reset
          </button>
        </div>
      </div>

      {/* Simulated Item Card */}
      <div className="overflow-hidden rounded border border-[#2a2a36] bg-[#0e0e12]">
        <div className={`border-b px-3 py-2 text-center ${rarityHeaderClass(itemState.rarity)}`}>
          <div className="text-[10px] font-semibold uppercase tracking-[0.14em] opacity-80">
            {itemState.rarity}
          </div>
          <div className="font-display text-sm font-semibold">{selectedBaseName || "Select a Base"}</div>
          {pool?.base?.implicit && (
            <div className="mt-1 whitespace-pre-line text-[11px] text-[#b8c6de]">
              {pool.base.implicit}
            </div>
          )}
        </div>
        <div className="grid grid-cols-1 gap-2 p-2.5 [@container(min-width:640px)]:grid-cols-2">
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-[#a78bfa]">
              Prefixes ({itemState.prefixes.length}/{itemState.rarity === "magic" ? 1 : 3})
            </div>
            <div className="space-y-1">
              {itemState.prefixes.length === 0 ? (
                <div className="rounded border border-dashed border-[#2c191b] px-2 py-1.5 text-[10px] text-[#6d5956]">
                  Empty
                </div>
              ) : (
                itemState.prefixes.map((m) => {
                  const locked = fracturedSet.has(m.id);
                  return (
                    <div
                      key={m.id}
                      className={`flex items-start justify-between gap-1.5 rounded border px-2 py-1 text-[11px] ${
                        locked
                          ? "border-[#7c3aed]/60 bg-[#1d172e] text-[#f3d98b]"
                          : "border-[#24242e] bg-[#141418] text-[#e7dcd1]"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        {locked && <Lock className="mr-1 inline h-3 w-3 text-[#a78bfa]" />}
                        {m.tier && <span className="mr-1 text-[10px] font-semibold text-[#a78bfa]">T{m.tier}</span>}
                        <span>{m.text.replace(/\n/g, " / ")}</span>
                      </div>
                      {!locked && (
                        <button
                          type="button"
                          onClick={() => runAction("remove_mod", { mod_id: m.id })}
                          className="shrink-0 text-[#8a6e6b] hover:text-rose-400"
                          title="Remove modifier"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-[#a78bfa]">
              Suffixes ({itemState.suffixes.length}/{itemState.rarity === "magic" ? 1 : 3})
            </div>
            <div className="space-y-1">
              {itemState.suffixes.length === 0 ? (
                <div className="rounded border border-dashed border-[#2c191b] px-2 py-1.5 text-[10px] text-[#6d5956]">
                  Empty
                </div>
              ) : (
                itemState.suffixes.map((m) => {
                  const locked = fracturedSet.has(m.id);
                  return (
                    <div
                      key={m.id}
                      className={`flex items-start justify-between gap-1.5 rounded border px-2 py-1 text-[11px] ${
                        locked
                          ? "border-[#7c3aed]/60 bg-[#1d172e] text-[#f3d98b]"
                          : "border-[#24242e] bg-[#141418] text-[#e7dcd1]"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        {locked && <Lock className="mr-1 inline h-3 w-3 text-[#a78bfa]" />}
                        {m.tier && <span className="mr-1 text-[10px] font-semibold text-[#a78bfa]">T{m.tier}</span>}
                        <span>{m.text.replace(/\n/g, " / ")}</span>
                      </div>
                      {!locked && (
                        <button
                          type="button"
                          onClick={() => runAction("remove_mod", { mod_id: m.id })}
                          className="shrink-0 text-[#8a6e6b] hover:text-rose-400"
                          title="Remove modifier"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* Live PoB2 Test Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#22222a] bg-[#141418] px-3 py-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!canTestInPob || evaluating}
              onClick={handleEvaluate}
              title={canTestInPob ? "Calculate exact DPS/EHP change in headless PoB2" : "Load a PoB2 character build first"}
              className="inline-flex items-center gap-1.5 rounded border border-[#6d28d9] bg-[#1f1830] px-2.5 py-1 text-[11px] font-medium text-[#c4b5fd] transition hover:border-[#a78bfa] disabled:opacity-40"
            >
              {evaluating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              Test in PoB2
            </button>
            <button
              type="button"
              disabled={!canTestInPob || equipping || itemState.prefixes.length + itemState.suffixes.length === 0}
              onClick={() => void handleEquipCrafted()}
              title={canTestInPob ? "Equip this crafted item into your session build" : "Load a PoB2 character build first"}
              className="inline-flex items-center gap-1.5 rounded border border-[#4c3575] bg-[#1b1629] px-2.5 py-1 text-[11px] font-medium text-[#eae8e3] transition hover:border-[#8b5cf6] disabled:opacity-40"
            >
              {equipping ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Swords className="h-3.5 w-3.5 text-[#a78bfa]" />}
              Equip in Build
            </button>
            {evalResult?.item_text && (
              <button
                type="button"
                onClick={handleCopyItemText}
                className="inline-flex items-center gap-1 rounded border border-[#282834] bg-[#181820] px-2 py-1 text-[11px] text-[#d5c3bc] hover:border-[#a78bfa]"
              >
                {copiedText ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                {copiedText ? "Copied" : "Copy Item Text"}
              </button>
            )}
          </div>
          {topResult && (
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className={Number(topResult.dps_pct) >= 0 ? "font-semibold text-emerald-400" : "font-semibold text-rose-400"}>
                DPS {fmtPct(topResult.dps_pct)}
              </span>
              <span className={Number(topResult.ehp_pct) >= 0 ? "font-semibold text-emerald-400" : "font-semibold text-rose-400"}>
                EHP {fmtPct(topResult.ehp_pct)}
              </span>
              {topResult.verdict && (
                <span className="rounded border border-[#3d2d5c] bg-[#191426] px-1.5 py-0.5 text-[10px] text-[#a78bfa]">
                  {topResult.verdict}
                </span>
              )}
            </div>
          )}
        </div>

        {equipNotice && (
          <div
            className={`border-t border-[#22222a] px-3 py-1.5 text-[11px] ${
              equipNotice.ok ? "bg-[#10180c] text-emerald-300" : "bg-[#1f0d0f] text-rose-300"
            }`}
          >
            {equipNotice.text}
          </div>
        )}
        {evalResult && !evalResult.ok && (
          <div className="border-t border-[#3b1c1f] bg-[#1b0c0e] px-3 py-1.5 text-[11px] text-rose-300">
            {evalResult.message || "Could not evaluate crafted item."}
          </div>
        )}
        {topResult?.changes && Object.keys(topResult.changes).length > 0 && (
          <div className="flex flex-wrap gap-1.5 border-t border-[#22222a] bg-[#111116] px-3 py-1.5 text-[10px]">
            {Object.entries(topResult.changes).slice(0, 10).map(([label, delta]) => (
              <span
                key={label}
                className={`rounded border px-1.5 py-0.5 ${
                  delta >= 0
                    ? "border-emerald-900/70 bg-emerald-950/30 text-emerald-300"
                    : "border-rose-900/70 bg-rose-950/30 text-rose-300"
                }`}
              >
                {label.replace(/_/g, " ")}: {delta >= 0 ? `+${delta}` : delta}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Workbench */}
      <div className="space-y-2.5 rounded border border-[#262631] bg-[#121218] p-3">
        {economy?.ok && economy.core_rates && economy.core_rates.divine_to_exalted > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#3d2d5c] bg-[#1b1629] px-2.5 py-1 text-[10.5px] text-[#c4b5fd]">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="font-semibold text-[#a78bfa]">poe.ninja</span>
              <span className="text-[#8e86a8]">·</span>
              <span>{economy.league || "PoE 2"}</span>
              <span className="text-[#8e86a8]">·</span>
              <span>
                1 Div = <strong className="text-[#eae8e3]">{economy.core_rates.divine_to_exalted}</strong> Ex
              </span>
              {economy.core_rates.chaos_to_exalted > 0 && (
                <>
                  <span className="text-[#8e86a8]">·</span>
                  <span>
                    1 Chaos = <strong className="text-[#eae8e3]">{economy.core_rates.chaos_to_exalted}</strong> Ex
                  </span>
                </>
              )}
              {economy.stale && (
                <span className="rounded bg-[#2a223d] px-1 text-[9.5px] text-[#a78bfa]">cached</span>
              )}
            </div>
            {economy.source_url && (
              <a
                href={economy.source_url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[10px] text-[#a78bfa] transition hover:text-[#d8b4fe]"
              >
                Rates
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[#a78bfa]">
            <Hammer className="h-3.5 w-3.5" />
            Workbench
          </span>
          <div className="flex items-center gap-2">
            {onAskAssistant && (
              <button
                type="button"
                onClick={() => onAskAssistant(buildCraftPrompt())}
                className="inline-flex items-center gap-1 rounded border border-[#3d2d5c] bg-[#1b1629] px-2 py-0.5 text-[10.5px] font-medium text-[#c4b5fd] transition hover:border-[#8b5cf6]"
                title="Ask the assistant for the cheapest step-by-step craft"
              >
                <MessageSquare className="h-3 w-3" />
                Ask AI for Cheapest Path
              </button>
            )}
            <div className="inline-flex overflow-hidden rounded border border-[#282834]">
            {(["normal", "greater", "perfect"] as CraftCurrencyTier[]).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setCurrencyTier(t)}
                className={`px-2 py-0.5 text-[10px] font-medium capitalize transition ${
                  currencyTier === t
                    ? "bg-[#2e2348] text-[#d8b4fe]"
                    : "bg-[#141418] text-[#9b847f] hover:text-[#e6e4df]"
                }`}
              >
                {t}
              </button>
            ))}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {CURRENCY_ACTIONS.map((act) => (
            <button
              key={act.id}
              type="button"
              disabled={Boolean(busyAction)}
              onClick={() => runAction(act.id)}
              title={act.hint}
              className="rounded border border-[#2e2e3b] bg-[#191922] px-2.5 py-1 text-[11px] font-medium text-[#ede0d3] transition hover:border-[#a78bfa] hover:text-[#d8b4fe] disabled:opacity-45"
            >
              {busyAction === act.id ? "..." : act.label}
            </button>
          ))}
        </div>

        {/* Essence selector */}
        {pool && pool.essences.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <FlaskConical className="h-3.5 w-3.5 shrink-0 text-[#a78bfa]" />
            <select
              value={selectedEssenceId}
              onChange={(e) => setSelectedEssenceId(e.target.value)}
              className="min-w-[180px] flex-1 rounded border border-[#282834] bg-[#0c0c10] px-2 py-1 text-[11px] text-[#e6e4df] focus:border-[#a78bfa] focus:outline-none"
            >
              {pool.essences.map((ess) => (
                <option key={ess.id} value={ess.id}>
                  {ess.name} — {ess.mod.text.replace(/\n/g, " / ")}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!selectedEssenceId || Boolean(busyAction)}
              onClick={() => runAction("essence", { essence_id: selectedEssenceId })}
              className="rounded border border-[#4c3575] bg-[#1d172e] px-2.5 py-1 text-[11px] font-medium text-[#c4b5fd] hover:border-[#a78bfa] disabled:opacity-40"
            >
              Apply Essence
            </button>
          </div>
        )}
        {selectedEssence && (
          <div className="text-[10px] text-[#a69089]">
            Guarantees ({selectedEssence.mod.type}): <span className="text-[#e8d9c8]">{selectedEssence.mod.text.replace(/\n/g, " / ")}</span>
          </div>
        )}

        {/* Omen toggles */}
        {pool?.omens && pool.omens.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {pool.omens.map((omen) => {
              const active = selectedOmens.includes(omen.id);
              const short = omen.name.replace("Omen of ", "");
              return (
                <button
                  key={omen.id}
                  type="button"
                  onClick={() => toggleOmen(omen.id)}
                  title={`${omen.name} (${omen.applies_to}): ${omen.effect}`}
                  className={`rounded-full border px-2 py-0.5 text-[10px] transition ${
                    active
                      ? "border-[#a78bfa] bg-[#261d3d] text-[#d8b4fe]"
                      : "border-[#262631] bg-[#14141a] text-[#9b847e] hover:border-[#5b408c] hover:text-[#e8d8c8]"
                  }`}
                >
                  {short}
                </button>
              );
            })}
          </div>
        )}

        {feedback && (
          <div
            className={`rounded border px-2.5 py-1 text-[11px] ${
              feedback.ok
                ? "border-[#394b2d] bg-[#10180c] text-emerald-300"
                : "border-[#5e2629] bg-[#1f0d0f] text-rose-300"
            }`}
          >
            {feedback.text}
          </div>
        )}

        {itemState.history.length > 0 && (
          <div className="max-h-24 space-y-0.5 overflow-y-auto rounded border border-[#22222a] bg-[#0b0b0f] px-2.5 py-1.5 text-[10px] text-[#9c8984]">
            {itemState.history.slice(-6).reverse().map((line, i) => (
              <div key={`${i}-${line}`} className="truncate">
                {line}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Hit Odds Calculator Banner */}
      {targetGroups.length > 0 && (
        <div className="rounded border border-[#4c3575] bg-[#181324] p-2.5 text-[11px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-semibold text-[#c4b5fd]">
              <Crosshair className="h-3.5 w-3.5" />
              Hit Odds ({targetGroups.length} target{targetGroups.length > 1 ? "s" : ""})
            </div>
            <div className="flex items-center gap-1.5">
              <select
                value={oddsAction}
                onChange={(e) => setOddsAction(e.target.value)}
                className="rounded border border-[#4c3575] bg-[#100e17] px-1.5 py-0.5 text-[10px] text-[#c4b5fd]"
              >
                {ODDS_ACTIONS.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => setTargetGroups([])}
                className="text-[10px] text-[#b39874] hover:text-[#d8b4fe]"
              >
                Clear
              </button>
            </div>
          </div>
          {odds ? (
            <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11px]">
              <span className="font-semibold text-[#d8b4fe]">
                {(odds.p_hit * 100).toFixed(2)}% per attempt
              </span>
              <span className="text-[#c9b29a]">
                ({odds.matching_count}/{odds.pool_count} tiers)
              </span>
              {odds.expected_attempts !== null && (
                <span className="text-[#e3d3bf]">Avg: {odds.expected_attempts}</span>
              )}
              {odds.attempts_50 !== null && (
                <span className="text-[#b8a391]">50%: {odds.attempts_50}</span>
              )}
              {odds.attempts_90 !== null && (
                <span className="text-[#b8a391]">90%: {odds.attempts_90}</span>
              )}
              {onAskAssistant && (
                <button
                  type="button"
                  onClick={() => onAskAssistant(buildCraftPrompt())}
                  className="inline-flex items-center gap-1 rounded border border-[#4c3575] bg-[#1b1629] px-2 py-0.5 text-[10px] font-medium text-[#c4b5fd] hover:border-[#8b5cf6]"
                >
                  <MessageSquare className="h-3 w-3" />
                  Cheapest Path
                </button>
              )}
              <span className="text-[10px] text-[#9b846b]">{odds.weight_note}</span>
            </div>
          ) : (
            <div className="mt-1 text-[10px] text-[#b39874]">Calculating...</div>
          )}
        </div>
      )}

      {/* Mod Pool Explorer */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-2 top-2 h-3.5 w-3.5 text-[#7a7984]" />
            <input
              value={modFilter}
              onChange={(e) => setModFilter(e.target.value)}
              placeholder="Filter modifiers by stat, group, or tag (e.g. life, chaos, speed)..."
              className="w-full rounded border border-[#282834] bg-[#0c0c10] py-1.5 pl-7 pr-2 text-xs text-[#e6e4df] placeholder:text-[#6e6e7a] focus:border-[#a78bfa] focus:outline-none"
            />
          </div>
          {poolLoading && <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#a78bfa]" />}
        </div>

        <div className="grid grid-cols-1 gap-2 [@container(min-width:860px)]:grid-cols-2">
          <ModGroupList
            title="Prefixes"
            groups={filteredPrefixes}
            selectedTargets={selectedTargetsSet}
            existingGroups={existingGroups}
            onToggleTarget={toggleTargetGroup}
            onAddMod={(mod) => runAction("add_mod", { mod_id: mod.id })}
          />
          <ModGroupList
            title="Suffixes"
            groups={filteredSuffixes}
            selectedTargets={selectedTargetsSet}
            existingGroups={existingGroups}
            onToggleTarget={toggleTargetGroup}
            onAddMod={(mod) => runAction("add_mod", { mod_id: mod.id })}
          />
        </div>
        {pool?.weight_note && (
          <div className="text-right text-[10px] text-[#7f6b67]">
            {pool.weight_note} — click ◎ to track odds or + to add directly.
          </div>
        )}
      </div>
    </div>
  );
}

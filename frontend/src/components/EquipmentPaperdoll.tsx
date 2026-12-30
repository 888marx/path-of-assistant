"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Check, ClipboardPaste, Copy, ExternalLink, GripVertical, Link2, Loader2, Plus, RotateCcw, Shield, Sparkles, Upload, X } from "lucide-react";
import { useI18n, useLocalizedGameTexts } from "@/lib/i18n";
import { errorText } from "@/lib/translate";
import {
  AttachedBuildElement,
  BuildGuide,
  ItemRating,
  MobalyticsItem,
  RankedLiveListing,
  SquireSkill,
  deleteBuildGuide,
  deleteSquireItem,
  getBuildGuide,
  getSquireGear,
  getSavedItemRatings,
  importBuildGuideFromUrl,
  rateEquippedItems,
  resetSquireGear,
  setBuildGuideStage,
  setSquireItem,
  setSquireSkills,
  simulateBuildGuide,
  uploadBuildGuide,
} from "@/lib/api";
import ItemAdvicePopover from "./ItemAdvicePopover";
import ItemHoverCard, { RuneSocketPip, ratingColors, splitMods } from "./ItemHoverCard";
import { DRAG_MIME } from "./MobalyticsPanel";

interface EquipmentPaperdollProps {
  items: MobalyticsItem[];
  /** Weapons of weapon sets 2 and 3 */
  swapItems?: MobalyticsItem[];
  /** The weapon set PoB2 calculates with; missing in builds imported before it was read */
  activeWeaponSet?: number;
  sessionId: string | null;
  variantIdx: number;
  onSelectElement: (el: AttachedBuildElement) => void;
  onCompareListing?: (slot: string, listing: RankedLiveListing, allListings: RankedLiveListing[]) => void;
}

/** Slot ids of weapon sets 1, 2 and 3: mainHand, mainHandSwap, mainHandSet3 */
const WEAPON_SETS = [
  { set: 1, suffix: "", label: "I" },
  { set: 2, suffix: "Swap", label: "II" },
  { set: 3, suffix: "Set3", label: "III" },
];

function makeItemElement(item: MobalyticsItem, prefix?: string): AttachedBuildElement {
  const slotLabel = prefix ? `${prefix} • ${item.slot_label}` : item.slot_label;
  return {
    kind: "item",
    name: item.name,
    subtitle: `${slotLabel}${item.is_unique ? " • Unique" : ""}`,
    icon_url: item.icon_url,
    data: item as unknown as Record<string, unknown>,
  };
}

function rarityBorder(item?: MobalyticsItem): string {
  if (!item) return "border-[#2a232d]/80 bg-[#111116]/70";
  if (item.is_unique) {
    return "border-[#c96a2b] bg-gradient-to-b from-[#23140b] to-[#110a07] shadow-[inset_0_0_24px_rgba(201,106,43,0.18)] hover:border-[#f08b43]";
  }
  if (item.slot.startsWith("flask") || item.slot.startsWith("charm")) {
    return "border-[#5d68b8] bg-gradient-to-b from-[#131424] to-[#0a0a12] shadow-[inset_0_0_20px_rgba(93,104,184,0.16)] hover:border-[#8592f0]";
  }
  return "border-[#d4b24c]/85 bg-gradient-to-b from-[#1d180e] to-[#0e0c09] shadow-[inset_0_0_24px_rgba(212,178,76,0.14)] hover:border-[#f3d46d]";
}

const NO_RATINGS: Record<string, ItemRating> = {};
const RatingsContext = createContext(NO_RATINGS);
/** Slot whose advice is open */
const SelectedContext = createContext<string | null>(null);
const LocNameContext = createContext<(name: string) => string>((n) => n);

/** The part of a stage name that tells the stages apart: "lvl 28-40 - My guide" -> "lvl 28-40" */
function stageLabels(stages: string[]): string[] {
  const short = stages.map((name) => name.split(" - ")[0].trim());
  return new Set(short).size === stages.length && short.every(Boolean) ? short : stages;
}

function GearCard({
  item,
  label,
  dragPrefix,
  compact = false,
  onSelect,
  onClickEmpty,
  onHover,
}: {
  item?: MobalyticsItem;
  label: string;
  dragPrefix?: string;
  compact?: boolean;
  onSelect: (clicked: { item: MobalyticsItem; box: DOMRect }) => void;
  onClickEmpty?: () => void;
  onHover: (item: MobalyticsItem | null, box?: DOMRect) => void;
}) {
  const ratings = useContext(RatingsContext);
  const locName = useContext(LocNameContext);
  const { ts } = useI18n();
  const itemRating = item && !dragPrefix ? ratings[item.slot] : null;
  const rating = itemRating?.rating ?? null;
  const selected = useContext(SelectedContext) === item?.slot;
  const socketInfo = item ? splitMods(item) : null;
  const rarityBar = !item
    ? "border-l-[#262632]"
    : item.is_unique
      ? "border-l-[#e8944a]"
      : item.slot.startsWith("flask") || item.slot.startsWith("charm")
        ? "border-l-[#818cf8]"
        : "border-l-[#d9c16c]";
  const titleColor = !item
    ? "text-[#6f6f7b]"
    : item.is_unique
      ? "text-[#f29f4b]"
      : item.slot.startsWith("flask") || item.slot.startsWith("charm")
        ? "text-[#a5b4fc]"
        : "text-[#f2de9b]";

  const handleDragStart = (e: React.DragEvent) => {
    if (!item) return;
    e.dataTransfer.setData(DRAG_MIME, JSON.stringify(makeItemElement(item, dragPrefix)));
    e.dataTransfer.effectAllowed = "copy";
    onHover(null);
  };

  if (compact) {
    return (
      <div
        draggable={Boolean(item)}
        onDragStart={handleDragStart}
        onClick={(e) => {
          if (item) onSelect({ item, box: e.currentTarget.getBoundingClientRect() });
          else if (onClickEmpty) onClickEmpty();
        }}
        onMouseEnter={(e) => onHover(item || null, e.currentTarget.getBoundingClientRect())}
        onMouseLeave={() => onHover(null)}
        className={`group flex min-w-0 items-center gap-2 rounded-lg border border-[#22222a] border-l-2 bg-[#141418] p-2 transition ${rarityBar} ${
          item
            ? "cursor-pointer hover:border-[#8b5cf6]/50"
            : "cursor-default opacity-50"
        } ${item && selected ? "ring-1 ring-[#8b5cf6]" : ""}`}
      >
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[#24242f] bg-[#0c0c10]">
          {item?.icon_url ? (
            <img
              src={item.icon_url}
              alt={locName(item.name)}
              className="max-h-[82%] max-w-[82%] object-contain"
              loading="lazy"
            />
          ) : (
            <Shield className="h-3.5 w-3.5 text-[#5c5c69]" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className={`truncate text-[10.5px] font-medium leading-tight ${titleColor}`}>
            {item ? locName(item.name) : label}
          </div>
          <div className="truncate text-[9.5px] text-[#7c7b88]">{label}</div>
        </div>
      </div>
    );
  }

  const previewMods = socketInfo ? socketInfo.own.slice(0, 2) : [];

  return (
    <div
      draggable={Boolean(item)}
      onDragStart={handleDragStart}
      onClick={(e) => {
        if (item) onSelect({ item, box: e.currentTarget.getBoundingClientRect() });
        else if (onClickEmpty) onClickEmpty();
      }}
      onMouseEnter={(e) => onHover(item || null, e.currentTarget.getBoundingClientRect())}
      onMouseLeave={() => onHover(null)}
      className={`group relative flex min-w-0 items-start gap-2.5 rounded-lg border border-[#22222a] border-l-2 bg-[#141418] p-2.5 transition ${rarityBar} ${
        item
          ? "cursor-pointer hover:border-[#8b5cf6]/55 active:cursor-grabbing"
          : "cursor-default opacity-55"
      } ${item && selected ? "ring-1 ring-[#8b5cf6]" : ""}`}
    >
      {/* Icon Well + Visible Rune Sockets */}
      <div className="relative flex h-12 w-12 shrink-0 items-center justify-center rounded-md border border-[#24242f] bg-[#0c0c10]">
        {item?.icon_url ? (
          <img
            src={item.icon_url}
            alt={locName(item.name)}
            className="max-h-[84%] max-w-[84%] object-contain drop-shadow-[0_2px_8px_rgba(0,0,0,0.85)]"
            loading="lazy"
          />
        ) : (
          <Shield className="h-5 w-5 text-[#5c5c69]" />
        )}
        {socketInfo && socketInfo.totalSockets > 0 && (
          <div className="pointer-events-none absolute -bottom-1 left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-full border border-[#24242f] bg-[#0c0c10] px-1 py-px">
            {Array.from({ length: Math.min(socketInfo.totalSockets, 4) }).map((_, idx) => {
              const filled = idx < socketInfo.filledSockets;
              return (
                <RuneSocketPip
                  key={idx}
                  rune={filled ? locName(socketInfo.runes[idx] ?? "") : undefined}
                  accentOf={filled ? socketInfo.runes[idx] : undefined}
                  filled={filled}
                  size="sm"
                />
              );
            })}
          </div>
        )}
      </div>

      {/* Item Details */}
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-1.5">
          <div className={`min-w-0 flex-1 truncate text-xs font-semibold leading-tight ${titleColor}`}>
            {item ? locName(item.name) : label}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {rating && (
              <span
                className="whitespace-nowrap rounded-full px-1.5 py-px text-[8px] font-bold uppercase tracking-wide"
                style={ratingColors(rating)}
              >
                {ts(rating)}
              </span>
            )}
            <span className="text-[9.5px] font-medium text-[#7c7b88]">{label}</span>
          </div>
        </div>

        {item && item.base_type && item.base_type !== item.name && (
          <div className="mt-0.5 truncate text-[10.5px] text-[#8e8d98]">
            {locName(item.base_type)}
          </div>
        )}

        {previewMods.length > 0 && (
          <div className="mt-1 space-y-0.5">
            {previewMods.map((mod, idx) => (
              <div key={idx} className="truncate text-[10.5px] leading-tight text-[#b4b3be]">
                {mod}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

interface SlotBoxProps {
  item?: MobalyticsItem;
  label: string;
  className?: string;
  imgClass?: string;
  dragPrefix?: string;
  onSelect: (clicked: { item: MobalyticsItem; box: DOMRect }) => void;
  onClickEmpty?: () => void;
  onHover: (item: MobalyticsItem | null, box?: DOMRect) => void;
}

function SlotBox({
  item,
  label,
  className = "",
  imgClass = "max-h-[82%] max-w-[82%]",
  dragPrefix,
  onSelect,
  onClickEmpty,
  onHover,
}: SlotBoxProps) {
  const ratings = useContext(RatingsContext);
  const locName = useContext(LocNameContext);
  const { ts } = useI18n();
  const rating = item && !dragPrefix ? ratings[item.slot]?.rating : null;
  const selected = useContext(SelectedContext) === item?.slot;
  const socketInfo = item ? splitMods(item) : null;
  const handleDragStart = (e: React.DragEvent) => {
    if (!item) return;
    e.dataTransfer.setData(DRAG_MIME, JSON.stringify(makeItemElement(item, dragPrefix)));
    e.dataTransfer.effectAllowed = "copy";
    onHover(null); // the card would cover the chat it is dragged to
  };

  return (
    <div
      draggable={Boolean(item)}
      onDragStart={handleDragStart}
      onClick={(e) => {
        if (item) {
          onSelect({ item, box: e.currentTarget.getBoundingClientRect() });
        } else if (onClickEmpty) {
          onClickEmpty();
        }
      }}
      onMouseEnter={(e) => onHover(item || null, e.currentTarget.getBoundingClientRect())}
      onMouseLeave={() => onHover(null)}
      className={`group relative flex flex-col items-center justify-center rounded-sm border transition ${rarityBorder(
        item
      )} ${
        item
          ? "cursor-pointer active:cursor-grabbing"
          : onClickEmpty
            ? "cursor-pointer opacity-75 hover:border-[#a78bfa]/70 hover:opacity-100"
            : "opacity-55"
      } ${item && selected ? "ring-2 ring-[#f3d46d]" : ""} ${className}`}
    >
      {rating && (
        <span
          className="pointer-events-none absolute -top-2 left-1/2 z-20 -translate-x-1/2 whitespace-nowrap rounded-full px-1.5 py-px text-[8px] font-bold uppercase tracking-wide"
          style={ratingColors(rating)}
        >
          {ts(rating)}
        </span>
      )}
      {item ? (
        <>
          {socketInfo && socketInfo.totalSockets > 0 && (
            <div className="pointer-events-none absolute left-1.5 top-1.5 z-10 flex flex-col gap-1">
              {Array.from({ length: Math.min(socketInfo.totalSockets, 4) }).map((_, idx) => {
                const filled = idx < socketInfo.filledSockets;
                return (
                  <RuneSocketPip
                    key={idx}
                    rune={filled ? locName(socketInfo.runes[idx] ?? "") : undefined}
                    accentOf={filled ? socketInfo.runes[idx] : undefined}
                    filled={filled}
                    size="sm"
                  />
                );
              })}
            </div>
          )}
          <GripVertical className="pointer-events-none absolute right-1 top-1 h-3 w-3 text-white/30 opacity-0 transition group-hover:opacity-100" />
          {item.icon_url ? (
            <img
              src={item.icon_url}
              alt={locName(item.name)}
              className={`object-contain drop-shadow-[0_4px_12px_rgba(0,0,0,0.85)] ${imgClass}`}
              loading="lazy"
            />
          ) : (
            <Shield className="h-7 w-7 text-[#786062]" />
          )}
          <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/60 to-transparent px-1.5 pb-1 pt-3 text-center">
            <div
              className={`truncate text-[10px] font-semibold leading-tight ${
                item.is_unique ? "text-[#f29f4b]" : "text-[#f2de9b]"
              }`}
            >
              {locName(item.name)}
            </div>
          </div>
        </>
      ) : (
        <span className="text-[10px] text-[#5e515c]">{label}</span>
      )}
    </div>
  );
}

const bySlotName = (rated: ItemRating[]) => Object.fromEntries(rated.map((r) => [r.slot, r]));

// Ratings PoB2 is still working on, by the items they are for: switching tabs unmounts the paperdoll
const runningRatings = new WeakMap<MobalyticsItem[], Promise<ItemRating[]>>();

export default function EquipmentPaperdoll({
  items,
  swapItems,
  activeWeaponSet,
  sessionId,
  variantIdx,
  onSelectElement,
  onCompareListing,
}: EquipmentPaperdollProps) {
  const { t, ts } = useI18n();
  const [hovered, setHoveredItem] = useState<MobalyticsItem | null>(null);
  const [hoveredBox, setHoveredBox] = useState<DOMRect | null>(null);
  const [ratings, setRatings] = useState(NO_RATINGS);
  const [rating, setRating] = useState(false);
  const [ratingError, setRatingError] = useState<string | null>(null);
  const requestRef = useRef(0);
  const [advised, setAdvised] = useState<{ item: MobalyticsItem; box: DOMRect } | null>(null);
  const boardRef = useRef<HTMLDivElement | null>(null);
  const prevSessionIdRef = useRef<string | null>(null);
  const [guide, setGuide] = useState<BuildGuide | null>(null);
  const [guideBusy, setGuideBusy] = useState(false);
  const [guideSimBusy, setGuideSimBusy] = useState(false);
  const [guidePobStatus, setGuidePobStatus] = useState<string | null>(null);
  const [guideUrlOpen, setGuideUrlOpen] = useState(false);
  const [guideUrlInput, setGuideUrlInput] = useState("");
  const fileRef = useRef<HTMLInputElement | null>(null);
  const pobStatusTimerRef = useRef<number | null>(null);
  // The weapon set the player picked; until then the one PoB2 uses, or the first with weapons
  const [pickedSet, setPickedSet] = useState<number | null>(null);
  const [view, setView] = useState<"character" | "squire">("character");
  const [squireItems, setSquireItems] = useState<MobalyticsItem[]>([]);
  const [squireSkills, setSquireSkillsState] = useState<SquireSkill[]>([]);
  const [squireHasOverrides, setSquireHasOverrides] = useState(false);
  const [squireAvailable, setSquireAvailable] = useState(false);
  const [newSkillName, setNewSkillName] = useState("");
  const [newSkillKind, setNewSkillKind] = useState<"skill" | "support">("skill");
  const [newSkillLevel, setNewSkillLevel] = useState(20);
  const [newSkillQuality, setNewSkillQuality] = useState(0);
  const [squirePasteSlot, setSquirePasteSlot] = useState<string | null>(null);
  const [squireRawText, setSquireRawText] = useState("");
  const [squireBusy, setSquireBusy] = useState(false);
  const [squireError, setSquireError] = useState<string | null>(null);
  const [selectedSquire, setSelectedSquire] = useState<MobalyticsItem | null>(null);
  const closeAdvice = useCallback(() => setAdvised(null), []);
  const openSquirePaste = useCallback((slot: string) => {
    setSquireError(null);
    setSquireRawText("");
    setSquirePasteSlot(slot);
  }, []);

  const applySquireState = useCallback((state: { items?: MobalyticsItem[]; skills?: SquireSkill[]; has_overrides?: boolean; available?: boolean }) => {
    setSquireItems(state.items ?? []);
    setSquireSkillsState(state.skills ?? []);
    setSquireHasOverrides(Boolean(state.has_overrides));
    const avail = Boolean(state.available);
    setSquireAvailable(avail);
    if (!avail) setView("character");
  }, []);

  useEffect(() => {
    let current = true;
    setAdvised(null);
    setPickedSet(null);
    setGuide(null);
    setSelectedSquire(null);
    setSquirePasteSlot(null);
    setSquireRawText("");
    setNewSkillName("");
    setSquireError(null);
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      applySquireState({});
    }
    if (sessionId) {
      getBuildGuide(sessionId, variantIdx)
        .then((found) => current && setGuide(found))
        .catch(() => {});
      getSquireGear(sessionId)
        .then((state) => {
          if (!current) return;
          applySquireState(state);
        })
        .catch(() => {
          if (!current) return;
          applySquireState({});
        });
    } else {
      applySquireState({});
    }
    return () => {
      current = false;
    };
  }, [items, sessionId, variantIdx, applySquireState]);

  useEffect(() => {
    if (squirePasteSlot === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSquirePasteSlot(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [squirePasteSlot]);

  const handleEquipSquire = async () => {
    if (!sessionId || !squireRawText.trim() || squireBusy) return;
    setSquireBusy(true);
    setSquireError(null);
    try {
      const res = await setSquireItem(sessionId, squireRawText.trim(), squirePasteSlot || undefined);
      applySquireState(res);
      setSelectedSquire(res.item);
      setSquireRawText("");
      setSquirePasteSlot(null);
    } catch (err) {
      setSquireError(errorText("err.squire", err));
    } finally {
      setSquireBusy(false);
    }
  };

  const handleRemoveSquire = async (slot: string) => {
    if (!sessionId || squireBusy) return;
    setSquireBusy(true);
    setSquireError(null);
    try {
      const state = await deleteSquireItem(sessionId, slot);
      applySquireState(state);
      if (selectedSquire?.slot === slot) setSelectedSquire(null);
    } catch (err) {
      setSquireError(errorText("err.squire", err));
    } finally {
      setSquireBusy(false);
    }
  };

  const handleResetSquire = async () => {
    if (!sessionId || squireBusy) return;
    setSquireBusy(true);
    setSquireError(null);
    try {
      const state = await resetSquireGear(sessionId);
      applySquireState(state);
      setSelectedSquire(null);
    } catch (err) {
      setSquireError(errorText("err.squire", err));
    } finally {
      setSquireBusy(false);
    }
  };

  const handleSaveSquireSkills = async (next: SquireSkill[]): Promise<boolean> => {
    if (!sessionId || squireBusy) return false;
    setSquireBusy(true);
    setSquireError(null);
    try {
      const state = await setSquireSkills(sessionId, next);
      applySquireState(state);
      return true;
    } catch (err) {
      setSquireError(errorText("err.squire", err));
      return false;
    } finally {
      setSquireBusy(false);
    }
  };

  const handleAddSquireSkill = async () => {
    const trimmed = newSkillName.trim();
    if (!trimmed || squireSkills.length >= 5) return;
    const next: SquireSkill[] = [
      ...squireSkills,
      { name: trimmed, kind: newSkillKind, level: newSkillLevel, quality: newSkillQuality },
    ];
    if (await handleSaveSquireSkills(next)) {
      setNewSkillName("");
    }
  };

  const changeGuide = async (change: (sid: string) => Promise<BuildGuide | null>) => {
    if (!sessionId || guideBusy) return;
    setGuideBusy(true);
    setRatingError(null);
    setGuidePobStatus(null);
    try {
      const changed = await change(sessionId);
      setGuide(changed && variantIdx > 0 ? await getBuildGuide(sessionId, variantIdx) : changed);
    } catch (err) {
      setRatingError(errorText("err.guide", err));
    } finally {
      setGuideBusy(false);
    }
  };

  const handleCopyGuidePob = async () => {
    if (!sessionId || !guide || guideSimBusy) return;
    setGuideSimBusy(true);
    setRatingError(null);
    try {
      const res = await simulateBuildGuide(sessionId, guide.stage);
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(res.pob_code);
      }
      const dps = res.stats?.offence?.dps;
      const ehp = res.stats?.defence?.ehp;
      const summary =
        res.pob_simulated && dps !== undefined && ehp !== undefined
          ? `Copied PoB2 (${Math.round(dps).toLocaleString()} DPS · ${Math.round(ehp).toLocaleString()} EHP)`
          : "Copied PoB2";
      setGuidePobStatus(summary);
      if (pobStatusTimerRef.current) window.clearTimeout(pobStatusTimerRef.current);
      pobStatusTimerRef.current = window.setTimeout(() => setGuidePobStatus(null), 3500);
    } catch (err) {
      setRatingError(errorText("err.guide", err));
    } finally {
      setGuideSimBusy(false);
    }
  };

  useEffect(() => {
    return () => {
      if (pobStatusTimerRef.current) window.clearTimeout(pobStatusTimerRef.current);
    };
  }, []);

  const setHovered = (item: MobalyticsItem | null, box?: DOMRect) => {
    setHoveredItem(item);
    setHoveredBox(box ?? null);
  };

  const showRatings = useCallback(async (running: Promise<ItemRating[]>) => {
    const request = ++requestRef.current;
    setRating(true);
    setRatingError(null);
    try {
      const rated = await running;
      if (request === requestRef.current) setRatings(bySlotName(rated));
    } catch (err) {
      if (request === requestRef.current) {
        setRatingError(errorText("err.rate", err));
      }
    } finally {
      if (request === requestRef.current) setRating(false);
    }
  }, []);

  // Ratings belong to one build: when it changes (or this tab opens again) show the ones made for it, if any
  useEffect(() => {
    const request = ++requestRef.current;
    setRatings(NO_RATINGS);
    setRating(false);
    setRatingError(null);
    if (!sessionId) return;
    const running = runningRatings.get(items);
    if (running) {
      void showRatings(running);
      return;
    }
    getSavedItemRatings(sessionId)
      .then((saved) => {
        if (saved && request === requestRef.current) setRatings(bySlotName(saved));
      })
      .catch(() => {});
  }, [items, sessionId, showRatings]);

  const rateItems = () => {
    if (!sessionId) return;
    const running = rateEquippedItems(sessionId).finally(() => runningRatings.delete(items));
    runningRatings.set(items, running);
    void showRatings(running);
  };

  const bySlot: Record<string, MobalyticsItem> = {};
  for (const it of [...items, ...(swapItems ?? [])]) {
    bySlot[it.slot] = it;
  }
  const squireBySlot: Record<string, MobalyticsItem> = {};
  for (const it of squireItems) {
    squireBySlot[it.slot] = it;
  }
  const filledSets = WEAPON_SETS.filter(({ suffix }) => bySlot[`mainHand${suffix}`] || bySlot[`offHand${suffix}`]);
  const shownSet =
    WEAPON_SETS.find(({ set }) => set === pickedSet) ??
    filledSets.find(({ set }) => set === activeWeaponSet) ??
    filledSets[0] ??
    WEAPON_SETS[0];
  const weaponSetOf = (slot: string) => WEAPON_SETS.find(({ suffix }) => new RegExp(`^(main|off)Hand${suffix}$`).test(slot))?.set;
  const advisedSet = advised ? weaponSetOf(advised.item.slot) : undefined;

  const allItemNames = useMemo(
    () => [...items, ...(swapItems ?? []), ...squireItems].flatMap((it) => [it.name, ...splitMods(it).runes]).filter(Boolean),
    [items, swapItems, squireItems]
  );
  const { locName } = useLocalizedGameTexts(allItemNames, []);

  return (
    <RatingsContext.Provider value={ratings}>
    <SelectedContext.Provider value={view === "squire" ? selectedSquire?.slot ?? null : advised?.item.slot ?? null}>
    <LocNameContext.Provider value={locName}>
    <div className="flex flex-col items-center py-1.5 [overflow-anchor:none]">
      <div className="mb-2 flex flex-wrap items-center justify-center gap-x-2.5 gap-y-1.5 text-[11px] text-[#92919c]">
        {squireAvailable && (
          <div className="inline-flex rounded border border-[#2f2546] bg-[#0e090a] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => {
                setView("character");
                setSelectedSquire(null);
              }}
              className={`rounded-sm px-2 py-0.5 font-medium transition ${
                view === "character" ? "bg-[#241c38] text-[#c4b5fd]" : "text-[#92919c] hover:text-[#eae8e3]"
              }`}
            >
              {t("equip.character")}
            </button>
            <button
              type="button"
              onClick={() => {
                setView("squire");
                setAdvised(null);
              }}
              className={`rounded-sm px-2 py-0.5 font-medium transition ${
                view === "squire" ? "bg-[#241c38] text-[#c4b5fd]" : "text-[#92919c] hover:text-[#eae8e3]"
              }`}
            >
              {t("equip.squire")}
              {squireItems.length > 0 ? ` (${squireItems.length}/6)` : ""}
            </button>
          </div>
        )}
        {view === "character" ? (
        <>
        <span>{t("equip.hint")}</span>
        <button
          type="button"
          onClick={rateItems}
          disabled={rating || !sessionId}
          className="inline-flex items-center gap-1 rounded border border-[#4c3575] bg-[#181324] px-2 py-0.5 text-[11px] font-medium text-[#a78bfa] transition hover:border-[#a78bfa] disabled:opacity-50"
          title={t("equip.rate_tip")}
        >
          {rating ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
          {t("equip.rate")}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".build,.zip,.json,.html,.htm"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void changeGuide((sid) => uploadBuildGuide(sid, file));
          }}
        />
        {guide ? (
          <span className="inline-flex max-w-full items-center gap-1.5 rounded border border-[#2b2240] px-2 py-1 text-[11px]">
            <BookOpen className="h-3.5 w-3.5 shrink-0 text-[#a78bfa]" />
            {guide.stages.length > 1 ? (
              <select
                value={guide.stage}
                disabled={guideBusy}
                onChange={(e) => {
                  const stage = Number(e.target.value);
                  void changeGuide((sid) => setBuildGuideStage(sid, stage));
                }}
                aria-label={t("equip.guide_stage")}
                title={guide.stages[guide.stage] ?? guide.name}
                className="max-w-[180px] bg-[#0e0e13] text-[#d9cdbf] focus:outline-none"
              >
                {stageLabels(guide.stages).map((name, i) => (
                  <option key={i} value={i}>
                    {name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="max-w-[180px] truncate" title={guide.description || guide.name}>
                {guide.name}
              </span>
            )}
            <button
              type="button"
              disabled={guideBusy || guideSimBusy}
              onClick={() => void handleCopyGuidePob()}
              title={
                guidePobStatus ||
                "Synthesize a PoB2 build from this guide stage, simulate it, and copy the PoB2 share code"
              }
              className="inline-flex items-center gap-1 rounded border border-[#3d2d5e] bg-[#181324] px-1.5 py-0.5 text-[10px] font-medium text-[#c4b5fd] transition hover:border-[#a78bfa] hover:text-[#ede9fe] disabled:opacity-50"
            >
              {guideSimBusy ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : guidePobStatus ? (
                <Check className="h-3 w-3 text-[#4ade80]" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              {guidePobStatus ? guidePobStatus : "Copy PoB2"}
            </button>
            {guide.link && /^https?:\/\//i.test(guide.link) && (
              <a
                href={guide.link}
                target="_blank"
                rel="noopener noreferrer"
                title={`Open source guide: ${guide.link}`}
                aria-label="Open source guide"
                className="text-[#a78bfa] hover:text-[#ede9fe]"
              >
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
            <button
              type="button"
              disabled={guideBusy}
              onClick={() => void changeGuide(deleteBuildGuide)}
              aria-label={t("equip.remove_guide")}
              title={t("equip.remove_guide")}
              className="hover:text-[#eae8e3]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </span>
        ) : (
          <button
            type="button"
            onClick={() => {
              setRatingError(null);
              setGuideUrlOpen((v) => !v);
            }}
            disabled={guideBusy || !sessionId}
            className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium transition disabled:opacity-50 ${
              guideUrlOpen
                ? "border-[#a78bfa] bg-[#2a1f45] text-[#ede9fe]"
                : "border-[#4c3575] bg-[#181324] text-[#a78bfa] hover:border-[#a78bfa]"
            }`}
            title="Import a Maxroll/Mobalytics guide link, upload a .build/.zip file, or add a Mobalytics page saved from your browser (.html)"
          >
            {guideBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <BookOpen className="h-3 w-3" />}
            {t("equip.add_guide")}
          </button>
        )}
        </>
        ) : (
        <>
          <span>{t("equip.squire_hint")}</span>
          <button
            type="button"
            onClick={() => openSquirePaste("")}
            disabled={!sessionId}
            className="inline-flex items-center gap-1 rounded border border-[#4c3575] bg-[#181324] px-2 py-0.5 text-[11px] font-medium text-[#a78bfa] transition hover:border-[#a78bfa] disabled:opacity-50"
          >
            <ClipboardPaste className="h-3 w-3" />
            {t("equip.squire_paste")}
          </button>
          {squireHasOverrides && (
            <button
              type="button"
              onClick={() => void handleResetSquire()}
              disabled={squireBusy || !sessionId}
              className="inline-flex items-center gap-1 rounded border border-[#2f2546] bg-[#14141a] px-2 py-0.5 text-[11px] font-medium text-[#d9cdbf] transition hover:border-[#a78bfa] disabled:opacity-50"
            >
              <RotateCcw className="h-3 w-3" />
              {t("equip.squire_reset")}
            </button>
          )}
        </>
        )}
      </div>
      {view === "character" && guideUrlOpen && !guide && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = guideUrlInput.trim();
            if (!trimmed || !sessionId || guideBusy) return;
            void changeGuide(async (sid) => {
              const imported = await importBuildGuideFromUrl(sid, trimmed);
              setGuideUrlInput("");
              setGuideUrlOpen(false);
              return imported;
            });
          }}
          className="mb-2 flex flex-wrap items-center gap-1.5 rounded-md border border-[#3d2d5c] bg-[#14121d] p-2"
        >
          <div className="relative min-w-[200px] flex-1">
            <Link2 className="pointer-events-none absolute left-2 top-2 h-3.5 w-3.5 text-[#a78bfa]" />
            <input
              type="url"
              value={guideUrlInput}
              onChange={(e) => setGuideUrlInput(e.target.value)}
              placeholder="Paste Maxroll or Mobalytics PoE 2 guide link..."
              autoFocus
              className="w-full rounded border border-[#2a2a36] bg-[#0c0c10] py-1 pl-7 pr-2 text-xs text-[#eae8e3] placeholder:text-[#6e6e7a] focus:border-[#8b5cf6] focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={guideBusy || !guideUrlInput.trim()}
            className="inline-flex items-center gap-1 rounded bg-[#7c3aed] px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-[#8b5cf6] disabled:opacity-45"
          >
            {guideBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
            Import Link
          </button>
          <button
            type="button"
            disabled={guideBusy}
            onClick={() => {
              setGuideUrlOpen(false);
              fileRef.current?.click();
            }}
            className="inline-flex items-center gap-1 rounded border border-[#3d2d5c] bg-[#1b1629] px-2 py-1 text-[11px] font-medium text-[#c4b5fd] transition hover:border-[#8b5cf6] disabled:opacity-45"
          >
            <Upload className="h-3 w-3" />
            .build / .zip / .html
          </button>
          <button
            type="button"
            onClick={() => setGuideUrlOpen(false)}
            aria-label="Close"
            className="rounded p-1 text-[#8a8994] hover:text-[#eae8e3]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </form>
      )}
      {(view === "character" ? ratingError : squirePasteSlot === null ? squireError : null) && (
        <div className="mb-2 max-w-xl rounded border border-[#a78bfa]/60 bg-[#240d0f] px-3 py-1 text-xs text-[#f2a7a7]">
          {view === "character" ? ratingError : squireError}
        </div>
      )}

      {view === "squire" ? (
        <div ref={boardRef} className="w-full overflow-x-auto pb-0.5">
          <div className="relative mx-auto w-fit rounded-xl border border-[#22222a] bg-[#0e0e13]/90 px-4 py-3.5 shadow-[0_16px_50px_rgba(0,0,0,0.75)]">
            <div className="grid grid-cols-[112px_124px_112px] grid-rows-[82px_58px_82px] gap-2.5">
              <SlotBox
                item={squireBySlot.mainHand}
                label={ts("Main Hand")}
                dragPrefix="Squire"
                className="col-start-1 row-start-1 row-span-2"
                onSelect={({ item }) => setSelectedSquire((prev) => (prev?.slot === item.slot ? null : item))}
                onClickEmpty={() => openSquirePaste("mainHand")}
                onHover={setHovered}
              />
              <SlotBox
                item={squireBySlot.helmet}
                label={ts("Helmet")}
                dragPrefix="Squire"
                className="col-start-2 row-start-1"
                onSelect={({ item }) => setSelectedSquire((prev) => (prev?.slot === item.slot ? null : item))}
                onClickEmpty={() => openSquirePaste("helmet")}
                onHover={setHovered}
              />
              <SlotBox
                item={squireBySlot.offHand}
                label={ts("Off Hand")}
                dragPrefix="Squire"
                className="col-start-3 row-start-1 row-span-2"
                onSelect={({ item }) => setSelectedSquire((prev) => (prev?.slot === item.slot ? null : item))}
                onClickEmpty={() => openSquirePaste("offHand")}
                onHover={setHovered}
              />
              <SlotBox
                item={squireBySlot.body}
                label={ts("Body Armour")}
                dragPrefix="Squire"
                className="col-start-2 row-start-2 row-span-2"
                onSelect={({ item }) => setSelectedSquire((prev) => (prev?.slot === item.slot ? null : item))}
                onClickEmpty={() => openSquirePaste("body")}
                onHover={setHovered}
              />
              <SlotBox
                item={squireBySlot.gloves}
                label={ts("Gloves")}
                dragPrefix="Squire"
                className="col-start-1 row-start-3"
                onSelect={({ item }) => setSelectedSquire((prev) => (prev?.slot === item.slot ? null : item))}
                onClickEmpty={() => openSquirePaste("gloves")}
                onHover={setHovered}
              />
              <SlotBox
                item={squireBySlot.boots}
                label={ts("Boots")}
                dragPrefix="Squire"
                className="col-start-3 row-start-3"
                onSelect={({ item }) => setSelectedSquire((prev) => (prev?.slot === item.slot ? null : item))}
                onClickEmpty={() => openSquirePaste("boots")}
                onHover={setHovered}
              />
            </div>

            {selectedSquire && (
              <div className="mt-2.5 flex flex-wrap items-center justify-center gap-2 border-t border-[#241316] pt-2 text-[11px]">
                <span className="max-w-[180px] truncate font-medium text-[#f2de9b]">
                  {locName(selectedSquire.name)}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    onSelectElement(makeItemElement(selectedSquire, "Squire"));
                    setSelectedSquire(null);
                  }}
                  className="rounded border border-[#4c3575] bg-[#181324] px-2 py-0.5 text-[#a78bfa] transition hover:border-[#a78bfa]"
                >
                  {t("equip.squire_ask")}
                </button>
                <button
                  type="button"
                  onClick={() => openSquirePaste(selectedSquire.slot)}
                  className="rounded border border-[#2f2546] bg-[#14141a] px-2 py-0.5 text-[#d9cdbf] transition hover:border-[#a78bfa]"
                >
                  {t("equip.squire_replace")}
                </button>
                <button
                  type="button"
                  disabled={squireBusy}
                  onClick={() => void handleRemoveSquire(selectedSquire.slot)}
                  className="rounded border border-[#6e2424] bg-[#1c0c0d] px-2 py-0.5 text-[#f2a7a7] transition hover:border-[#c94a4a] disabled:opacity-50"
                >
                  {t("equip.squire_remove")}
                </button>
              </div>
            )}
          </div>

          <div className="mx-auto mt-2.5 w-full max-w-[396px] rounded-lg border border-[#2f2546] bg-[#0e090a]/95 px-3 py-2 text-[11px]">
            <div className="mb-1.5 flex items-center justify-between text-[10px] font-medium uppercase tracking-wide text-[#92919c]">
              <span>{t("equip.squire_skills")}</span>
              <span className="font-mono text-[#a78bfa]">{squireSkills.length}/5</span>
            </div>
            {squireSkills.length > 0 && (
              <div className="mb-1.5 space-y-1">
                {squireSkills.map((gem, idx) => (
                  <div
                    key={`${gem.name}-${idx}`}
                    className="flex items-center justify-between gap-2 rounded border border-[#2c1d18] bg-[#140d0c] px-2 py-1 text-[11px]"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={`shrink-0 rounded px-1 py-px text-[9px] font-semibold uppercase ${
                          gem.kind === "support"
                            ? "bg-[#1a2433] text-[#8ab4f8]"
                            : "bg-[#2a1f10] text-[#c4b5fd]"
                        }`}
                      >
                        {t(gem.kind === "support" ? "equip.squire_kind_support" : "equip.squire_kind_skill")}
                      </span>
                      <span className="truncate text-[#eae8e3]">{gem.name}</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] text-[#92919c]">
                      <span>
                        {gem.level}
                        {gem.quality > 0 ? ` / ${gem.quality}%` : ""}
                      </span>
                      <button
                        type="button"
                        disabled={squireBusy}
                        onClick={() => void handleSaveSquireSkills(squireSkills.filter((_, i) => i !== idx))}
                        className="text-[#92919c] hover:text-[#f2a7a7] disabled:opacity-50"
                        aria-label={t("equip.squire_remove")}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            {squireSkills.length < 5 && (
              <div className="flex items-center gap-1">
                <select
                  value={newSkillKind}
                  onChange={(e) => setNewSkillKind(e.target.value === "support" ? "support" : "skill")}
                  className="rounded border border-[#2f2546] bg-[#0c0c10] px-1 py-1 text-[10px] text-[#eae8e3] focus:border-[#a78bfa] focus:outline-none"
                >
                  <option value="skill">{t("equip.squire_kind_skill")}</option>
                  <option value="support">{t("equip.squire_kind_support")}</option>
                </select>
                <input
                  type="text"
                  value={newSkillName}
                  onChange={(e) => setNewSkillName(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleAddSquireSkill()}
                  placeholder={t("equip.squire_skill_placeholder")}
                  className="min-w-0 flex-1 rounded border border-[#2f2546] bg-[#0c0c10] px-1.5 py-1 text-[10px] text-[#eae8e3] placeholder:text-[#695552] focus:border-[#a78bfa] focus:outline-none"
                />
                <input
                  type="number"
                  min={1}
                  max={40}
                  value={newSkillLevel}
                  onChange={(e) => setNewSkillLevel(Math.max(1, Math.min(40, Number(e.target.value) || 20)))}
                  title="Level"
                  className="w-10 rounded border border-[#2f2546] bg-[#0c0c10] px-1 py-1 font-mono text-[10px] text-[#eae8e3] focus:border-[#a78bfa] focus:outline-none"
                />
                <input
                  type="number"
                  min={0}
                  max={30}
                  value={newSkillQuality}
                  onChange={(e) => setNewSkillQuality(Math.max(0, Math.min(30, Number(e.target.value) || 0)))}
                  title="Quality %"
                  className="w-10 rounded border border-[#2f2546] bg-[#0c0c10] px-1 py-1 font-mono text-[10px] text-[#eae8e3] focus:border-[#a78bfa] focus:outline-none"
                />
                <button
                  type="button"
                  disabled={squireBusy || !newSkillName.trim() || !sessionId}
                  onClick={handleAddSquireSkill}
                  className="rounded border border-[#4c3575] bg-[#181324] p-1 text-[#a78bfa] transition hover:border-[#a78bfa] disabled:opacity-50"
                  aria-label="Add gem"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>
        </div>
      ) : (
      /* Responsive Obsidian Gear Card Grid */
      <div ref={boardRef} className="relative w-full [container-type:inline-size]">
        {filledSets.some(({ set }) => set > 1) && (
          <div className="mb-2.5 flex items-center gap-1.5 text-[11px] text-[#92919c]" role="group" aria-label={t("equip.weapon_set")}>
            <span className="mr-0.5">{t("equip.weapon_set")}</span>
            {WEAPON_SETS.filter((s) => s.set < 3 || filledSets.includes(s)).map(({ set, label }) => (
              <button
                key={set}
                type="button"
                aria-pressed={set === shownSet.set}
                onClick={() => {
                  setPickedSet(set);
                  setAdvised(null);
                }}
                title={`${t("equip.show_set", { n: set })}${set === activeWeaponSet ? ` (${t("equip.active_set")})` : ""}`}
                className={`min-w-7 rounded-md border px-2 py-0.5 font-semibold transition ${
                  set === shownSet.set
                    ? "border-[#8b5cf6]/60 bg-[#1d172e] text-[#c4b5fd]"
                    : "border-[#22222a] bg-[#141418] hover:border-[#8b5cf6]/40 hover:text-[#eae8e3]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        {/* Equipped Gear Cards */}
        <div className="grid grid-cols-1 gap-2.5 [@container(min-width:500px)]:grid-cols-2 [@container(min-width:860px)]:grid-cols-3 [@container(min-width:1180px)]:grid-cols-4 [@container(min-width:1520px)]:grid-cols-5">
          <GearCard item={bySlot[`mainHand${shownSet.suffix}`]} label={ts("Main Hand")} onSelect={setAdvised} onHover={setHovered} />
          <GearCard item={bySlot[`offHand${shownSet.suffix}`]} label={ts("Off Hand")} onSelect={setAdvised} onHover={setHovered} />
          <GearCard item={bySlot.helmet} label={ts("Helmet")} onSelect={setAdvised} onHover={setHovered} />
          <GearCard item={bySlot.body} label={ts("Body Armour")} onSelect={setAdvised} onHover={setHovered} />
          <GearCard item={bySlot.gloves} label={ts("Gloves")} onSelect={setAdvised} onHover={setHovered} />
          <GearCard item={bySlot.boots} label={ts("Boots")} onSelect={setAdvised} onHover={setHovered} />
          <GearCard item={bySlot.amulet} label={ts("Amulet")} onSelect={setAdvised} onHover={setHovered} />
          <GearCard item={bySlot.belt} label={ts("Belt")} onSelect={setAdvised} onHover={setHovered} />
          <GearCard item={bySlot.leftRing} label={ts("Ring 1")} onSelect={setAdvised} onHover={setHovered} />
          <GearCard item={bySlot.rightRing} label={ts("Ring 2")} onSelect={setAdvised} onHover={setHovered} />
          {bySlot.extraRing && (
            <GearCard item={bySlot.extraRing} label={ts("Ring 3")} onSelect={setAdvised} onHover={setHovered} />
          )}
        </div>

        {/* Flasks & Charms Strip */}
        <div className="mt-2.5 grid grid-cols-2 gap-2 border-t border-[#22222a] pt-2.5 [@container(min-width:460px)]:grid-cols-5">
          <GearCard compact item={bySlot.flask1} label={ts("Flask 1")} onSelect={setAdvised} onHover={setHovered} />
          <GearCard compact item={bySlot.flask2} label={ts("Flask 2")} onSelect={setAdvised} onHover={setHovered} />
          <GearCard compact item={bySlot.charm1} label={ts("Charm 1")} onSelect={setAdvised} onHover={setHovered} />
          <GearCard compact item={bySlot.charm2} label={ts("Charm 2")} onSelect={setAdvised} onHover={setHovered} />
          <GearCard compact item={bySlot.charm3} label={ts("Charm 3")} onSelect={setAdvised} onHover={setHovered} />
        </div>
      </div>
      )}

      {squirePasteSlot !== null && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="w-full max-w-lg rounded-lg border border-[#33294d] bg-[#111116] shadow-[0_24px_64px_rgba(0,0,0,0.88)]">
            <div className="flex items-center justify-between border-b border-[#22222a] px-4 py-3">
              <div className="flex items-center gap-2">
                <ClipboardPaste className="h-4 w-4 text-[#a78bfa]" />
                <h3 className="font-display text-sm font-semibold text-[#eae8e3]">
                  {t("equip.squire_paste")}
                  {squirePasteSlot ? ` — ${ts(squirePasteSlot === "mainHand" ? "Main Hand" : squirePasteSlot === "offHand" ? "Off Hand" : squirePasteSlot === "body" ? "Body Armour" : squirePasteSlot.charAt(0).toUpperCase() + squirePasteSlot.slice(1))}` : ""}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSquirePasteSlot(null)}
                className="rounded p-1 text-[#92919c] transition hover:bg-[#1d1012] hover:text-[#eae8e3]"
                aria-label={t("settings.close")}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 p-4">
              <textarea
                value={squireRawText}
                onChange={(e) => {
                  setSquireRawText(e.target.value);
                  setSquireError(null);
                }}
                rows={7}
                placeholder={t("equip.squire_paste_placeholder")}
                className="w-full rounded border border-[#282834] bg-[#0c0c10] p-2.5 font-mono text-xs text-[#e6ddd4] placeholder:text-[#695552] focus:border-[#a78bfa] focus:outline-none"
              />
              {squireError && (
                <div className="rounded border border-[#a78bfa]/60 bg-[#240d0f] px-3 py-1.5 text-xs text-[#f2a7a7]">
                  {squireError}
                </div>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setSquirePasteSlot(null)}
                  className="rounded border border-[#2f2546] px-3 py-1 text-xs text-[#d9cdbf] hover:border-[#5b408c]"
                >
                  {t("settings.close")}
                </button>
                <button
                  type="button"
                  disabled={squireBusy || !squireRawText.trim()}
                  onClick={() => void handleEquipSquire()}
                  className="inline-flex items-center gap-1.5 rounded border border-[#8c6630] bg-[#241c38] px-3 py-1 text-xs font-medium text-[#c4b5fd] transition hover:border-[#a78bfa] disabled:opacity-50"
                >
                  {squireBusy && <Loader2 className="h-3 w-3 animate-spin" />}
                  {t("equip.squire_equip")}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {view !== "character" && !advised && hovered && hoveredBox && (
        <ItemHoverCard
          item={hovered}
          box={hoveredBox}
          board={boardRef.current?.getBoundingClientRect()}
        />
      )}
      {view === "character" && advised && (
        <ItemAdvicePopover
          key={advised.item.slot}
          item={advised.item}
          rating={ratings[advised.item.slot]}
          box={advised.box}
          board={boardRef.current?.getBoundingClientRect()}
          sessionId={sessionId}
          guide={guide?.slots[advised.item.slot]}
          swapGuide={guide?.slots[`${advised.item.slot}Swap`]}
          inactiveSet={Boolean(activeWeaponSet && advisedSet && advisedSet !== activeWeaponSet)}
          onAsk={() => {
            onSelectElement(makeItemElement(advised.item));
            setAdvised(null);
          }}
          onCompareListing={
            onCompareListing
              ? (slot, listing, all) => {
                  onCompareListing(slot, listing, all);
                  setAdvised(null);
                }
              : undefined
          }
          onClose={closeAdvice}
        />
      )}
    </div>
    </LocNameContext.Provider>
    </SelectedContext.Provider>
    </RatingsContext.Provider>
  );
}

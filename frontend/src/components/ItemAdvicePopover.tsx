"use client";

import { ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeftRight, Check, Copy, ExternalLink, Loader2, MessageSquare, Minus, Sparkles, User, X } from "lucide-react";
import {
  GuideSlot,
  ItemRating,
  ItemUpgrade,
  MobalyticsItem,
  RankedLiveListing,
  findItemUpgrade,
  openTradeLink,
  rankLiveTradeListings,
} from "@/lib/api";
import { useI18n, useLocalizedGameTexts } from "@/lib/i18n";
import { type MessageKey, errorText } from "@/lib/translate";
import { CARD_MARGIN, CARD_WIDTH, ItemTooltipBody, cardLeft, ratingColors } from "./ItemHoverCard";

/** Slots PoB2 can calculate an upgrade for (not flasks and charms) */
const CALCULATED_SLOTS = new Set([
  "mainHand",
  "offHand",
  "mainHandSwap",
  "offHandSwap",
  "mainHandSet3",
  "offHandSet3",
  "helmet",
  "body",
  "gloves",
  "boots",
  "amulet",
  "belt",
  "leftRing",
  "rightRing",
  "extraRing",
]);

/** Translates mod lines that the server joined with " / ". */
const joinedLines = (locStat: (line: string) => string) => (text: string) =>
  text.split(" / ").map(locStat).join(" / ");

function Card({ title, tone = "", children }: { title: ReactNode; tone?: string; children: ReactNode }) {
  return (
    <section className={`rounded-lg border bg-[#121218] px-4 py-3.5 ${tone || "border-[#22222a]"}`}>
      <h3 className={`mb-2.5 text-[13px] font-semibold ${tone ? "text-[#86d996]" : "text-[#a78bfa]"}`}>{title}</h3>
      {children}
    </section>
  );
}

function ReplaceCard({
  upgrade,
  sessionId,
  slot,
  onCompareListing,
}: {
  upgrade: ItemUpgrade;
  sessionId: string | null;
  slot: string;
  onCompareListing?: (slot: string, listing: RankedLiveListing, allListings: RankedLiveListing[]) => void;
}) {
  const { lang, t, ts } = useI18n();
  const [budget, setBudget] = useState("10");
  const [currency, setCurrency] = useState<"divine" | "exalted" | "chaos">("divine");
  const [sellersLoading, setSellersLoading] = useState(false);
  const [sellersError, setSellersError] = useState<string | null>(null);
  const [sellers, setSellers] = useState<RankedLiveListing[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const findSellers = async () => {
    if (!sessionId) return;
    const maxPrice = Number(budget);
    if (!Number.isFinite(maxPrice) || maxPrice <= 0) {
      setSellersError("Enter a valid budget.");
      return;
    }
    setSellersLoading(true);
    setSellersError(null);
    try {
      const res = await rankLiveTradeListings({
        session_id: sessionId,
        slot,
        focus: "balanced",
        max_price: maxPrice,
        currency,
        max_listings: 20,
      });
      if (!res.ok) {
        setSellersError(res.message || "Could not load live sellers.");
        setSellers([]);
      } else {
        setSellers((res.ranked ?? []).slice(0, 3));
        if ((res.ranked ?? []).length === 0) {
          setSellersError("No live upgrades found in that budget.");
        }
      }
    } catch (err) {
      setSellersError(err instanceof Error ? err.message : "Failed to fetch live sellers.");
    } finally {
      setSellersLoading(false);
    }
  };

  const copyWhisper = async (item: RankedLiveListing) => {
    if (!item.whisper) return;
    try {
      await navigator.clipboard.writeText(item.whisper);
      setCopiedId(item.id);
      window.setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 1500);
    } catch {
      // Clipboard blocked
    }
  };

  // The advice can name a mod of a higher tier, which is not among the mods above
  const adviceLines: string[] = [];
  ts(upgrade.advice.text, (text) => {
    adviceLines.push(...text.split(" / "));
    return text;
  });
  const { locStat } = useLocalizedGameTexts([], [...upgrade.mods.flatMap((mod) => mod.lines), ...adviceLines]);
  const adviceText = ts(upgrade.advice.text, joinedLines(locStat));
  return (
    <Card title={t("advice.replace")} tone="border-[#3f6b47]">
      <div className="mb-0.5 text-[#a5928c]">
        {t("advice.with_mods")}
      </div>
      {upgrade.mods.map((mod) => (
        <div key={mod.lines.join()}>{mod.lines.map(locStat).join(" / ")}</div>
      ))}
      <div className="mt-2.5 space-y-0.5 border-t border-[#33211b] pt-2.5">
        {upgrade.compare.map((row) => {
          const percent = / res$| %$/.test(row.label) ? "%" : "";
          return (
          <div key={row.label} className="flex justify-between gap-3">
            <span>{ts(row.label.replace(/ %$/, ""))}</span>
            <span className="tabular-nums">
              {row.now.toLocaleString(lang)}
              {percent} →{" "}
              <span className={`font-semibold ${row.target > row.now ? "text-[#86d996]" : "text-[#ef8f72]"}`}>
                {row.target.toLocaleString(lang)}
                {percent}
              </span>
            </span>
          </div>
          );
        })}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
        {upgrade.trade_url && (
          <a
            href={upgrade.trade_url}
            onClick={(e) => void openTradeLink(e, upgrade.trade_url ?? undefined)}
            target="_blank"
            rel="noopener noreferrer"
            title={t("trade.by_mods")}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#6b5230] px-3 py-1.5 font-medium text-[#ecc987] transition hover:border-[#a78bfa]"
          >
            {t("advice.find")}
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        )}
        <span
          className={upgrade.advice.action === "wait" ? "text-[#f0a35c]" : "text-[#a5928c]"}
          title={adviceText}
        >
          {upgrade.advice.action === "wait" ? t("advice.wait", { n: upgrade.advice.level ?? "" }) : t("advice.buy")}
        </span>
      </div>
      {upgrade.trade_url && <div className="mt-1.5 text-xs text-[#a5928c]">{t("trade.by_mods")}</div>}
      {upgrade.weighted_trade_url && (
        <div className="mt-2.5 border-t border-[#33211b] pt-2 text-xs text-[#a5928c]">
          <a
            href={upgrade.weighted_trade_url}
            onClick={(e) => void openTradeLink(e, upgrade.weighted_trade_url ?? undefined)}
            target="_blank"
            rel="noopener noreferrer"
            className="mb-0.5 inline-flex items-center gap-1 text-[#ecc987] underline-offset-2 hover:underline"
          >
            {t("advice.find_weighted")}
            <ExternalLink className="h-3 w-3" />
          </a>
          <div>{t("trade.pob2_weighted")}</div>
        </div>
      )}
      {upgrade.advice.action === "wait" && <div className="mt-1.5 text-xs text-[#a5928c]">{adviceText}</div>}
      {sessionId && (
        <div className="mt-3 border-t border-[#263829] pt-2.5">
          <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-[#86d996]">
            Live Sellers (PoB2 Ranked)
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              type="number"
              min={0.1}
              step="any"
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
              className="w-16 rounded border border-[#2f4734] bg-[#0b100c] px-1.5 py-1 text-xs text-[#eae8e3] focus:border-[#86d996] focus:outline-none"
            />
            <select
              value={currency}
              onChange={(e) => setCurrency(e.target.value as "divine" | "exalted" | "chaos")}
              className="rounded border border-[#2f4734] bg-[#0b100c] px-1.5 py-1 text-xs text-[#eae8e3] focus:border-[#86d996] focus:outline-none"
            >
              <option value="divine">Div</option>
              <option value="exalted">Ex</option>
              <option value="chaos">Chaos</option>
            </select>
            <button
              type="button"
              disabled={sellersLoading}
              onClick={() => void findSellers()}
              className="inline-flex items-center gap-1 rounded border border-[#3f6b47] bg-[#162619] px-2.5 py-1 text-xs font-medium text-[#bbf7d0] transition hover:border-[#86d996] disabled:opacity-50"
            >
              {sellersLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
              Find Sellers
            </button>
          </div>
          {sellersError && <p className="mt-1.5 text-[11px] text-[#f0a35c]">{sellersError}</p>}
          {sellers.length > 0 && (
            <div className="mt-2 space-y-2">
              {sellers.map((item) => (
                <div key={item.id} className="rounded-md border border-[#293d2d] bg-[#101712] p-2 text-[11px]">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate font-semibold text-[#f2de9b]">{item.name}</div>
                      <div className="inline-flex items-center gap-1 text-[#b8dfc0]">
                        <User className="h-3 w-3 text-[#86d996]" />
                        <span className="truncate">{item.seller || "Unknown"}</span>
                      </div>
                    </div>
                    <span className="shrink-0 rounded bg-[#1b2b1e] px-1.5 py-0.5 font-mono text-[10px] text-[#86d996]">
                      {item.price.text}
                    </span>
                  </div>
                  {item.why && <div className="mt-1 text-[10.5px] text-[#9de3b0]">{item.why}</div>}
                  {item.mods.length > 0 && (
                    <div className="mt-1 space-y-0.5 text-[10.5px] text-[#b9c2bb]">
                      {item.mods.slice(0, 4).map((m, i) => (
                        <div key={i} className="truncate">{m}</div>
                      ))}
                    </div>
                  )}
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {item.whisper && (
                      <button
                        type="button"
                        onClick={() => void copyWhisper(item)}
                        className="inline-flex items-center gap-1 rounded border border-[#3f6b47] px-1.5 py-0.5 text-[10px] text-[#bbf7d0] hover:border-[#86d996]"
                      >
                        {copiedId === item.id ? <Check className="h-2.5 w-2.5" /> : <Copy className="h-2.5 w-2.5" />}
                        {copiedId === item.id ? "Copied" : "Whisper"}
                      </button>
                    )}
                    {item.trade_url && (
                      <a
                        href={item.trade_url}
                        onClick={(e) => void openTradeLink(e, item.trade_url ?? undefined)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 rounded border border-[#6b5230] px-1.5 py-0.5 text-[10px] text-[#ecc987] hover:border-[#a78bfa]"
                      >
                        Trade <ExternalLink className="h-2.5 w-2.5" />
                      </a>
                    )}
                    {onCompareListing && (
                      <button
                        type="button"
                        onClick={() => onCompareListing(slot, item, sellers)}
                        className="inline-flex items-center gap-1 rounded border border-[#4c3575] bg-[#181324] px-1.5 py-0.5 text-[10px] text-[#c4b5fd] hover:border-[#a78bfa]"
                      >
                        <ArrowLeftRight className="h-2.5 w-2.5" /> Compare
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

export const HAVE: Record<"yes" | "partly" | "no" | "unknown", { icon: ReactNode; label: MessageKey }> = {
  yes: { icon: <Check className="h-3.5 w-3.5 shrink-0 text-[#86d996]" />, label: "have.yes" },
  partly: { icon: <Minus className="h-3.5 w-3.5 shrink-0 text-[#f0a35c]" />, label: "have.partly" },
  no: { icon: <X className="h-3.5 w-3.5 shrink-0 text-[#ef8f72]" />, label: "have.no" },
  unknown: { icon: <span className="block h-1 w-1 rounded-full bg-[#a5928c]" />, label: "have.unknown" },
};

function GuideCard({ guide, title }: { guide: GuideSlot; title: string }) {
  const { t, ts } = useI18n();
  const { locName, locStat } = useLocalizedGameTexts(
    [guide.unique, guide.base].filter((name): name is string => Boolean(name)),
    guide.wants.map((want) => want.text)
  );
  return (
    <Card title={title}>
      {guide.from_level !== null && <div className="mb-1 text-[#f0a35c]">{t("advice.from_level", { n: guide.from_level })}</div>}
      {guide.unique && (
        <div className="font-medium text-[#f29f4b]">
          {locName(guide.unique)}
          {guide.wearing_unique && <span className="font-normal text-[#86d996]"> ({ts("Equipped")})</span>}
        </div>
      )}
      {guide.base && <div className="font-medium">{locName(guide.base)}</div>}
      {guide.wants.length > 0 && (
        <ul className="mt-1 space-y-0.5">
          {guide.wants.map((want, i) => (
            <li key={i} className="flex items-start gap-2" title={t(HAVE[want.have].label)}>
              <span className="flex h-[21px] w-3.5 shrink-0 items-center justify-center" aria-label={t(HAVE[want.have].label)}>
                {HAVE[want.have].icon}
              </span>
              {locStat(want.text)}
            </li>
          ))}
        </ul>
      )}
      {guide.notes.length > 0 && (
        <div className="mt-2 space-y-1 text-xs text-[#a5928c]">
          {guide.notes.map((note, i) => (
            <p key={i}>{note}</p>
          ))}
        </div>
      )}
    </Card>
  );
}

interface ItemAdvicePopoverProps {
  item: MobalyticsItem;
  rating?: ItemRating;
  box: DOMRect;
  board?: DOMRect;
  sessionId: string | null;
  guide?: GuideSlot;
  swapGuide?: GuideSlot;
  /** A weapon of a set PoB2 is not calculating with */
  inactiveSet?: boolean;
  onAsk: () => void;
  onCompareListing?: (slot: string, listing: RankedLiveListing, allListings: RankedLiveListing[]) => void;
  onClose: () => void;
}

/** Unified click popover: item stats, rating breakdown ("why it's good"), suggest upgrade & add to chat. */
export default function ItemAdvicePopover(props: ItemAdvicePopoverProps) {
  const { item, rating, box, board, sessionId, guide, swapGuide, inactiveSet, onClose } = props;
  const { t, ts } = useI18n();
  const { locName } = useLocalizedGameTexts([item.name], []);
  const ref = useRef<HTMLDivElement | null>(null);
  const [top, setTop] = useState(box.top);
  const [asked, setAsked] = useState(false);
  const [upgrade, setUpgrade] = useState<ItemUpgrade | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const calculated = CALCULATED_SLOTS.has(item.slot);

  useLayoutEffect(() => {
    const fit = () => {
      const height = ref.current?.offsetHeight ?? 0;
      setTop(Math.max(CARD_MARGIN, Math.min(box.top, window.innerHeight - height - CARD_MARGIN)));
    };
    fit();
    const observer = new ResizeObserver(fit);
    if (ref.current) observer.observe(ref.current);
    return () => observer.disconnect();
  }, [box]);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  const suggest = async () => {
    setAsked(true);
    setError(null);
    if (!calculated || inactiveSet || !sessionId) return;
    try {
      setUpgrade(await findItemUpgrade(sessionId, item.slot));
    } catch (err) {
      setError(errorText("err.advice", err));
    }
  };

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={t("advice.label", { name: locName(item.name) })}
      className="fixed z-[60] space-y-2.5 overflow-y-auto rounded-lg border border-[#2f2546] bg-[#0d0d12] p-3.5 text-[13px] leading-[1.55] text-[#dcdad5] shadow-[0_18px_48px_rgba(0,0,0,0.82)]"
      style={{ left: cardLeft(box, board), top, width: CARD_WIDTH, maxWidth: `calc(100vw - ${2 * CARD_MARGIN}px)`, maxHeight: `calc(100vh - ${2 * CARD_MARGIN}px)` }}
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0">
          <div className={`font-semibold ${item.is_unique ? "text-[#f29f4b]" : "text-[#f2de9b]"}`}>{locName(item.name)}</div>
          <div className="text-xs text-[#92919c]">
            {ts(item.slot_label)} • {ts(item.rarity)}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {rating?.rating && (
            <span className="rounded-full px-2 py-0.5 text-[11px] font-bold" style={ratingColors(rating.rating)}>
              {ts(rating.rating)}
            </span>
          )}
          <button type="button" onClick={onClose} aria-label={t("settings.close")} className="rounded p-0.5 text-[#92919c] hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {!asked && (
          <button
            type="button"
            onClick={() => void suggest()}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#4c3575] bg-[#1a1526] px-3 py-1.5 font-medium text-[#e9d5ff] transition hover:border-[#a78bfa]"
          >
            <Sparkles className="h-3.5 w-3.5 text-[#a78bfa]" /> {t("advice.suggest")}
          </button>
        )}
        <button
          type="button"
          onClick={props.onAsk}
          className="inline-flex items-center gap-1.5 rounded-md border border-[#2a2a35] bg-[#141418] px-3 py-1.5 text-[#d0cfd6] transition hover:border-[#4c3575] hover:text-[#f5f3ee]"
        >
          <MessageSquare className="h-3.5 w-3.5" /> {t("advice.add_chat")}
        </button>
      </div>

      {asked && (
        <>
          {error ? (
            <p className="text-[#f0a35c]">{error}</p>
          ) : !calculated ? (
            <p className="text-[#92919c]">{t("advice.flask")}</p>
          ) : inactiveSet ? (
            <p className="text-[#92919c]">
              {t("advice.inactive_set", { sync: t("nav.sync_pob") })}
            </p>
          ) : upgrade === undefined ? (
            <p className="flex items-center gap-2 text-[#92919c]">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#a78bfa]" /> {t("advice.trying")}
            </p>
          ) : upgrade ? (
            <ReplaceCard
              upgrade={upgrade}
              sessionId={sessionId}
              slot={item.slot}
              onCompareListing={props.onCompareListing}
            />
          ) : (
            <p className="text-[#92919c]">{t("advice.none")}</p>
          )}
          {guide && <GuideCard guide={guide} title={t("advice.guide")} />}
          {swapGuide && <GuideCard guide={swapGuide} title={t("advice.guide_set2")} />}
        </>
      )}

      <div className="border-t border-[#22222a] pt-2.5">
        <ItemTooltipBody item={item} rating={rating} />
      </div>
    </div>
  );
}

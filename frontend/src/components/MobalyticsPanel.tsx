"use client";

import { useRef, useState } from "react";
import {
  ExternalLink,
  FileUp,
  GripVertical,
  Link2,
  Loader2,
  Shield,
  Sparkles,
  Swords,
  X,
} from "lucide-react";
import {
  AttachedBuildElement,
  MobalyticsBuild,
  MobalyticsItem,
  MobalyticsSkill,
  parseMobalyticsBuild,
  parseMobalyticsSavedPage,
} from "@/lib/api";

interface MobalyticsPanelProps {
  sessionId: string | null;
  build: MobalyticsBuild | null;
  activeVariantIdx: number;
  onBuildLoaded: (build: MobalyticsBuild) => void;
  onVariantChange: (idx: number) => void;
  onSelectElement: (el: AttachedBuildElement) => void;
  onClose: () => void;
}

type InspectorTab = "items" | "skills" | "passives";

export const DRAG_MIME = "application/x-poe2-element";

export default function MobalyticsPanel({
  sessionId,
  build,
  activeVariantIdx,
  onBuildLoaded,
  onVariantChange,
  onSelectElement,
  onClose,
}: MobalyticsPanelProps) {
  const [urlInput, setUrlInput] = useState(build?.url || "");
  const [loading, setLoading] = useState(false);
  const [fileBusy, setFileBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<InspectorTab>("items");
  const savedPageRef = useRef<HTMLInputElement>(null);

  const variant = build?.variants?.[activeVariantIdx] || build?.variants?.[0] || null;

  const handleLoad = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const clean = urlInput.trim();
    if (!clean || loading) return;
    setLoading(true);
    setError(null);
    try {
      const parsed = await parseMobalyticsBuild(clean, sessionId);
      onBuildLoaded(parsed);
      onVariantChange(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load build.");
    } finally {
      setLoading(false);
    }
  };

  /** A Mobalytics page saved from the user's browser (Ctrl+S) — the way in while links are blocked. */
  const handleSavedPage = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || loading || fileBusy) return;
    setFileBusy(true);
    setError(null);
    try {
      const parsed = await parseMobalyticsSavedPage(file, sessionId);
      onBuildLoaded(parsed);
      onVariantChange(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not read the saved page.");
    } finally {
      setFileBusy(false);
    }
  };

  const makeItemElement = (item: MobalyticsItem): AttachedBuildElement => ({
    kind: "item",
    name: item.name,
    subtitle: `${item.slot_label}${item.is_unique ? " • Unique" : ""}`,
    icon_url: item.icon_url,
    data: item as unknown as Record<string, unknown>,
  });

  const makeSkillElement = (skill: MobalyticsSkill): AttachedBuildElement => ({
    kind: "skill",
    name: skill.name,
    subtitle: `${skill.supports.length} Support Gem`,
    icon_url: skill.icon_url,
    data: skill as unknown as Record<string, unknown>,
  });

  const handleDragStart = (e: React.DragEvent, el: AttachedBuildElement) => {
    e.dataTransfer.setData(DRAG_MIME, JSON.stringify(el));
    e.dataTransfer.effectAllowed = "copy";
  };

  return (
    <aside className="flex w-[360px] shrink-0 flex-col border-l border-[#22222a] bg-[#0b0b0f]/95 xl:w-[390px]">
      {/* Panel Header */}
      <div className="flex items-center justify-between border-b border-[#22222a] px-3.5 py-3">
        <div className="flex items-center gap-2">
          <Swords className="h-4 w-4 text-[#a78bfa]" />
          <span className="font-display text-xs font-semibold text-[#a78bfa]">
            Build Inspector
          </span>
        </div>
        <button
          onClick={onClose}
          className="rounded p-1 text-[#92919c] transition hover:bg-[#1e0e10] hover:text-[#eae8e3]"
          title="Close panel"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* URL Input Form */}
      <form onSubmit={handleLoad} className="border-b border-[#22222a] p-3">
        <div className="flex gap-1.5">
          <div className="relative flex-1">
            <Link2 className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-[#7a7984]" />
            <input
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="https://mobalytics.gg/poe-2/builds/..."
              className="w-full rounded border border-[#282834] bg-[#111116] py-2 pl-8 pr-2 text-xs text-[#e6e4df] placeholder:text-[#686874] focus:border-[#8b5cf6] focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={loading || !urlInput.trim()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded bg-gradient-to-r from-[#8f2424] to-[#b53333] px-3 py-2 text-xs font-semibold text-white transition hover:brightness-110 disabled:opacity-40"
          >
            {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Import"}
          </button>
        </div>
        <input ref={savedPageRef} type="file" accept=".html,.htm,.mhtml" className="hidden" onChange={handleSavedPage} />
        <button
          type="button"
          disabled={loading || fileBusy}
          onClick={() => savedPageRef.current?.click()}
          title="While Mobalytics blocks direct links: open the build link in your browser, save the page (Ctrl+S) after it fully loads, and add the saved .html file here."
          className="mt-1.5 inline-flex w-full items-center justify-center gap-1.5 rounded border border-[#3d2d5c] bg-[#1b1629] px-2 py-1.5 text-[11px] font-medium text-[#c4b5fd] transition hover:border-[#8b5cf6] disabled:opacity-40"
        >
          {fileBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <FileUp className="h-3 w-3" />}
          Add saved page (.html)
        </button>
        {error && (
          <div className="mt-2 rounded border border-[#8b5cf6]/60 bg-[#240d0f] px-2.5 py-1.5 text-[11px] text-[#f2a7a7]">
            {error}
          </div>
        )}
      </form>

      {/* Loaded Build Content */}
      {!build || !variant ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full border border-[#30303e] bg-[#141418] text-[#a78bfa]">
            <Sparkles className="h-5 w-5" />
          </div>
          <div className="font-display text-sm font-semibold text-[#eae8e3]">
            Paste a Mobalytics Build Link
          </div>
          <p className="mt-1.5 text-xs leading-relaxed text-[#92919c]">
            Inspect all gear with artwork, linked support gems, and passive nodes here.{" "}
            <strong className="text-[#a78bfa]">Drag or click</strong> any card into chat to ask
            Assistant about its role and upgrades. While Mobalytics blocks direct links, save the
            page from your browser (Ctrl+S) and add it with <strong className="text-[#a78bfa]">Add saved page</strong>.
          </p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* Build Meta */}
          <div className="border-b border-[#22222a] bg-[#111116]/80 px-3.5 py-2.5">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate font-display text-sm font-semibold text-[#f3e8dc]">
                  {build.title}
                </div>
                <div className="mt-0.5 flex flex-wrap gap-1 text-[10px] text-[#a38b8c]">
                  {build.tags.slice(0, 5).map((tag) => (
                    <span
                      key={tag}
                      className="rounded border border-[#282834] bg-[#181820] px-1.5 py-0.5"
                    >
                      {tag}
                    </span>
                  ))}
                </div>
              </div>
              <a
                href={build.url}
                target="_blank"
                rel="noopener noreferrer"
                className="shrink-0 rounded p-1 text-[#8b5cf6] hover:bg-[#1e0e10]"
                title="Open on Mobalytics"
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>

            {/* Variant Switcher */}
            {build.variants.length > 1 && (
              <div className="mt-2 flex gap-1 overflow-x-auto pb-0.5">
                {build.variants.map((v, idx) => (
                  <button
                    key={v.id}
                    onClick={() => onVariantChange(idx)}
                    className={`shrink-0 rounded border px-2 py-1 text-[11px] transition ${
                      idx === activeVariantIdx
                        ? "border-[#8b5cf6] bg-[#2a1013] font-medium text-[#f5d8d8]"
                        : "border-[#22222a] bg-[#141418] text-[#92919c] hover:text-[#dfd8cf]"
                    }`}
                  >
                    {v.title}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Sub-Tabs */}
          <div className="grid grid-cols-3 border-b border-[#22222a] bg-[#0e0e12] text-xs">
            <button
              onClick={() => setTab("items")}
              className={`py-2 font-medium transition ${
                tab === "items"
                  ? "border-b-2 border-[#a78bfa] text-[#a78bfa]"
                  : "text-[#8c6e70] hover:text-[#dfd8cf]"
              }`}
            >
              Items ({variant.items.length})
            </button>
            <button
              onClick={() => setTab("skills")}
              className={`py-2 font-medium transition ${
                tab === "skills"
                  ? "border-b-2 border-[#a78bfa] text-[#a78bfa]"
                  : "text-[#8c7470] hover:text-[#e0ded8]"
              }`}
            >
              Skills ({variant.skills.length})
            </button>
            <button
              onClick={() => setTab("passives")}
              className={`py-2 font-medium transition ${
                tab === "passives"
                  ? "border-b-2 border-[#a78bfa] text-[#a78bfa]"
                  : "text-[#8c7470] hover:text-[#e0ded8]"
              }`}
            >
              Passives ({variant.passives.keystones.length + variant.passives.notables.length})
            </button>
          </div>

          {/* Drag Hint */}
          <div className="border-b border-[#221113] bg-[#131319] px-3 py-1.5 text-center text-[10px] text-[#92919c]">
            <span className="text-[#a78bfa]">Drag</span> or <span className="text-[#a78bfa]">click</span> any card to ask about it
          </div>

          {/* Scrollable Visual Grid */}
          <div className="flex-1 overflow-y-auto p-3">
            {tab === "items" && (
              <div className="grid grid-cols-2 gap-2.5">
                {variant.items.map((item) => {
                  const el = makeItemElement(item);
                  return (
                    <div
                      key={`${item.slot}-${item.name}`}
                      draggable
                      onDragStart={(e) => handleDragStart(e, el)}
                      onClick={() => onSelectElement(el)}
                      className={`group relative flex cursor-grab flex-col items-center rounded-md border p-2.5 text-center transition active:cursor-grabbing ${
                        item.is_unique
                          ? "border-[#9c5a24]/70 bg-gradient-to-b from-[#1e1209] to-[#100906] hover:border-[#d9843b]"
                          : "border-[#282834] bg-gradient-to-b from-[#150c0d] to-[#0c0708] hover:border-[#8b5cf6]"
                      }`}
                      title="Drag or click to attach to chat"
                    >
                      <GripVertical className="absolute right-1.5 top-1.5 h-3.5 w-3.5 text-[#6e5557] opacity-50 group-hover:opacity-100" />
                      <span className="mb-1.5 rounded bg-[#0c0c10]/80 px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-[#92919c]">
                        {item.slot_label}
                      </span>

                      <div className="flex h-16 w-16 items-center justify-center rounded border border-[#22222a] bg-[#0b0b0f] p-1">
                        {item.icon_url ? (
                          <img
                            src={item.icon_url}
                            alt={item.name}
                            className="max-h-14 max-w-14 object-contain"
                            loading="lazy"
                          />
                        ) : (
                          <Shield className="h-6 w-6 text-[#6e5557]" />
                        )}
                      </div>

                      <div
                        className={`mt-2 line-clamp-2 text-xs font-semibold leading-tight ${
                          item.is_unique ? "text-[#f29f4b]" : "text-[#a78bfa]"
                        }`}
                      >
                        {item.name}
                      </div>

                      {item.stats.length > 0 && (
                        <div className="mt-1 line-clamp-2 text-[10px] text-[#9e8688]">
                          {item.stats.slice(0, 2).join(" • ")}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {tab === "skills" && (
              <div className="space-y-2.5">
                {variant.skills.map((skill) => {
                  const el = makeSkillElement(skill);
                  return (
                    <div
                      key={skill.name}
                      draggable
                      onDragStart={(e) => handleDragStart(e, el)}
                      onClick={() => onSelectElement(el)}
                      className="group cursor-grab rounded-md border border-[#282834] bg-[#14141a] p-2.5 transition hover:border-[#8b5cf6] active:cursor-grabbing"
                    >
                      <div className="flex items-center gap-2.5">
                        {skill.icon_url && (
                          <img
                            src={skill.icon_url}
                            alt={skill.name}
                            className="h-9 w-9 shrink-0 rounded border border-[#30303e] bg-[#0b0b0f] object-contain"
                          />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-semibold text-[#e6e4df]">
                            {skill.name}
                          </div>
                          <div className="text-[10px] text-[#92919c]">
                            {skill.supports.length} {skill.supports.length === 1 ? "support gem" : "support gems"}
                          </div>
                        </div>
                        <GripVertical className="h-3.5 w-3.5 text-[#6e5557] opacity-60 group-hover:opacity-100" />
                      </div>
                      {skill.supports.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5 border-t border-[#22222a] pt-2">
                          {skill.supports.map((sub) => (
                            <span
                              key={sub.name}
                              className="inline-flex items-center gap-1 rounded border border-[#2e1618] bg-[#0e0e12] px-1.5 py-0.5 text-[10px] text-[#cfc3bc]"
                            >
                              {sub.icon_url && (
                                <img
                                  src={sub.icon_url}
                                  alt={sub.name}
                                  className="h-3.5 w-3.5 object-contain"
                                />
                              )}
                              {sub.name}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {tab === "passives" && (
              <div className="space-y-3">
                {variant.passives.keystones.length > 0 && (
                  <div>
                    <div className="mb-1.5 text-[11px] font-semibold text-[#a78bfa]">
                      Keystones
                    </div>
                    <div className="space-y-1.5">
                      {variant.passives.keystones.map((k) => {
                        const el: AttachedBuildElement = {
                          kind: "passive",
                          name: k.name,
                          subtitle: "Keystone",
                          data: k as unknown as Record<string, unknown>,
                        };
                        return (
                          <div
                            key={k.name}
                            draggable
                            onDragStart={(e) => handleDragStart(e, el)}
                            onClick={() => onSelectElement(el)}
                            className="cursor-grab rounded border border-[#5b408c]/70 bg-[#1a120a] p-2.5 transition hover:border-[#a78bfa]"
                          >
                            <div className="text-xs font-semibold text-[#c4b5fd]">{k.name}</div>
                            <div className="mt-0.5 text-[10px] text-[#c7b8a3]">
                              {k.stats.join(" • ")}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div>
                  <div className="mb-1.5 text-[11px] font-semibold text-[#92919c]">
                    Notables ({variant.passives.notables.length})
                  </div>
                  <div className="space-y-1.5">
                    {variant.passives.notables.map((n) => {
                      const el: AttachedBuildElement = {
                        kind: "passive",
                        name: n.name,
                        subtitle: "Notable",
                        data: n as unknown as Record<string, unknown>,
                      };
                      return (
                        <div
                          key={n.name}
                          draggable
                          onDragStart={(e) => handleDragStart(e, el)}
                          onClick={() => onSelectElement(el)}
                          className="cursor-grab rounded border border-[#33181a] bg-[#14141a] p-2 transition hover:border-[#8b5cf6]"
                        >
                          <div className="text-xs font-medium text-[#a78bfa]">{n.name}</div>
                          <div className="mt-0.5 line-clamp-2 text-[10px] text-[#9e8688]">
                            {n.stats.join(" • ")}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </aside>
  );
}

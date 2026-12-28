"use client";

import {
  Children,
  cloneElement,
  isValidElement,
  memo,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { ChevronDown, ChevronRight, ExternalLink } from "lucide-react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { type PassivePlan, openTradeLink } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import {
  type PassiveNodeAction,
  type PassiveNodeHighlight,
  type PassiveNodeLookup,
  type SectionIntent,
  getSectionIntentAtOffset,
  parseHeadingSections,
  resolveMatchedNodeWithAction,
} from "@/lib/passiveTreeLookup";

interface MarkdownRendererProps {
  content: string;
  passiveLookup?: PassiveNodeLookup | null;
  allocatedNodeIds?: ReadonlySet<string>;
  allocatedDistances?: ReadonlyMap<string, number>;
  passivePlan?: PassivePlan | null;
  pinnedPassiveNodeId?: string | null;
  isTreeTabOpen?: boolean;
  onHoverPassiveNode?: (highlight: PassiveNodeHighlight | null) => void;
  onClickPassiveNode?: (highlight: PassiveNodeHighlight) => void;
}

const REMARK_PLUGINS = [remarkGfm];

const TRADE_URL_RE = /https?:\/\/(?:www\.)?pathofexile\.com\/trade2\/[^\s)>\]"']+/i;
const HEADING_RE = /^(#{2,3})\s+(.+?)\s*$/;
const LEADING_NUM_RE = /^(\d+)\.\s+/;
const GAIN_BADGE_RE = /\(([^()]*[+-]\d+(?:\.\d+)?%[^()]*)\)\s*$/;
const DEFENCE_GAIN_RE = /\b(ehp|es|energy shield|life|ms|movement|res|resist|evasion|armour|armor|ward|max hit)\b/i;

interface StructuredSection {
  number: string | null;
  title: string;
  subtitle: string | null;
  gainBadge: string | null;
  gainKind: "defence" | "offence" | null;
  tradeUrl: string | null;
  body: string;
  headingOffset: number;
}

function parseSectionHeading(rawHeading: string): Omit<StructuredSection, "body" | "tradeUrl" | "headingOffset"> {
  let text = rawHeading.replace(/\*\*/g, "").replace(/`/g, "").trim();

  let number: string | null = null;
  const numMatch = text.match(LEADING_NUM_RE);
  if (numMatch) {
    number = numMatch[1];
    text = text.slice(numMatch[0].length).trim();
  }

  let gainBadge: string | null = null;
  let gainKind: "defence" | "offence" | null = null;
  const gainMatch = text.match(GAIN_BADGE_RE);
  if (gainMatch) {
    gainBadge = gainMatch[1].trim();
    gainKind = DEFENCE_GAIN_RE.test(gainBadge) ? "defence" : "offence";
    text = text.slice(0, gainMatch.index).trim();
  }

  let title = text;
  let subtitle: string | null = null;
  const sepMatch = text.match(/\s+[—–-]\s+/);
  if (sepMatch && sepMatch.index !== undefined) {
    title = text.slice(0, sepMatch.index).trim();
    subtitle = text.slice(sepMatch.index + sepMatch[0].length).trim() || null;
  }

  return { number, title, subtitle, gainBadge, gainKind };
}

function splitStructuredSections(content: string): {
  preamble: string;
  sections: StructuredSection[];
} {
  const lines = content.split("\n");
  const matches: Array<{ lineIdx: number; offset: number; heading: string }> = [];
  let inFence = false;
  let offset = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trimStart().startsWith("```")) {
      inFence = !inFence;
    } else if (!inFence) {
      const m = line.match(HEADING_RE);
      if (m) {
        matches.push({ lineIdx: i, offset, heading: m[2] });
      }
    }
    offset += line.length + 1;
  }

  if (matches.length < 2) {
    return { preamble: content, sections: [] };
  }

  const preamble = lines.slice(0, matches[0].lineIdx).join("\n").trim();
  const sections: StructuredSection[] = matches.map((entry, idx) => {
    const endLine = idx + 1 < matches.length ? matches[idx + 1].lineIdx : lines.length;
    const body = lines.slice(entry.lineIdx + 1, endLine).join("\n").trim();
    const tradeMatch = body.match(TRADE_URL_RE);
    const meta = parseSectionHeading(entry.heading);
    return {
      ...meta,
      body,
      tradeUrl: tradeMatch ? tradeMatch[0] : null,
      headingOffset: entry.offset,
    };
  });

  return { preamble, sections };
}

const isTradeLink = (href?: string) => Boolean(href && /pathofexile\.com\/trade2/i.test(href));

const BASE_MARKDOWN_COMPONENTS: Components = {
  a: ({ href, children }) =>
    isTradeLink(href) ? (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => void openTradeLink(e, href)}
        className="inline-flex items-center gap-1 rounded-md border border-[#4c3575] bg-[#1b1629] px-2.5 py-0.5 text-xs font-medium text-[#d8b4fe] !no-underline transition hover:border-[#8b5cf6] hover:text-[#ede9fe]"
      >
        <span>{children}</span>
        <ExternalLink className="h-3 w-3 shrink-0" />
      </a>
    ) : (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => void openTradeLink(e, href)}
      >
        {children}
      </a>
    ),
  blockquote: ({ children }) => (
    <blockquote className="my-2 flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-950/25 px-3 py-2 text-xs leading-relaxed text-amber-200/95">
      <span aria-hidden="true" className="shrink-0 font-bold text-amber-300">
        ⚠
      </span>
      <div className="min-w-0 flex-1">{children}</div>
    </blockquote>
  ),
};

interface LinkifyContext {
  lookup: PassiveNodeLookup;
  allocatedIds?: ReadonlySet<string>;
  allocatedDistances?: ReadonlyMap<string, number>;
  passivePlan?: PassivePlan | null;
  pinnedNodeId?: string | null;
  isTreeTabOpen?: boolean;
  sectionIntent: SectionIntent;
  onHover?: (highlight: PassiveNodeHighlight | null) => void;
  onClick?: (highlight: PassiveNodeHighlight) => void;
  beforeText: string;
  t: ReturnType<typeof useI18n>["t"];
  ts: ReturnType<typeof useI18n>["ts"];
}

function actionStyles(action: PassiveNodeAction, isPinned: boolean): string {
  if (action === "remove") {
    return isPinned
      ? "bg-rose-500/20 text-rose-200 decoration-rose-400"
      : "text-rose-200/95 decoration-rose-400/70 hover:bg-rose-500/15 hover:text-rose-100";
  }
  if (action === "add") {
    return isPinned
      ? "bg-emerald-500/20 text-emerald-200 decoration-emerald-400"
      : "text-emerald-200/95 decoration-emerald-400/70 hover:bg-emerald-500/15 hover:text-emerald-100";
  }
  if (action === "neutral") {
    return isPinned
      ? "bg-slate-400/20 text-slate-100 decoration-slate-300"
      : "text-slate-200 decoration-slate-400/70 hover:bg-slate-400/15 hover:text-white";
  }
  return isPinned
    ? "bg-[#a78bfa]/20 text-[#f8e3b0] decoration-[#a78bfa]"
    : "text-[#f0d290] decoration-[#a78bfa]/65 hover:bg-[#a78bfa]/15 hover:text-[#fae6b6]";
}

function actionDot(action: PassiveNodeAction): string {
  if (action === "remove") return "bg-rose-400";
  if (action === "add") return "bg-emerald-400";
  if (action === "neutral") return "bg-slate-400";
  return "bg-[#f0c665]";
}

function extractPlainText(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractPlainText).join("");
  if (isValidElement(node)) {
    const el = node as ReactElement<{ children?: ReactNode }>;
    return extractPlainText(el.props?.children);
  }
  return "";
}

function linkifyTextSegment(
  text: string,
  followingText: string,
  ctx: LinkifyContext,
  inEmphasis: boolean,
  keyPrefix: string
): ReactNode {
  const regex = ctx.lookup.regex;
  if (!regex || !text) {
    ctx.beforeText = (ctx.beforeText + text).slice(-140);
    return text;
  }

  regex.lastIndex = 0;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let nodes: ReactNode[] | null = null;
  let matchCount = 0;

  while ((match = regex.exec(text)) !== null) {
    const matchedStr = match[0];
    const start = match.index;
    const prefix = text.slice(lastIdx, start);
    const contextBefore = (ctx.beforeText + prefix).slice(-140);
    const afterInSegment = text.slice(start + matchedStr.length);
    const contextAfter = (afterInSegment + followingText).slice(0, 60);

    const resolvedMatch = resolveMatchedNodeWithAction(
      ctx.lookup,
      matchedStr,
      contextBefore,
      contextAfter,
      ctx.sectionIntent,
      ctx.allocatedIds,
      ctx.allocatedDistances,
      inEmphasis,
      ctx.passivePlan
    );
    if (!resolvedMatch) continue;

    const { node: resolved, nodes: resolvedNodes, action } = resolvedMatch;

    if (!nodes) nodes = [];
    if (start > lastIdx) {
      nodes.push(prefix);
    }
    ctx.beforeText = contextBefore;

    const { t, ts } = ctx;
    const isPinned = ctx.pinnedNodeId === resolved.id;
    const typeLabel =
      resolved.t === "keystone"
        ? ts("Keystone")
        : resolved.t === "notable"
        ? ts("Notable")
        : resolved.t === "jewel"
        ? ts("Jewel Socket")
        : ts("Small Passive");
    const countSuffix =
      resolvedNodes.length > 1 ? ` × ${resolvedNodes.length}` : "";
    
    const statusLabel =
      action === "remove"
        ? t("tree.suggested_remove")
        : action === "add"
        ? t("tree.suggested_add")
        : action === "neutral"
        ? t("tree.not_allocated")
        : t("tree.allocated");
    const tooltipLines = [
      `${resolved.ln || resolved.n} (${typeLabel} • ${statusLabel}${countSuffix})`,
      ...resolved.s.slice(0, 4).map((s) => `• ${s}`),
      isPinned
        ? t("tree.link_unpin")
        : ctx.isTreeTabOpen
        ? t("tree.link_pin")
        : t("tree.link_show"),
    ];

    const highlight: PassiveNodeHighlight = {
      node: resolved,
      nodes: resolvedNodes,
      action,
    };

    nodes.push(
      <button
        key={`${keyPrefix}-pnode-${matchCount++}-${resolved.id}`}
        type="button"
        title={tooltipLines.join("\n")}
        onMouseEnter={() => ctx.onHover?.(highlight)}
        onMouseLeave={() => ctx.onHover?.(null)}
        onFocus={() => ctx.onHover?.(highlight)}
        onBlur={() => ctx.onHover?.(null)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          ctx.onClick?.({ ...highlight, pinned: true });
        }}
        className={`inline items-baseline rounded-sm px-0.5 font-inherit underline decoration-dotted underline-offset-[3px] transition-colors cursor-pointer ${actionStyles(
          action,
          isPinned
        )}`}
      >
        <span
          aria-hidden="true"
          className={`mr-1 inline-block h-1.5 w-1.5 rounded-full align-middle ${actionDot(
            action
          )}`}
        />
        {matchedStr}
      </button>
    );

    ctx.beforeText = (ctx.beforeText + matchedStr).slice(-140);
    lastIdx = start + matchedStr.length;
  }

  if (!nodes) {
    ctx.beforeText = (ctx.beforeText + text).slice(-140);
    return text;
  }

  if (lastIdx < text.length) {
    const tail = text.slice(lastIdx);
    nodes.push(tail);
    ctx.beforeText = (ctx.beforeText + tail).slice(-140);
  }

  return nodes;
}

const SKIP_TAGS = new Set(["a", "pre", "code", "button", "script", "style"]);
// These have a component of their own below, which links the names inside them
const BLOCK_TAGS = new Set(["p", "li", "td", "th", "blockquote", "h2", "h3"]);
const EMPHASIS_TAGS = new Set(["strong", "b", "em", "i"]);

function linkifyChildren(
  children: ReactNode,
  ctx: LinkifyContext,
  inEmphasis = false,
  keyPrefix = "r",
  trailingFromParent = ""
): ReactNode {
  const arr = Children.toArray(children);
  return arr.map((child, idx) => {
    const nextSiblingText =
      idx + 1 < arr.length
        ? arr.slice(idx + 1).map(extractPlainText).join("").slice(0, 60)
        : trailingFromParent;

    if (typeof child === "string") {
      return linkifyTextSegment(
        child,
        nextSiblingText,
        ctx,
        inEmphasis,
        `${keyPrefix}-${idx}`
      );
    }
    if (typeof child === "number" || child == null || typeof child === "boolean") {
      return child;
    }
    if (isValidElement(child)) {
      const el = child as ReactElement<{ children?: ReactNode; node?: { tagName?: string } }>;
      // Elements with an own component (links!) have a function as type: react-markdown gives their tag in `node`
      const tag = typeof el.type === "string" ? el.type.toLowerCase() : el.props.node?.tagName ?? "";
      if (SKIP_TAGS.has(tag) || BLOCK_TAGS.has(tag)) {
        return el;
      }
      if (el.props && el.props.children !== undefined) {
        const nextEmphasis = inEmphasis || EMPHASIS_TAGS.has(tag);
        const nextChildren = linkifyChildren(
          el.props.children,
          ctx,
          nextEmphasis,
          `${keyPrefix}-${idx}`,
          nextSiblingText
        );
        return cloneElement(el, { key: el.key ?? `${keyPrefix}-el-${idx}` }, nextChildren);
      }
    }
    return child;
  });
}

const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  passiveLookup,
  allocatedNodeIds,
  allocatedDistances,
  passivePlan,
  pinnedPassiveNodeId,
  isTreeTabOpen,
  onHoverPassiveNode,
  onClickPassiveNode,
}: MarkdownRendererProps) {
  const { t, ts } = useI18n();
  const headingSections = useMemo(
    () => (passiveLookup?.regex ? parseHeadingSections(content) : []),
    [content, passiveLookup]
  );

  // Keep latest render state in a ref so ReactMarkdown `components` keep a stable
  // identity and never unmount/remount DOM blocks (which would jump chat scroll).
  const stateRef = useRef({
    passiveLookup,
    headingSections,
    allocatedNodeIds,
    allocatedDistances,
    passivePlan,
    pinnedPassiveNodeId,
    isTreeTabOpen,
    onHoverPassiveNode,
    onClickPassiveNode,
    t,
    ts,
  });
  stateRef.current = {
    passiveLookup,
    headingSections,
    allocatedNodeIds,
    allocatedDistances,
    passivePlan,
    pinnedPassiveNodeId,
    isTreeTabOpen,
    onHoverPassiveNode,
    onClickPassiveNode,
    t,
    ts,
  };

  const hasLookup = Boolean(passiveLookup?.regex);

  const components = useMemo<Components>(() => {
    if (!hasLookup) return BASE_MARKDOWN_COMPONENTS;

    const wrapBlock = (Tag: "p" | "li" | "td" | "th" | "blockquote" | "h2" | "h3") => {
      const BlockComponent = ({
        children,
        node,
      }: {
        children?: ReactNode;
        node?: { position?: { start?: { offset?: number } } };
      }) => {
        const s = stateRef.current;
        if (!s.passiveLookup?.regex) return <Tag>{children}</Tag>;
        const offset = node?.position?.start?.offset;
        const sectionIntent = getSectionIntentAtOffset(s.headingSections, offset);
        const ctx: LinkifyContext = {
          lookup: s.passiveLookup,
          allocatedIds: s.allocatedNodeIds,
          allocatedDistances: s.allocatedDistances,
          passivePlan: s.passivePlan,
          pinnedNodeId: s.pinnedPassiveNodeId,
          isTreeTabOpen: s.isTreeTabOpen,
          sectionIntent,
          onHover: s.onHoverPassiveNode,
          onClick: s.onClickPassiveNode,
          beforeText: "",
          t: s.t,
          ts: s.ts,
        };
        return <Tag>{linkifyChildren(children, ctx)}</Tag>;
      };
      return BlockComponent;
    };

    return {
      ...BASE_MARKDOWN_COMPONENTS,
      p: wrapBlock("p"),
      li: wrapBlock("li"),
      td: wrapBlock("td"),
      th: wrapBlock("th"),
      h2: wrapBlock("h2"),
      h3: wrapBlock("h3"),
    };
  }, [hasLookup]);

  const parsed = useMemo(() => splitStructuredSections(content), [content]);
  const [openSet, setOpenSet] = useState<Set<number>>(() => new Set([0]));

  if (parsed.sections.length < 2) {
    return (
      <div className="poe-markdown text-sm sm:text-[15px] text-zinc-200">
        <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
          {content}
        </ReactMarkdown>
      </div>
    );
  }

  const allOpen = parsed.sections.every((_, idx) => openSet.has(idx));
  const toggleSection = (idx: number) => {
    setOpenSet((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };
  const toggleAll = () => {
    setOpenSet(allOpen ? new Set() : new Set(parsed.sections.map((_, idx) => idx)));
  };

  return (
    <div className="poe-markdown space-y-2.5 text-sm sm:text-[15px] text-zinc-200">
      {parsed.preamble && (
        <div>
          <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
            {parsed.preamble}
          </ReactMarkdown>
        </div>
      )}

      <div className="flex items-center justify-end">
        <button
          type="button"
          onClick={toggleAll}
          className="rounded-md border border-[#262632] bg-[#121218] px-2 py-0.5 text-[11px] font-medium text-[#9b9aa6] transition hover:border-[#4c3575] hover:text-[#e6e4ec]"
        >
          {allOpen ? "Collapse all" : "Expand all"}
        </button>
      </div>

      <div className="space-y-2">
        {parsed.sections.map((section, idx) => {
          const isOpen = openSet.has(idx);
          return (
            <div
              key={`${section.headingOffset}-${section.title}`}
              className={`overflow-hidden rounded-lg border bg-[#121218] transition-colors ${
                isOpen ? "border-[#4c3575]" : "border-[#262632]"
              }`}
            >
              <div
                role="button"
                tabIndex={0}
                aria-expanded={isOpen}
                onClick={() => toggleSection(idx)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    toggleSection(idx);
                  }
                }}
                className={`flex cursor-pointer flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-left transition ${
                  isOpen ? "bg-[#171425] hover:bg-[#1e1932]" : "bg-[#121218] hover:bg-[#191922]"
                }`}
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {section.number && (
                    <span
                      className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${
                        isOpen ? "bg-[#2a1f45] text-[#c4b5fd]" : "bg-[#221d33] text-[#a78bfa]"
                      }`}
                    >
                      {section.number}
                    </span>
                  )}
                  <span className="truncate text-[13.5px] font-semibold text-[#f3f2f6]">
                    {section.title}
                  </span>
                  {section.subtitle && (
                    <span className="truncate text-xs text-[#9b9aa6]">· {section.subtitle}</span>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {section.gainBadge && (
                    <span
                      className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                        section.gainKind === "defence"
                          ? "border-emerald-500/35 bg-emerald-950/70 text-emerald-300"
                          : "border-[#8b5cf6]/45 bg-[#261a40] text-[#d8b4fe]"
                      }`}
                    >
                      {section.gainBadge}
                    </span>
                  )}
                  {section.tradeUrl && (
                    <a
                      href={section.tradeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => {
                        e.stopPropagation();
                        void openTradeLink(e, section.tradeUrl || undefined);
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-[#4c3575] bg-[#1b1629] px-2 py-0.5 text-[11px] font-medium text-[#d8b4fe] !no-underline transition hover:border-[#8b5cf6] hover:text-[#ede9fe]"
                    >
                      <span>Trade</span>
                      <ExternalLink className="h-3 w-3 shrink-0" />
                    </a>
                  )}
                  {isOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#a78bfa]" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#8e8d98]" />
                  )}
                </div>
              </div>

              {isOpen && section.body && (
                <div className="border-t border-[#22222a] px-3.5 py-3 text-[13px]">
                  <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
                    {section.body}
                  </ReactMarkdown>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
});

export default MarkdownRenderer;

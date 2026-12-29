"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Crosshair, Loader2, Minus, Plus, X } from "lucide-react";
import {
  AttachedBuildElement,
  PassivePlan,
  PassivePlanNode,
  TreeLayoutData,
  TreeLayoutEdge,
  TreeLayoutNode,
} from "@/lib/api";
import {
  WEAPON_SET_COLORS,
  type PassiveNodeAction,
  type PassiveNodeHighlight,
  findShortestPathToNode,
  getCachedPassiveTreeLayout,
  loadPassiveTreeLayout,
} from "@/lib/passiveTreeLookup";
import { useI18n } from "@/lib/i18n";

const API_BASE = process.env.NEXT_PUBLIC_API_URL?.replace(/\/$/, "") ?? "";

// Module-level image cache so switching classes or re-opening the tab is instant.
const imageCache = new Map<string, HTMLImageElement>();

function getLoadedImage(url: string, onLoad: () => void): HTMLImageElement | null {
  if (!url) return null;
  let img = imageCache.get(url);
  if (!img) {
    img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => onLoad();
    img.src = url;
    imageCache.set(url, img);
  }
  return img.complete && img.naturalWidth > 0 ? img : null;
}

/** Trace a single tree connection: real curved orbit arc (7-tuple) or straight line. */
function traceEdge(
  ctx: CanvasRenderingContext2D,
  edge: TreeLayoutEdge,
  a: TreeLayoutNode,
  b: TreeLayoutNode,
  toScreenX: (wx: number) => number,
  toScreenY: (wy: number) => number,
  scale: number
) {
  if (edge.length === 7) {
    const [, , cx, cy, r, a1, a2] = edge;
    const scx = toScreenX(cx);
    const scy = toScreenY(cy);
    const sr = r * scale;
    ctx.moveTo(scx + Math.cos(a1) * sr, scy + Math.sin(a1) * sr);
    ctx.arc(scx, scy, sr, a1, a2, false);
    return;
  }
  ctx.moveTo(toScreenX(a.x), toScreenY(a.y));
  ctx.lineTo(toScreenX(b.x), toScreenY(b.y));
}

const HIGHLIGHT_COLORS: Record<PassiveNodeAction, { ring: string; fill: string; glow: string; haloRgb: string }> = {
  remove: { ring: "#f87171", fill: "#fecaca", glow: "rgba(248, 113, 113, 0.85)", haloRgb: "248, 113, 113" },
  add: { ring: "#34d399", fill: "#a7f3d0", glow: "rgba(52, 211, 153, 0.85)", haloRgb: "52, 211, 153" },
  allocated: { ring: "#fbbf24", fill: "#fef08a", glow: "rgba(251, 191, 36, 0.85)", haloRgb: "251, 191, 36" },
  neutral: { ring: "#cbd5e1", fill: "#e2e8f0", glow: "rgba(203, 213, 225, 0.7)", haloRgb: "203, 213, 225" },
};

const NODE_TYPES: Record<string, string> = {
  keystone: "Keystone",
  notable: "Notable",
  jewel: "Jewel Socket",
  start: "Class Start",
  small: "Small Passive",
  asc_start: "Ascendancy Start",
  asc_notable: "Ascendancy Notable",
  asc_small: "Ascendancy Passive",
};

interface PassiveTreeCanvasProps {
  characterClass: string;
  ascendancy: string;
  selectedIds: string[];
  onSelectElement: (el: AttachedBuildElement) => void;
  layoutData?: TreeLayoutData | null;
  highlightedNode?: PassiveNodeHighlight | null;
  onClearHighlight?: () => void;
  /** Passives taken with weapon set points, by set number */
  weaponSetNodes?: Record<string, string[]>;
  /** The set PoB2 calculates with: the other sets' passives are drawn hollow */
  activeWeaponSet?: number;
  /** The respec helper's result. A chat link shows on top of it and gives way to it again. */
  plan?: PassivePlan | null;
}

export default function PassiveTreeCanvas({
  characterClass,
  ascendancy,
  selectedIds,
  onSelectElement,
  layoutData,
  highlightedNode,
  onClearHighlight,
  weaponSetNodes,
  activeWeaponSet = 1,
  plan,
}: PassiveTreeCanvasProps) {
  const { lang, t, ts } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [viewClass, setViewClass] = useState(characterClass);
  const [viewAscendancy, setViewAscendancy] = useState(ascendancy);
  const userClearedAscRef = useRef(false);

  useEffect(() => {
    userClearedAscRef.current = false;
    setViewClass(characterClass);
    setViewAscendancy(ascendancy);
  }, [characterClass, ascendancy]);

  const isPropView = viewClass === characterClass && viewAscendancy === ascendancy;

  const initialLayout =
    (isPropView ? layoutData : null) ?? getCachedPassiveTreeLayout(viewClass, viewAscendancy, lang);
  const [layout, setLayout] = useState<TreeLayoutData | null>(initialLayout);
  const [loading, setLoading] = useState(!initialLayout);
  const [artTick, setArtTick] = useState(0);
  const [hovered, setHovered] = useState<{
    node: TreeLayoutNode;
    screenX: number;
    screenY: number;
  } | null>(null);

  // Sync if parent passes layoutData after initial mount for the active character
  useEffect(() => {
    if (isPropView && layoutData && layoutData !== layout) {
      setLayout(layoutData);
      setLoading(false);
    }
  }, [isPropView, layoutData, layout]);

  // Camera transform: world -> screen: sx = (wx - cam.x) * cam.scale + W/2
  const camRef = useRef({ x: 0, y: 0, scale: 0.032 });
  const savedCamRef = useRef<{ x: number; y: number; scale: number } | null>(null);
  const camAnimRef = useRef<number | null>(null);
  const pulseAnimRef = useRef<number | null>(null);
  const pulsePhaseRef = useRef<number>(0);

  const dragRef = useRef<{ active: boolean; lastX: number; lastY: number; moved: boolean }>({
    active: false,
    lastX: 0,
    lastY: 0,
    moved: false,
  });

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const detectedFromBuild = useMemo(() => {
    if (!layout || selectedSet.size === 0) return { asc: "", cls: "" };
    const counts = new Map<string, number>();
    const startHits = new Map<string, number>();
    for (const n of layout.nodes) {
      if (!n.asc || !selectedSet.has(n.id)) continue;
      if (n.t === "asc_start") {
        startHits.set(n.asc, (startHits.get(n.asc) ?? 0) + 1);
      } else {
        counts.set(n.asc, (counts.get(n.asc) ?? 0) + 1);
      }
    }
    let bestAsc = "";
    let bestCount = 0;
    const source = counts.size > 0 ? counts : startHits;
    for (const [name, count] of source.entries()) {
      if (count > bestCount) {
        bestCount = count;
        bestAsc = name;
      }
    }
    const bestCls = bestAsc
      ? layout.classes?.find((c) =>
          c.ascendancies.some((a) => a.toLowerCase() === bestAsc.toLowerCase())
        )?.name ?? ""
      : "";
    return { asc: bestAsc, cls: bestCls };
  }, [layout, selectedSet]);

  const effectiveAsc =
    viewAscendancy || (!userClearedAscRef.current ? detectedFromBuild.asc : "");
  const effectiveClass = viewClass || detectedFromBuild.cls;

  useEffect(() => {
    if (!viewAscendancy && !userClearedAscRef.current && detectedFromBuild.asc) {
      setViewAscendancy(detectedFromBuild.asc);
    }
    if (!viewClass && detectedFromBuild.cls) {
      setViewClass(detectedFromBuild.cls);
    }
  }, [viewAscendancy, viewClass, detectedFromBuild]);

  const {
    displayNodes,
    displayEdges,
    nodeMap,
    adj,
    edgeLookup,
    activeAscArt,
    activeAscStart,
    activeClassStart,
    allocatedMainCount,
    allocatedAscCount,
  } = useMemo(() => {
    const nodesOut: TreeLayoutNode[] = [];
    const edgesOut: TreeLayoutEdge[] = [];
    const map = new Map<string, TreeLayoutNode>();
    const adjacency = new Map<string, string[]>();
    const edgesMap = new Map<string, TreeLayoutEdge>();
    let classStart: TreeLayoutNode | null = null;
    let ascStart: TreeLayoutNode | null = null;
    let mainCount = 0;
    let ascCount = 0;

    const activeClsLower = (effectiveClass || "").trim().toLowerCase();
    const activeAscLower = (effectiveAsc || "").trim().toLowerCase();
    const centerX = layout?.art?.center?.x ?? 0;
    const centerY = layout?.art?.center?.y ?? 0;
    const matchedAscArt =
      activeAscLower && layout?.art?.ascendancies
        ? layout.art.ascendancies.find((a) => a.name.toLowerCase() === activeAscLower) ?? null
        : null;

    let dx = 0;
    let dy = 0;
    if (layout && activeAscLower) {
      if (matchedAscArt) {
        dx = centerX - matchedAscArt.x;
        dy = centerY - matchedAscArt.y;
      } else {
        let sx = 0;
        let sy = 0;
        let count = 0;
        for (const n of layout.nodes) {
          if (n.asc && n.asc.toLowerCase() === activeAscLower) {
            sx += n.x;
            sy += n.y;
            count++;
          }
        }
        if (count > 0) {
          dx = centerX - sx / count;
          dy = centerY - sy / count;
        }
      }
    }

    const addAdj = (a: string, b: string) => {
      let la = adjacency.get(a);
      if (!la) {
        la = [];
        adjacency.set(a, la);
      }
      la.push(b);
      let lb = adjacency.get(b);
      if (!lb) {
        lb = [];
        adjacency.set(b, lb);
      }
      lb.push(a);
    };

    if (layout) {
      for (const n of layout.nodes) {
        if (n.asc) {
          if (selectedSet.has(n.id) && n.t !== "asc_start") ascCount++;
          if (activeAscLower && n.asc.toLowerCase() === activeAscLower) {
            const shifted: TreeLayoutNode = { ...n, x: n.x + dx, y: n.y + dy };
            nodesOut.push(shifted);
            map.set(shifted.id, shifted);
            if (shifted.t === "asc_start") ascStart = shifted;
          }
        } else {
          nodesOut.push(n);
          map.set(n.id, n);
          if (selectedSet.has(n.id) && n.t !== "start") mainCount++;
          if (
            n.t === "start" &&
            activeClsLower &&
            n.cls?.some((c) => c.toLowerCase() === activeClsLower)
          ) {
            classStart = n;
          }
        }
      }

      for (const edge of layout.edges) {
        const aId = edge[0];
        const bId = edge[1];
        const a = map.get(aId);
        const b = map.get(bId);
        if (!a || !b) continue;
        let finalEdge: TreeLayoutEdge = edge;
        if (
          activeAscLower &&
          a.asc?.toLowerCase() === activeAscLower &&
          b.asc?.toLowerCase() === activeAscLower &&
          edge.length === 7
        ) {
          finalEdge = [
            edge[0],
            edge[1],
            edge[2] + dx,
            edge[3] + dy,
            edge[4],
            edge[5],
            edge[6],
          ];
        }
        edgesOut.push(finalEdge);
        edgesMap.set(aId < bId ? `${aId}:${bId}` : `${bId}:${aId}`, finalEdge);
        addAdj(aId, bId);
      }

      if (
        classStart &&
        ascStart &&
        Math.hypot(classStart.x - ascStart.x, classStart.y - ascStart.y) < 350
      ) {
        const key =
          classStart.id < ascStart.id
            ? `${classStart.id}:${ascStart.id}`
            : `${ascStart.id}:${classStart.id}`;
        if (!edgesMap.has(key)) {
          const bridge: TreeLayoutEdge = [classStart.id, ascStart.id];
          edgesOut.push(bridge);
          edgesMap.set(key, bridge);
          addAdj(classStart.id, ascStart.id);
        }
      }
    }

    return {
      displayNodes: nodesOut,
      displayEdges: edgesOut,
      nodeMap: map,
      adj: adjacency,
      edgeLookup: edgesMap,
      activeAscArt: matchedAscArt,
      activeAscStart: ascStart,
      activeClassStart: classStart,
      allocatedMainCount: mainCount,
      allocatedAscCount: ascCount,
    };
  }, [layout, selectedSet, effectiveClass, effectiveAsc]);

  const effectiveSelectedSet = useMemo(() => {
    if (allocatedAscCount > 0 && activeAscStart) {
      const next = new Set(selectedSet);
      next.add(activeAscStart.id);
      if (activeClassStart) next.add(activeClassStart.id);
      return next;
    }
    return selectedSet;
  }, [selectedSet, allocatedAscCount, activeAscStart, activeClassStart]);

  const setOfNode = useMemo(() => {
    const map = new Map<string, number>();
    for (const [set, ids] of Object.entries(weaponSetNodes ?? {})) {
      for (const id of ids) map.set(id, Number(set));
    }
    return map;
  }, [weaponSetNodes]);
  const usedSets = useMemo(
    () =>
      Array.from(
        new Set([...setOfNode.values(), ...[...(plan?.add ?? []), ...(plan?.remove ?? [])].map((n) => n.weapon_set)])
      )
        .filter((set) => set > 0)
        .sort(),
    [setOfNode, plan]
  );

  const planNodes = useMemo(() => {
    const map = new Map<string, { entry: PassivePlanNode; action: "add" | "remove" }>();
    for (const entry of plan?.remove ?? []) map.set(entry.id, { entry, action: "remove" });
    for (const entry of plan?.add ?? []) map.set(entry.id, { entry, action: "add" });
    return map;
  }, [plan]);

  const previewPath = useMemo(() => {
    if (!highlightedNode || !["add", "neutral"].includes(highlightedNode.action)) return null;
    if (selectedSet.size === 0) return null;
    return findShortestPathToNode(adj, selectedSet, highlightedNode.node.id);
  }, [highlightedNode, adj, selectedSet]);

  const previewPathSet = useMemo(() => {
    if (!previewPath) return null;
    return new Set(previewPath.path);
  }, [previewPath]);

  useEffect(() => {
    const cached = getCachedPassiveTreeLayout(effectiveClass, effectiveAsc, lang);
    if (cached) {
      setLayout(cached);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        const data = await loadPassiveTreeLayout(effectiveClass, effectiveAsc, lang);
        if (cancelled) return;
        setLayout(data);
      } catch {
        // The tree stays empty; opening the tab again retries
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [effectiveClass, effectiveAsc, lang]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || !layout) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (width === 0 || height === 0) return;
    if (
      canvas.width !== Math.floor(width * dpr) ||
      canvas.height !== Math.floor(height * dpr)
    ) {
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#080709";
    ctx.fillRect(0, 0, width, height);
    const vig = ctx.createRadialGradient(
      width / 2,
      height / 2,
      Math.min(width, height) * 0.25,
      width / 2,
      height / 2,
      Math.max(width, height) * 0.72
    );
    vig.addColorStop(0, "rgba(24, 19, 17, 0.28)");
    vig.addColorStop(1, "rgba(4, 3, 5, 0.65)");
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, width, height);

    const { x: cx, y: cy, scale } = camRef.current;
    const toScreenX = (wx: number) => (wx - cx) * scale + width / 2;
    const toScreenY = (wy: number) => (wy - cy) * scale + height / 2;

    const activeClsLower = (effectiveClass || "").trim().toLowerCase();

    // Trigger repaint once when newly fetched official PoE 2 art images finish loading
    let bumpQueued = false;
    const onArtLoaded = () => {
      if (bumpQueued) return;
      bumpQueued = true;
      requestAnimationFrame(() => setArtTick((v) => v + 1));
    };

    const art = layout.art?.available ? layout.art : null;
    const activeAtlas = art ? getLoadedImage(`${API_BASE}/api/passive-tree/art/atlas/active`, onArtLoaded) : null;
    const disabledAtlas = art ? getLoadedImage(`${API_BASE}/api/passive-tree/art/atlas/disabled`, onArtLoaded) : null;
    const effectsAtlas =
      art && art.effects && art.effects.length > 0
        ? getLoadedImage(`${API_BASE}/api/passive-tree/art/effects`, onArtLoaded)
        : null;
    const loadFrame = (name: string) =>
      art ? getLoadedImage(`${API_BASE}/api/passive-tree/art/frame/${encodeURIComponent(name)}`, onArtLoaded) : null;
    const loadBg = (name: string) =>
      art && name ? getLoadedImage(`${API_BASE}/api/passive-tree/art/bg/${encodeURIComponent(name)}`, onArtLoaded) : null;

    // 0b. Real painted Center Class / Ascendancy Artwork + rotated BGTreeActive + BGTree hub frame
    if (art?.center) {
      const c = art.center;
      const csx = toScreenX(c.x);
      const csy = toScreenY(c.y);
      const portraitName = activeAscArt?.image || c.portrait;
      const portraitImg = portraitName ? loadBg(portraitName) : null;
      const bgTreeImg = loadBg(c.bg);
      const bgActiveImg = loadBg(c.active);

      ctx.save();
      if (portraitImg) {
        const pw = c.w * scale;
        const ph = c.h * scale;
        ctx.beginPath();
        ctx.arc(csx, csy, Math.min(pw, ph) * 0.96, 0, Math.PI * 2);
        ctx.save();
        ctx.clip();
        ctx.drawImage(portraitImg, csx - pw, csy - ph, pw * 2, ph * 2);
        ctx.restore();
      }
      if (bgActiveImg && c.start_angle !== 0) {
        const aw = c.active_w * scale;
        const ah = c.active_h * scale;
        ctx.save();
        ctx.translate(csx, csy);
        ctx.rotate(c.start_angle);
        ctx.drawImage(bgActiveImg, -aw, -ah, aw * 2, ah * 2);
        ctx.restore();
      }
      if (bgTreeImg) {
        const bw = c.bg_w * scale;
        const bh = c.bg_h * scale;
        ctx.drawImage(bgTreeImg, csx - bw, csy - bh, bw * 2, bh * 2);
      }
      ctx.restore();
    }

    // 0c. Official PoE 2 cluster constellation watermarks (436 frustration-culled mastery-active-effect sprites)
    if (effectsAtlas && art?.effects && art.effects.length > 0) {
      const effTile = art.effects_tile_size ?? 128;
      const effCols = art.effects_cols ?? 1;
      const effSize = 760 * scale;
      const effHalf = effSize * 0.5;
      if (effSize >= 8) {
        ctx.save();
        ctx.globalAlpha = 0.22;
        for (const [ex, ey, eidx] of art.effects) {
          const sx = toScreenX(ex);
          const sy = toScreenY(ey);
          if (sx + effHalf < 0 || sx - effHalf > width || sy + effHalf < 0 || sy - effHalf > height) {
            continue;
          }
          const tx = (eidx % effCols) * effTile;
          const ty = Math.floor(eidx / effCols) * effTile;
          ctx.drawImage(
            effectsAtlas,
            tx,
            ty,
            effTile,
            effTile,
            sx - effHalf,
            sy - effHalf,
            effSize,
            effSize
          );
        }
        ctx.restore();
      }
    }

    // 1. Draw unselected edges (official warm bronze connectors + curved orbit arcs)
    ctx.lineWidth = Math.max(1.0, scale * 22);
    ctx.strokeStyle = "rgba(116, 102, 82, 0.52)";
    ctx.beginPath();
    const activeEdges: [TreeLayoutEdge, TreeLayoutNode, TreeLayoutNode][] = [];
    for (const edge of displayEdges) {
      const aId = edge[0];
      const bId = edge[1];
      const a = nodeMap.get(aId);
      const b = nodeMap.get(bId);
      if (!a || !b) continue;
      if (effectiveSelectedSet.has(aId) && effectiveSelectedSet.has(bId)) {
        activeEdges.push([edge, a, b]);
        continue;
      }
      traceEdge(ctx, edge, a, b, toScreenX, toScreenY, scale);
    }
    ctx.stroke();

    // 2. Draw highlighted build path edges (PoE 2 gold or weapon set's colour)
    WEAPON_SET_COLORS.forEach((color, set) => {
      const edges = activeEdges.filter(([, a, b]) => Math.max(setOfNode.get(a.id) ?? 0, setOfNode.get(b.id) ?? 0) === set);
      if (edges.length === 0) return;
      ctx.save();
      const inactive = set > 0 && set !== activeWeaponSet;
      const strokeCol = set === 0 ? "#e8c166" : color;
      ctx.shadowColor = strokeCol;
      ctx.shadowBlur = inactive ? 0 : 7;
      ctx.lineWidth = inactive ? Math.max(1.6, scale * 24) : Math.max(2.2, scale * 40);
      ctx.strokeStyle = strokeCol;
      ctx.beginPath();
      for (const [edge, a, b] of edges) {
        traceEdge(ctx, edge, a, b, toScreenX, toScreenY, scale);
      }
      ctx.stroke();
      ctx.restore();
    });

    // 2a. The respec result: connections that go (red) and that come (green)
    if (planNodes.size > 0) {
      ctx.save();
      ctx.globalAlpha = highlightedNode ? 0.35 : 1;
      ctx.lineWidth = Math.max(2.2, scale * 36);
      for (const action of ["remove", "add"] as const) {
        ctx.strokeStyle = HIGHLIGHT_COLORS[action].ring;
        ctx.beginPath();
        for (const edge of displayEdges) {
          const aId = edge[0];
          const bId = edge[1];
          const pa = planNodes.get(aId)?.action;
          const pb = planNodes.get(bId)?.action;
          if (pa !== action && pb !== action) continue;
          const joins = (id: string, own?: string) => own === action || (!own && selectedSet.has(id));
          if (!joins(aId, pa) || !joins(bId, pb)) continue;
          const a = nodeMap.get(aId);
          const b = nodeMap.get(bId);
          if (!a || !b) continue;
          traceEdge(ctx, edge, a, b, toScreenX, toScreenY, scale);
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    // 2b. Draw shortest-path preview edges for suggested add node (glowing dashed emerald)
    if (previewPath && previewPath.path.length >= 2) {
      ctx.save();
      const pathColors = HIGHLIGHT_COLORS[highlightedNode?.action ?? "add"];
      ctx.shadowColor = pathColors.glow;
      ctx.shadowBlur = 10;
      ctx.lineWidth = Math.max(2.2, scale * 36);
      ctx.strokeStyle = pathColors.ring;
      ctx.setLineDash([7, 5]);
      ctx.lineDashOffset = -pulsePhaseRef.current * 24;
      ctx.beginPath();
      for (let i = 0; i < previewPath.path.length - 1; i++) {
        const aId = previewPath.path[i];
        const bId = previewPath.path[i + 1];
        const a = nodeMap.get(aId);
        const b = nodeMap.get(bId);
        if (!a || !b) continue;
        const edge = edgeLookup.get(aId < bId ? `${aId}:${bId}` : `${bId}:${aId}`) ?? [aId, bId];
        traceEdge(ctx, edge, a, b, toScreenX, toScreenY, scale);
      }
      ctx.stroke();
      ctx.restore();
    }

    // 3. Fallback center emblem ring only when real BGTree image isn't loaded
    if (!art?.center || !loadBg(art.center.bg)) {
      const centerSx = toScreenX(0);
      const centerSy = toScreenY(0);
      const ringR = Math.max(18, 950 * scale);
      ctx.save();
      ctx.beginPath();
      ctx.arc(centerSx, centerSy, ringR, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(20, 11, 12, 0.9)";
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "rgba(200, 155, 84, 0.55)";
      ctx.stroke();
      ctx.restore();
    }

    // 4. Draw nodes using REAL PoE 2 passive icons + official ornate frames (with crisp fallback)
    const tileSize = art?.tile_size ?? 64;
    const atlasCols = art?.atlas_cols ?? 1;
    const useArtNodes = Boolean(art && (activeAtlas || disabledAtlas));
    const frameImgs = useArtNodes
      ? {
          normalOff: loadFrame("PSSkillFrame"),
          normalOn: loadFrame("PSSkillFrameActive"),
          notableOff: loadFrame("NotableFrameUnallocated"),
          notableOn: loadFrame("NotableFrameAllocated"),
          keystoneOff: loadFrame("KeystoneFrameUnallocated"),
          keystoneOn: loadFrame("KeystoneFrameAllocated"),
          jewelOff: loadFrame("JewelFrameUnallocated"),
          jewelOn: loadFrame("JewelFrameAllocated"),
          ascStart: loadFrame("AscendancyMiddle"),
        }
      : null;

    for (const n of displayNodes) {
      const sx = toScreenX(n.x);
      const sy = toScreenY(n.y);
      if (sx < -48 || sx > width + 48 || sy < -48 || sy > height + 48) continue;

      if (art?.center && n.t === "start") continue;

      const isSel = effectiveSelectedSet.has(n.id);
      const isOnPreviewPath = Boolean(previewPathSet?.has(n.id) && !isSel);
      const isActiveStart =
        n.t === "start" &&
        Boolean(activeClsLower && n.cls?.some((c) => c.toLowerCase() === activeClsLower));
      const set = setOfNode.get(n.id) ?? 0;

      // Official PoE 2 icon + frame rendering (exact 2× full diameters matching PoB2 half-widths)
      if (
        useArtNodes &&
        frameImgs &&
        n.t !== "start" &&
        (scale >= 0.014 || n.t === "keystone" || n.t === "notable" || n.t === "asc_notable" || n.t === "asc_start")
      ) {
        const iconLit = isSel || isOnPreviewPath || hovered?.node.id === n.id;
        const atlas = iconLit ? activeAtlas ?? disabledAtlas : disabledAtlas ?? activeAtlas;

        let iconWorld = 74;
        let frameWorld = 108;
        let frameImg: HTMLImageElement | null = iconLit ? frameImgs.normalOn : frameImgs.normalOff;
        if (n.t === "keystone") {
          iconWorld = 164;
          frameWorld = 240;
          frameImg = iconLit ? frameImgs.keystoneOn : frameImgs.keystoneOff;
        } else if (n.t === "asc_notable") {
          iconWorld = 108;
          frameWorld = 200;
          frameImg = iconLit ? frameImgs.notableOn : frameImgs.notableOff;
        } else if (n.t === "notable") {
          iconWorld = 108;
          frameWorld = 160;
          frameImg = iconLit ? frameImgs.notableOn : frameImgs.notableOff;
        } else if (n.t === "asc_small") {
          iconWorld = 74;
          frameWorld = 160;
          frameImg = iconLit ? frameImgs.normalOn : frameImgs.normalOff;
        } else if (n.t === "jewel") {
          iconWorld = 104;
          frameWorld = 152;
          frameImg = iconLit ? frameImgs.jewelOn : frameImgs.jewelOff;
        } else if (n.t === "asc_start") {
          iconWorld = 0;
          frameWorld = 100;
          frameImg = frameImgs.ascStart;
        }

        const iconPx = Math.max(iconWorld * scale, 0);
        const framePx = Math.max(frameWorld * scale, n.t === "keystone" ? 8 : 5);

        if (set > 0) {
          ctx.save();
          ctx.beginPath();
          ctx.arc(sx, sy, framePx * 0.56, 0, Math.PI * 2);
          ctx.lineWidth = Math.max(1.5, scale * 22);
          ctx.strokeStyle = WEAPON_SET_COLORS[set];
          if (set !== activeWeaponSet) ctx.globalAlpha = 0.6;
          ctx.stroke();
          ctx.restore();
        }

        if (atlas && n.ic != null && iconPx >= 3) {
          const tx = (n.ic % atlasCols) * tileSize;
          const ty = Math.floor(n.ic / atlasCols) * tileSize;
          ctx.save();
          ctx.beginPath();
          ctx.arc(sx, sy, iconPx * 0.5, 0, Math.PI * 2);
          ctx.clip();
          ctx.drawImage(
            atlas,
            tx,
            ty,
            tileSize,
            tileSize,
            sx - iconPx * 0.5,
            sy - iconPx * 0.5,
            iconPx,
            iconPx
          );
          ctx.restore();
        }

        if (frameImg) {
          ctx.drawImage(frameImg, sx - framePx * 0.5, sy - framePx * 0.5, framePx, framePx);
          if (isOnPreviewPath) {
            const pathColors = HIGHLIGHT_COLORS[highlightedNode?.action ?? "add"];
            ctx.beginPath();
            ctx.arc(sx, sy, framePx * 0.54, 0, Math.PI * 2);
            ctx.lineWidth = 1.6;
            ctx.strokeStyle = pathColors.ring;
            ctx.stroke();
          }
          continue;
        }
      }

      // Geometric fallback (while images load, zoomed way out, or when PoB2 art is unavailable)
      let radius = 1.9;
      if (n.t === "keystone") radius = 5.4;
      else if (n.t === "asc_notable") radius = 4.6;
      else if (n.t === "asc_start") radius = 5.2;
      else if (n.t === "notable") radius = 3.6;
      else if (n.t === "jewel") radius = 3.8;
      else if (n.t === "start") radius = isActiveStart ? 6.2 : 5.0;
      else if (n.t === "asc_small") radius = 2.6;

      const r = Math.max(radius * Math.min(2.2, Math.max(0.85, scale * 28)), 1.6);

      if (n.t === "jewel" || n.t === "asc_start") {
        ctx.beginPath();
        ctx.moveTo(sx, sy - r * 1.15);
        ctx.lineTo(sx + r * 1.15, sy);
        ctx.lineTo(sx, sy + r * 1.15);
        ctx.lineTo(sx - r * 1.15, sy);
        ctx.closePath();
        if (isSel) {
          ctx.fillStyle = n.t === "asc_start" ? "#e8c36e" : "#2dd4bf";
          ctx.fill();
          ctx.lineWidth = 1.4;
          ctx.strokeStyle = "#ffffff";
          ctx.stroke();
        } else if (n.t === "asc_start") {
          ctx.fillStyle = "#3a2c18";
          ctx.fill();
          ctx.lineWidth = 1.2;
          ctx.strokeStyle = "#c89b54";
          ctx.stroke();
        } else {
          ctx.fillStyle = "#134e4a";
          ctx.fill();
          ctx.lineWidth = 1;
          ctx.strokeStyle = "#5eead4";
          ctx.stroke();
        }
        continue;
      }

      if (isActiveStart) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(sx, sy, r + 4.5, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(167, 139, 250, 0.72)";
        ctx.lineWidth = 1.6;
        ctx.shadowColor = "#a78bfa";
        ctx.shadowBlur = 10;
        ctx.stroke();
        ctx.restore();
      }

      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);

      if (set > 0 && set !== activeWeaponSet) {
        ctx.fillStyle = "#0a0a0c";
        ctx.fill();
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = WEAPON_SET_COLORS[set];
        ctx.stroke();
      } else if (isSel) {
        ctx.fillStyle =
          set > 0
            ? WEAPON_SET_COLORS[set]
            : n.t === "keystone" || n.t === "asc_notable"
            ? "#ffdf85"
            : WEAPON_SET_COLORS[0];
        ctx.fill();
        ctx.lineWidth = 1.25;
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
      } else if (isOnPreviewPath) {
        const pathColors = HIGHLIGHT_COLORS[highlightedNode?.action ?? "add"];
        ctx.fillStyle = pathColors.ring;
        ctx.fill();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = pathColors.fill;
        ctx.stroke();
      } else if (n.t === "keystone") {
        ctx.fillStyle = "#4d3519";
        ctx.fill();
        ctx.lineWidth = 1.1;
        ctx.strokeStyle = "#c89b54";
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(sx, sy, r + 1.8, 0, Math.PI * 2);
        ctx.lineWidth = 0.7;
        ctx.strokeStyle = "rgba(200, 155, 84, 0.45)";
        ctx.stroke();
      } else if (n.t === "asc_notable") {
        ctx.fillStyle = "#2b1f45";
        ctx.fill();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = "#a78bfa";
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(sx, sy, r + 1.8, 0, Math.PI * 2);
        ctx.lineWidth = 0.7;
        ctx.strokeStyle = "rgba(167, 139, 250, 0.45)";
        ctx.stroke();
      } else if (n.t === "notable") {
        ctx.fillStyle = "#2b241d";
        ctx.fill();
        ctx.lineWidth = 0.8;
        ctx.strokeStyle = "#786349";
        ctx.stroke();
      } else if (n.t === "asc_small") {
        ctx.fillStyle = "#241b36";
        ctx.fill();
        ctx.lineWidth = 0.7;
        ctx.strokeStyle = "#6c5696";
        ctx.stroke();
      } else if (n.t === "start") {
        ctx.fillStyle = isActiveStart ? "#a78bfa" : "#2e2440";
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = isActiveStart ? "#f2de9b" : "#6c5696";
        ctx.stroke();
      } else {
        ctx.fillStyle = "rgba(120, 112, 106, 0.45)";
        ctx.fill();
      }
    }

    // 4b. The respec result: a red cross to refund, a green number to take, ringed in the weapon set's colour
    if (planNodes.size > 0) {
      ctx.save();
      ctx.globalAlpha = highlightedNode ? 0.35 : 1;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const [id, { entry, action }] of planNodes) {
        const n = nodeMap.get(id);
        if (!n) continue;
        const sx = toScreenX(n.x);
        const sy = toScreenY(n.y);
        if (sx < -20 || sx > width + 20 || sy < -20 || sy > height + 20) continue;
        const colors = HIGHLIGHT_COLORS[action];
        const r = Math.min(11, Math.max(6.5, scale * 130)) * (n.t === "small" ? 1 : 1.2);
        if (entry.weapon_set > 0) {
          ctx.beginPath();
          ctx.arc(sx, sy, r + 2.5, 0, Math.PI * 2);
          ctx.fillStyle = WEAPON_SET_COLORS[entry.weapon_set];
          ctx.fill();
        }
        ctx.beginPath();
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
        ctx.fillStyle = colors.ring;
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = "#0a0a0c";
        ctx.stroke();
        if (action === "add") {
          ctx.fillStyle = "#022c22";
          ctx.font = `bold ${Math.round(r * 1.35)}px sans-serif`;
          ctx.fillText(String(entry.step), sx, sy + 0.5);
        } else {
          const d = r * 0.45;
          ctx.strokeStyle = "#450a0a";
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(sx - d, sy - d);
          ctx.lineTo(sx + d, sy + d);
          ctx.moveTo(sx + d, sy - d);
          ctx.lineTo(sx - d, sy + d);
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    // 5. Draw live highlighted node beacon(s) (from hovering/clicking a chat node link)
    if (highlightedNode) {
      const targets =
        highlightedNode.nodes && highlightedNode.nodes.length > 0
          ? highlightedNode.nodes
          : [highlightedNode.node];
      const pulse = pulsePhaseRef.current % 1;

      const palette = HIGHLIGHT_COLORS[highlightedNode.action];

      ctx.save();
      for (const rawTarget of targets) {
        const target = nodeMap.get(rawTarget.id) ?? rawTarget;
        const sx = toScreenX(target.x);
        const sy = toScreenY(target.y);
        if (sx < -30 || sx > width + 30 || sy < -30 || sy > height + 30) continue;

        let baseR = 2.4;
        if (target.t === "keystone") baseR = 5.4;
        else if (target.t === "notable") baseR = 3.6;
        else if (target.t === "jewel") baseR = 3.8;
        const r = Math.max(baseR * Math.min(1.6, Math.max(0.9, scale * 26)), 3.2);

        // Subtle expanding pulse wave
        const outerR = r + 3 + pulse * 10;
        const outerAlpha = Math.max(0, 0.75 * (1 - pulse));
        ctx.beginPath();
        ctx.arc(sx, sy, outerR, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(${palette.haloRgb}, ${outerAlpha.toFixed(3)})`;
        ctx.lineWidth = 1.6;
        ctx.shadowBlur = 0;
        ctx.stroke();

        // Tight steady halo ring
        ctx.beginPath();
        ctx.arc(sx, sy, r + 3.5, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${palette.haloRgb}, 0.18)`;
        ctx.fill();
        ctx.strokeStyle = palette.ring;
        ctx.lineWidth = 1.5;
        ctx.shadowColor = palette.glow;
        ctx.shadowBlur = 8;
        ctx.stroke();

        // Highlighted target node core
        ctx.beginPath();
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
        ctx.fillStyle = palette.fill;
        ctx.fill();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();

        // Crisp X mark for suggested remove
        if (highlightedNode.action === "remove") {
          const d = r * 0.55;
          ctx.shadowBlur = 0;
          ctx.strokeStyle = "#7f1d1d";
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.moveTo(sx - d, sy - d);
          ctx.lineTo(sx + d, sy + d);
          ctx.moveTo(sx + d, sy - d);
          ctx.lineTo(sx - d, sy + d);
          ctx.stroke();
        }
      }
      ctx.restore();
    }
  }, [
    layout,
    displayNodes,
    displayEdges,
    nodeMap,
    edgeLookup,
    selectedSet,
    effectiveSelectedSet,
    setOfNode,
    activeWeaponSet,
    planNodes,
    highlightedNode,
    previewPath,
    previewPathSet,
    activeAscArt,
    activeClassStart,
    effectiveClass,
    effectiveAsc,
    hovered,
    artTick,
  ]);

  const stopCameraAnimation = useCallback(() => {
    if (camAnimRef.current != null) {
      cancelAnimationFrame(camAnimRef.current);
      camAnimRef.current = null;
    }
  }, []);

  const animateCameraTo = useCallback(
    (targetX: number, targetY: number, targetScale: number, onDone?: () => void) => {
      stopCameraAnimation();
      const prefersReduced =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      if (prefersReduced) {
        camRef.current = { x: targetX, y: targetY, scale: targetScale };
        draw();
        onDone?.();
        return;
      }

      const start = { ...camRef.current };
      const startTime = performance.now();
      const duration = 260;

      const step = (now: number) => {
        const t = Math.min(1, (now - startTime) / duration);
        const ease = 1 - Math.pow(1 - t, 3);
        camRef.current = {
          x: start.x + (targetX - start.x) * ease,
          y: start.y + (targetY - start.y) * ease,
          scale: start.scale + (targetScale - start.scale) * ease,
        };
        draw();
        if (t < 1) {
          camAnimRef.current = requestAnimationFrame(step);
        } else {
          camAnimRef.current = null;
          onDone?.();
        }
      };

      camAnimRef.current = requestAnimationFrame(step);
    },
    [draw, stopCameraAnimation]
  );

  const centerOnBuild = useCallback(() => {
    stopCameraAnimation();
    savedCamRef.current = null;
    if (!layout) return;
    if (selectedIds.length > 0) {
      let sx = 0;
      let sy = 0;
      let count = 0;
      for (const id of selectedIds) {
        const n = nodeMap.get(id);
        // Ignore outer-rim ascendancy nodes so the camera stays centered on the main-tree build.
        if (n && !n.asc) {
          sx += n.x;
          sy += n.y;
          count++;
        }
      }
      if (count > 0) {
        camRef.current = { x: sx / count, y: sy / count, scale: 0.044 };
        draw();
        return;
      }
    }
    if (activeClassStart) {
      camRef.current = { x: activeClassStart.x, y: activeClassStart.y, scale: 0.036 };
      draw();
      return;
    }
    camRef.current = { x: 0, y: 0, scale: 0.026 };
    draw();
  }, [layout, nodeMap, selectedIds, activeClassStart, draw, stopCameraAnimation]);

  const focusAscendancy = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const centerX = layout?.art?.center?.x ?? 0;
    const centerY = layout?.art?.center?.y ?? 0;
    const diameter = 3200;
    const fit = Math.min(canvas.clientWidth / diameter, canvas.clientHeight / diameter);
    savedCamRef.current = null;
    animateCameraTo(centerX, centerY, Math.min(0.22, Math.max(0.04, fit)));
  }, [layout, animateCameraTo]);

  const fitFullTree = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || displayNodes.length === 0) return;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of displayNodes) {
      if (n.x < minX) minX = n.x;
      if (n.x > maxX) maxX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.y > maxY) maxY = n.y;
    }
    const pad = 1600;
    const fit = Math.min(
      canvas.clientWidth / (maxX - minX + pad * 2),
      canvas.clientHeight / (maxY - minY + pad * 2)
    );
    savedCamRef.current = null;
    animateCameraTo((minX + maxX) / 2, (minY + maxY) / 2, Math.max(0.014, Math.min(0.06, fit)));
  }, [displayNodes, animateCameraTo]);

  /** Show all of the respec result; false when there is none. */
  const showPlan = useCallback(() => {
    const canvas = canvasRef.current;
    const nodes = Array.from(planNodes.keys()).flatMap((id) => nodeMap.get(id) ?? []);
    if (!canvas || nodes.length === 0) return false;
    const xs = nodes.map((n) => n.x);
    const ys = nodes.map((n) => n.y);
    const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const fit = Math.min(
      canvas.clientWidth / (right - left + 1500),
      canvas.clientHeight / (bottom - top + 1500)
    );
    savedCamRef.current = null;
    animateCameraTo((left + right) / 2, (top + bottom) / 2, Math.min(0.09, Math.max(0.015, fit)));
    return true;
  }, [planNodes, nodeMap, animateCameraTo]);

  // A new result comes into view, and again after a pinned chat link that covered it is closed
  const wasPinned = useRef(false);
  const planShownRef = useRef<PassivePlan | null>(null);
  useEffect(() => {
    if (highlightedNode) {
      wasPinned.current ||= Boolean(highlightedNode.pinned);
      return;
    }
    const isNew = planShownRef.current !== (plan ?? null);
    if (layout && plan && (isNew || wasPinned.current)) showPlan();
    if (layout) planShownRef.current = plan ?? null;
    wasPinned.current = false;
  }, [plan, highlightedNode, layout, showPlan]);

  // Center on build when layout or selectedIds first load (unless something else is shown already)
  useEffect(() => {
    if (layout && !highlightedNode && !plan) {
      centerOnBuild();
    }
    // Only re-center when layout or selectedIds change, not when highlightedNode clears
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, selectedIds]);

  // Smoothly pan to highlightedNode(s) on hover/click, and glide back when hover ends
  useEffect(() => {
    if (!layout) return;
    if (highlightedNode) {
      const targets =
        highlightedNode.nodes && highlightedNode.nodes.length > 0
          ? highlightedNode.nodes
          : [highlightedNode.node];
      let sumX = 0;
      let sumY = 0;
      let count = 0;
      for (const raw of targets) {
        const t = nodeMap.get(raw.id) ?? raw;
        sumX += t.x;
        sumY += t.y;
        count++;
      }
      const cx = count > 0 ? sumX / count : highlightedNode.node.x;
      const cy = count > 0 ? sumY / count : highlightedNode.node.y;
      if (highlightedNode.pinned) {
        savedCamRef.current = null;
      } else if (!savedCamRef.current) {
        savedCamRef.current = { ...camRef.current };
      }
      const targetScale = Math.max(camRef.current.scale, 0.05);
      animateCameraTo(cx, cy, targetScale);
    } else if (savedCamRef.current) {
      // Forgotten only on arrival: moving on to the next link on the way back must not
      // make the half-way position the new home
      const home = savedCamRef.current;
      animateCameraTo(home.x, home.y, home.scale, () => {
        savedCamRef.current = null;
      });
    } else {
      draw();
    }
  }, [highlightedNode, layout, nodeMap, animateCameraTo, draw]);

  // Pulse animation loop while a node is highlighted
  useEffect(() => {
    if (!highlightedNode || !layout) {
      if (pulseAnimRef.current != null) {
        cancelAnimationFrame(pulseAnimRef.current);
        pulseAnimRef.current = null;
      }
      draw();
      return;
    }

    const prefersReduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (prefersReduced) {
      pulsePhaseRef.current = 0.25;
      draw();
      return;
    }

    let last = performance.now();
    const tick = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      pulsePhaseRef.current = (pulsePhaseRef.current + dt * 0.85) % 1000;
      draw();
      pulseAnimRef.current = requestAnimationFrame(tick);
    };
    pulseAnimRef.current = requestAnimationFrame(tick);

    return () => {
      if (pulseAnimRef.current != null) {
        cancelAnimationFrame(pulseAnimRef.current);
        pulseAnimRef.current = null;
      }
    };
  }, [highlightedNode, layout, draw]);

  useEffect(() => {
    return () => {
      stopCameraAnimation();
      if (pulseAnimRef.current != null) {
        cancelAnimationFrame(pulseAnimRef.current);
      }
    };
  }, [stopCameraAnimation]);

  useEffect(() => {
    let rafId: number | null = null;
    const scheduleDraw = () => {
      if (rafId != null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        draw();
      });
    };

    window.addEventListener("resize", scheduleDraw);

    const container = containerRef.current;
    let ro: ResizeObserver | null = null;
    if (container && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(scheduleDraw);
      ro.observe(container);
    }

    return () => {
      window.removeEventListener("resize", scheduleDraw);
      ro?.disconnect();
      if (rafId != null) cancelAnimationFrame(rafId);
    };
  }, [draw]);

  const findNearestNode = (clientX: number, clientY: number): TreeLayoutNode | null => {
    const canvas = canvasRef.current;
    if (!canvas || !layout) return null;
    const rect = canvas.getBoundingClientRect();
    const mx = clientX - rect.left;
    const my = clientY - rect.top;
    const { x: cx, y: cy, scale } = camRef.current;
    const wx = (mx - rect.width / 2) / scale + cx;
    const wy = (my - rect.height / 2) / scale + cy;

    let best: TreeLayoutNode | null = null;
    let bestDistSq = (18 / scale) ** 2;
    const hideStart = Boolean(layout.art?.available);
    for (const n of displayNodes) {
      if (hideStart && n.t === "start") continue;
      const dx = n.x - wx;
      const dy = n.y - wy;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        best = n;
      }
    }
    return best;
  };

  const updateHover = (clientX: number, clientY: number) => {
    const nearest = findNearestNode(clientX, clientY);
    if (nearest && nearest.n) {
      const rect = canvasRef.current!.getBoundingClientRect();
      setHovered({ node: nearest, screenX: clientX - rect.left, screenY: clientY - rect.top });
    } else if (hovered) {
      setHovered(null);
    }
  };

  const handleWheel = (e: WheelEvent) => {
    e.preventDefault();
    const canvas = canvasRef.current;
    if (!canvas || e.deltaY === 0) return;
    stopCameraAnimation();
    savedCamRef.current = null;
    // Zoom around the pointer: the point under it stays where it is
    const rect = canvas.getBoundingClientRect();
    const dx = e.clientX - rect.left - rect.width / 2;
    const dy = e.clientY - rect.top - rect.height / 2;
    const { x, y, scale } = camRef.current;
    const next = Math.min(0.25, Math.max(0.015, scale * (e.deltaY < 0 ? 1.18 : 0.85)));
    camRef.current = { x: x + dx / scale - dx / next, y: y + dy / scale - dy / next, scale: next };
    draw();
    if (!dragRef.current.active) updateHover(e.clientX, e.clientY);
  };

  // React listens for wheel events passively, where preventDefault() does nothing and the page
  // scrolls while the tree zooms. A listener of our own can stop the scroll.
  const handleWheelRef = useRef(handleWheel);
  useEffect(() => {
    handleWheelRef.current = handleWheel;
  });
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => handleWheelRef.current(e);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, []);

  const handleMouseDown = (e: React.MouseEvent) => {
    stopCameraAnimation();
    savedCamRef.current = null;
    dragRef.current = { active: true, lastX: e.clientX, lastY: e.clientY, moved: false };
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (dragRef.current.active) {
      const dx = e.clientX - dragRef.current.lastX;
      const dy = e.clientY - dragRef.current.lastY;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) dragRef.current.moved = true;
      camRef.current.x -= dx / camRef.current.scale;
      camRef.current.y -= dy / camRef.current.scale;
      dragRef.current.lastX = e.clientX;
      dragRef.current.lastY = e.clientY;
      draw();
      return;
    }

    updateHover(e.clientX, e.clientY);
  };

  const handleMouseUp = (e: React.MouseEvent) => {
    const wasMoved = dragRef.current.moved;
    dragRef.current.active = false;
    if (!wasMoved) {
      const hit = findNearestNode(e.clientX, e.clientY);
      if (hit && hit.n) {
        onSelectElement({
          kind: "passive",
          name: hit.n,
          subtitle: hit.asc
            ? `${hit.asc} · ${NODE_TYPES[hit.t] ?? "Ascendancy"}`
            : hit.t === "keystone"
            ? "Keystone"
            : hit.t === "notable"
            ? "Notable"
            : "Passive Node",
          data: { id: hit.id, name: hit.n, type: hit.t, asc: hit.asc, stats: hit.s },
        });
      } else if (highlightedNode?.pinned) {
        onClearHighlight?.();
      }
    }
  };

  const zoomBy = (factor: number) => {
    stopCameraAnimation();
    savedCamRef.current = null;
    camRef.current.scale = Math.min(0.25, Math.max(0.015, camRef.current.scale * factor));
    draw();
  };

  const matchCount = highlightedNode?.nodes?.length ?? 1;
  const countTag =
    matchCount > 1 ? ` ${t("tree.nodes_count", { count: matchCount })}` : "";
  const highlightedBadge = highlightedNode
    ? highlightedNode.action === "remove"
      ? {
          label: `${t("tree.suggested_remove")}${countTag}`,
          border: "border-rose-500/60",
          pill: "bg-rose-500/20 text-rose-200 border border-rose-400/40",
          title: "text-rose-200",
        }
      : highlightedNode.action === "add"
      ? {
          label: previewPath
            ? t("tree.suggested_add_pts", {
                pts: previewPath.points,
                unit: previewPath.points === 1 ? t("tree.pt_one") : t("tree.pt_many"),
              })
            : t("tree.suggested_add"),
          border: "border-emerald-500/60",
          pill: "bg-emerald-500/20 text-emerald-200 border border-emerald-400/40",
          title: "text-emerald-200",
        }
      : highlightedNode.action === "neutral"
      ? {
          label: `${t("tree.not_allocated")}${
            previewPath
              ? ` (+${previewPath.points} ${previewPath.points === 1 ? t("tree.pt_one") : t("tree.pt_many")})`
              : ""
          }`,
          border: "border-slate-400/50",
          pill: "bg-slate-400/15 text-slate-200 border border-slate-400/40",
          title: "text-slate-100",
        }
      : {
          label: `${t("tree.allocated")}${countTag}`,
          border: "border-[#a78bfa]/65",
          pill: "bg-[#a78bfa]/15 text-[#c4b5fd] border border-[#a78bfa]/40",
          title: "text-[#c4b5fd]",
        }
    : null;

  return (
    <div
      ref={containerRef}
      // Dynamically expands to fill 100% of remaining height in both Split and Full Workspace views
      className="relative flex-1 min-h-[420px] w-full overflow-hidden rounded-xl border border-[#22222a] bg-[#0a0a0c]"
    >
      {loading && (
        <div className="absolute inset-0 z-10 flex items-center justify-center gap-2 bg-black/70 text-xs text-[#a78bfa]">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("tree.loading")}
        </div>
      )}

      {/* Top-Left Class / Ascendancy Switcher & Camera Controls */}
      <div className="absolute left-3.5 top-3.5 z-10 flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-[#2f2546] bg-[#111116]/90 p-1.5 backdrop-blur-sm">
          {layout?.classes && layout.classes.length > 0 && (
            <>
              <select
                value={effectiveClass}
                aria-label="Passive tree class"
                onChange={(e) => {
                  const nextCls = e.target.value;
                  const meta = layout.classes?.find((c) => c.name === nextCls);
                  userClearedAscRef.current = false;
                  setViewClass(nextCls);
                  setViewAscendancy(meta?.ascendancies[0] ?? "");
                }}
                className="rounded border border-[#2a2a35] bg-[#0c0c10] px-2 py-1 text-[11px] font-medium text-[#eae8e3] focus:border-[#a78bfa] focus:outline-none"
              >
                <option value="">All Classes</option>
                {layout.classes.map((c) => (
                  <option key={c.name} value={c.name}>
                    {c.name}
                  </option>
                ))}
              </select>
              {(() => {
                const clsMeta = layout.classes?.find(
                  (c) => c.name.toLowerCase() === effectiveClass.toLowerCase()
                );
                const ascList = clsMeta?.ascendancies ?? [];
                if (ascList.length === 0) return null;
                return (
                  <select
                    value={effectiveAsc}
                    aria-label="Passive tree ascendancy"
                    onChange={(e) => {
                      const nextAsc = e.target.value;
                      userClearedAscRef.current = nextAsc === "";
                      setViewAscendancy(nextAsc);
                      if (nextAsc) {
                        window.setTimeout(() => focusAscendancy(), 120);
                      }
                    }}
                    className="rounded border border-[#4c3575] bg-[#181324] px-2 py-1 text-[11px] font-medium text-[#e9d5ff] focus:border-[#a78bfa] focus:outline-none"
                  >
                    <option value="">No Ascendancy</option>
                    {ascList.map((a) => (
                      <option key={a} value={a}>
                        {a}
                      </option>
                    ))}
                  </select>
                );
              })()}
            </>
          )}
          <div className="flex items-center gap-1 border-l border-[#22222a] pl-1.5">
            <button
              type="button"
              onClick={() => {
                onClearHighlight?.();
                if (!showPlan()) centerOnBuild();
              }}
              className="rounded border border-[#2a2a35] bg-[#141418] px-2 py-1 text-[11px] font-medium text-[#d0cfd6] transition hover:border-[#a78bfa] hover:text-[#c4b5fd]"
              title="Center on build"
            >
              Build
            </button>
            {(Boolean(effectiveAsc) || (layout?.art?.ascendancies?.length ?? 0) > 0) && (
              <button
                type="button"
                onClick={() => focusAscendancy()}
                className={`rounded border px-2 py-1 text-[11px] font-semibold transition ${
                  allocatedAscCount > 0
                    ? "border-[#e8c36e]/60 bg-[#231d10] text-[#f2de9b] hover:border-[#f2de9b]"
                    : "border-[#4c3575] bg-[#1a1526] text-[#c4b5fd] hover:border-[#a78bfa]"
                }`}
                title="Zoom straight to Ascendancy tree"
              >
                Ascendancy{allocatedAscCount > 0 ? ` (${allocatedAscCount})` : ""}
              </button>
            )}
            <button
              type="button"
              onClick={() => fitFullTree()}
              className="rounded border border-[#2a2a35] bg-[#141418] px-2 py-1 text-[11px] font-medium text-[#92919c] transition hover:border-[#a78bfa] hover:text-[#eae8e3]"
              title="Fit full tree & ascendancy wheels"
            >
              Full
            </button>
          </div>
        </div>

        <div className="flex w-fit flex-col gap-1.5">
          <button
            onClick={() => zoomBy(1.28)}
            className="flex h-8 w-8 items-center justify-center rounded-md border border-[#282834] bg-[#111116]/90 text-[#eae8e3] transition hover:border-[#a78bfa]"
            title={t("tree.zoom_in")}
          >
            <Plus className="h-4 w-4" />
          </button>
          <button
            onClick={() => zoomBy(0.78)}
            className="flex h-8 w-8 items-center justify-center rounded-md border border-[#282834] bg-[#111116]/90 text-[#eae8e3] transition hover:border-[#a78bfa]"
            title={t("tree.zoom_out")}
          >
            <Minus className="h-4 w-4" />
          </button>
          <button
            onClick={() => {
              onClearHighlight?.();
              if (!showPlan()) centerOnBuild();
            }}
            className="flex h-8 w-8 items-center justify-center rounded-md border border-[#282834] bg-[#111116]/90 text-[#a78bfa] transition hover:border-[#a78bfa]"
            title={t("tree.center")}
          >
            <Crosshair className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Top-right Legend */}
      <div className="pointer-events-none absolute right-3.5 top-3.5 z-10 rounded-md border border-[#2f2546] bg-[#111116]/88 px-2.5 py-1.5 text-[11px] text-[#b8b5c6]">
        {selectedIds.length > 0 ? (
          <span>
            {allocatedMainCount} passives
            {allocatedAscCount > 0 ? ` · ${allocatedAscCount} ascendancy` : ""}
          </span>
        ) : (
          <span>{t("tree.legend_empty")}</span>
        )}
        {(usedSets.length > 0 || planNodes.size > 0) && (
          <ul className="mt-1 flex flex-wrap justify-end gap-x-3 gap-y-0.5">
            {[
              { label: t("respec.shared"), color: WEAPON_SET_COLORS[0] as string, mark: "" },
              ...usedSets.map((n) => ({ label: t("respec.set", { n }), color: WEAPON_SET_COLORS[n] as string, mark: "" })),
              ...(plan?.remove.length
                ? [{ label: t("respec.legend_refund"), color: HIGHLIGHT_COLORS.remove.ring, mark: "×" }]
                : []),
              ...(plan?.add.length ? [{ label: t("respec.legend_take"), color: HIGHLIGHT_COLORS.add.ring, mark: "1" }] : []),
            ].map(({ label, color, mark }) => (
              <li key={label} className="flex items-center gap-1">
                <span
                  aria-hidden="true"
                  className="flex h-3 w-3 items-center justify-center rounded-full text-[9px] font-bold leading-none text-black"
                  style={{ backgroundColor: color }}
                >
                  {mark}
                </span>
                {label}
              </li>
            ))}
          </ul>
        )}
      </div>

      <canvas
        ref={canvasRef}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={() => {
          dragRef.current.active = false;
          setHovered(null);
        }}
        className="h-full w-full cursor-grab active:cursor-grabbing"
      />

      {/* Chat-Linked Highlighted Node Card (compact bottom-left) */}
      {highlightedNode && highlightedBadge && (
        <div
          className={`absolute bottom-3 left-3 z-20 max-w-[230px] rounded-md border ${highlightedBadge.border} bg-[#0e090a]/95 px-2.5 py-2 shadow-xl backdrop-blur-sm`}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1">
                <span className={`font-display text-[11px] font-semibold leading-tight ${highlightedBadge.title}`}>
                  {highlightedNode.node.ln || highlightedNode.node.n}
                </span>
                <span className="rounded bg-[#1b1629] px-1 py-0.5 text-[8.5px] uppercase text-[#a78bfa]">
                  {highlightedNode.node.t}
                </span>
              </div>
              {highlightedNode.node.ln && (
                <div className="text-[9.5px] text-[#92919c]">({highlightedNode.node.n})</div>
              )}
              <span
                className={`mt-1 inline-block rounded px-1.5 py-0.5 text-[9.5px] font-medium ${highlightedBadge.pill}`}
              >
                {highlightedBadge.label}
              </span>
            </div>
            {onClearHighlight && (
              <button
                type="button"
                onClick={onClearHighlight}
                className="rounded p-0.5 text-[#92919c] transition hover:bg-[#241214] hover:text-[#eae8e3]"
                title={t("tree.close_highlight")}
                aria-label={t("tree.close_highlight")}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          {highlightedNode.node.s.length > 0 && (
            <ul className="mt-1.5 space-y-0.5 text-[10px] leading-snug text-[#dfd8cf]">
              {highlightedNode.node.s.slice(0, 4).map((st, i) => (
                <li key={i}>• {st}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Canvas Hover Tooltip */}
      {hovered && (
        <div
          style={{
            left: Math.min(hovered.screenX + 14, (containerRef.current?.clientWidth || 600) - 260),
            top: Math.max(12, hovered.screenY - 10),
          }}
          className="pointer-events-none absolute z-20 w-60 rounded-md border border-[#5b408c] bg-[#0e090a]/95 p-2.5 shadow-2xl"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="font-display text-xs font-semibold text-[#c4b5fd]">
                {hovered.node.ln || hovered.node.n}
              </div>
              {hovered.node.asc && (
                <div className="text-[10px] font-medium text-[#f2de9b]">{hovered.node.asc}</div>
              )}
              {hovered.node.ln && (
                <div className="text-[10px] text-[#92919c]">({hovered.node.n})</div>
              )}
            </div>
            <span className="shrink-0 rounded bg-[#1b1629] px-1.5 py-0.5 text-[9px] uppercase text-[#a78bfa]">
              {NODE_TYPES[hovered.node.t] ? ts(NODE_TYPES[hovered.node.t]) : hovered.node.t}
            </span>
          </div>
          {planNodes.has(hovered.node.id) && (
            <div
              className="mt-1 text-[11px] font-semibold"
              style={{ color: HIGHLIGHT_COLORS[planNodes.get(hovered.node.id)!.action].ring }}
            >
              {planNodes.get(hovered.node.id)!.action === "add"
                ? `${t("respec.legend_take")} ${planNodes.get(hovered.node.id)!.entry.step}`
                : t("respec.legend_refund")}
            </div>
          )}
          {hovered.node.s.length > 0 && (
            <ul className="mt-1.5 space-y-0.5 text-[11px] text-[#dfd8cf]">
              {hovered.node.s.map((st, i) => (
                <li key={i}>• {st}</li>
              ))}
            </ul>
          )}
          <div className="mt-1.5 text-[10px] text-[#92919c]">{t("tree.click_attach")}</div>
        </div>
      )}
    </div>
  );
}

"""Extract official PoE 2 Passive Skill Tree artwork, icons, frames & curved orbit geometry
directly from the user's installed Path of Building 2 ``TreeData/<version>/`` directory.

Decodes DX10 BC1/BC7/RGBA8 ``.dds.zst`` texture arrays using ``zstandard`` + ``Pillow`` and
caches WebP/PNG assets under ``backend/data/tree_art_cache/<version>/``. Gracefully reports
unavailable when PoB2 or ``zstandard`` is missing so the frontend falls back cleanly.
"""

from __future__ import annotations

import io
import json
import logging
import math
import re
import struct
import threading
from pathlib import Path
from typing import Any, Literal

from PIL import Image

from app.pob_data import _newest_tree
from app.pob_engine import find_pob2_install, installed_pob2_stamp

logger = logging.getLogger(__name__)

CACHE_ROOT = Path(__file__).resolve().parent.parent / "data" / "tree_art_cache"
ATLAS_TILE_SIZE = 64
EFFECT_TILE_SIZE = 128

OFFICIAL_FRAME_NAMES: tuple[str, ...] = (
    "PSSkillFrame",
    "PSSkillFrameActive",
    "NotableFrameUnallocated",
    "NotableFrameAllocated",
    "KeystoneFrameUnallocated",
    "KeystoneFrameAllocated",
    "JewelFrameUnallocated",
    "JewelFrameAllocated",
    "AscendancyMiddle",
)

_SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9 _.-]+$")
_BC1_DXGI = {70, 71, 72}
_BC16_DXGI = {73, 74, 75, 76, 77, 78, 82, 83, 84, 97, 98, 99}
_RGBA8_DXGI = {27, 28, 29, 87, 88, 91}

_state_lock = threading.Lock()
_atlas_lock = threading.Lock()
_cached_stamp: str | None = None
_cached_info: dict[str, Any] | None = None


def _has_zstd() -> bool:
    try:
        import zstandard  # noqa: F401
        return True
    except ImportError:
        return False


def _load_tree_info() -> dict[str, Any] | None:
    """Load and index the installed PoB2's newest ``TreeData/<ver>/tree.json``."""
    global _cached_stamp, _cached_info
    if not _has_zstd():
        return None
    stamp = installed_pob2_stamp()
    with _state_lock:
        if _cached_info is not None and stamp == _cached_stamp:
            return _cached_info
        install = find_pob2_install()
        if not install:
            _cached_stamp = stamp
            _cached_info = None
            return None
        newest = _newest_tree(install)
        if not newest:
            _cached_stamp = stamp
            _cached_info = None
            return None
        version, tree_path = newest
        if tree_path.suffix.lower() != ".json":
            _cached_stamp = stamp
            _cached_info = None
            return None
        try:
            raw = json.loads(tree_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            logger.warning("Failed to read PoB2 tree.json at %s: %s", tree_path, exc)
            _cached_stamp = stamp
            _cached_info = None
            return None

        tree_dir = tree_path.parent
        dds_coords: dict[str, dict[str, Any]] = raw.get("ddsCoords") or {}
        bg_lookup: dict[str, tuple[str, Any]] = {}
        frame_lookup: dict[str, tuple[str, Any]] = {}
        skills_active_lookup: dict[str, tuple[str, Any]] = {}
        skills_disabled_lookup: dict[str, tuple[str, Any]] = {}
        effects_lookup: dict[str, tuple[str, Any]] = {}

        for fname, entries in dds_coords.items():
            if not isinstance(entries, dict):
                continue
            fpath = tree_dir / fname
            if not fpath.is_file():
                continue
            if fname.startswith("ascendancy-background_"):
                for name, val in entries.items():
                    bg_lookup[name] = (fname, val)
            elif fname.startswith("group-background_") or fname.startswith("jewel-sockets_"):
                for name, val in entries.items():
                    if name not in frame_lookup:
                        frame_lookup[name] = (fname, val)
            elif fname.startswith("mastery-active-effect_"):
                for name, val in entries.items():
                    if name not in effects_lookup:
                        effects_lookup[name] = (fname, val)
            elif fname.startswith("skills-disabled_"):
                for name, val in entries.items():
                    if name not in skills_disabled_lookup:
                        skills_disabled_lookup[name] = (fname, val)
            elif fname.startswith("skills_"):
                for name, val in entries.items():
                    if name not in skills_active_lookup:
                        skills_active_lookup[name] = (fname, val)

        # Precompute world coordinates (x, y) and orbit angles for every raw node
        raw_groups = raw.get("groups") or {}
        raw_nodes = raw.get("nodes") or {}
        constants = raw.get("constants") or {}
        orbit_radii = constants.get("orbitRadii") or [0, 82, 164, 334, 488, 657, 839, 250, 1076, 1320]
        orbit_angles = constants.get("orbitAnglesByOrbit") or []
        skills_per_orbit = constants.get("skillsPerOrbit") or [1, 12, 24, 24, 72, 72, 72, 24, 72, 144]

        def _get_group(gid: Any) -> dict[str, Any] | None:
            if gid is None:
                return None
            if isinstance(raw_groups, dict):
                return raw_groups.get(str(gid))
            if isinstance(raw_groups, list):
                idx = int(gid) - 1
                if 0 <= idx < len(raw_groups):
                    return raw_groups[idx]
            return None

        node_pos: dict[str, tuple[float, float]] = {}
        node_meta: dict[str, tuple[Any, int, float]] = {}  # (group_id, orbit, angle)
        node_icons: dict[str, str] = {}
        class_starts: dict[str, str] = {}
        cluster_effects: list[tuple[float, float, str]] = []

        for raw_nid, nd in raw_nodes.items():
            if not isinstance(nd, dict):
                continue
            nid = str(raw_nid)
            grp = _get_group(nd.get("group"))
            orbit = int(nd.get("orbit") or 0)
            orbit_idx = int(nd.get("orbitIndex") or 0)
            angle = 0.0
            if 0 <= orbit < len(orbit_angles) and 0 <= orbit_idx < len(orbit_angles[orbit]):
                angle = float(orbit_angles[orbit][orbit_idx])
            elif 0 <= orbit < len(skills_per_orbit) and skills_per_orbit[orbit] > 1:
                angle = (2.0 * math.pi * orbit_idx) / float(skills_per_orbit[orbit])
            if grp:
                gx = float(grp.get("x") or 0.0)
                gy = float(grp.get("y") or 0.0)
                rad = float(orbit_radii[orbit]) if 0 <= orbit < len(orbit_radii) else 0.0
                px, py = gx + math.sin(angle) * rad, gy - math.cos(angle) * rad
                node_pos[nid] = (px, py)
                node_meta[nid] = (nd.get("group"), orbit, angle)
                if nd.get("isOnlyImage"):
                    eff = nd.get("activeEffectImage")
                    if isinstance(eff, str) and eff in effects_lookup:
                        cluster_effects.append((px, py, eff))
            icon = nd.get("icon")
            if isinstance(icon, str) and icon:
                node_icons[nid] = icon
            cls_idx = nd.get("classStartIndex")
            if cls_idx is not None:
                classes_list = raw.get("classes") or []
                for ci, cinfo in enumerate(classes_list):
                    if isinstance(cinfo, dict) and ci == int(cls_idx):
                        cname = str(cinfo.get("name") or "").strip().lower()
                        if cname:
                            class_starts[cname] = nid
            for cname in nd.get("classesStart") or []:
                if isinstance(cname, str) and cname.strip():
                    class_starts[cname.strip().lower()] = nid

        # Precompute edge curved-arc lookup keyed by (min_id, max_id)
        edge_arcs: dict[tuple[str, str], list[float]] = {}

        def _arc_from_sweep(cx: float, cy: float, r: float, a1: float, a2: float) -> list[float]:
            if a1 > a2:
                a1, a2 = a2, a1
            if a2 - a1 > math.pi:
                a1, a2 = a2, a1 + 2.0 * math.pi
            return [round(cx, 1), round(cy, 1), round(r, 1), round(a1, 4), round(a2, 4)]

        for raw_nid, nd in raw_nodes.items():
            if not isinstance(nd, dict):
                continue
            n1 = str(raw_nid)
            p1 = node_pos.get(n1)
            m1 = node_meta.get(n1)
            if not p1 or not m1:
                continue
            asc1 = str(nd.get("ascendancyName") or "").strip()
            for conn in nd.get("connections") or []:
                if not isinstance(conn, dict):
                    continue
                n2 = str(conn.get("id") or "")
                if not n2 or n1 == n2:
                    continue
                nd2 = raw_nodes.get(n2)
                p2 = node_pos.get(n2)
                m2 = node_meta.get(n2)
                if not isinstance(nd2, dict) or not p2 or not m2:
                    continue
                asc2 = str(nd2.get("ascendancyName") or "").strip()
                if (asc1 or asc2) and asc1 != asc2:
                    continue
                key = (n1, n2) if n1 < n2 else (n2, n1)
                if key in edge_arcs:
                    continue
                orbit_val = int(conn.get("orbit") or 0)
                if orbit_val != 0 and abs(orbit_val) < len(orbit_radii):
                    r = float(orbit_radii[abs(orbit_val)])
                    dx = p2[0] - p1[0]
                    dy = p2[1] - p1[1]
                    dist = math.hypot(dx, dy)
                    if 0.0 < dist < 2.0 * r:
                        perp = math.sqrt(max(0.0, r * r - (dist * dist) / 4.0)) * (1.0 if orbit_val > 0 else -1.0)
                        cx = p1[0] + dx / 2.0 + perp * (dy / dist)
                        cy = p1[1] + dy / 2.0 - perp * (dx / dist)
                        a1 = math.atan2(p1[1] - cy, p1[0] - cx)
                        a2 = math.atan2(p2[1] - cy, p2[0] - cx)
                        edge_arcs[key] = _arc_from_sweep(cx, cy, r, a1, a2)
                elif m1[0] is not None and m1[0] == m2[0] and m1[1] == m2[1] and m1[1] > 0:
                    grp = _get_group(m1[0])
                    if grp and m1[1] < len(orbit_radii):
                        cx = float(grp.get("x") or 0.0)
                        cy = float(grp.get("y") or 0.0)
                        r = float(orbit_radii[m1[1]])
                        a1 = math.atan2(p1[1] - cy, p1[0] - cx)
                        a2 = math.atan2(p2[1] - cy, p2[0] - cx)
                        edge_arcs[key] = _arc_from_sweep(cx, cy, r, a1, a2)

        # Build class & ascendancy artwork metadata
        classes_art: dict[str, dict[str, Any]] = {}
        ascendancies_art: dict[str, dict[str, Any]] = {}
        for cinfo in raw.get("classes") or []:
            if not isinstance(cinfo, dict):
                continue
            cname = str(cinfo.get("name") or "").strip()
            if not cname:
                continue
            bg = cinfo.get("background") or {}
            classes_art[cname.lower()] = {
                "name": cname,
                "image": bg.get("image") or "",
                "x": float(bg.get("x") or 0.0),
                "y": float(bg.get("y") or 0.0),
                "w": float(bg.get("width") or 1500.0),
                "h": float(bg.get("height") or 1500.0),
                "bg_w": float((bg.get("bg") or {}).get("width") or 2000.0),
                "bg_h": float((bg.get("bg") or {}).get("height") or 2000.0),
                "active_w": float((bg.get("active") or {}).get("width") or 2000.0),
                "active_h": float((bg.get("active") or {}).get("height") or 2000.0),
            }
            for ainfo in cinfo.get("ascendancies") or []:
                if not isinstance(ainfo, dict):
                    continue
                aname = str(ainfo.get("name") or "").strip()
                abg = ainfo.get("background") or {}
                if aname and abg.get("image"):
                    ascendancies_art[aname.lower()] = {
                        "name": aname,
                        "class_name": cname,
                        "image": abg["image"],
                        "x": float(abg.get("x") or 0.0),
                        "y": float(abg.get("y") or 0.0),
                        "w": float(abg.get("width") or 1500.0),
                        "h": float(abg.get("height") or 1500.0),
                    }

        info = {
            "version": version,
            "tree_dir": tree_dir,
            "cache_dir": CACHE_ROOT / version,
            "bg_lookup": bg_lookup,
            "frame_lookup": frame_lookup,
            "skills_active_lookup": skills_active_lookup,
            "skills_disabled_lookup": skills_disabled_lookup,
            "effects_lookup": effects_lookup,
            "cluster_effects": cluster_effects,
            "node_icons": node_icons,
            "node_pos": node_pos,
            "class_starts": class_starts,
            "edge_arcs": edge_arcs,
            "classes_art": classes_art,
            "ascendancies_art": ascendancies_art,
        }
        _cached_stamp = stamp
        _cached_info = info
        return info


def _decompress_dds(path: Path) -> bytes:
    import zstandard

    with path.open("rb") as fh:
        return zstandard.ZstdDecompressor().stream_reader(fh).read()


def _parse_dds_meta(raw: bytes) -> tuple[int, int, int, int, int, int, int]:
    """Return ``(width, height, mip_count, dxgi_format, array_size, stride, mip0_size)``."""
    if len(raw) < 148 or raw[:4] != b"DDS " or raw[84:88] != b"DX10":
        raise ValueError("Not a DX10 DDS texture array")
    h, w, _pitch, _depth, mips = struct.unpack_from("<5I", raw, 12)
    dxgi, _dim, _misc, arr_sz, _misc2 = struct.unpack_from("<5I", raw, 128)
    mips = max(1, mips)
    arr_sz = max(1, arr_sz)

    if dxgi in _BC1_DXGI:
        def _mip_bytes(mw: int, mh: int) -> int:
            return max(1, (mw + 3) // 4) * max(1, (mh + 3) // 4) * 8
    elif dxgi in _BC16_DXGI:
        def _mip_bytes(mw: int, mh: int) -> int:
            return max(1, (mw + 3) // 4) * max(1, (mh + 3) // 4) * 16
    elif dxgi in _RGBA8_DXGI:
        def _mip_bytes(mw: int, mh: int) -> int:
            return max(1, mw) * max(1, mh) * 4
    else:
        raise ValueError(f"Unsupported DXGI format {dxgi}")

    stride = sum(_mip_bytes(max(1, w >> m), max(1, h >> m)) for m in range(mips))
    mip0 = _mip_bytes(w, h)
    return w, h, mips, dxgi, arr_sz, stride, mip0


def _decode_slice_from_raw(
    raw: bytes,
    meta: tuple[int, int, int, int, int, int, int],
    slice_1based: int,
    crop: tuple[int, int, int, int] | None = None,
) -> Image.Image:
    _w, _h, _mips, _dxgi, arr_sz, stride, mip0 = meta
    idx = int(slice_1based) - 1
    if idx < 0 or idx >= arr_sz:
        raise IndexError(f"DDS slice {slice_1based} out of range (1..{arr_sz})")
    hdr = bytearray(raw[:148])
    struct.pack_into("<I", hdr, 28, 1)   # mipMapCount = 1
    struct.pack_into("<I", hdr, 140, 1)  # arraySize = 1
    start = 148 + idx * stride
    buf = bytes(hdr) + raw[start:start + mip0]
    img = Image.open(io.BytesIO(buf)).convert("RGBA")
    if crop:
        cx, cy, cw, ch = crop
        img = img.crop((cx, cy, cx + cw, cy + ch))
    return img


def _unpack_coord(val: Any) -> tuple[int, tuple[int, int, int, int] | None]:
    if isinstance(val, int):
        return val, None
    if isinstance(val, list) and len(val) == 5:
        return int(val[4]), (int(val[0]), int(val[1]), int(val[2]), int(val[3]))
    raise ValueError(f"Unexpected ddsCoords entry: {val!r}")


def get_bg_image_path(asset_name: str) -> Path | None:
    """Return cached WebP path for ``BGTree``, ``BGTreeActive``, or any ``Classes*`` portrait."""
    if not asset_name or not _SAFE_NAME_RE.match(asset_name):
        return None
    info = _load_tree_info()
    if not info:
        return None
    entry = info["bg_lookup"].get(asset_name)
    if not entry:
        return None
    out_dir = info["cache_dir"] / "bg"
    out_path = out_dir / f"{asset_name}.webp"
    if out_path.is_file():
        return out_path
    fname, coord = entry
    try:
        slice_idx, crop = _unpack_coord(coord)
        raw = _decompress_dds(info["tree_dir"] / fname)
        meta = _parse_dds_meta(raw)
        img = _decode_slice_from_raw(raw, meta, slice_idx, crop)
        max_dim = 1024 if asset_name in ("BGTree", "BGTreeActive") else 768
        if img.width > max_dim or img.height > max_dim:
            img = img.resize((max_dim, max_dim), Image.Resampling.LANCZOS)
        out_dir.mkdir(parents=True, exist_ok=True)
        img.save(out_path, format="WEBP", quality=86, method=4)
        return out_path
    except Exception as exc:
        logger.warning("Failed to extract PoB2 bg asset %s: %s", asset_name, exc)
        return None


def get_frame_image_path(frame_name: str) -> Path | None:
    """Return cached PNG path for an official PoE 2 node frame sprite."""
    if not frame_name or not _SAFE_NAME_RE.match(frame_name):
        return None
    info = _load_tree_info()
    if not info:
        return None
    entry = info["frame_lookup"].get(frame_name)
    if not entry:
        return None
    out_dir = info["cache_dir"] / "frame"
    out_path = out_dir / f"{frame_name}.png"
    if out_path.is_file():
        return out_path
    fname, coord = entry
    try:
        slice_idx, crop = _unpack_coord(coord)
        raw = _decompress_dds(info["tree_dir"] / fname)
        meta = _parse_dds_meta(raw)
        img = _decode_slice_from_raw(raw, meta, slice_idx, crop)
        out_dir.mkdir(parents=True, exist_ok=True)
        img.save(out_path, format="PNG")
        return out_path
    except Exception as exc:
        logger.warning("Failed to extract PoB2 frame asset %s: %s", frame_name, exc)
        return None


def ensure_skill_atlas(state: Literal["active", "disabled"]) -> tuple[Path, dict[str, Any]] | None:
    """Build (once) and return ``(atlas_webp_path, manifest_dict)`` for passive skill icons."""
    info = _load_tree_info()
    if not info:
        return None
    cache_dir: Path = info["cache_dir"]
    atlas_path = cache_dir / f"atlas_{state}.webp"
    manifest_path = cache_dir / f"atlas_{state}_manifest.json"
    if atlas_path.is_file() and manifest_path.is_file():
        try:
            return atlas_path, json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass

    lookup = info["skills_active_lookup"] if state == "active" else info["skills_disabled_lookup"]
    # Collect unique icons referenced by nodes, preferring the active/disabled lookup cleanly
    needed = sorted({ic for ic in info["node_icons"].values() if ic in lookup})
    if not needed:
        return None

    with _atlas_lock:
        if atlas_path.is_file() and manifest_path.is_file():
            try:
                return atlas_path, json.loads(manifest_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                pass
        try:
            cols = max(1, math.ceil(math.sqrt(len(needed))))
            rows = max(1, math.ceil(len(needed) / cols))
            sheet = Image.new("RGBA", (cols * ATLAS_TILE_SIZE, rows * ATLAS_TILE_SIZE), (0, 0, 0, 0))
            icon_index: dict[str, int] = {}

            # Group by source .dds.zst file so each compressed archive is decompressed once
            by_file: dict[str, list[tuple[int, str, Any]]] = {}
            for idx, icon_path in enumerate(needed):
                fname, coord = lookup[icon_path]
                icon_index[icon_path] = idx
                by_file.setdefault(fname, []).append((idx, icon_path, coord))

            for fname, items in by_file.items():
                raw = _decompress_dds(info["tree_dir"] / fname)
                meta = _parse_dds_meta(raw)
                for idx, _icon_path, coord in items:
                    slice_idx, crop = _unpack_coord(coord)
                    tile = _decode_slice_from_raw(raw, meta, slice_idx, crop)
                    if tile.width != ATLAS_TILE_SIZE or tile.height != ATLAS_TILE_SIZE:
                        tile = tile.resize((ATLAS_TILE_SIZE, ATLAS_TILE_SIZE), Image.Resampling.LANCZOS)
                    tx = (idx % cols) * ATLAS_TILE_SIZE
                    ty = (idx // cols) * ATLAS_TILE_SIZE
                    sheet.paste(tile, (tx, ty))

            cache_dir.mkdir(parents=True, exist_ok=True)
            manifest = {"tile_size": ATLAS_TILE_SIZE, "cols": cols, "count": len(needed), "icons": icon_index}
            sheet.save(atlas_path, format="WEBP", quality=86, method=4)
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            return atlas_path, manifest
        except Exception as exc:
            logger.warning("Failed to build PoB2 %s skill atlas: %s", state, exc)
            return None


def ensure_effects_atlas() -> tuple[Path, dict[str, Any]] | None:
    """Build (once) and return ``(atlas_effects_webp_path, manifest_dict)`` for cluster constellation watermarks."""
    info = _load_tree_info()
    if not info:
        return None
    cache_dir: Path = info["cache_dir"]
    atlas_path = cache_dir / "atlas_effects.webp"
    manifest_path = cache_dir / "atlas_effects_manifest.json"
    if atlas_path.is_file() and manifest_path.is_file():
        try:
            return atlas_path, json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass

    lookup: dict[str, tuple[str, Any]] = info["effects_lookup"]
    needed = sorted({eff for _x, _y, eff in info["cluster_effects"] if eff in lookup})
    if not needed:
        return None

    with _atlas_lock:
        if atlas_path.is_file() and manifest_path.is_file():
            try:
                return atlas_path, json.loads(manifest_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                pass
        try:
            cols = max(1, math.ceil(math.sqrt(len(needed))))
            rows = max(1, math.ceil(len(needed) / cols))
            sheet = Image.new("RGBA", (cols * EFFECT_TILE_SIZE, rows * EFFECT_TILE_SIZE), (0, 0, 0, 0))
            eff_index: dict[str, int] = {}

            by_file: dict[str, list[tuple[int, str, Any]]] = {}
            for idx, eff_name in enumerate(needed):
                fname, coord = lookup[eff_name]
                eff_index[eff_name] = idx
                by_file.setdefault(fname, []).append((idx, eff_name, coord))

            for fname, items in by_file.items():
                raw = _decompress_dds(info["tree_dir"] / fname)
                meta = _parse_dds_meta(raw)
                for idx, _eff_name, coord in items:
                    slice_idx, crop = _unpack_coord(coord)
                    tile = _decode_slice_from_raw(raw, meta, slice_idx, crop)
                    if tile.width != EFFECT_TILE_SIZE or tile.height != EFFECT_TILE_SIZE:
                        tile = tile.resize((EFFECT_TILE_SIZE, EFFECT_TILE_SIZE), Image.Resampling.LANCZOS)
                    tx = (idx % cols) * EFFECT_TILE_SIZE
                    ty = (idx // cols) * EFFECT_TILE_SIZE
                    sheet.paste(tile, (tx, ty))

            cache_dir.mkdir(parents=True, exist_ok=True)
            manifest = {
                "tile_size": EFFECT_TILE_SIZE,
                "cols": cols,
                "count": len(needed),
                "effects": eff_index,
            }
            sheet.save(atlas_path, format="WEBP", quality=82, method=4)
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            return atlas_path, manifest
        except Exception as exc:
            logger.warning("Failed to build PoB2 cluster effects atlas: %s", exc)
            return None


def get_tree_visuals(
    active_class: str,
    active_asc: str,
    allowed_ascendancies: set[str] | None = None,
) -> dict[str, Any]:
    """Return official PoE 2 tree art metadata, node icon indices, cluster watermarks, and curved edge arcs."""
    info = _load_tree_info()
    if not info:
        return {"art": {"available": False}, "node_icons": {}, "edge_arcs": {}}

    active_manifest: dict[str, Any] = {}
    manifest_path = info["cache_dir"] / "atlas_active_manifest.json"
    if manifest_path.is_file():
        try:
            active_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            active_manifest = {}
    if not active_manifest:
        built = ensure_skill_atlas("active")
        if built:
            active_manifest = built[1]
            # Warm disabled atlas right alongside so unallocated icons display accurately
            ensure_skill_atlas("disabled")

    effects_manifest: dict[str, Any] = {}
    eff_built = ensure_effects_atlas()
    if eff_built:
        effects_manifest = eff_built[1]
    eff_map: dict[str, int] = effects_manifest.get("effects") or {}
    effects_list: list[list[int]] = []
    for ex, ey, ename in info["cluster_effects"]:
        eidx = eff_map.get(ename)
        if eidx is not None:
            effects_list.append([round(ex), round(ey), eidx])

    icons_map: dict[str, int] = active_manifest.get("icons") or {}
    node_icon_idx: dict[str, int] = {}
    for nid, icon_path in info["node_icons"].items():
        idx = icons_map.get(icon_path)
        if idx is not None:
            node_icon_idx[nid] = idx

    cls_key = (active_class or "").strip().lower()
    asc_key = (active_asc or "").strip().lower()
    cls_art = info["classes_art"].get(cls_key)
    asc_art = info["ascendancies_art"].get(asc_key)

    center: dict[str, Any] | None = None
    if cls_art:
        portrait = asc_art["image"] if asc_art else cls_art["image"]
        start_angle = 0.0
        start_id = info["class_starts"].get(cls_key)
        if start_id and start_id in info["node_pos"]:
            sx, sy = info["node_pos"][start_id]
            start_angle = round(math.pi / 2.0 + math.atan2(sy - cls_art["y"], sx - cls_art["x"]), 4)
        center = {
            "portrait": portrait,
            "bg": "BGTree",
            "active": "BGTreeActive",
            "x": cls_art["x"],
            "y": cls_art["y"],
            "w": cls_art["w"],
            "h": cls_art["h"],
            "bg_w": cls_art["bg_w"],
            "bg_h": cls_art["bg_h"],
            "active_w": cls_art["active_w"],
            "active_h": cls_art["active_h"],
            "start_angle": start_angle,
        }
    else:
        center = {
            "portrait": "",
            "bg": "BGTree",
            "active": "BGTreeActive",
            "x": 0.0,
            "y": 0.0,
            "w": 1500.0,
            "h": 1500.0,
            "bg_w": 2000.0,
            "bg_h": 2000.0,
            "active_w": 2000.0,
            "active_h": 2000.0,
            "start_angle": 0.0,
        }

    # Show all official ascendancy wheels around the outer rim (matching PoB2 / PoE 2).
    asc_list: list[dict[str, Any]] = []
    for key, entry in info["ascendancies_art"].items():
        if allowed_ascendancies and key not in allowed_ascendancies:
            continue
        if entry["image"] in info["bg_lookup"]:
            asc_list.append(entry)

    frames = [f for f in OFFICIAL_FRAME_NAMES if f in info["frame_lookup"]]

    return {
        "art": {
            "available": bool(icons_map) and bool(frames),
            "version": info["version"],
            "tile_size": int(active_manifest.get("tile_size") or ATLAS_TILE_SIZE),
            "atlas_cols": int(active_manifest.get("cols") or 1),
            "effects_tile_size": int(effects_manifest.get("tile_size") or EFFECT_TILE_SIZE),
            "effects_cols": int(effects_manifest.get("cols") or 1),
            "effects": effects_list,
            "center": center,
            "ascendancies": asc_list,
            "frames": frames,
        },
        "node_icons": node_icon_idx,
        "edge_arcs": info["edge_arcs"],
    }

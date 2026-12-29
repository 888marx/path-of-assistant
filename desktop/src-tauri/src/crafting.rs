use axum::body::Body;
use axum::extract::{Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::UNIX_EPOCH;
use tokio::sync::RwLock;

const SKIP_BASE_FILES: &[&str] = &[
    "coin.lua",
    "fishing.lua",
    "incursionlimb.lua",
    "flask.lua",
    "jewel.lua",
];

const WEIGHT_NOTE: &str = "Equal-weight eligible pool from local PoB2 data";

const OMENS_CATALOG: &[(&str, &str, &str, &str)] = &[
    (
        "omen_sinistral_exaltation",
        "Omen of Sinistral Exaltation",
        "exalt",
        "Forces Exalted Orb to add a Prefix.",
    ),
    (
        "omen_dextral_exaltation",
        "Omen of Dextral Exaltation",
        "exalt",
        "Forces Exalted Orb to add a Suffix.",
    ),
    (
        "omen_greater_exaltation",
        "Omen of Greater Exaltation",
        "exalt",
        "Exalted Orb adds 2 modifiers (when space allows).",
    ),
    (
        "omen_homogenising_exaltation",
        "Omen of Homogenising Exaltation",
        "exalt",
        "Only rolls modifiers sharing a tag with an existing modifier on the item.",
    ),
    (
        "omen_whittling",
        "Omen of Whittling",
        "chaos",
        "Chaos Orb removes the lowest-iLvl non-fractured modifier.",
    ),
    (
        "omen_sinistral_erasure",
        "Omen of Sinistral Erasure",
        "chaos",
        "Chaos Orb removes a Prefix.",
    ),
    (
        "omen_dextral_erasure",
        "Omen of Dextral Erasure",
        "chaos",
        "Chaos Orb removes a Suffix.",
    ),
    (
        "omen_sinistral_annulment",
        "Omen of Sinistral Annulment",
        "annul",
        "Orb of Annulment removes a Prefix.",
    ),
    (
        "omen_dextral_annulment",
        "Omen of Dextral Annulment",
        "annul",
        "Orb of Annulment removes a Suffix.",
    ),
    (
        "omen_sinistral_necromancy",
        "Omen of Sinistral Necromancy",
        "desecrate",
        "Desecrate forces a Prefix.",
    ),
    (
        "omen_dextral_necromancy",
        "Omen of Dextral Necromancy",
        "desecrate",
        "Desecrate forces a Suffix.",
    ),
];

fn is_valid_omen(id: &str) -> bool {
    OMENS_CATALOG.iter().any(|(oid, _, _, _)| *oid == id)
}

fn omens_json() -> Value {
    Value::Array(
        OMENS_CATALOG
            .iter()
            .map(|(id, name, applies_to, effect)| {
                json!({
                    "id": id,
                    "name": name,
                    "applies_to": applies_to,
                    "effect": effect,
                })
            })
            .collect(),
    )
}

fn tier_min_ilvl(tier: &str) -> i64 {
    match tier {
        "greater" => 55,
        "perfect" => 70,
        _ => 1,
    }
}

fn slot_hint_for_base_type(base_type: &str) -> &'static str {
    match base_type.to_lowercase().as_str() {
        "bow" | "crossbow" | "dagger" | "claw" | "flail" | "one hand axe" | "one hand mace"
        | "one hand sword" | "sceptre" | "spear" | "staff" | "talisman" | "trap tool"
        | "traptool" | "two hand axe" | "two hand mace" | "two hand sword" | "wand"
        | "warstaff" => "Weapon 1",
        "quiver" | "focus" | "buckler" | "targe" | "tower shield" | "crest shield" | "shield" => {
            "Weapon 2"
        }
        "helmet" => "Helmet",
        "body armour" => "Body Armour",
        "gloves" => "Gloves",
        "boots" => "Boots",
        "amulet" => "Amulet",
        "belt" => "Belt",
        "ring" => "Ring 1",
        _ => "",
    }
}

struct CraftRegexes {
    entry: Regex,
    base_header: Regex,
    kv_string: Regex,
    kv_int: Regex,
    kv_table: Regex,
    quoted_str: Regex,
    int_tok: Regex,
    tag_true: Regex,
    base_name: Regex,
    base_type: Regex,
    base_tags: Regex,
    base_implicit: Regex,
    base_req: Regex,
    base_level: Regex,
    base_subtype: Regex,
    ess_name: Regex,
    ess_type: Regex,
    ess_tier: Regex,
    ess_mods: Regex,
    ess_mod_pair: Regex,
}

fn cre() -> &'static CraftRegexes {
    static RE: OnceLock<CraftRegexes> = OnceLock::new();
    RE.get_or_init(|| CraftRegexes {
        entry: Regex::new(r#"^\s*\["([^"]+)"\]\s*=\s*\{(.*)\}\s*,?\s*$"#).expect("entry"),
        base_header: Regex::new(r#"itemBases\["([^"]+)"\]\s*=\s*\{"#).expect("base_header"),
        kv_string: Regex::new(r#"\b([A-Za-z_]\w*)\s*=\s*"((?:\\.|[^"\\])*)""#).expect("kv_string"),
        kv_int: Regex::new(r#"\b([A-Za-z_]\w*)\s*=\s*(-?\d+)"#).expect("kv_int"),
        kv_table: Regex::new(r#"\b([A-Za-z_]\w*)\s*=\s*\{([^}]*)\}"#).expect("kv_table"),
        quoted_str: Regex::new(r#""((?:\\.|[^"\\])*)""#).expect("quoted_str"),
        int_tok: Regex::new(r"-?\d+").expect("int_tok"),
        tag_true: Regex::new(r"\b([A-Za-z0-9_]+)\s*=\s*true\b").expect("tag_true"),
        base_name: Regex::new(r#"\bname\s*=\s*"((?:\\.|[^"\\])*)""#).expect("base_name"),
        base_type: Regex::new(r#"\btype\s*=\s*"((?:\\.|[^"\\])*)""#).expect("base_type"),
        base_tags: Regex::new(r#"\btags\s*=\s*\{([^}]*)\}"#).expect("base_tags"),
        base_implicit: Regex::new(r#"\bimplicit\s*=\s*"((?:\\.|[^"\\])*)""#).expect("base_implicit"),
        base_req: Regex::new(r#"\breq\s*=\s*\{([^}]*)\}"#).expect("base_req"),
        base_level: Regex::new(r"\blevel\s*=\s*(\d+)").expect("base_level"),
        base_subtype: Regex::new(r#"\bsubType\s*=\s*"((?:\\.|[^"\\])*)""#).expect("base_subtype"),
        ess_name: Regex::new(r#"\bname\s*=\s*"((?:\\.|[^"\\])*)""#).expect("ess_name"),
        ess_type: Regex::new(r#"\btype\s*=\s*"((?:\\.|[^"\\])*)""#).expect("ess_type"),
        ess_tier: Regex::new(r"\btierLevel\s*=\s*(\d+)").expect("ess_tier"),
        ess_mods: Regex::new(r#"\bmods\s*=\s*\{([^}]*)\}"#).expect("ess_mods"),
        ess_mod_pair: Regex::new(r#"\["([^"]+)"\]\s*=\s*"([^"]+)""#).expect("ess_mod_pair"),
    })
}

fn unescape_lua_str(value: &str) -> String {
    value
        .replace("\\n", "\n")
        .replace("\\t", "\t")
        .replace("\\\"", "\"")
        .replace("\\\\", "\\")
}

fn norm_key(value: &str) -> String {
    value
        .trim()
        .to_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '_' && *c != '-')
        .collect()
}

fn extract_positional_strings(table_body: &str) -> Vec<String> {
    let bytes = table_body.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    let mut depth: usize = 0;
    let mut lines = Vec::new();

    while i < n {
        match bytes[i] {
            b'{' => {
                depth += 1;
                i += 1;
            }
            b'}' => {
                depth = depth.saturating_sub(1);
                i += 1;
            }
            b'"' if depth == 0 => {
                let mut j = i;
                while j > 0 && bytes[j - 1].is_ascii_whitespace() {
                    j -= 1;
                }
                let is_value = j > 0 && bytes[j - 1] == b'=';
                let start = i + 1;
                i += 1;
                while i < n {
                    if bytes[i] == b'\\' {
                        i += 2;
                        continue;
                    }
                    if bytes[i] == b'"' {
                        break;
                    }
                    i += 1;
                }
                if !is_value && start <= i && i <= n {
                    let s = unescape_lua_str(&table_body[start..i]);
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        lines.push(trimmed.to_string());
                    }
                }
                i += 1;
            }
            _ => i += 1,
        }
    }
    lines
}

fn split_top_level_strings(inner: &str) -> Vec<String> {
    cre()
        .quoted_str
        .captures_iter(inner)
        .filter_map(|c| c.get(1).map(|m| unescape_lua_str(m.as_str())))
        .collect()
}

fn split_top_level_ints(inner: &str) -> Vec<i64> {
    cre()
        .int_tok
        .find_iter(inner)
        .filter_map(|m| m.as_str().parse::<i64>().ok())
        .collect()
}

#[derive(Clone, Debug)]
struct CraftBase {
    id: String,
    name: String,
    base_type: String,
    sub_type: String,
    tags: Vec<String>,
    implicit: String,
    req_level: i64,
    slot_hint: String,
}

#[derive(Clone, Debug)]
struct CraftMod {
    id: String,
    mod_type: String,
    affix: String,
    lines: Vec<String>,
    text: String,
    level: i64,
    group: String,
    weight_keys: Vec<String>,
    weight_vals: Vec<i64>,
    mod_tags: Vec<String>,
    source: String,
}

#[derive(Clone, Debug)]
struct CraftEssence {
    id: String,
    name: String,
    ess_type: String,
    tier_level: i64,
    mods: HashMap<String, String>,
}

#[derive(Clone, Debug, Default)]
struct CraftingData {
    available: bool,
    bases: Vec<CraftBase>,
    bases_by_name: HashMap<String, CraftBase>,
    mods: HashMap<String, CraftMod>,
    exclusive_mods: HashMap<String, CraftMod>,
    essences: Vec<CraftEssence>,
}

fn parse_bases_lua(text: &str) -> Vec<CraftBase> {
    let re = cre();
    let matches: Vec<_> = re.base_header.captures_iter(text).collect();
    let mut bases = Vec::new();

    for (idx, cap) in matches.iter().enumerate() {
        let full = cap.get(0).unwrap();
        let base_id = cap.get(1).unwrap().as_str().to_string();
        let start = full.end();
        let end = matches
            .get(idx + 1)
            .map(|m| m.get(0).unwrap().start())
            .unwrap_or(text.len());
        let block = &text[start..end];

        let Some(name_m) = re.base_name.captures(block).and_then(|c| c.get(1)) else {
            continue;
        };
        let Some(type_m) = re.base_type.captures(block).and_then(|c| c.get(1)) else {
            continue;
        };

        let mut tags_set = HashSet::new();
        if let Some(tags_inner) = re.base_tags.captures(block).and_then(|c| c.get(1)) {
            for tcap in re.tag_true.captures_iter(tags_inner.as_str()) {
                if let Some(t) = tcap.get(1) {
                    tags_set.insert(t.as_str().to_string());
                }
            }
        }
        let mut tags: Vec<String> = tags_set.into_iter().collect();
        tags.sort();

        let implicit = re
            .base_implicit
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| unescape_lua_str(m.as_str()))
            .unwrap_or_default();

        let req_level = re
            .base_req
            .captures(block)
            .and_then(|c| c.get(1))
            .and_then(|inner| re.base_level.captures(inner.as_str()))
            .and_then(|c| c.get(1))
            .and_then(|m| m.as_str().parse::<i64>().ok())
            .unwrap_or(1);

        let sub_type = re
            .base_subtype
            .captures(block)
            .and_then(|c| c.get(1))
            .map(|m| unescape_lua_str(m.as_str()))
            .unwrap_or_default();

        let base_type = unescape_lua_str(type_m.as_str());
        let slot_hint = slot_hint_for_base_type(&base_type).to_string();

        bases.push(CraftBase {
            id: base_id,
            name: unescape_lua_str(name_m.as_str()),
            base_type,
            sub_type,
            tags,
            implicit,
            req_level,
            slot_hint,
        });
    }
    bases
}

fn parse_mods_lua(text: &str, source: &str) -> HashMap<String, CraftMod> {
    let re = cre();
    let mut mods = HashMap::new();

    for line in text.lines() {
        let Some(cap) = re.entry.captures(line) else {
            continue;
        };
        let mod_id = cap.get(1).unwrap().as_str().to_string();
        let body = cap.get(2).unwrap().as_str();

        let core = match body.find("tradeHashes") {
            Some(idx) => &body[..idx],
            None => body,
        };

        let lines = extract_positional_strings(core);
        if lines.is_empty() {
            continue;
        }

        let mut mod_type = String::new();
        let mut group = mod_id.clone();
        let mut affix = String::new();
        for kv in re.kv_string.captures_iter(core) {
            let k = kv.get(1).unwrap().as_str();
            let v = unescape_lua_str(kv.get(2).unwrap().as_str());
            match k {
                "type" => mod_type = v,
                "group" => group = v,
                "affix" => affix = v,
                _ => {}
            }
        }

        let mut level: i64 = 1;
        for kv in re.kv_int.captures_iter(core) {
            if kv.get(1).unwrap().as_str() == "level" {
                if let Ok(v) = kv.get(2).unwrap().as_str().parse::<i64>() {
                    level = v;
                }
            }
        }

        let mut weight_keys = Vec::new();
        let mut weight_vals = Vec::new();
        let mut mod_tags = Vec::new();
        for kv in re.kv_table.captures_iter(core) {
            let k = kv.get(1).unwrap().as_str();
            let inner = kv.get(2).unwrap().as_str();
            match k {
                "weightKey" => weight_keys = split_top_level_strings(inner),
                "weightVal" => weight_vals = split_top_level_ints(inner),
                "modTags" => mod_tags = split_top_level_strings(inner),
                _ => {}
            }
        }

        mods.insert(
            mod_id.clone(),
            CraftMod {
                id: mod_id,
                mod_type,
                affix,
                text: lines.join("\n"),
                lines,
                level,
                group,
                weight_keys,
                weight_vals,
                mod_tags,
                source: source.to_string(),
            },
        );
    }

    mods
}

fn parse_essences_lua(text: &str) -> Vec<CraftEssence> {
    let re = cre();
    let mut essences = Vec::new();

    for line in text.lines() {
        let Some(cap) = re.entry.captures(line) else {
            continue;
        };
        let ess_id = cap.get(1).unwrap().as_str().to_string();
        let body = cap.get(2).unwrap().as_str();

        let Some(name_m) = re.ess_name.captures(body).and_then(|c| c.get(1)) else {
            continue;
        };
        let Some(mods_inner) = re.ess_mods.captures(body).and_then(|c| c.get(1)) else {
            continue;
        };

        let mut base_mods = HashMap::new();
        for pair in re.ess_mod_pair.captures_iter(mods_inner.as_str()) {
            base_mods.insert(
                pair.get(1).unwrap().as_str().to_string(),
                pair.get(2).unwrap().as_str().to_string(),
            );
        }
        if base_mods.is_empty() {
            continue;
        }

        let ess_type = re
            .ess_type
            .captures(body)
            .and_then(|c| c.get(1))
            .map(|m| unescape_lua_str(m.as_str()))
            .unwrap_or_default();
        let tier_level = re
            .ess_tier
            .captures(body)
            .and_then(|c| c.get(1))
            .and_then(|m| m.as_str().parse::<i64>().ok())
            .unwrap_or(1);

        essences.push(CraftEssence {
            id: ess_id,
            name: unescape_lua_str(name_m.as_str()),
            ess_type,
            tier_level,
            mods: base_mods,
        });
    }

    essences
}

fn load_crafting_data_from_dir(data_dir: &Path) -> CraftingData {
    if !data_dir.is_dir() {
        return CraftingData::default();
    }

    let mut all_bases = Vec::new();
    let bases_dir = data_dir.join("Bases");
    if bases_dir.is_dir() {
        if let Ok(entries) = std::fs::read_dir(&bases_dir) {
            let mut paths: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.extension()
                        .and_then(|e| e.to_str())
                        .map(|e| e.eq_ignore_ascii_case("lua"))
                        .unwrap_or(false)
                })
                .collect();
            paths.sort();

            for path in paths {
                let fname = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .to_lowercase();
                if SKIP_BASE_FILES.contains(&fname.as_str()) {
                    continue;
                }
                if let Ok(bytes) = std::fs::read(&path) {
                    let content = String::from_utf8_lossy(&bytes);
                    all_bases.extend(parse_bases_lua(&content));
                }
            }
        }
    }

    let mut bases_by_name = HashMap::new();
    let mut unique_bases = Vec::new();
    for base in all_bases {
        let key = base.name.trim().to_lowercase();
        if bases_by_name.contains_key(&key) {
            continue;
        }
        bases_by_name.insert(key, base.clone());
        unique_bases.push(base);
    }
    unique_bases.sort_by(|a, b| {
        a.base_type
            .to_lowercase()
            .cmp(&b.base_type.to_lowercase())
            .then_with(|| a.req_level.cmp(&b.req_level))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    let mod_item_path = data_dir.join("ModItem.lua");
    let mods = std::fs::read(&mod_item_path)
        .map(|b| parse_mods_lua(&String::from_utf8_lossy(&b), "item"))
        .unwrap_or_default();

    let mod_excl_path = data_dir.join("ModItemExclusive.lua");
    let exclusive_mods = std::fs::read(&mod_excl_path)
        .map(|b| parse_mods_lua(&String::from_utf8_lossy(&b), "exclusive"))
        .unwrap_or_default();

    let essence_path = data_dir.join("Essence.lua");
    let essences = std::fs::read(&essence_path)
        .map(|b| parse_essences_lua(&String::from_utf8_lossy(&b)))
        .unwrap_or_default();

    let available = !unique_bases.is_empty() && !mods.is_empty();
    CraftingData {
        available,
        bases: unique_bases,
        bases_by_name,
        mods,
        exclusive_mods,
        essences,
    }
}

fn is_valid_pob2_dir(path: &Path) -> bool {
    let base_ok = path.join("Launch.lua").is_file()
        && path.join("Modules").is_dir()
        && path.join("Data").is_dir();
    if !base_ok {
        return false;
    }
    if cfg!(windows) {
        return path.join("lua51.dll").is_file();
    }
    true
}

fn configured_pob2_dir(app_data_dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(app_data_dir.join("app_settings.json")).ok()?;
    let val: Value = serde_json::from_str(&text).ok()?;
    val.get("pob2_install_dir")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn find_pob2_install(app_data_dir: &Path) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(custom) = configured_pob2_dir(app_data_dir) {
        candidates.push(PathBuf::from(custom));
    }
    if let Ok(env_dir) = std::env::var("POB2_INSTALL_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }

    if cfg!(windows) {
        for (env_name, sub) in [
            ("APPDATA", "Path of Building Community (PoE2)"),
            ("LOCALAPPDATA", "Programs/Path of Building Community (PoE2)"),
            ("PROGRAMDATA", "Path of Building Community (PoE2)"),
            ("PROGRAMFILES", "Path of Building Community (PoE2)"),
        ] {
            if let Ok(base) = std::env::var(env_name) {
                if !base.is_empty() {
                    candidates.push(PathBuf::from(base).join(sub));
                }
            }
        }
    }

    candidates.into_iter().find(|p| is_valid_pob2_dir(p))
}

fn installed_pob2_stamp(install: Option<&Path>) -> String {
    let Some(dir) = install else {
        return String::new();
    };
    let mut parts = Vec::with_capacity(4);
    parts.push(dir.to_string_lossy().into_owned());
    for name in ["manifest.xml", "changelog.txt", "Launch.lua"] {
        let token = std::fs::metadata(dir.join(name))
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos().to_string())
            .unwrap_or_default();
        parts.push(token);
    }
    parts.join("|")
}

#[derive(Default)]
struct CachedCraftData {
    loaded: bool,
    stamp: String,
    data: Arc<CraftingData>,
}

#[derive(Clone)]
pub struct CraftingState {
    data_dir: PathBuf,
    cache: Arc<RwLock<CachedCraftData>>,
}

impl CraftingState {
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            cache: Arc::new(RwLock::new(CachedCraftData::default())),
        }
    }

    async fn get_data(&self) -> Arc<CraftingData> {
        let install = find_pob2_install(&self.data_dir);
        let stamp = installed_pob2_stamp(install.as_deref());

        {
            let guard = self.cache.read().await;
            if guard.loaded && guard.stamp == stamp {
                return guard.data.clone();
            }
        }

        let install_clone = install.clone();
        let loaded = tokio::task::spawn_blocking(move || match install_clone {
            Some(dir) => load_crafting_data_from_dir(&dir.join("Data")),
            None => CraftingData::default(),
        })
        .await
        .unwrap_or_default();

        let arc = Arc::new(loaded);
        let mut guard = self.cache.write().await;
        guard.loaded = true;
        guard.stamp = stamp;
        guard.data = arc.clone();
        arc
    }
}

fn mod_weight_for_base(m: &CraftMod, base_tags: &HashSet<&str>) -> i64 {
    for (k, v) in m.weight_keys.iter().zip(m.weight_vals.iter()) {
        if base_tags.contains(k.as_str()) {
            return *v;
        }
    }
    0
}

fn public_mod_json(m: &CraftMod, tier: Option<usize>, weight: i64) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("id".to_string(), json!(m.id));
    obj.insert("type".to_string(), json!(m.mod_type));
    obj.insert("affix".to_string(), json!(m.affix));
    obj.insert("text".to_string(), json!(m.text));
    obj.insert("lines".to_string(), json!(m.lines));
    obj.insert("level".to_string(), json!(m.level));
    obj.insert("group".to_string(), json!(m.group));
    obj.insert("mod_tags".to_string(), json!(m.mod_tags));
    obj.insert("weight".to_string(), json!(weight));
    obj.insert("source".to_string(), json!(m.source));
    if let Some(t) = tier {
        obj.insert("tier".to_string(), json!(t));
    }
    Value::Object(obj)
}

fn group_mods_json(mods: Vec<(&CraftMod, i64)>) -> Vec<Value> {
    let mut buckets: HashMap<&str, Vec<(&CraftMod, i64)>> = HashMap::new();
    for (m, w) in mods {
        buckets.entry(m.group.as_str()).or_default().push((m, w));
    }

    let mut groups: Vec<(String, Value)> = Vec::new();
    for (group_name, mut entries) in buckets {
        entries.sort_by(|a, b| b.0.level.cmp(&a.0.level).then_with(|| b.0.id.cmp(&a.0.id)));
        let tiers: Vec<Value> = entries
            .iter()
            .enumerate()
            .map(|(idx, (m, w))| public_mod_json(m, Some(idx + 1), *w))
            .collect();
        let top = &entries[0].0;
        groups.push((
            group_name.to_lowercase(),
            json!({
                "group": group_name,
                "type": top.mod_type,
                "mod_tags": top.mod_tags,
                "top_text": top.text,
                "max_level": top.level,
                "tiers": tiers,
            }),
        ));
    }
    groups.sort_by(|a, b| a.0.cmp(&b.0));
    groups.into_iter().map(|(_, v)| v).collect()
}

fn find_essence_mod_id<'a>(ess: &'a CraftEssence, base_type: &str) -> Option<&'a str> {
    if let Some(id) = ess.mods.get(base_type) {
        return Some(id.as_str());
    }
    let target = norm_key(base_type);
    for (k, v) in &ess.mods {
        if norm_key(k) == target {
            return Some(v.as_str());
        }
    }
    None
}

fn resolve_essence_mod_json(
    mod_id: &str,
    item_mods: &HashMap<String, CraftMod>,
    excl_mods: &HashMap<String, CraftMod>,
) -> Option<Value> {
    let m = item_mods.get(mod_id).or_else(|| excl_mods.get(mod_id))?;
    let mut resolved = m.clone();
    if resolved.mod_type != "Prefix" && resolved.mod_type != "Suffix" {
        resolved.mod_type = if mod_id.contains("Prefix") {
            "Prefix".to_string()
        } else {
            "Suffix".to_string()
        };
    }
    Some(public_mod_json(&resolved, Some(1), 1))
}

fn list_craft_bases(data: &CraftingData) -> Value {
    if !data.available {
        return json!({
            "available": false,
            "bases": [],
            "message": "Path of Building 2 data was not found. Install PoB2 to use offline crafting.",
        });
    }
    let bases: Vec<Value> = data
        .bases
        .iter()
        .map(|b| {
            json!({
                "id": b.id,
                "name": b.name,
                "type": b.base_type,
                "sub_type": b.sub_type,
                "implicit": b.implicit,
                "req_level": b.req_level,
                "slot_hint": b.slot_hint,
            })
        })
        .collect();
    json!({
        "available": true,
        "bases": bases,
    })
}

fn get_mod_pool(data: &CraftingData, base_name: &str, ilvl: i64) -> Value {
    if !data.available {
        return json!({
            "available": false,
            "base": Value::Null,
            "ilvl": ilvl,
            "prefixes": [],
            "suffixes": [],
            "essences": [],
            "omens": omens_json(),
            "weight_note": WEIGHT_NOTE,
            "message": "Path of Building 2 data was not found.",
        });
    }

    let ilvl = ilvl.clamp(1, 100);
    let Some(base) = data.bases_by_name.get(&base_name.trim().to_lowercase()) else {
        return json!({
            "available": true,
            "base": Value::Null,
            "ilvl": ilvl,
            "prefixes": [],
            "suffixes": [],
            "essences": [],
            "omens": omens_json(),
            "weight_note": WEIGHT_NOTE,
            "message": format!("Base '{}' was not found in PoB2 data.", base_name),
        });
    };

    let base_tags: HashSet<&str> = base.tags.iter().map(|s| s.as_str()).collect();
    let mut prefixes_raw = Vec::new();
    let mut suffixes_raw = Vec::new();
    for m in data.mods.values() {
        if (m.mod_type != "Prefix" && m.mod_type != "Suffix") || m.level > ilvl {
            continue;
        }
        let weight = mod_weight_for_base(m, &base_tags);
        if weight <= 0 {
            continue;
        }
        if m.mod_type == "Prefix" {
            prefixes_raw.push((m, weight));
        } else {
            suffixes_raw.push((m, weight));
        }
    }

    let prefixes = group_mods_json(prefixes_raw);
    let suffixes = group_mods_json(suffixes_raw);

    let mut essences_out: Vec<(i64, String, Value)> = Vec::new();
    for ess in &data.essences {
        let Some(mod_id) = find_essence_mod_id(ess, &base.base_type) else {
            continue;
        };
        let Some(resolved) =
            resolve_essence_mod_json(mod_id, &data.mods, &data.exclusive_mods)
        else {
            continue;
        };
        essences_out.push((
            ess.tier_level,
            ess.name.to_lowercase(),
            json!({
                "id": ess.id,
                "name": ess.name,
                "type": ess.ess_type,
                "tier_level": ess.tier_level,
                "mod_id": mod_id,
                "mod": resolved,
            }),
        ));
    }
    essences_out.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let essences: Vec<Value> = essences_out.into_iter().map(|(_, _, v)| v).collect();

    json!({
        "available": true,
        "base": {
            "id": base.id,
            "name": base.name,
            "type": base.base_type,
            "sub_type": base.sub_type,
            "tags": base.tags,
            "implicit": base.implicit,
            "req_level": base.req_level,
            "slot_hint": base.slot_hint,
        },
        "ilvl": ilvl,
        "prefixes": prefixes,
        "suffixes": suffixes,
        "essences": essences,
        "omens": omens_json(),
        "weight_note": WEIGHT_NOTE,
    })
}

fn flat_eligible_mods(pool: &Value) -> (Vec<Value>, Vec<Value>) {
    let flatten = |key: &str| -> Vec<Value> {
        pool.get(key)
            .and_then(|v| v.as_array())
            .map(|groups| {
                groups
                    .iter()
                    .filter_map(|g| g.get("tiers").and_then(|t| t.as_array()))
                    .flat_map(|t| t.iter().cloned())
                    .collect()
            })
            .unwrap_or_default()
    };
    (flatten("prefixes"), flatten("suffixes"))
}

fn val_to_i64(v: Option<&Value>, default: i64) -> i64 {
    match v {
        Some(Value::Number(n)) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)).unwrap_or(default),
        Some(Value::String(s)) => s.parse::<i64>().unwrap_or(default),
        _ => default,
    }
}

fn normalize_state(raw: &Value) -> Value {
    let mut s = raw.as_object().cloned().unwrap_or_default();
    if !s.contains_key("base_name") {
        s.insert("base_name".to_string(), json!(""));
    }
    let ilvl = val_to_i64(s.get("ilvl"), 82).clamp(1, 100);
    s.insert("ilvl".to_string(), json!(ilvl));
    let quality = val_to_i64(s.get("quality"), 20).clamp(0, 30);
    s.insert("quality".to_string(), json!(quality));
    let rarity = s
        .get("rarity")
        .and_then(|v| v.as_str())
        .unwrap_or("normal")
        .to_lowercase();
    let rarity = match rarity.as_str() {
        "normal" | "magic" | "rare" => rarity,
        _ => "normal".to_string(),
    };
    s.insert("rarity".to_string(), json!(rarity));
    for key in ["prefixes", "suffixes", "fractured_ids", "history"] {
        if !matches!(s.get(key), Some(Value::Array(_))) {
            s.insert(key.to_string(), json!([]));
        }
    }
    Value::Object(s)
}

fn state_str(s: &Value, key: &str) -> String {
    s.get(key).and_then(|v| v.as_str()).unwrap_or("").to_string()
}

fn state_i64(s: &Value, key: &str, default: i64) -> i64 {
    val_to_i64(s.get(key), default)
}

fn side_len(s: &Value, key: &str) -> usize {
    s.get(key).and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0)
}

fn max_affixes_per_side(rarity: &str) -> usize {
    match rarity {
        "normal" => 0,
        "magic" => 1,
        _ => 3,
    }
}

fn existing_groups(s: &Value) -> HashSet<String> {
    let mut set = HashSet::new();
    for key in ["prefixes", "suffixes"] {
        if let Some(arr) = s.get(key).and_then(|v| v.as_array()) {
            for m in arr {
                if let Some(g) = m.get("group").and_then(|v| v.as_str()) {
                    if !g.is_empty() {
                        set.insert(g.to_string());
                    }
                }
            }
        }
    }
    set
}

fn existing_mod_tags(s: &Value) -> HashSet<String> {
    let mut set = HashSet::new();
    for key in ["prefixes", "suffixes"] {
        if let Some(arr) = s.get(key).and_then(|v| v.as_array()) {
            for m in arr {
                if let Some(tags) = m.get("mod_tags").and_then(|v| v.as_array()) {
                    for t in tags {
                        if let Some(ts) = t.as_str() {
                            set.insert(ts.to_string());
                        }
                    }
                }
            }
        }
    }
    set
}

fn filter_candidates(
    pool: &Value,
    s: &Value,
    action: &str,
    tier: &str,
    omens: &HashSet<&str>,
    min_ilvl: i64,
) -> Vec<Value> {
    let (prefixes, suffixes) = flat_eligible_mods(pool);
    let used_groups = existing_groups(s);
    let rarity = state_str(s, "rarity");

    let max_side = match action {
        "transmute" => 1,
        "alchemy" | "regal" => 3,
        _ => max_affixes_per_side(&rarity),
    };

    let mut can_p = side_len(s, "prefixes") < max_side;
    let mut can_s = side_len(s, "suffixes") < max_side;

    if action == "exalt" {
        if omens.contains("omen_sinistral_exaltation") && !omens.contains("omen_dextral_exaltation")
        {
            can_s = false;
        } else if omens.contains("omen_dextral_exaltation")
            && !omens.contains("omen_sinistral_exaltation")
        {
            can_p = false;
        }
    } else if action == "desecrate" {
        if omens.contains("omen_sinistral_necromancy") && !omens.contains("omen_dextral_necromancy")
        {
            can_s = false;
        } else if omens.contains("omen_dextral_necromancy")
            && !omens.contains("omen_sinistral_necromancy")
        {
            can_p = false;
        }
    }

    let mut candidates = Vec::new();
    let keep = |m: &Value| -> bool {
        let g = m.get("group").and_then(|v| v.as_str()).unwrap_or("");
        !used_groups.contains(g)
    };
    if can_p {
        candidates.extend(prefixes.into_iter().filter(keep));
    }
    if can_s {
        candidates.extend(suffixes.into_iter().filter(keep));
    }

    if action == "exalt" && omens.contains("omen_homogenising_exaltation") {
        let item_tags = existing_mod_tags(s);
        if !item_tags.is_empty() {
            let tagged: Vec<Value> = candidates
                .iter()
                .filter(|m| {
                    m.get("mod_tags")
                        .and_then(|v| v.as_array())
                        .map(|tags| {
                            tags.iter()
                                .filter_map(|t| t.as_str())
                                .any(|t| item_tags.contains(t))
                        })
                        .unwrap_or(false)
                })
                .cloned()
                .collect();
            if !tagged.is_empty() {
                candidates = tagged;
            }
        }
    }

    let floor = min_ilvl.max(1).max(tier_min_ilvl(tier));
    if floor > 1 {
        let floored: Vec<Value> = candidates
            .iter()
            .filter(|m| val_to_i64(m.get("level"), 1) >= floor)
            .cloned()
            .collect();
        if !floored.is_empty() {
            candidates = floored;
        }
    }

    candidates
}

fn weighted_choice(candidates: &[Value], rng: &mut fastrand::Rng) -> Value {
    let total: u64 = candidates
        .iter()
        .map(|m| val_to_i64(m.get("weight"), 1).max(1) as u64)
        .sum();
    let mut pick = rng.u64(0..total.max(1));
    for m in candidates {
        let w = val_to_i64(m.get("weight"), 1).max(1) as u64;
        if pick < w {
            return m.clone();
        }
        pick -= w;
    }
    candidates[candidates.len() - 1].clone()
}

fn add_affix(s: &mut Value, m: Value) {
    let key = if m.get("type").and_then(|v| v.as_str()) == Some("Prefix") {
        "prefixes"
    } else {
        "suffixes"
    };
    if let Some(arr) = s.get_mut(key).and_then(|v| v.as_array_mut()) {
        arr.push(m);
    }
}

fn fractured_set(s: &Value) -> HashSet<String> {
    s.get("fractured_ids")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|x| x.to_string()))
                .collect()
        })
        .unwrap_or_default()
}

fn removable_mods(s: &Value, side: Option<&str>) -> Vec<Value> {
    let frac = fractured_set(s);
    let mut out = Vec::new();
    let collect = |key: &str, out: &mut Vec<Value>| {
        if let Some(arr) = s.get(key).and_then(|v| v.as_array()) {
            for m in arr {
                let id = m.get("id").and_then(|v| v.as_str()).unwrap_or("");
                if !frac.contains(id) {
                    out.push(m.clone());
                }
            }
        }
    };
    if matches!(side, None | Some("Prefix")) {
        collect("prefixes", &mut out);
    }
    if matches!(side, None | Some("Suffix")) {
        collect("suffixes", &mut out);
    }
    out
}

fn remove_mod_by_id(s: &mut Value, mod_id: &str) -> Option<Value> {
    for key in ["prefixes", "suffixes"] {
        if let Some(arr) = s.get_mut(key).and_then(|v| v.as_array_mut()) {
            if let Some(idx) = arr
                .iter()
                .position(|m| m.get("id").and_then(|v| v.as_str()) == Some(mod_id))
            {
                return Some(arr.remove(idx));
            }
        }
    }
    None
}

fn push_log(s: &mut Value, msg: &str) {
    if let Some(arr) = s.get_mut("history").and_then(|v| v.as_array_mut()) {
        arr.push(json!(msg));
        if arr.len() > 40 {
            let drain = arr.len() - 40;
            arr.drain(0..drain);
        }
    }
}

fn fmt_mod_short(m: &Value) -> String {
    let tier = match m.get("tier").and_then(|v| v.as_i64()) {
        Some(t) if t > 0 => format!("T{t} "),
        _ => String::new(),
    };
    let text = m
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .replace('\n', " / ");
    let side = m
        .get("type")
        .and_then(|v| v.as_str())
        .and_then(|t| t.chars().next())
        .unwrap_or('?');
    format!("[{tier}{side}] {text}")
}

fn apply_craft_step(
    data: &CraftingData,
    raw_state: &Value,
    action: &str,
    tier: &str,
    omens: &[String],
    essence_id: Option<&str>,
    mod_id: Option<&str>,
    rng: &mut fastrand::Rng,
) -> Value {
    let mut s = normalize_state(raw_state);
    let action = action.trim().to_lowercase();
    let tier = match tier.trim().to_lowercase().as_str() {
        "greater" => "greater",
        "perfect" => "perfect",
        _ => "normal",
    };
    let active_omens: HashSet<&str> = omens
        .iter()
        .map(|o| o.as_str())
        .filter(|o| is_valid_omen(o))
        .collect();

    if action == "reset" {
        s["rarity"] = json!("normal");
        s["prefixes"] = json!([]);
        s["suffixes"] = json!([]);
        s["fractured_ids"] = json!([]);
        s["history"] = json!(["Reset item to Normal."]);
        return json!({ "ok": true, "state": s, "message": "Item reset to Normal." });
    }

    let pool = get_mod_pool(data, &state_str(&s, "base_name"), state_i64(&s, "ilvl", 82));
    if pool.get("available").and_then(|v| v.as_bool()) != Some(true)
        || pool.get("base").map(|v| v.is_null()).unwrap_or(true)
    {
        let msg = pool
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("Mod pool is unavailable for this base.");
        return json!({ "ok": false, "state": s, "message": msg });
    }

    let (all_p, all_s) = flat_eligible_mods(&pool);
    let mut mods_by_id = HashMap::new();
    for m in all_p.into_iter().chain(all_s.into_iter()) {
        if let Some(id) = m.get("id").and_then(|v| v.as_str()) {
            mods_by_id.insert(id.to_string(), m);
        }
    }

    match action.as_str() {
        "add_mod" => {
            let Some(mid) = mod_id else {
                return json!({ "ok": false, "state": s, "message": "No modifier id provided." });
            };
            let Some(m) = mods_by_id.get(mid) else {
                return json!({ "ok": false, "state": s, "message": format!("Modifier '{mid}' is not eligible on this base/iLvl.") });
            };
            let grp = m.get("group").and_then(|v| v.as_str()).unwrap_or("");
            if existing_groups(&s).contains(grp) {
                return json!({ "ok": false, "state": s, "message": format!("Group '{grp}' is already on the item.") });
            }
            let mtype = m.get("type").and_then(|v| v.as_str()).unwrap_or("Suffix");
            let side_key = if mtype == "Prefix" { "prefixes" } else { "suffixes" };
            let rarity = state_str(&s, "rarity");
            if rarity == "normal" || (rarity == "magic" && side_len(&s, side_key) >= 1) {
                s["rarity"] = json!("rare");
            }
            if side_len(&s, side_key) >= 3 {
                return json!({ "ok": false, "state": s, "message": format!("No open {mtype} slots (3/3).") });
            }
            add_affix(&mut s, m.clone());
            let msg = format!("Added {}", fmt_mod_short(m));
            push_log(&mut s, &msg);
            json!({ "ok": true, "state": s, "message": msg })
        }
        "remove_mod" => {
            let Some(mid) = mod_id else {
                return json!({ "ok": false, "state": s, "message": "No modifier id provided." });
            };
            if fractured_set(&s).contains(mid) {
                return json!({ "ok": false, "state": s, "message": "Cannot remove a fractured modifier." });
            }
            let Some(removed) = remove_mod_by_id(&mut s, mid) else {
                return json!({ "ok": false, "state": s, "message": "Modifier not found on item." });
            };
            if side_len(&s, "prefixes") == 0 && side_len(&s, "suffixes") == 0 {
                s["rarity"] = json!("normal");
            }
            let msg = format!("Removed {}", fmt_mod_short(&removed));
            push_log(&mut s, &msg);
            json!({ "ok": true, "state": s, "message": msg })
        }
        "transmute" => {
            if state_str(&s, "rarity") != "normal" {
                return json!({ "ok": false, "state": s, "message": "Orb of Transmutation requires a Normal item." });
            }
            s["rarity"] = json!("magic");
            let cands = filter_candidates(&pool, &s, "transmute", tier, &active_omens, 1);
            if cands.is_empty() {
                return json!({ "ok": false, "state": s, "message": "No eligible modifiers to roll." });
            }
            let added = weighted_choice(&cands, rng);
            add_affix(&mut s, added.clone());
            let msg = format!("Transmute ({tier}): added {}", fmt_mod_short(&added));
            push_log(&mut s, &msg);
            json!({ "ok": true, "state": s, "message": msg })
        }
        "augment" => {
            if state_str(&s, "rarity") != "magic" {
                return json!({ "ok": false, "state": s, "message": "Orb of Augmentation requires a Magic item." });
            }
            if side_len(&s, "prefixes") >= 1 && side_len(&s, "suffixes") >= 1 {
                return json!({ "ok": false, "state": s, "message": "Magic item already has 1 Prefix and 1 Suffix." });
            }
            let cands = filter_candidates(&pool, &s, "augment", tier, &active_omens, 1);
            if cands.is_empty() {
                return json!({ "ok": false, "state": s, "message": "No eligible modifiers to add." });
            }
            let added = weighted_choice(&cands, rng);
            add_affix(&mut s, added.clone());
            let msg = format!("Augment ({tier}): added {}", fmt_mod_short(&added));
            push_log(&mut s, &msg);
            json!({ "ok": true, "state": s, "message": msg })
        }
        "regal" => {
            if state_str(&s, "rarity") != "magic" {
                return json!({ "ok": false, "state": s, "message": "Regal Orb requires a Magic item." });
            }
            s["rarity"] = json!("rare");
            let cands = filter_candidates(&pool, &s, "regal", tier, &active_omens, 1);
            if cands.is_empty() {
                return json!({ "ok": false, "state": s, "message": "No eligible modifiers to roll." });
            }
            let added = weighted_choice(&cands, rng);
            add_affix(&mut s, added.clone());
            let msg = format!("Regal ({tier}): upgraded to Rare, added {}", fmt_mod_short(&added));
            push_log(&mut s, &msg);
            json!({ "ok": true, "state": s, "message": msg })
        }
        "alchemy" => {
            if state_str(&s, "rarity") != "normal" {
                return json!({ "ok": false, "state": s, "message": "Orb of Alchemy requires a Normal item." });
            }
            s["rarity"] = json!("rare");
            let target_count = [4usize, 4, 5, 6][rng.usize(0..4)];
            let mut rolled = 0usize;
            for _ in 0..target_count {
                let cands = filter_candidates(&pool, &s, "alchemy", tier, &active_omens, 1);
                if cands.is_empty() {
                    break;
                }
                let pick = weighted_choice(&cands, rng);
                add_affix(&mut s, pick);
                rolled += 1;
            }
            let msg = format!("Alchemy ({tier}): rolled {rolled} mods");
            push_log(&mut s, &msg);
            json!({ "ok": true, "state": s, "message": msg })
        }
        "exalt" => {
            if state_str(&s, "rarity") != "rare" {
                return json!({ "ok": false, "state": s, "message": "Exalted Orb requires a Rare item." });
            }
            if side_len(&s, "prefixes") >= 3 && side_len(&s, "suffixes") >= 3 {
                return json!({ "ok": false, "state": s, "message": "Item already has 6 modifiers (3P / 3S)." });
            }
            let rolls = if active_omens.contains("omen_greater_exaltation") {
                2
            } else {
                1
            };
            let mut added_list = Vec::new();
            for _ in 0..rolls {
                let cands = filter_candidates(&pool, &s, "exalt", tier, &active_omens, 1);
                if cands.is_empty() {
                    break;
                }
                let pick = weighted_choice(&cands, rng);
                added_list.push(fmt_mod_short(&pick));
                add_affix(&mut s, pick);
            }
            if added_list.is_empty() {
                return json!({ "ok": false, "state": s, "message": "No eligible modifiers match the active Exalt constraints." });
            }
            let msg = format!("Exalt ({tier}): added {}", added_list.join(" + "));
            push_log(&mut s, &msg);
            json!({ "ok": true, "state": s, "message": msg })
        }
        "chaos" => {
            if state_str(&s, "rarity") != "rare" {
                return json!({ "ok": false, "state": s, "message": "Chaos Orb requires a Rare item." });
            }
            let side_filter = if active_omens.contains("omen_sinistral_erasure")
                && !active_omens.contains("omen_dextral_erasure")
            {
                Some("Prefix")
            } else if active_omens.contains("omen_dextral_erasure")
                && !active_omens.contains("omen_sinistral_erasure")
            {
                Some("Suffix")
            } else {
                None
            };
            let removable = removable_mods(&s, side_filter);
            if removable.is_empty() {
                return json!({ "ok": false, "state": s, "message": "No removable non-fractured modifier matches the active Chaos omen." });
            }
            let victim = if active_omens.contains("omen_whittling") {
                let min_lvl = removable
                    .iter()
                    .map(|m| val_to_i64(m.get("level"), 1))
                    .min()
                    .unwrap_or(1);
                let lowest: Vec<&Value> = removable
                    .iter()
                    .filter(|m| val_to_i64(m.get("level"), 1) == min_lvl)
                    .collect();
                lowest[rng.usize(0..lowest.len())].clone()
            } else {
                removable[rng.usize(0..removable.len())].clone()
            };
            let victim_id = victim.get("id").and_then(|v| v.as_str()).unwrap_or("");
            remove_mod_by_id(&mut s, victim_id);
            let cands = filter_candidates(&pool, &s, "chaos", tier, &active_omens, 1);
            if cands.is_empty() {
                add_affix(&mut s, victim);
                return json!({ "ok": false, "state": s, "message": "No eligible replacement modifier found." });
            }
            let replacement = weighted_choice(&cands, rng);
            let msg = format!(
                "Chaos ({tier}): -{} → +{}",
                fmt_mod_short(&victim),
                fmt_mod_short(&replacement)
            );
            add_affix(&mut s, replacement);
            push_log(&mut s, &msg);
            json!({ "ok": true, "state": s, "message": msg })
        }
        "annul" => {
            if state_str(&s, "rarity") == "normal" {
                return json!({ "ok": false, "state": s, "message": "Orb of Annulment requires a Magic or Rare item." });
            }
            let side_filter = if active_omens.contains("omen_sinistral_annulment")
                && !active_omens.contains("omen_dextral_annulment")
            {
                Some("Prefix")
            } else if active_omens.contains("omen_dextral_annulment")
                && !active_omens.contains("omen_sinistral_annulment")
            {
                Some("Suffix")
            } else {
                None
            };
            let removable = removable_mods(&s, side_filter);
            if removable.is_empty() {
                return json!({ "ok": false, "state": s, "message": "No removable non-fractured modifier matches the active Annul omen." });
            }
            let victim = removable[rng.usize(0..removable.len())].clone();
            let victim_id = victim.get("id").and_then(|v| v.as_str()).unwrap_or("");
            remove_mod_by_id(&mut s, victim_id);
            let msg = format!("Annul: removed {}", fmt_mod_short(&victim));
            push_log(&mut s, &msg);
            json!({ "ok": true, "state": s, "message": msg })
        }
        "fracture" => {
            if !fractured_set(&s).is_empty() {
                return json!({ "ok": false, "state": s, "message": "Item already has a fractured modifier." });
            }
            let mut all_mods = Vec::new();
            for key in ["prefixes", "suffixes"] {
                if let Some(arr) = s.get(key).and_then(|v| v.as_array()) {
                    all_mods.extend(arr.iter().cloned());
                }
            }
            if all_mods.len() < 4 {
                return json!({ "ok": false, "state": s, "message": "Fracturing Orb requires at least 4 modifiers on a Rare item." });
            }
            let target = all_mods[rng.usize(0..all_mods.len())].clone();
            let tid = target.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(arr) = s.get_mut("fractured_ids").and_then(|v| v.as_array_mut()) {
                arr.push(json!(tid));
            }
            let msg = format!("Fractured: locked {}", fmt_mod_short(&target));
            push_log(&mut s, &msg);
            json!({ "ok": true, "state": s, "message": msg })
        }
        "essence" => {
            let Some(eid) = essence_id.filter(|x| !x.is_empty()) else {
                return json!({ "ok": false, "state": s, "message": "Select an Essence first." });
            };
            let ess = pool
                .get("essences")
                .and_then(|v| v.as_array())
                .and_then(|arr| {
                    arr.iter()
                        .find(|e| e.get("id").and_then(|v| v.as_str()) == Some(eid))
                });
            let Some(ess) = ess else {
                return json!({ "ok": false, "state": s, "message": "Selected Essence does not apply to this item base." });
            };
            let ess_name = ess.get("name").and_then(|v| v.as_str()).unwrap_or("Essence");
            let ess_mod = ess.get("mod").cloned().unwrap_or_else(|| json!({}));
            let grp = ess_mod.get("group").and_then(|v| v.as_str()).unwrap_or("");
            if existing_groups(&s).contains(grp) {
                return json!({ "ok": false, "state": s, "message": format!("Essence modifier group '{grp}' is already on the item.") });
            }
            let is_perfect = ess_name.to_lowercase().contains("perfect");
            let rarity = state_str(&s, "rarity");
            let mtype = ess_mod.get("type").and_then(|v| v.as_str()).unwrap_or("Suffix");
            let side_key = if mtype == "Prefix" { "prefixes" } else { "suffixes" };

            if rarity == "normal" {
                s["rarity"] = json!("rare");
                add_affix(&mut s, ess_mod.clone());
                let msg = format!("{ess_name}: upgraded to Rare with {}", fmt_mod_short(&ess_mod));
                push_log(&mut s, &msg);
                return json!({ "ok": true, "state": s, "message": msg });
            }
            if rarity == "magic" {
                s["rarity"] = json!("rare");
                if side_len(&s, side_key) >= 3 {
                    return json!({ "ok": false, "state": s, "message": format!("No open {mtype} slot for Essence.") });
                }
                add_affix(&mut s, ess_mod.clone());
                let msg = format!("{ess_name}: upgraded to Rare with {}", fmt_mod_short(&ess_mod));
                push_log(&mut s, &msg);
                return json!({ "ok": true, "state": s, "message": msg });
            }
            let mut removed_msg = String::new();
            let side_full = side_len(&s, side_key) >= 3;
            if is_perfect || side_full {
                let side_filter = if side_full { Some(mtype) } else { None };
                let removable = removable_mods(&s, side_filter);
                if removable.is_empty() {
                    return json!({ "ok": false, "state": s, "message": "No removable non-fractured modifier available for Essence." });
                }
                let victim = removable[rng.usize(0..removable.len())].clone();
                let vid = victim.get("id").and_then(|v| v.as_str()).unwrap_or("");
                remove_mod_by_id(&mut s, vid);
                removed_msg = format!(" (removed {})", fmt_mod_short(&victim));
            }
            add_affix(&mut s, ess_mod.clone());
            let msg = format!("{ess_name}: added {}{removed_msg}", fmt_mod_short(&ess_mod));
            push_log(&mut s, &msg);
            json!({ "ok": true, "state": s, "message": msg })
        }
        "desecrate" => {
            if state_str(&s, "rarity") == "normal" {
                s["rarity"] = json!("rare");
            }
            let cands = filter_candidates(&pool, &s, "desecrate", tier, &active_omens, 1);
            if cands.is_empty() {
                return json!({ "ok": false, "state": s, "message": "No open slot or eligible modifier for Desecrate." });
            }
            let pick = weighted_choice(&cands, rng);
            let msg = format!("Desecrate ({tier}): added {}", fmt_mod_short(&pick));
            add_affix(&mut s, pick);
            push_log(&mut s, &msg);
            json!({ "ok": true, "state": s, "message": msg })
        }
        other => json!({ "ok": false, "state": s, "message": format!("Unknown crafting action '{other}'.") }),
    }
}

fn attempts_for_confidence(p_hit: f64, confidence: f64) -> Option<i64> {
    if p_hit <= 0.0 {
        return None;
    }
    if p_hit >= 1.0 {
        return Some(1);
    }
    Some(((1.0 - confidence).ln() / (1.0 - p_hit).ln()).ceil() as i64)
}

fn calculate_craft_odds(
    data: &CraftingData,
    raw_state: &Value,
    action: &str,
    target_groups: &[Value],
    min_ilvl: i64,
    tier: &str,
    omens: &[String],
    essence_id: Option<&str>,
) -> Value {
    let s = normalize_state(raw_state);
    let action = if action.trim().is_empty() {
        "exalt".to_string()
    } else {
        action.trim().to_lowercase()
    };
    let tier = match tier.trim().to_lowercase().as_str() {
        "greater" => "greater",
        "perfect" => "perfect",
        _ => "normal",
    };
    let active_omens: HashSet<&str> = omens
        .iter()
        .map(|o| o.as_str())
        .filter(|o| is_valid_omen(o))
        .collect();

    let pool = get_mod_pool(data, &state_str(&s, "base_name"), state_i64(&s, "ilvl", 82));
    if pool.get("available").and_then(|v| v.as_bool()) != Some(true)
        || pool.get("base").map(|v| v.is_null()).unwrap_or(true)
    {
        return json!({
            "ok": false,
            "matching_count": 0,
            "pool_count": 0,
            "p_hit": 0.0,
            "expected_attempts": Value::Null,
            "attempts_50": Value::Null,
            "attempts_90": Value::Null,
            "weight_note": WEIGHT_NOTE,
            "message": pool.get("message").and_then(|v| v.as_str()).unwrap_or("Mod pool unavailable."),
        });
    }

    let mut targets: HashMap<String, i64> = HashMap::new();
    for entry in target_groups {
        let grp = entry
            .get("group")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if grp.is_empty() {
            continue;
        }
        let lvl = val_to_i64(entry.get("min_level"), 1);
        targets
            .entry(grp.to_string())
            .and_modify(|existing| {
                if lvl < *existing {
                    *existing = lvl;
                }
            })
            .or_insert(lvl);
    }

    if targets.is_empty() {
        return json!({
            "ok": true,
            "matching_count": 0,
            "pool_count": 0,
            "p_hit": 0.0,
            "expected_attempts": Value::Null,
            "attempts_50": Value::Null,
            "attempts_90": Value::Null,
            "weight_note": WEIGHT_NOTE,
            "message": "Select one or more target mod groups.",
        });
    }

    if action == "essence" {
        let ess = essence_id.and_then(|eid| {
            pool.get("essences")
                .and_then(|v| v.as_array())
                .and_then(|arr| {
                    arr.iter()
                        .find(|e| e.get("id").and_then(|v| v.as_str()) == Some(eid))
                })
        });
        let Some(ess) = ess else {
            return json!({
                "ok": false,
                "matching_count": 0,
                "pool_count": 0,
                "p_hit": 0.0,
                "expected_attempts": Value::Null,
                "attempts_50": Value::Null,
                "attempts_90": Value::Null,
                "weight_note": WEIGHT_NOTE,
                "message": "Select an applicable Essence to check guaranteed odds.",
            });
        };
        let mod_obj = ess.get("mod");
        let grp = mod_obj
            .and_then(|m| m.get("group"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let lvl = val_to_i64(mod_obj.and_then(|m| m.get("level")), 1);
        let guaranteed = targets.get(grp).map(|min_l| lvl >= *min_l).unwrap_or(false);
        let p_hit = if guaranteed { 1.0 } else { 0.0 };
        return json!({
            "ok": true,
            "matching_count": if guaranteed { 1 } else { 0 },
            "pool_count": 1,
            "p_hit": p_hit,
            "expected_attempts": if guaranteed { json!(1.0) } else { Value::Null },
            "attempts_50": if guaranteed { json!(1) } else { Value::Null },
            "attempts_90": if guaranteed { json!(1) } else { Value::Null },
            "weight_note": "Guaranteed by Essence",
            "message": if guaranteed { "Guaranteed hit." } else { "This Essence does not grant a selected target group." },
        });
    }

    let candidates = filter_candidates(&pool, &s, &action, tier, &active_omens, min_ilvl);
    let pool_count = candidates.len();
    if pool_count == 0 {
        return json!({
            "ok": true,
            "matching_count": 0,
            "pool_count": 0,
            "p_hit": 0.0,
            "expected_attempts": Value::Null,
            "attempts_50": Value::Null,
            "attempts_90": Value::Null,
            "weight_note": WEIGHT_NOTE,
            "message": "No eligible modifiers left under the current constraints.",
        });
    }

    let mut total_w: i64 = 0;
    let mut match_w: i64 = 0;
    let mut matching_count: usize = 0;
    for m in &candidates {
        let w = val_to_i64(m.get("weight"), 1).max(1);
        total_w += w;
        let grp = m.get("group").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(min_l) = targets.get(grp) {
            if val_to_i64(m.get("level"), 1) >= *min_l {
                match_w += w;
                matching_count += 1;
            }
        }
    }

    let p1 = if total_w > 0 {
        match_w as f64 / total_w as f64
    } else {
        0.0
    };

    let open_slots = if action == "exalt"
        && active_omens.contains("omen_sinistral_exaltation")
        && !active_omens.contains("omen_dextral_exaltation")
    {
        3usize.saturating_sub(side_len(&s, "prefixes"))
    } else if action == "exalt"
        && active_omens.contains("omen_dextral_exaltation")
        && !active_omens.contains("omen_sinistral_exaltation")
    {
        3usize.saturating_sub(side_len(&s, "suffixes"))
    } else {
        3usize.saturating_sub(side_len(&s, "prefixes"))
            + 3usize.saturating_sub(side_len(&s, "suffixes"))
    };

    let p_hit = if action == "exalt"
        && active_omens.contains("omen_greater_exaltation")
        && open_slots >= 2
        && pool_count >= 2
    {
        let p_miss_second = if matching_count < pool_count - 1 {
            (pool_count - 1 - matching_count) as f64 / (pool_count - 1) as f64
        } else {
            0.0
        };
        let p_miss = (1.0 - p1) * p_miss_second.clamp(0.0, 1.0);
        (1.0 - p_miss).clamp(0.0, 1.0)
    } else {
        p1.clamp(0.0, 1.0)
    };

    let expected = if p_hit > 0.0 {
        json!(((1.0 / p_hit) * 10.0).round() / 10.0)
    } else {
        Value::Null
    };
    let p_hit_round = (p_hit * 1_000_000.0).round() / 1_000_000.0;

    json!({
        "ok": true,
        "matching_count": matching_count,
        "pool_count": pool_count,
        "p_hit": p_hit_round,
        "expected_attempts": expected,
        "attempts_50": attempts_for_confidence(p_hit, 0.5),
        "attempts_90": attempts_for_confidence(p_hit, 0.9),
        "weight_note": WEIGHT_NOTE,
    })
}

fn json_ok_rust(payload: Value) -> Response {
    let body = serde_json::to_vec(&payload).unwrap_or_else(|_| b"{}".to_vec());
    let mut resp = Response::new(Body::from(body));
    *resp.status_mut() = StatusCode::OK;
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    resp.headers_mut().insert(
        header::HeaderName::from_static("x-poa-engine"),
        HeaderValue::from_static("rust-native"),
    );
    resp
}

#[derive(Deserialize)]
pub struct CraftPoolQuery {
    #[serde(default)]
    pub base: String,
    #[serde(default = "default_ilvl")]
    pub ilvl: i64,
}

fn default_ilvl() -> i64 {
    82
}

#[derive(Deserialize)]
pub struct CraftStepRequest {
    pub state: Value,
    pub action: String,
    #[serde(default = "default_tier")]
    pub tier: String,
    #[serde(default)]
    pub omens: Vec<String>,
    #[serde(default)]
    pub essence_id: Option<String>,
    #[serde(default)]
    pub mod_id: Option<String>,
}

#[derive(Deserialize)]
pub struct CraftOddsRequest {
    pub state: Value,
    #[serde(default = "default_action")]
    pub action: String,
    #[serde(default)]
    pub target_groups: Vec<Value>,
    #[serde(default = "default_min_ilvl")]
    pub min_ilvl: i64,
    #[serde(default = "default_tier")]
    pub tier: String,
    #[serde(default)]
    pub omens: Vec<String>,
    #[serde(default)]
    pub essence_id: Option<String>,
}

fn default_tier() -> String {
    "normal".to_string()
}

fn default_action() -> String {
    "exalt".to_string()
}

fn default_min_ilvl() -> i64 {
    1
}

fn is_valid_tier(t: &str) -> bool {
    matches!(t, "normal" | "greater" | "perfect")
}

pub async fn bases_handler(State(state): State<CraftingState>) -> Response {
    let data = state.get_data().await;
    json_ok_rust(list_craft_bases(&data))
}

pub async fn pool_handler(
    State(state): State<CraftingState>,
    Query(query): Query<CraftPoolQuery>,
) -> Response {
    if query.base.trim().is_empty() || !(1..=100).contains(&query.ilvl) {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "detail": "base must be non-empty and ilvl must be between 1 and 100." })),
        )
            .into_response();
    }
    let data = state.get_data().await;
    json_ok_rust(get_mod_pool(&data, &query.base, query.ilvl))
}

pub async fn step_handler(
    State(state): State<CraftingState>,
    Json(req): Json<CraftStepRequest>,
) -> Response {
    if !is_valid_tier(&req.tier) {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "detail": "tier must be normal, greater, or perfect." })),
        )
            .into_response();
    }
    let data = state.get_data().await;
    let mut rng = fastrand::Rng::new();
    json_ok_rust(apply_craft_step(
        &data,
        &req.state,
        &req.action,
        &req.tier,
        &req.omens,
        req.essence_id.as_deref(),
        req.mod_id.as_deref(),
        &mut rng,
    ))
}

pub async fn odds_handler(
    State(state): State<CraftingState>,
    Json(req): Json<CraftOddsRequest>,
) -> Response {
    if !is_valid_tier(&req.tier) || !(1..=100).contains(&req.min_ilvl) {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "detail": "Invalid tier or min_ilvl." })),
        )
            .into_response();
    }
    let data = state.get_data().await;
    json_ok_rust(calculate_craft_odds(
        &data,
        &req.state,
        &req.action,
        &req.target_groups,
        req.min_ilvl,
        &req.tier,
        &req.omens,
        req.essence_id.as_deref(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_data() -> CraftingData {
        let bases_lua = r#"
itemBases["Warmonger Bow"] = {
    type = "Bow",
    subType = "Bow",
    tags = { bow = true, two_hand_weapon = true, ranged = true, default = true, },
    implicit = "+10% to Accuracy Rating",
    req = { level = 70, },
    name = "Warmonger Bow",
}
"#;
        let mods_lua = r#"
    ["Life1"] = { type = "Prefix", affix = "Hale", "+ (10-19) to maximum Life", level = 1, group = "IncreasedLife", weightKey = { "default", }, weightVal = { 1000, }, modTags = { "resource", "life", }, tags = { "resource", "life", }, tradeHashes = { [1] = "explicit.stat_1", }, },
    ["Life2"] = { type = "Prefix", affix = "Stalwart", "+ (60-79) to maximum Life", level = 60, group = "IncreasedLife", weightKey = { "bow", "default", }, weightVal = { 500, 100, }, modTags = { "resource", "life", }, tags = { "resource", "life", }, },
    ["Phys1"] = { type = "Prefix", affix = "Heavy", "(40-49)% increased Physical Damage", level = 11, group = "LocalPhysicalDamagePercent", weightKey = { "bow", }, weightVal = { 1000, }, modTags = { "physical_damage", "damage", "physical", "attack", }, tags = { }, },
    ["ColdRes1"] = { type = "Suffix", affix = "of the Inuit", "+(12-17)% to Cold Resistance", level = 1, group = "ColdResistance", weightKey = { "default", }, weightVal = { 1000, }, modTags = { "elemental", "cold", "resistance", }, tags = { }, },
    ["FireRes1"] = { type = "Suffix", affix = "of the Whelp", "+(12-17)% to Fire Resistance", level = 1, group = "FireResistance", weightKey = { "default", }, weightVal = { 1000, }, modTags = { "elemental", "fire", "resistance", }, tags = { }, },
    ["LifeRegen1"] = { type = "Suffix", affix = "of the Newt", "Regenerate (2-4) Life per second", level = 1, group = "LifeRegeneration", weightKey = { "default", }, weightVal = { 1000, }, modTags = { "resource", "life", }, tags = { }, },
"#;
        let ess_lua = r#"
    ["EssenceFire"] = { name = "Greater Essence of Flame", type = "Fire", tierLevel = 55, mods = { ["Bow"] = "FireEssMod", }, },
"#;
        let excl_lua = r#"
    ["FireEssMod"] = { type = "Prefix", affix = "Flaming", "Adds (20-30) to (40-50) Fire Damage", level = 55, group = "LocalAddedFireDamage", weightKey = { "default", }, weightVal = { 1, }, modTags = { "elemental", "fire", }, },
"#;
        let bases = parse_bases_lua(bases_lua);
        let mut bases_by_name = HashMap::new();
        for b in &bases {
            bases_by_name.insert(b.name.to_lowercase(), b.clone());
        }
        CraftingData {
            available: true,
            bases,
            bases_by_name,
            mods: parse_mods_lua(mods_lua, "item"),
            exclusive_mods: parse_mods_lua(excl_lua, "exclusive"),
            essences: parse_essences_lua(ess_lua),
        }
    }

    #[test]
    fn parses_lua_and_builds_weight_ordered_pool() {
        let data = fixture_data();
        let pool = get_mod_pool(&data, "Warmonger Bow", 82);
        assert_eq!(pool["available"], true);
        assert_eq!(pool["base"]["slot_hint"], "Weapon 1");
        let prefixes = pool["prefixes"].as_array().unwrap();
        assert_eq!(prefixes.len(), 2);
        let life_grp = prefixes.iter().find(|g| g["group"] == "IncreasedLife").unwrap();
        assert_eq!(life_grp["tiers"][0]["id"], "Life2");
        assert_eq!(life_grp["tiers"][0]["tier"], 1);
        assert_eq!(life_grp["tiers"][0]["weight"], 500);
        assert_eq!(life_grp["tiers"][1]["id"], "Life1");
        assert_eq!(life_grp["tiers"][1]["tier"], 2);
        assert_eq!(pool["essences"].as_array().unwrap().len(), 1);
        assert_eq!(pool["omens"].as_array().unwrap().len(), 11);
    }

    #[test]
    fn seeded_steps_cover_currency_omens_and_fracture() {
        let data = fixture_data();
        let mut rng = fastrand::Rng::with_seed(42);
        let base_state = json!({ "base_name": "Warmonger Bow", "ilvl": 82, "rarity": "normal" });

        let r = apply_craft_step(&data, &base_state, "transmute", "normal", &[], None, None, &mut rng);
        assert_eq!(r["ok"], true);
        assert_eq!(r["state"]["rarity"], "magic");

        let r = apply_craft_step(&data, &r["state"], "augment", "normal", &[], None, None, &mut rng);
        assert_eq!(r["ok"], true);

        let r = apply_craft_step(&data, &r["state"], "regal", "normal", &[], None, None, &mut rng);
        assert_eq!(r["ok"], true);
        assert_eq!(r["state"]["rarity"], "rare");

        let r = apply_craft_step(
            &data,
            &r["state"],
            "exalt",
            "normal",
            &["omen_sinistral_exaltation".to_string()],
            None,
            None,
            &mut rng,
        );
        assert!(r["ok"].is_boolean());

        // Reset -> alchemy -> fracture -> chaos with whittling -> annul
        let r = apply_craft_step(&data, &r["state"], "reset", "normal", &[], None, None, &mut rng);
        assert_eq!(r["state"]["rarity"], "normal");

        let r = apply_craft_step(&data, &r["state"], "alchemy", "normal", &[], None, None, &mut rng);
        assert_eq!(r["ok"], true);
        let frac = apply_craft_step(&data, &r["state"], "fracture", "normal", &[], None, None, &mut rng);
        assert_eq!(frac["ok"], true);
        let frac_id = frac["state"]["fractured_ids"][0].as_str().unwrap().to_string();

        let chaos = apply_craft_step(
            &data,
            &frac["state"],
            "chaos",
            "normal",
            &["omen_whittling".to_string()],
            None,
            None,
            &mut rng,
        );
        assert!(chaos["ok"].is_boolean());
        assert_eq!(chaos["state"]["fractured_ids"][0], frac_id);

        let ann = apply_craft_step(&data, &chaos["state"], "annul", "normal", &[], None, None, &mut rng);
        assert_eq!(ann["ok"], true);
    }

    #[test]
    fn essence_and_odds_math_match_python() {
        let data = fixture_data();
        let mut rng = fastrand::Rng::with_seed(7);
        let state = json!({ "base_name": "Warmonger Bow", "ilvl": 82, "rarity": "normal" });

        let ess = apply_craft_step(&data, &state, "essence", "normal", &[], Some("EssenceFire"), None, &mut rng);
        assert_eq!(ess["ok"], true);
        assert_eq!(ess["state"]["prefixes"].as_array().unwrap().len(), 1);

        let ess_odds = calculate_craft_odds(
            &data,
            &state,
            "essence",
            &[json!({ "group": "LocalAddedFireDamage", "min_level": 50 })],
            1,
            "normal",
            &[],
            Some("EssenceFire"),
        );
        assert_eq!(ess_odds["p_hit"], 1.0);
        assert_eq!(ess_odds["attempts_90"], 1);

        let rare_empty = json!({ "base_name": "Warmonger Bow", "ilvl": 82, "rarity": "rare" });
        let odds = calculate_craft_odds(
            &data,
            &rare_empty,
            "exalt",
            &[json!({ "group": "LocalPhysicalDamagePercent", "min_level": 1 })],
            1,
            "normal",
            &[],
            None,
        );
        // Total weight = 1000(Life1)+500(Life2)+1000(Phys1)+1000(ColdRes1)+1000(FireRes1)+1000(LifeRegen1) = 5500
        assert_eq!(odds["pool_count"], 6);
        assert_eq!(odds["matching_count"], 1);
        let expected_p = ((1000.0_f64 / 5500.0_f64) * 1_000_000.0).round() / 1_000_000.0;
        assert_eq!(odds["p_hit"], expected_p);

        // Greater exaltation increases hit chance via 2-roll formula
        let odds_greater = calculate_craft_odds(
            &data,
            &rare_empty,
            "exalt",
            &[json!({ "group": "LocalPhysicalDamagePercent", "min_level": 1 })],
            1,
            "normal",
            &["omen_greater_exaltation".to_string()],
            None,
        );
        assert!(odds_greater["p_hit"].as_f64().unwrap() > odds["p_hit"].as_f64().unwrap());
    }

    #[test]
    fn homogenising_exaltation_filters_to_shared_tags() {
        let data = fixture_data();
        let state = json!({
            "base_name": "Warmonger Bow",
            "ilvl": 82,
            "rarity": "rare",
            "prefixes": [{ "id": "Life2", "type": "Prefix", "group": "IncreasedLife", "mod_tags": ["resource", "life"], "level": 60 }],
            "suffixes": [],
            "fractured_ids": [],
            "history": [],
        });
        let odds = calculate_craft_odds(
            &data,
            &state,
            "exalt",
            &[json!({ "group": "LifeRegeneration", "min_level": 1 })],
            1,
            "normal",
            &["omen_homogenising_exaltation".to_string()],
            None,
        );
        assert_eq!(odds["pool_count"], 1);
        assert_eq!(odds["p_hit"], 1.0);
    }

    #[test]
    fn smoke_check_local_pob2_install_if_present() {
        let data_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("backend")
            .join("data");
        if let Some(install) = find_pob2_install(&data_dir) {
            let loaded = load_crafting_data_from_dir(&install.join("Data"));
            assert!(loaded.available, "PoB2 found at {} but crafting data unavailable", install.display());
            assert!(loaded.bases.len() > 50, "Expected >50 bases, got {}", loaded.bases.len());
            assert!(loaded.mods.len() > 500, "Expected >500 mods, got {}", loaded.mods.len());
        }
    }
}

use axum::extract::{Query, State};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::RwLock;

const INDEX_STATE_URL: &str = "https://poe.ninja/poe2/api/data/index-state";
const EXCHANGE_OVERVIEW_URL: &str = "https://poe.ninja/poe2/api/economy/exchange/current/overview";
const STASH_OVERVIEW_URL: &str = "https://poe.ninja/poe2/api/economy/stash/current/item/overview";
const SEARCH_INDEX_URL: &str = "https://poe.ninja/poe2/api/economy/exchange/current/search";
const DEFAULT_LEAGUE_NAME: &str = "Conquerors of Wraeclast";
const DEFAULT_LEAGUE_SLUG: &str = "conquerorsofwraeclast";
const CACHE_TTL_S: u64 = 900;
const SEARCH_RESULTS_CACHE_MAX: usize = 128;
const USER_AGENT: &str = "PathOfAssistant/1.15.3";

#[derive(Clone, Copy, Debug, Serialize)]
pub struct CategorySpec {
    pub id: &'static str,
    pub label: &'static str,
    pub group: &'static str,
    pub source_kind: &'static str,
    pub web_slug: &'static str,
}

pub const CATEGORY_SPECS: &[CategorySpec] = &[
    // General (exchange overview)
    CategorySpec { id: "Currency", label: "Currency", group: "general", source_kind: "exchange", web_slug: "currency" },
    CategorySpec { id: "Fragments", label: "Fragments", group: "general", source_kind: "exchange", web_slug: "fragments" },
    CategorySpec { id: "Abyss", label: "Abyssal Bones", group: "general", source_kind: "exchange", web_slug: "abyssal-bones" },
    CategorySpec { id: "UncutGems", label: "Uncut Gems", group: "general", source_kind: "exchange", web_slug: "uncut-gems" },
    CategorySpec { id: "LineageSupportGems", label: "Lineage Gems", group: "general", source_kind: "exchange", web_slug: "lineage-support-gems" },
    CategorySpec { id: "Essences", label: "Essences", group: "general", source_kind: "exchange", web_slug: "essences" },
    CategorySpec { id: "SoulCores", label: "Soul Cores", group: "general", source_kind: "exchange", web_slug: "soul-cores" },
    CategorySpec { id: "Idols", label: "Idols", group: "general", source_kind: "exchange", web_slug: "idols" },
    CategorySpec { id: "Runes", label: "Runes", group: "general", source_kind: "exchange", web_slug: "runes" },
    CategorySpec { id: "Ritual", label: "Omens", group: "general", source_kind: "exchange", web_slug: "omens" },
    CategorySpec { id: "Expedition", label: "Expedition", group: "general", source_kind: "exchange", web_slug: "expedition" },
    CategorySpec { id: "Delirium", label: "Liquid Emotions", group: "general", source_kind: "exchange", web_slug: "delirium" },
    CategorySpec { id: "Breach", label: "Catalysts", group: "general", source_kind: "exchange", web_slug: "breach" },
    CategorySpec { id: "Verisium", label: "Verisium", group: "general", source_kind: "exchange", web_slug: "verisium" },
    CategorySpec { id: "Forgemarks", label: "Forgemarks & Bloodlines", group: "general", source_kind: "exchange", web_slug: "forgemarks" },
    // Equipment (stash item overview)
    CategorySpec { id: "UniqueWeapons", label: "Unique Weapons", group: "equipment", source_kind: "stash", web_slug: "unique-weapons" },
    CategorySpec { id: "UniqueArmours", label: "Unique Armours", group: "equipment", source_kind: "stash", web_slug: "unique-armours" },
    CategorySpec { id: "UniqueAccessories", label: "Unique Accessories", group: "equipment", source_kind: "stash", web_slug: "unique-accessories" },
    CategorySpec { id: "UniqueFlasks", label: "Unique Flasks", group: "equipment", source_kind: "stash", web_slug: "unique-flasks" },
    CategorySpec { id: "UniqueCharms", label: "Unique Charms", group: "equipment", source_kind: "stash", web_slug: "unique-charms" },
    CategorySpec { id: "UniqueJewels", label: "Unique Jewels", group: "equipment", source_kind: "stash", web_slug: "unique-jewels" },
    CategorySpec { id: "UniqueSanctumRelics", label: "Unique Relics", group: "equipment", source_kind: "stash", web_slug: "unique-relics" },
    // Atlas (stash item overview)
    CategorySpec { id: "UniqueTablets", label: "Unique Tablets", group: "atlas", source_kind: "stash", web_slug: "unique-tablets" },
    CategorySpec { id: "PrecursorTablets", label: "Precursor Tablets", group: "atlas", source_kind: "stash", web_slug: "precursor-tablets" },
];

struct Caches {
    index: Option<(u64, Vec<Value>)>,
    overviews: HashMap<(String, String), (u64, Value)>,
    search_index_lower: HashMap<String, (u64, HashMap<String, Vec<String>>)>,
    search_results: HashMap<(String, String, usize), (u64, Value)>,
}

#[derive(Clone)]
pub struct EconomyState {
    client: reqwest::Client,
    disk_cache_path: PathBuf,
    caches: Arc<RwLock<Caches>>,
}

impl EconomyState {
    pub fn new(disk_cache_path: PathBuf) -> Self {
        let client = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .timeout(Duration::from_secs(10))
            .gzip(true)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Self {
            client,
            disk_cache_path,
            caches: Arc::new(RwLock::new(Caches {
                index: None,
                overviews: HashMap::new(),
                search_index_lower: HashMap::new(),
                search_results: HashMap::new(),
            })),
        }
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn slugify(value: &str) -> String {
    value
        .to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect()
}

fn canonical_type(overview_type: Option<&str>) -> Option<&'static str> {
    let raw = overview_type.unwrap_or("").trim().to_lowercase();
    if raw.is_empty() {
        return Some("Currency");
    }
    for spec in CATEGORY_SPECS {
        if spec.id.eq_ignore_ascii_case(&raw) {
            return Some(spec.id);
        }
    }
    let slug = slugify(&raw);
    let alias = match slug.as_str() {
        "omens" => Some("Ritual"),
        "abyssalbones" => Some("Abyss"),
        "lineagegems" => Some("LineageSupportGems"),
        "liquidemotions" => Some("Delirium"),
        "catalysts" => Some("Breach"),
        "uniquerelics" => Some("UniqueSanctumRelics"),
        "forgemarksandbloodlines" => Some("Forgemarks"),
        "soulcores" => Some("SoulCores"),
        "uncutgems" => Some("UncutGems"),
        "uniqueweapons" => Some("UniqueWeapons"),
        "uniquearmours" => Some("UniqueArmours"),
        "uniqueaccessories" => Some("UniqueAccessories"),
        "uniqueflasks" => Some("UniqueFlasks"),
        "uniquecharms" => Some("UniqueCharms"),
        "uniquejewels" => Some("UniqueJewels"),
        "uniquetables" | "uniquetablets" => Some("UniqueTablets"),
        "precursortablets" => Some("PrecursorTablets"),
        _ => None,
    };
    if alias.is_some() {
        return alias;
    }
    for spec in CATEGORY_SPECS {
        if slugify(spec.label) == slug || slugify(spec.web_slug) == slug {
            return Some(spec.id);
        }
    }
    None
}

fn get_spec(overview_type: &str) -> CategorySpec {
    CATEGORY_SPECS
        .iter()
        .copied()
        .find(|s| s.id == overview_type)
        .unwrap_or(CATEGORY_SPECS[0])
}

fn disk_cache_key(league_slug: &str, overview_type: &str) -> String {
    format!("{}::{}", league_slug.to_lowercase(), overview_type.to_lowercase())
}

fn read_disk_cache(path: &PathBuf) -> serde_json::Map<String, Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

fn write_disk_cache(path: &PathBuf, key: &str, payload: &Value) {
    let mut map = read_disk_cache(path);
    map.insert(key.to_string(), payload.clone());
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    if let Ok(text) = serde_json::to_string(&Value::Object(map)) {
        if fs::write(&tmp, text).is_ok() {
            let _ = fs::rename(&tmp, path);
        }
    }
}

fn to_f64(v: Option<&Value>, default: f64) -> f64 {
    let num = match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(default),
        Some(Value::String(s)) => s.parse::<f64>().unwrap_or(default),
        _ => default,
    };
    if num.is_finite() { num } else { default }
}

fn round_dp(val: f64, dp: i32) -> f64 {
    let factor = 10_f64.powi(dp);
    (val * factor).round() / factor
}

fn value_str(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

pub fn normalize_overview(
    raw: &Value,
    league_name: &str,
    league_slug: &str,
    overview_type: &str,
) -> Value {
    let spec = get_spec(overview_type);
    let rates = raw
        .get("core")
        .and_then(|c| c.get("rates"))
        .and_then(|r| r.as_object());

    let divine_to_exalted = to_f64(rates.and_then(|r| r.get("exalted")), 0.0);
    let divine_to_chaos = to_f64(rates.and_then(|r| r.get("chaos")), 0.0);
    let chaos_to_exalted = if divine_to_exalted > 0.0 && divine_to_chaos > 0.0 {
        round_dp(divine_to_exalted / divine_to_chaos, 2)
    } else {
        0.0
    };

    let has_items = raw
        .get("items")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    let lines = raw
        .get("lines")
        .and_then(|v| v.as_array())
        .map(|a| a.as_slice())
        .unwrap_or(&[]);

    let mut parsed_items: Vec<Value> = Vec::with_capacity(lines.len());

    if spec.source_kind == "stash" || (!has_items && !lines.is_empty()) {
        for line in lines {
            if !line.is_object() {
                continue;
            }
            let item_id = [
                value_str(line.get("detailsId")),
                value_str(line.get("itemId")),
                value_str(line.get("id")),
            ]
            .into_iter()
            .map(|s| s.trim().to_string())
            .find(|s| !s.is_empty())
            .unwrap_or_default();
            if item_id.is_empty() {
                continue;
            }
            let primary_value = to_f64(line.get("primaryValue"), 0.0);
            let listing_count = to_f64(line.get("listingCount"), 0.0) as i64;
            let spark = line.get("sparkLine").or_else(|| line.get("sparkline"));
            let change_7d_pct = spark
                .and_then(|s| s.get("totalChange"))
                .filter(|v| !v.is_null())
                .map(|v| round_dp(to_f64(Some(v), 0.0), 2));
            let raw_cat = value_str(line.get("category"))
                .trim()
                .trim_matches(|c| c == '[' || c == ']')
                .to_string();
            let category = if raw_cat.is_empty() {
                spec.label.to_string()
            } else {
                raw_cat
            };
            let base_type = line
                .get("baseType")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let variant = line
                .get("variant")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let icon = line
                .get("icon")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let name = {
                let s = value_str(line.get("name"));
                if s.is_empty() { item_id.clone() } else { s }
            };
            let details_id = {
                let s = value_str(line.get("detailsId"));
                if s.is_empty() { item_id.clone() } else { s }
            };
            let corrupted = line
                .get("corrupted")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

            parsed_items.push(json!({
                "id": item_id,
                "name": name,
                "category": category,
                "category_id": spec.id,
                "category_label": spec.label,
                "group": spec.group,
                "details_id": details_id,
                "base_type": base_type,
                "variant": variant,
                "image": icon,
                "divine_value": round_dp(primary_value, 6),
                "exalted_value": if divine_to_exalted > 0.0 { round_dp(primary_value * divine_to_exalted, 2) } else { 0.0 },
                "chaos_value": if divine_to_chaos > 0.0 { round_dp(primary_value * divine_to_chaos, 2) } else { 0.0 },
                "volume_divine": 0.0,
                "listing_count": listing_count,
                "corrupted": corrupted,
                "change_7d_pct": change_7d_pct,
            }));
        }
        parsed_items.sort_by(|a, b| {
            let av = to_f64(a.get("divine_value"), 0.0);
            let bv = to_f64(b.get("divine_value"), 0.0);
            bv.partial_cmp(&av)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| {
                    let al = a.get("listing_count").and_then(|v| v.as_i64()).unwrap_or(0);
                    let bl = b.get("listing_count").and_then(|v| v.as_i64()).unwrap_or(0);
                    bl.cmp(&al)
                })
        });
    } else {
        let mut items_by_id: HashMap<String, &Value> = HashMap::new();
        if let Some(entries) = raw.get("items").and_then(|v| v.as_array()) {
            for entry in entries {
                let id = value_str(entry.get("id"));
                if !id.is_empty() {
                    items_by_id.insert(id, entry);
                }
            }
        }
        for line in lines {
            let item_id = value_str(line.get("id"));
            if item_id.is_empty() {
                continue;
            }
            let meta = items_by_id.get(&item_id).copied();
            let primary_value = to_f64(line.get("primaryValue"), 0.0);
            let volume_primary = to_f64(line.get("volumePrimaryValue"), 0.0);
            let change_7d_pct = line
                .get("sparkline")
                .and_then(|s| s.get("totalChange"))
                .filter(|v| !v.is_null())
                .map(|v| round_dp(to_f64(Some(v), 0.0), 2));
            let name = meta
                .map(|m| value_str(m.get("name")))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| item_id.clone());
            let category = meta
                .map(|m| value_str(m.get("category")))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| spec.label.to_string());
            let details_id = meta
                .map(|m| value_str(m.get("detailsId")))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| item_id.clone());
            let image = meta
                .and_then(|m| m.get("image"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            parsed_items.push(json!({
                "id": item_id,
                "name": name,
                "category": category,
                "category_id": spec.id,
                "category_label": spec.label,
                "group": spec.group,
                "details_id": details_id,
                "base_type": Value::Null,
                "variant": Value::Null,
                "image": image,
                "divine_value": round_dp(primary_value, 6),
                "exalted_value": if divine_to_exalted > 0.0 { round_dp(primary_value * divine_to_exalted, 2) } else { 0.0 },
                "chaos_value": if divine_to_chaos > 0.0 { round_dp(primary_value * divine_to_chaos, 2) } else { 0.0 },
                "volume_divine": round_dp(volume_primary, 1),
                "listing_count": Value::Null,
                "corrupted": false,
                "change_7d_pct": change_7d_pct,
            }));
        }
        parsed_items.sort_by(|a, b| {
            let av = to_f64(a.get("volume_divine"), 0.0);
            let bv = to_f64(b.get("volume_divine"), 0.0);
            bv.partial_cmp(&av).unwrap_or(std::cmp::Ordering::Equal)
        });
    }

    json!({
        "ok": true,
        "source": "poe.ninja",
        "source_url": format!("https://poe.ninja/poe2/economy/{}/{}", league_slug, spec.web_slug),
        "league": league_name,
        "league_slug": league_slug,
        "type": spec.id,
        "label": spec.label,
        "group": spec.group,
        "fetched_at": now_secs(),
        "core_rates": {
            "divine_to_exalted": if divine_to_exalted > 0.0 { round_dp(divine_to_exalted, 2) } else { 0.0 },
            "divine_to_chaos": if divine_to_chaos > 0.0 { round_dp(divine_to_chaos, 2) } else { 0.0 },
            "chaos_to_exalted": chaos_to_exalted,
        },
        "items": parsed_items,
    })
}

fn item_matches_query(item: &Value, q_lower: &str) -> bool {
    const FIELDS: &[&str] = &["name", "id", "category", "category_label", "base_type", "variant"];
    FIELDS.iter().any(|field| {
        item.get(*field)
            .and_then(|v| v.as_str())
            .map(|s| s.to_lowercase().contains(q_lower))
            .unwrap_or(false)
    })
}

fn apply_filter_and_limit(overview: &Value, query: Option<&str>, limit: Option<usize>) -> Value {
    if !overview.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
        return overview.clone();
    }
    let mut items: Vec<Value> = overview
        .get("items")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
        let q_lower = q.to_lowercase();
        items.retain(|it| item_matches_query(it, &q_lower));
    }
    if let Some(lim) = limit.filter(|&l| l > 0) {
        items.truncate(lim);
    }
    let mut out = overview.clone();
    if let Some(obj) = out.as_object_mut() {
        obj.insert("items".to_string(), Value::Array(items));
    }
    out
}

fn pick_default_league(leagues: &[Value]) -> (String, String) {
    for entry in leagues {
        let indexed = entry.get("indexed").and_then(|v| v.as_bool()).unwrap_or(false);
        let hc = entry.get("hardcore").and_then(|v| v.as_bool()).unwrap_or(false);
        let priv_ = entry.get("isPrivate").and_then(|v| v.as_bool()).unwrap_or(false);
        if indexed && !hc && !priv_ {
            let name = value_str(entry.get("name")).trim().to_string();
            let slug = {
                let s = value_str(entry.get("url")).trim().to_string();
                if s.is_empty() { slugify(&name) } else { s }
            };
            if !name.is_empty() && !slug.is_empty() {
                return (name, slug);
            }
        }
    }
    for entry in leagues {
        let hc = entry.get("hardcore").and_then(|v| v.as_bool()).unwrap_or(false);
        let priv_ = entry.get("isPrivate").and_then(|v| v.as_bool()).unwrap_or(false);
        if !hc && !priv_ {
            let name = value_str(entry.get("name")).trim().to_string();
            let slug = {
                let s = value_str(entry.get("url")).trim().to_string();
                if s.is_empty() { slugify(&name) } else { s }
            };
            if !name.is_empty() && !slug.is_empty() {
                return (name, slug);
            }
        }
    }
    (DEFAULT_LEAGUE_NAME.to_string(), DEFAULT_LEAGUE_SLUG.to_string())
}

fn match_league(target: &str, leagues: &[Value]) -> Option<(String, String)> {
    let target_lower = target.trim().to_lowercase();
    let target_slug = slugify(target);
    for entry in leagues {
        let name = value_str(entry.get("name")).trim().to_string();
        if name.is_empty() {
            continue;
        }
        let display = value_str(entry.get("displayName")).trim().to_string();
        let slug = {
            let s = value_str(entry.get("url")).trim().to_string();
            if s.is_empty() { slugify(&name) } else { s }
        };
        if target_lower == name.to_lowercase()
            || target_lower == display.to_lowercase()
            || target_lower == slug.to_lowercase()
            || target_slug == slugify(&name)
            || target_slug == slugify(&display)
            || target_slug == slugify(&slug)
        {
            return Some((name, slug));
        }
    }
    None
}

async fn resolve_league(state: &EconomyState, league: Option<&str>, force: bool) -> (String, String) {
    let cleaned = league.unwrap_or("").trim();
    let now = now_secs();
    let leagues = {
        let guard = state.caches.read().await;
        if !force {
            if let Some((ts, ref list)) = guard.index {
                if now.saturating_sub(ts) < CACHE_TTL_S {
                    Some(list.clone())
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        }
    };

    let leagues = match leagues {
        Some(l) => l,
        None => {
            let fetched = match state.client.get(INDEX_STATE_URL).send().await {
                Ok(resp) if resp.status().is_success() => resp
                    .json::<Value>()
                    .await
                    .ok()
                    .and_then(|d| d.get("economyLeagues").and_then(|v| v.as_array()).cloned()),
                _ => None,
            };
            if let Some(list) = fetched.filter(|l| !l.is_empty()) {
                let mut guard = state.caches.write().await;
                guard.index = Some((now, list.clone()));
                list
            } else {
                let guard = state.caches.read().await;
                guard
                    .index
                    .as_ref()
                    .map(|(_, l)| l.clone())
                    .unwrap_or_default()
            }
        }
    };

    if !cleaned.is_empty() {
        if let Some(matched) = match_league(cleaned, &leagues) {
            return matched;
        }
        let s = slugify(cleaned);
        return (
            cleaned.to_string(),
            if s.is_empty() { DEFAULT_LEAGUE_SLUG.to_string() } else { s },
        );
    }
    if !leagues.is_empty() {
        return pick_default_league(&leagues);
    }
    (DEFAULT_LEAGUE_NAME.to_string(), DEFAULT_LEAGUE_SLUG.to_string())
}

async fn fetch_search_index_lower(
    state: &EconomyState,
    league_name: &str,
    league_slug: &str,
    force: bool,
) -> HashMap<String, Vec<String>> {
    let key = league_slug.to_lowercase();
    let now = now_secs();
    if !force {
        let guard = state.caches.read().await;
        if let Some((ts, ref map)) = guard.search_index_lower.get(&key) {
            if now.saturating_sub(*ts) < CACHE_TTL_S {
                return map.clone();
            }
        }
    }

    let url = format!("{}?league={}", SEARCH_INDEX_URL, urlencoding::encode(league_name));
    if let Ok(resp) = state.client.get(&url).send().await {
        if resp.status().is_success() {
            if let Ok(data) = resp.json::<Value>().await {
                if let Some(raw_items) = data.get("items").and_then(|v| v.as_object()) {
                    let mut map: HashMap<String, Vec<String>> = HashMap::new();
                    for (cat_id, entries) in raw_items {
                        if let Some(arr) = entries.as_array() {
                            let names = arr
                                .iter()
                                .filter_map(|e| e.get("name").and_then(|v| v.as_str()))
                                .map(str::to_lowercase)
                                .collect();
                            map.insert(cat_id.clone(), names);
                        }
                    }
                    let mut guard = state.caches.write().await;
                    guard.search_index_lower.insert(key.clone(), (now, map.clone()));
                    guard.search_results.retain(|(l, _, _), _| l != &key);
                    return map;
                }
            }
        }
    }

    let guard = state.caches.read().await;
    guard
        .search_index_lower
        .get(&key)
        .map(|(_, m)| m.clone())
        .unwrap_or_default()
}

pub async fn fetch_overview(
    state: &EconomyState,
    overview_type: &str,
    league: Option<&str>,
    query: Option<&str>,
    limit: Option<usize>,
    force: bool,
) -> Value {
    let Some(canonical) = canonical_type(Some(overview_type)) else {
        let allowed = CATEGORY_SPECS
            .iter()
            .map(|s| s.id)
            .collect::<Vec<_>>()
            .join(", ");
        return json!({
            "ok": false,
            "source": "poe.ninja",
            "error": "invalid_type",
            "message": format!("Unsupported overview type '{overview_type}'. Allowed: {allowed}."),
        });
    };

    let spec = get_spec(canonical);
    let cleaned_league = league.unwrap_or("").trim();
    let now = now_secs();

    if !force {
        let hint_slug = if cleaned_league.is_empty() {
            DEFAULT_LEAGUE_SLUG.to_string()
        } else {
            slugify(cleaned_league)
        };
        let mem_key = (hint_slug.to_lowercase(), canonical.to_lowercase());
        let guard = state.caches.read().await;
        if let Some((ts, ref cached)) = guard.overviews.get(&mem_key) {
            if now.saturating_sub(*ts) < CACHE_TTL_S {
                return apply_filter_and_limit(cached, query, limit);
            }
        }
    }

    let (league_name, league_slug) = resolve_league(state, league, force).await;
    let mem_key = (league_slug.to_lowercase(), canonical.to_lowercase());

    if !force {
        let guard = state.caches.read().await;
        if let Some((ts, ref cached)) = guard.overviews.get(&mem_key) {
            if now.saturating_sub(*ts) < CACHE_TTL_S {
                return apply_filter_and_limit(cached, query, limit);
            }
        }
    }

    let base_url = if spec.source_kind == "stash" {
        STASH_OVERVIEW_URL
    } else {
        EXCHANGE_OVERVIEW_URL
    };
    let url = format!(
        "{}?league={}&type={}",
        base_url,
        urlencoding::encode(&league_name),
        urlencoding::encode(canonical)
    );

    match state.client.get(&url).send().await {
        Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
            Ok(raw) if raw.is_object() => {
                let normalized = normalize_overview(&raw, &league_name, &league_slug, canonical);
                {
                    let mut guard = state.caches.write().await;
                    guard.overviews.insert(mem_key.clone(), (now_secs(), normalized.clone()));
                    let l_key = league_slug.to_lowercase();
                    guard.search_results.retain(|(l, _, _), _| l != &l_key);
                }
                let disk_key = disk_cache_key(&league_slug, canonical);
                let disk_path = state.disk_cache_path.clone();
                let payload_clone = normalized.clone();
                tokio::task::spawn_blocking(move || write_disk_cache(&disk_path, &disk_key, &payload_clone));
                apply_filter_and_limit(&normalized, query, limit)
            }
            Ok(_) | Err(_) => stale_fallback(state, &spec, &league_name, &league_slug, query, limit),
        },
        _ => stale_fallback(state, &spec, &league_name, &league_slug, query, limit),
    }
}

fn stale_fallback(
    state: &EconomyState,
    spec: &CategorySpec,
    league_name: &str,
    league_slug: &str,
    query: Option<&str>,
    limit: Option<usize>,
) -> Value {
    let disk = read_disk_cache(&state.disk_cache_path);
    let mut stale = disk.get(&disk_cache_key(league_slug, spec.id)).cloned();
    if stale.is_none() && league_slug.to_lowercase() != DEFAULT_LEAGUE_SLUG {
        stale = disk.get(&disk_cache_key(DEFAULT_LEAGUE_SLUG, spec.id)).cloned();
    }
    if let Some(mut val) = stale {
        if val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            if let Some(obj) = val.as_object_mut() {
                obj.insert("stale".to_string(), Value::Bool(true));
            }
            return apply_filter_and_limit(&val, query, limit);
        }
    }
    json!({
        "ok": false,
        "source": "poe.ninja",
        "error": "unavailable",
        "message": format!("Could not fetch live poe.ninja {} rates for {}.", spec.label, league_name),
    })
}

pub async fn search_all(
    state: &EconomyState,
    query: &str,
    league: Option<&str>,
    limit: usize,
    force: bool,
) -> Value {
    let q = query.trim();
    if q.is_empty() {
        return json!({
            "ok": false,
            "source": "poe.ninja",
            "error": "empty_query",
            "message": "Search query cannot be empty.",
        });
    }
    let q_lower = q.to_lowercase();
    let (league_name, league_slug) = resolve_league(state, league, force).await;
    let l_key = league_slug.to_lowercase();
    let now = now_secs();

    if !force {
        let guard = state.caches.read().await;
        if let Some((ts, ref cached)) = guard.search_results.get(&(l_key.clone(), q_lower.clone(), limit)) {
            if now.saturating_sub(*ts) < CACHE_TTL_S {
                return cached.clone();
            }
        }
    }

    let index_lower = fetch_search_index_lower(state, &league_name, &league_slug, force).await;
    let mut matched_cats: Vec<&'static str> = Vec::new();
    if !index_lower.is_empty() {
        for spec in CATEGORY_SPECS {
            if spec.label.to_lowercase().contains(&q_lower) || spec.id.to_lowercase().contains(&q_lower) {
                matched_cats.push(spec.id);
                continue;
            }
            if let Some(names) = index_lower.get(spec.id) {
                if names.iter().any(|n| n.contains(&q_lower)) {
                    matched_cats.push(spec.id);
                }
            }
        }
    } else {
        matched_cats = CATEGORY_SPECS
            .iter()
            .filter(|s| s.group == "general")
            .map(|s| s.id)
            .collect();
    }

    let mut merged: Vec<Value> = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut core_rates: Option<Value> = None;
    let mut any_stale = false;

    for chunk in matched_cats.chunks(6) {
        let futs = chunk
            .iter()
            .map(|cat_id| fetch_overview(state, cat_id, Some(&league_name), Some(q), None, force));
        let results = futures_util::future::join_all(futs).await;
        for res in results {
            if !res.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
                continue;
            }
            if res.get("stale").and_then(|v| v.as_bool()).unwrap_or(false) {
                any_stale = true;
            }
            if core_rates.is_none() {
                if let Some(cr) = res.get("core_rates") {
                    if to_f64(cr.get("divine_to_exalted"), 0.0) > 0.0 {
                        core_rates = Some(cr.clone());
                    }
                }
            }
            if let Some(items) = res.get("items").and_then(|v| v.as_array()) {
                let res_type = value_str(res.get("type"));
                for it in items {
                    let cat_id = {
                        let s = value_str(it.get("category_id"));
                        if s.is_empty() { res_type.clone() } else { s }
                    };
                    let item_id = value_str(it.get("id"));
                    if seen.insert((cat_id, item_id)) {
                        merged.push(it.clone());
                    }
                }
            }
        }
    }

    if core_rates.is_none() {
        let cur = fetch_overview(state, "Currency", Some(&league_name), None, None, false).await;
        if cur.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            core_rates = cur.get("core_rates").cloned();
        }
    }

    merged.sort_by(|a, b| {
        let cmp = |field: &str| {
            let av = to_f64(a.get(field), 0.0);
            let bv = to_f64(b.get(field), 0.0);
            bv.partial_cmp(&av).unwrap_or(std::cmp::Ordering::Equal)
        };
        cmp("volume_divine")
            .then_with(|| cmp("divine_value"))
            .then_with(|| cmp("listing_count"))
    });

    let total_matches = merged.len();
    if limit > 0 {
        merged.truncate(limit);
    }

    let payload = json!({
        "ok": true,
        "source": "poe.ninja",
        "league": league_name,
        "league_slug": league_slug,
        "query": q,
        "matched_categories": matched_cats,
        "total_matches": total_matches,
        "stale": any_stale,
        "core_rates": core_rates.unwrap_or_else(|| json!({})),
        "items": merged,
    });

    if !force && !any_stale && !index_lower.is_empty() {
        let mut guard = state.caches.write().await;
        if guard.search_results.len() >= SEARCH_RESULTS_CACHE_MAX {
            if let Some(oldest_k) = guard
                .search_results
                .iter()
                .min_by_key(|(_, (ts, _))| *ts)
                .map(|(k, _)| k.clone())
            {
                guard.search_results.remove(&oldest_k);
            }
        }
        guard
            .search_results
            .insert((l_key, q_lower, limit), (now_secs(), payload.clone()));
    }

    payload
}

#[derive(Deserialize)]
pub struct CurrencyQuery {
    #[serde(rename = "type")]
    pub overview_type: Option<String>,
    pub league: Option<String>,
    pub query: Option<String>,
    pub limit: Option<usize>,
    pub refresh: Option<bool>,
}

#[derive(Deserialize)]
pub struct SearchQuery {
    pub q: String,
    pub league: Option<String>,
    pub limit: Option<usize>,
    pub refresh: Option<bool>,
}

pub async fn categories_handler() -> Json<Value> {
    Json(json!({ "categories": CATEGORY_SPECS }))
}

pub async fn currency_handler(
    State(state): State<EconomyState>,
    Query(params): Query<CurrencyQuery>,
) -> Json<Value> {
    let overview_type = params.overview_type.as_deref().unwrap_or("Currency");
    let res = fetch_overview(
        &state,
        overview_type,
        params.league.as_deref(),
        params.query.as_deref(),
        params.limit.map(|l| l.clamp(1, 200)),
        params.refresh.unwrap_or(false),
    )
    .await;
    Json(res)
}

pub async fn search_handler(
    State(state): State<EconomyState>,
    Query(params): Query<SearchQuery>,
) -> Json<Value> {
    let limit = params.limit.unwrap_or(80).clamp(1, 200);
    let res = search_all(
        &state,
        &params.q,
        params.league.as_deref(),
        limit,
        params.refresh.unwrap_or(false),
    )
    .await;
    Json(res)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_category_aliases_and_count() {
        assert_eq!(CATEGORY_SPECS.len(), 24);
        assert_eq!(canonical_type(Some("Omens")), Some("Ritual"));
        assert_eq!(canonical_type(Some("Abyssal Bones")), Some("Abyss"));
        assert_eq!(canonical_type(Some("Unique Relics")), Some("UniqueSanctumRelics"));
        assert_eq!(canonical_type(None), Some("Currency"));
        assert_eq!(canonical_type(Some("Nonexistent")), None);
    }

    #[test]
    fn test_normalize_exchange_overview() {
        let raw = json!({
            "core": { "rates": { "exalted": 350.0, "chaos": 20.0 } },
            "items": [
                { "id": "divine", "name": "Divine Orb", "category": "Currency", "detailsId": "divine-orb" },
                { "id": "chaos", "name": "Chaos Orb", "category": "Currency", "detailsId": "chaos-orb" }
            ],
            "lines": [
                { "id": "chaos", "primaryValue": 0.05, "volumePrimaryValue": 100.0, "sparkline": { "totalChange": 2.5 } },
                { "id": "divine", "primaryValue": 1.0, "volumePrimaryValue": 500.0, "sparkline": { "totalChange": -1.0 } }
            ]
        });
        let norm = normalize_overview(&raw, "Conquerors of Wraeclast", "conquerorsofwraeclast", "Currency");
        assert_eq!(norm["ok"], true);
        assert_eq!(norm["core_rates"]["chaos_to_exalted"], 17.5);
        assert_eq!(norm["items"][0]["id"], "divine");
        assert_eq!(norm["items"][1]["exalted_value"], 17.5);
    }

    #[test]
    fn test_normalize_stash_overview_and_filter() {
        let raw = json!({
            "core": { "rates": { "exalted": 350.0, "chaos": 20.0 } },
            "lines": [
                {
                    "id": 730,
                    "detailsId": "runeseekers-call-runic-fork",
                    "name": "Runeseeker's Call",
                    "baseType": "Runic Fork",
                    "category": "[Wand]",
                    "primaryValue": 2.0,
                    "listingCount": 12,
                    "corrupted": false,
                    "sparkLine": { "totalChange": 1.45 }
                }
            ]
        });
        let norm = normalize_overview(&raw, "Conquerors of Wraeclast", "conquerorsofwraeclast", "UniqueWeapons");
        assert_eq!(norm["group"], "equipment");
        assert_eq!(norm["items"][0]["category"], "Wand");
        assert_eq!(norm["items"][0]["exalted_value"], 700.0);
        let filtered = apply_filter_and_limit(&norm, Some("runic"), Some(5));
        assert_eq!(filtered["items"].as_array().unwrap().len(), 1);
        let empty = apply_filter_and_limit(&norm, Some("nonexistent"), None);
        assert_eq!(empty["items"].as_array().unwrap().len(), 0);
    }
}

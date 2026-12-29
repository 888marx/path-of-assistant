use axum::body::Body;
use axum::extract::State;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::SystemTime;
use tokio::sync::RwLock;

const MAX_GEM_NAMES: usize = 120;
const MAX_GEM_EFFECTS: usize = 10;

#[derive(Clone, Debug)]
struct IndexedGem {
    support: bool,
    tags: String,
    weapon: String,
    description: String,
    effects: Vec<String>,
}

#[derive(Default)]
struct GemCache {
    mtime: Option<SystemTime>,
    by_lower: HashMap<String, IndexedGem>,
}

#[derive(Clone)]
pub struct GemsState {
    gems_path: PathBuf,
    upstream_base: String,
    client: reqwest::Client,
    cache: Arc<RwLock<GemCache>>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct GemDetailsRequest {
    #[serde(default)]
    pub names: Vec<String>,
    #[serde(default = "default_lang")]
    pub lang: String,
}

fn default_lang() -> String {
    "en".to_string()
}

#[derive(Deserialize)]
struct RawGemsFile {
    #[serde(default)]
    gems: Vec<RawGem>,
}

#[derive(Deserialize)]
struct RawGem {
    name: Option<String>,
    legacy: Option<bool>,
    hidden: Option<bool>,
    support: Option<bool>,
    tags: Option<String>,
    weapon: Option<String>,
    description: Option<String>,
    effects: Option<Vec<String>>,
}

impl GemsState {
    pub fn new(gems_path: PathBuf, upstream_base: String, client: reqwest::Client) -> Self {
        Self {
            gems_path,
            upstream_base,
            client,
            cache: Arc::new(RwLock::new(GemCache::default())),
        }
    }

    async fn load_index(&self, mtime: Option<SystemTime>) -> Result<HashMap<String, IndexedGem>, String> {
        {
            let guard = self.cache.read().await;
            if guard.mtime == mtime && !guard.by_lower.is_empty() {
                return Ok(guard.by_lower.clone());
            }
        }

        let path = self.gems_path.clone();
        let parsed = tokio::task::spawn_blocking(move || -> Result<HashMap<String, IndexedGem>, String> {
            let text = std::fs::read_to_string(&path)
                .map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
            let file: RawGemsFile = serde_json::from_str(&text)
                .map_err(|e| format!("Failed to parse {}: {e}", path.display()))?;
            Ok(build_gem_index(file.gems))
        })
        .await
        .map_err(|e| format!("Gem index task failed: {e}"))??;

        let mut guard = self.cache.write().await;
        guard.mtime = mtime;
        guard.by_lower = parsed.clone();
        Ok(parsed)
    }
}

fn build_gem_index(raw_gems: Vec<RawGem>) -> HashMap<String, IndexedGem> {
    let mut by_lower: HashMap<String, IndexedGem> = HashMap::new();
    for g in raw_gems {
        if g.legacy == Some(true) || g.hidden == Some(true) {
            continue;
        }
        let name = g.name.as_deref().unwrap_or("").trim();
        if name.is_empty() {
            continue;
        }
        let key = name.to_ascii_lowercase();
        by_lower.entry(key).or_insert_with(|| IndexedGem {
            support: g.support.unwrap_or(false),
            tags: g.tags.unwrap_or_default(),
            weapon: g.weapon.unwrap_or_default(),
            description: g.description.unwrap_or_default(),
            effects: g
                .effects
                .unwrap_or_default()
                .into_iter()
                .take(MAX_GEM_EFFECTS)
                .collect(),
        });
    }
    by_lower
}

fn lookup_gems(by_lower: &HashMap<String, IndexedGem>, names: &[String]) -> Map<String, Value> {
    let mut out = Map::new();
    let mut seen: HashSet<&str> = HashSet::new();

    for raw_name in names.iter().take(MAX_GEM_NAMES) {
        if !seen.insert(raw_name.as_str()) {
            continue;
        }
        let clean = raw_name.trim();
        if clean.is_empty() {
            continue;
        }
        let lower = clean.to_ascii_lowercase();
        let mut found = by_lower.get(&lower);
        if found.is_none() {
            if let Some((prefix, suffix)) = clean.rsplit_once(' ') {
                if matches!(suffix, "I" | "II" | "III" | "IV" | "V") {
                    found = by_lower.get(&prefix.to_ascii_lowercase());
                }
            }
        }
        let Some(g) = found else {
            continue;
        };
        out.insert(
            raw_name.clone(),
            json!({
                "name": clean,
                "localized_name": Value::Null,
                "support": g.support,
                "tags": g.tags,
                "weapon": g.weapon,
                "description": g.description,
                "effects": g.effects,
            }),
        );
    }

    out
}

async fn fallback_upstream(state: &GemsState, req: &GemDetailsRequest) -> Response {
    let url = format!("{}/api/gems/details", state.upstream_base);
    let upstream_resp = match state.client.post(&url).json(req).send().await {
        Ok(r) => r,
        Err(err) => {
            return (
                StatusCode::BAD_GATEWAY,
                format!("Backend proxy error: {err}"),
            )
                .into_response();
        }
    };

    let status = StatusCode::from_u16(upstream_resp.status().as_u16())
        .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let content_type = upstream_resp.headers().get(header::CONTENT_TYPE).cloned();
    let bytes = match upstream_resp.bytes().await {
        Ok(b) => b,
        Err(err) => {
            return (
                StatusCode::BAD_GATEWAY,
                format!("Could not read backend response: {err}"),
            )
                .into_response();
        }
    };

    let mut resp = Response::new(Body::from(bytes));
    *resp.status_mut() = status;
    if let Some(ct) = content_type {
        resp.headers_mut().insert(header::CONTENT_TYPE, ct);
    }
    resp.headers_mut().insert(
        header::HeaderName::from_static("x-poa-engine"),
        HeaderValue::from_static("python-fallback"),
    );
    resp
}

pub async fn gem_details_handler(
    State(state): State<GemsState>,
    Json(req): Json<GemDetailsRequest>,
) -> Response {
    let lang = req.lang.trim();
    if !lang.is_empty() && !lang.eq_ignore_ascii_case("en") {
        return fallback_upstream(&state, &req).await;
    }

    let meta = match tokio::fs::metadata(&state.gems_path).await {
        Ok(m) => m,
        Err(_) => return fallback_upstream(&state, &req).await,
    };
    let mtime = meta.modified().ok();

    let by_lower = match state.load_index(mtime).await {
        Ok(idx) => idx,
        Err(err) => {
            eprintln!("[gems] Falling back to Python: {err}");
            return fallback_upstream(&state, &req).await;
        }
    };

    let gems_map = lookup_gems(&by_lower, &req.names);
    let body = serde_json::to_vec(&json!({ "gems": gems_map })).unwrap_or_else(|_| b"{\"gems\":{}}".to_vec());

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

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_index() -> HashMap<String, IndexedGem> {
        let effects: Vec<String> = (1..=12).map(|i| format!("Effect {i}")).collect();
        build_gem_index(vec![
            RawGem {
                name: Some("Ice Shot".to_string()),
                legacy: Some(false),
                hidden: Some(false),
                support: Some(false),
                tags: Some("Attack, Cold".to_string()),
                weapon: Some("Bow".to_string()),
                description: Some("Fires an icy arrow.".to_string()),
                effects: Some(effects),
            },
            RawGem {
                name: Some("Legacy Gem".to_string()),
                legacy: Some(true),
                hidden: Some(false),
                support: Some(false),
                tags: None,
                weapon: None,
                description: None,
                effects: None,
            },
            RawGem {
                name: Some("Hidden Gem".to_string()),
                legacy: Some(false),
                hidden: Some(true),
                support: Some(true),
                tags: None,
                weapon: None,
                description: None,
                effects: None,
            },
            RawGem {
                name: Some("Ice Shot".to_string()),
                legacy: Some(false),
                hidden: Some(false),
                support: Some(true),
                tags: Some("Should Be Ignored".to_string()),
                weapon: None,
                description: Some("Duplicate entry".to_string()),
                effects: Some(vec![]),
            },
        ])
    }

    #[test]
    fn skips_legacy_hidden_and_keeps_first_seen() {
        let idx = sample_index();
        assert_eq!(idx.len(), 1);
        let g = idx.get("ice shot").expect("Ice Shot indexed");
        assert!(!g.support);
        assert_eq!(g.tags, "Attack, Cold");
        assert_eq!(g.effects.len(), 10);
        assert_eq!(g.effects[9], "Effect 10");
    }

    #[test]
    fn lookup_exact_case_insensitive_and_roman_fallback() {
        let idx = sample_index();
        let names = vec![
            "ice shot".to_string(),
            "ice shot".to_string(),
            "Ice Shot III".to_string(),
            "  Ice Shot V  ".to_string(),
            "Ice Shot VI".to_string(),
            "Legacy Gem".to_string(),
            "Hidden Gem".to_string(),
            "   ".to_string(),
        ];
        let out = lookup_gems(&idx, &names);
        assert_eq!(out.len(), 3);
        assert_eq!(out["ice shot"]["name"], "ice shot");
        assert!(out["ice shot"]["localized_name"].is_null());
        assert_eq!(out["Ice Shot III"]["name"], "Ice Shot III");
        assert_eq!(out["  Ice Shot V  "]["name"], "Ice Shot V");
        assert!(!out.contains_key("Ice Shot VI"));
        assert!(!out.contains_key("Legacy Gem"));
        assert!(!out.contains_key("Hidden Gem"));
    }

    #[test]
    fn lookup_caps_at_120_inputs() {
        let idx = sample_index();
        let mut names: Vec<String> = (0..120).map(|i| format!("Missing {i}")).collect();
        names.push("Ice Shot".to_string());
        let out = lookup_gems(&idx, &names);
        assert!(out.is_empty());
    }
}

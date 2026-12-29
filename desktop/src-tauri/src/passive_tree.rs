use axum::body::{Body, Bytes};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;
use tokio::sync::RwLock;

const IMMUTABLE_CACHE_CONTROL: &str = "public, max-age=31536000, immutable";
const MAX_LAYOUT_CACHE_ENTRIES: usize = 24;

#[derive(Default)]
struct LayoutCache {
    stamp: String,
    entries: HashMap<(String, String, String), Bytes>,
}

#[derive(Clone)]
pub struct PassiveTreeState {
    data_dir: PathBuf,
    upstream_base: String,
    client: reqwest::Client,
    layout_cache: Arc<RwLock<LayoutCache>>,
}

#[derive(Deserialize)]
pub struct LayoutQuery {
    #[serde(default)]
    pub class_name: String,
    #[serde(default)]
    pub ascendancy: String,
    #[serde(default)]
    pub lang: String,
}

impl PassiveTreeState {
    pub fn new(data_dir: PathBuf, upstream_base: String, client: reqwest::Client) -> Self {
        Self {
            data_dir,
            upstream_base,
            client,
            layout_cache: Arc::new(RwLock::new(LayoutCache::default())),
        }
    }

    fn art_cache_root(&self) -> PathBuf {
        self.data_dir.join("tree_art_cache")
    }
}

fn is_safe_asset_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains("..")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'_' | b'.' | b'-'))
}

fn parse_version_key(name: &str) -> Vec<u32> {
    name.split('_')
        .filter_map(|seg| seg.parse::<u32>().ok())
        .collect()
}

async fn latest_art_version_dir(cache_root: &Path) -> Option<(String, PathBuf)> {
    let mut rd = tokio::fs::read_dir(cache_root).await.ok()?;
    let mut best: Option<(Vec<u32>, String, PathBuf)> = None;
    while let Ok(Some(entry)) = rd.next_entry().await {
        let Ok(ft) = entry.file_type().await else {
            continue;
        };
        if !ft.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let key = parse_version_key(&name);
        let replace = match &best {
            None => true,
            Some((best_key, best_name, _)) => (&key, &name) > (best_key, best_name),
        };
        if replace {
            best = Some((key, name, entry.path()));
        }
    }
    best.map(|(_, name, path)| (name, path))
}

async fn file_mtime_token(path: &Path) -> String {
    match tokio::fs::metadata(path).await.and_then(|m| m.modified()) {
        Ok(t) => t
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos().to_string())
            .unwrap_or_else(|_| "0".to_string()),
        Err(_) => "missing".to_string(),
    }
}

async fn compute_layout_stamp(data_dir: &Path, latest_art: Option<&(String, PathBuf)>) -> String {
    let tree_mtime = file_mtime_token(&data_dir.join("tree.json")).await;
    let ver_mtime = file_mtime_token(&data_dir.join("pob2_version.txt")).await;
    let (art_ver, active_manifest, effects_manifest) = match latest_art {
        Some((ver, dir)) => (
            ver.as_str(),
            file_mtime_token(&dir.join("atlas_active_manifest.json")).await,
            file_mtime_token(&dir.join("atlas_effects_manifest.json")).await,
        ),
        None => ("none", "missing".to_string(), "missing".to_string()),
    };
    format!("{tree_mtime}|{ver_mtime}|{art_ver}|{active_manifest}|{effects_manifest}")
}

fn with_header(resp: &mut Response, name: header::HeaderName, value: &'static str) {
    resp.headers_mut()
        .insert(name, HeaderValue::from_static(value));
}

async fn forward_upstream_get(
    client: &reqwest::Client,
    upstream_base: &str,
    upstream_path: &str,
    engine_label: &'static str,
) -> Result<(StatusCode, Bytes, Response), Response> {
    let url = format!("{upstream_base}{upstream_path}");
    let upstream_resp = match client.get(&url).send().await {
        Ok(r) => r,
        Err(err) => {
            return Err((
                StatusCode::BAD_GATEWAY,
                format!("Backend proxy error: {err}"),
            )
                .into_response());
        }
    };

    let status = StatusCode::from_u16(upstream_resp.status().as_u16())
        .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let content_type = upstream_resp.headers().get(header::CONTENT_TYPE).cloned();
    let cache_control = upstream_resp.headers().get(header::CACHE_CONTROL).cloned();

    let bytes = match upstream_resp.bytes().await {
        Ok(b) => b,
        Err(err) => {
            return Err((
                StatusCode::BAD_GATEWAY,
                format!("Could not read backend response: {err}"),
            )
                .into_response());
        }
    };

    let mut resp = Response::new(Body::from(bytes.clone()));
    *resp.status_mut() = status;
    if let Some(ct) = content_type {
        resp.headers_mut().insert(header::CONTENT_TYPE, ct);
    }
    if let Some(cc) = cache_control {
        resp.headers_mut().insert(header::CACHE_CONTROL, cc);
    }
    with_header(&mut resp, header::HeaderName::from_static("x-poa-engine"), engine_label);
    Ok((status, bytes, resp))
}

async fn serve_cached_or_upstream(
    state: &PassiveTreeState,
    rel_path: &str,
    content_type: &'static str,
    upstream_path: &str,
) -> Response {
    if let Some((_, ver_dir)) = latest_art_version_dir(&state.art_cache_root()).await {
        let candidate = ver_dir.join(rel_path);
        if let Ok(bytes) = tokio::fs::read(&candidate).await {
            let mut resp = Response::new(Body::from(bytes));
            *resp.status_mut() = StatusCode::OK;
            with_header(&mut resp, header::CONTENT_TYPE, content_type);
            with_header(&mut resp, header::CACHE_CONTROL, IMMUTABLE_CACHE_CONTROL);
            with_header(
                &mut resp,
                header::HeaderName::from_static("x-poa-engine"),
                "rust-fs",
            );
            return resp;
        }
    }

    match forward_upstream_get(
        &state.client,
        &state.upstream_base,
        upstream_path,
        "python-cold-decode",
    )
    .await
    {
        Ok((_, _, resp)) => resp,
        Err(resp) => resp,
    }
}

pub async fn art_bg_handler(
    State(state): State<PassiveTreeState>,
    AxumPath(name): AxumPath<String>,
) -> Response {
    if !is_safe_asset_name(&name) {
        return (StatusCode::NOT_FOUND, "Passive tree background asset not found.").into_response();
    }
    let rel_path = format!("bg/{name}.webp");
    let upstream_path = format!("/api/passive-tree/art/bg/{}", urlencoding::encode(&name));
    serve_cached_or_upstream(&state, &rel_path, "image/webp", &upstream_path).await
}

pub async fn art_frame_handler(
    State(state): State<PassiveTreeState>,
    AxumPath(name): AxumPath<String>,
) -> Response {
    if !is_safe_asset_name(&name) {
        return (StatusCode::NOT_FOUND, "Passive tree frame asset not found.").into_response();
    }
    let rel_path = format!("frame/{name}.png");
    let upstream_path = format!("/api/passive-tree/art/frame/{}", urlencoding::encode(&name));
    serve_cached_or_upstream(&state, &rel_path, "image/png", &upstream_path).await
}

pub async fn art_atlas_handler(
    State(state): State<PassiveTreeState>,
    AxumPath(atlas_state): AxumPath<String>,
) -> Response {
    if !matches!(atlas_state.as_str(), "active" | "disabled") {
        return (StatusCode::NOT_FOUND, "Passive tree skill icon atlas unavailable.")
            .into_response();
    }
    let rel_path = format!("atlas_{atlas_state}.webp");
    let upstream_path = format!("/api/passive-tree/art/atlas/{atlas_state}");
    serve_cached_or_upstream(&state, &rel_path, "image/webp", &upstream_path).await
}

pub async fn art_effects_handler(State(state): State<PassiveTreeState>) -> Response {
    serve_cached_or_upstream(
        &state,
        "atlas_effects.webp",
        "image/webp",
        "/api/passive-tree/art/effects",
    )
    .await
}

pub async fn layout_handler(
    State(state): State<PassiveTreeState>,
    Query(query): Query<LayoutQuery>,
) -> Response {
    let class_norm = query.class_name.trim().to_ascii_lowercase();
    let asc_norm = query.ascendancy.trim().to_ascii_lowercase();
    let lang_trimmed = query.lang.trim();
    let lang_norm = if lang_trimmed.is_empty() {
        "en".to_string()
    } else {
        lang_trimmed.to_ascii_lowercase()
    };
    let key = (class_norm, asc_norm, lang_norm);

    let latest_art = latest_art_version_dir(&state.art_cache_root()).await;
    let stamp = compute_layout_stamp(&state.data_dir, latest_art.as_ref()).await;

    {
        let cache = state.layout_cache.read().await;
        if cache.stamp == stamp {
            if let Some(bytes) = cache.entries.get(&key) {
                let mut resp = Response::new(Body::from(bytes.clone()));
                *resp.status_mut() = StatusCode::OK;
                with_header(&mut resp, header::CONTENT_TYPE, "application/json");
                with_header(
                    &mut resp,
                    header::HeaderName::from_static("x-poa-engine"),
                    "rust-cache",
                );
                return resp;
            }
        }
    }

    let upstream_path = format!(
        "/api/passive-tree/layout?class_name={}&ascendancy={}&lang={}",
        urlencoding::encode(query.class_name.trim()),
        urlencoding::encode(query.ascendancy.trim()),
        urlencoding::encode(if lang_trimmed.is_empty() {
            "en"
        } else {
            lang_trimmed
        })
    );

    let (status, bytes, mut resp) = match forward_upstream_get(
        &state.client,
        &state.upstream_base,
        &upstream_path,
        "rust-cache-fill",
    )
    .await
    {
        Ok(res) => res,
        Err(err_resp) => return err_resp,
    };

    if status == StatusCode::OK {
        let mut cache = state.layout_cache.write().await;
        if cache.stamp != stamp || cache.entries.len() >= MAX_LAYOUT_CACHE_ENTRIES {
            cache.entries.clear();
            cache.stamp = stamp;
        }
        cache.entries.insert(key, bytes);
        with_header(&mut resp, header::CONTENT_TYPE, "application/json");
    }

    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_asset_name_validation() {
        assert!(is_safe_asset_name("BGTree"));
        assert!(is_safe_asset_name("ClassesAcolyte of Chayula"));
        assert!(is_safe_asset_name("Notable_Frame-1.2"));
        assert!(!is_safe_asset_name(""));
        assert!(!is_safe_asset_name("../BGTree"));
        assert!(!is_safe_asset_name("a/b"));
        assert!(!is_safe_asset_name("a\\b"));
        assert!(!is_safe_asset_name("foo..bar"));
        assert!(!is_safe_asset_name("bad?query"));
    }

    #[test]
    fn version_key_orders_numerically() {
        assert!(parse_version_key("1_10") > parse_version_key("1_2"));
        assert!(parse_version_key("1_2") > parse_version_key("1_0"));
        assert!(parse_version_key("1_0") > parse_version_key("0_4"));
        assert_eq!(parse_version_key("1_0"), vec![1, 0]);
        assert_eq!(parse_version_key("0_12_3"), vec![0, 12, 3]);
    }
}

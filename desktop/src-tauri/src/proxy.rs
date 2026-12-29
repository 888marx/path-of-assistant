use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::Router;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::Duration;
use tower_http::services::{ServeDir, ServeFile};

use crate::crafting::{self, CraftingState};
use crate::economy::{self, EconomyState};
use crate::gems::{self, GemsState};
use crate::item_parser::{self, ItemParserState};
use crate::passive_tree::{self, PassiveTreeState};

#[derive(Clone)]
struct ProxyState {
    client: reqwest::Client,
    upstream_base: String,
    economy: EconomyState,
}

fn is_hop_by_hop(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailers"
            | "transfer-encoding"
            | "upgrade"
            | "host"
            | "content-length"
    )
}

async fn reverse_proxy_handler(State(state): State<ProxyState>, req: Request) -> Response {
    let method = req.method().clone();
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/");
    let url = format!("{}{}", state.upstream_base, path_and_query);

    let mut out_headers = HeaderMap::new();
    for (name, value) in req.headers() {
        if !is_hop_by_hop(name.as_str()) {
            out_headers.append(name.clone(), value.clone());
        }
    }

    let body_bytes = match axum::body::to_bytes(req.into_body(), 64 * 1024 * 1024).await {
        Ok(b) => b,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                format!("Could not read request body: {err}"),
            )
                .into_response();
        }
    };

    let reqwest_method = match reqwest::Method::from_bytes(method.as_str().as_bytes()) {
        Ok(m) => m,
        Err(_) => return (StatusCode::METHOD_NOT_ALLOWED, "Unsupported method").into_response(),
    };

    let mut builder = state.client.request(reqwest_method, &url).headers(out_headers);
    if !body_bytes.is_empty() {
        builder = builder.body(body_bytes);
    }

    let upstream_resp = match builder.send().await {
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
    let mut resp_headers = HeaderMap::new();
    for (name, value) in upstream_resp.headers() {
        if !is_hop_by_hop(name.as_str()) {
            resp_headers.append(name.clone(), value.clone());
        }
    }
    // Ensure SSE streams are never buffered by WebView2/intermediaries
    if resp_headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|ct| ct.contains("text/event-stream"))
        .unwrap_or(false)
    {
        resp_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    }

    let stream = upstream_resp.bytes_stream();
    let body = Body::from_stream(stream);

    let mut response = Response::new(body);
    *response.status_mut() = status;
    *response.headers_mut() = resp_headers;
    response
}

pub fn start_gateway(app_root: PathBuf, py_port: u16, public_port: u16) -> Result<(), String> {
    let addr: SocketAddr = format!("127.0.0.1:{public_port}")
        .parse()
        .map_err(|e| format!("Invalid bind address: {e}"))?;
    let listener = std::net::TcpListener::bind(addr)
        .map_err(|e| format!("Could not bind Rust gateway on 127.0.0.1:{public_port}: {e}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("Could not set gateway listener non-blocking: {e}"))?;

    let frontend_out = app_root.join("frontend").join("out");
    let index_html = frontend_out.join("index.html");
    let overlay_html = frontend_out.join("overlay.html");
    let data_dir = app_root.join("backend").join("data");
    let disk_cache = data_dir.join("poe_ninja_cache.json");

    let economy_state = EconomyState::new(disk_cache);
    let proxy_client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .no_gzip()
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let upstream_base = format!("http://127.0.0.1:{py_port}");
    let passive_tree_state =
        PassiveTreeState::new(data_dir.clone(), upstream_base.clone(), proxy_client.clone());
    let gems_state =
        GemsState::new(data_dir.join("pob_gems.json"), upstream_base.clone(), proxy_client.clone());
    let item_parser_state = ItemParserState::new(&data_dir);
    let crafting_state = CraftingState::new(data_dir);

    let proxy_state = ProxyState {
        client: proxy_client,
        upstream_base,
        economy: economy_state,
    };

    std::thread::Builder::new()
        .name("poa-rust-gateway".to_string())
        .spawn(move || {
            let rt = match tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(e) => {
                    eprintln!("[gateway] Failed to start Tokio runtime: {e}");
                    return;
                }
            };

            rt.block_on(async move {
                let tokio_listener = match tokio::net::TcpListener::from_std(listener) {
                    Ok(l) => l,
                    Err(e) => {
                        eprintln!("[gateway] Failed to wrap listener: {e}");
                        return;
                    }
                };

                let economy_router = Router::new()
                    .route("/api/economy/categories", get(economy::categories_handler))
                    .route("/api/economy/currency", get(economy::currency_handler))
                    .route("/api/economy/search", get(economy::search_handler))
                    .with_state(proxy_state.economy.clone());

                let passive_tree_router = Router::new()
                    .route("/api/passive-tree/layout", get(passive_tree::layout_handler))
                    .route(
                        "/api/passive-tree/art/bg/{name}",
                        get(passive_tree::art_bg_handler),
                    )
                    .route(
                        "/api/passive-tree/art/frame/{name}",
                        get(passive_tree::art_frame_handler),
                    )
                    .route(
                        "/api/passive-tree/art/atlas/{state}",
                        get(passive_tree::art_atlas_handler),
                    )
                    .route(
                        "/api/passive-tree/art/effects",
                        get(passive_tree::art_effects_handler),
                    )
                    .with_state(passive_tree_state);

                let gems_router = Router::new()
                    .route("/api/gems/details", post(gems::gem_details_handler))
                    .with_state(gems_state);

                let item_parser_router = Router::new()
                    .route("/api/parse-item", post(item_parser::parse_item_handler))
                    .with_state(item_parser_state);

                let craft_router = Router::new()
                    .route("/api/craft/bases", get(crafting::bases_handler))
                    .route("/api/craft/pool", get(crafting::pool_handler))
                    .route("/api/craft/step", post(crafting::step_handler))
                    .route("/api/craft/odds", post(crafting::odds_handler))
                    .with_state(crafting_state);

                let mut app = Router::new()
                    .merge(economy_router)
                    .merge(passive_tree_router)
                    .merge(gems_router)
                    .merge(item_parser_router)
                    .merge(craft_router)
                    .route("/api/{*rest}", any(reverse_proxy_handler))
                    .with_state(proxy_state);

                if overlay_html.is_file() {
                    app = app.route_service("/overlay", ServeFile::new(overlay_html));
                }

                if frontend_out.is_dir() {
                    let serve_dir = ServeDir::new(frontend_out).fallback(ServeFile::new(index_html));
                    app = app.fallback_service(serve_dir);
                }

                if let Err(e) = axum::serve(tokio_listener, app).await {
                    eprintln!("[gateway] Axum server error: {e}");
                }
            });
        })
        .map_err(|e| format!("Could not spawn Rust gateway thread: {e}"))?;

    Ok(())
}

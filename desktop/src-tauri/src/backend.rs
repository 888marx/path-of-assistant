use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const DEFAULT_PORT: u16 = 8765;
const MAX_PORT: u16 = 8775;
const INTERNAL_PY_START: u16 = 18765;
const INTERNAL_PY_END: u16 = 18775;
const BOOT_TIMEOUT: Duration = Duration::from_secs(20);
const POLL_INTERVAL: Duration = Duration::from_millis(50);

#[derive(Clone, Default)]
pub struct BackendState {
    pub port: Arc<Mutex<Option<u16>>>,
    child: Arc<Mutex<Option<Child>>>,
}

impl BackendState {
    pub fn port(&self) -> Option<u16> {
        *self.port.lock().ok()?
    }

    pub fn shutdown(&self) {
        let maybe_child = self.child.lock().ok().and_then(|mut g| g.take());
        if let Some(mut child) = maybe_child {
            let pid = child.id();
            #[cfg(target_os = "windows")]
            {
                let _ = Command::new("taskkill")
                    .args(["/F", "/T", "/PID", &pid.to_string()])
                    .creation_flags(CREATE_NO_WINDOW)
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = child.kill();
            }
            let _ = child.wait();
        }
    }
}

pub fn find_app_root() -> Result<PathBuf, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = env::current_exe() {
        let mut dir = exe.parent().map(Path::to_path_buf);
        for _ in 0..8 {
            if let Some(d) = dir {
                candidates.push(d.clone());
                dir = d.parent().map(Path::to_path_buf);
            } else {
                break;
            }
        }
    }
    if let Ok(cwd) = env::current_dir() {
        let mut dir = Some(cwd);
        for _ in 0..8 {
            if let Some(d) = dir {
                candidates.push(d.clone());
                dir = d.parent().map(Path::to_path_buf);
            } else {
                break;
            }
        }
    }
    #[cfg(target_os = "windows")]
    if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
        candidates.push(PathBuf::from(local_app_data).join("PathOfAssistant"));
    }

    for dir in candidates {
        if dir.join("backend").join("app").join("main.py").is_file() {
            return Ok(dir);
        }
    }

    Err("Could not locate backend/app/main.py relative to PathOfAssistant-Rust.exe.".to_string())
}

fn find_python(root: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    let venv_py = root.join("backend").join(".venv").join("Scripts").join("python.exe");
    #[cfg(not(target_os = "windows"))]
    let venv_py = root.join("backend").join(".venv").join("bin").join("python");

    if venv_py.is_file() {
        return venv_py;
    }

    #[cfg(target_os = "windows")]
    {
        PathBuf::from("python")
    }
    #[cfg(not(target_os = "windows"))]
    {
        PathBuf::from("python3")
    }
}

fn build_enriched_path() -> Option<String> {
    let current = env::var("PATH").unwrap_or_default();
    let mut extras: Vec<String> = Vec::new();

    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
            let base = PathBuf::from(&local_app_data).join("Microsoft").join("WinGet");
            let links = base.join("Links");
            if links.is_dir() {
                extras.push(links.to_string_lossy().to_string());
            }
            let packages = base.join("Packages");
            if let Ok(entries) = fs::read_dir(packages) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if name.starts_with("Google.AntigravityCLI") && entry.path().is_dir() {
                        extras.push(entry.path().to_string_lossy().to_string());
                    }
                }
            }
        }
    }

    if extras.is_empty() {
        return None;
    }

    let sep = if cfg!(target_os = "windows") { ";" } else { ":" };
    let mut combined = extras.join(sep);
    if !current.is_empty() {
        combined.push_str(sep);
        combined.push_str(&current);
    }
    Some(combined)
}

fn is_port_healthy(port: u16) -> bool {
    let addr = match format!("127.0.0.1:{port}").parse() {
        Ok(a) => a,
        Err(_) => return false,
    };
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(250)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(600)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(300)));

    let req = format!(
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }

    let mut buf = Vec::new();
    let _ = stream.read_to_end(&mut buf);
    if buf.is_empty() {
        return false;
    }
    let text = String::from_utf8_lossy(&buf);
    (text.starts_with("HTTP/1.1 200") || text.starts_with("HTTP/1.0 200"))
        && text.contains("\"status\"")
        && text.contains("\"ok\"")
}

fn is_port_free(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

fn find_running_port(port_file: &Path) -> Option<u16> {
    let mut candidates: Vec<u16> = Vec::new();
    if let Ok(raw) = fs::read_to_string(port_file) {
        if let Ok(saved) = raw.trim().parse::<u16>() {
            candidates.push(saved);
        }
    }
    for p in DEFAULT_PORT..=MAX_PORT {
        if !candidates.contains(&p) {
            candidates.push(p);
        }
    }
    // Check saved port synchronously first for instant warm attach.
    if let Some(&first) = candidates.first() {
        if is_port_healthy(first) {
            return Some(first);
        }
    }
    // Probe remaining ports in parallel (Windows closed-port connect waits full timeout).
    let rest: Vec<u16> = candidates.into_iter().skip(1).collect();
    let handles: Vec<_> = rest
        .into_iter()
        .map(|p| std::thread::spawn(move || if is_port_healthy(p) { Some(p) } else { None }))
        .collect();
    for h in handles {
        if let Ok(Some(p)) = h.join() {
            return Some(p);
        }
    }
    None
}

fn find_free_port_in_range(start: u16, end: u16) -> u16 {
    (start..=end)
        .find(|&p| is_port_free(p))
        .unwrap_or(start)
}

pub fn ensure_started(state: &BackendState) -> Result<u16, String> {
    let root = match find_app_root() {
        Ok(r) => r,
        Err(err) => {
            if let Some(existing_port) = find_running_port(Path::new("server_port.txt")) {
                if let Ok(mut guard) = state.port.lock() {
                    *guard = Some(existing_port);
                }
                return Ok(existing_port);
            }
            return Err(err);
        }
    };
    let backend_dir = root.join("backend");
    let data_dir = backend_dir.join("data");
    let port_file = data_dir.join("server_port.txt");

    // Reuse an already-running Path of Assistant backend (we don't own its process).
    if let Some(existing_port) = find_running_port(&port_file) {
        if let Ok(mut guard) = state.port.lock() {
            *guard = Some(existing_port);
        }
        return Ok(existing_port);
    }

    let public_port = find_free_port_in_range(DEFAULT_PORT, MAX_PORT);
    let py_port = find_free_port_in_range(INTERNAL_PY_START, INTERNAL_PY_END);
    let _ = fs::create_dir_all(&data_dir);
    let _ = fs::write(&port_file, public_port.to_string());

    let python = find_python(&root);
    let mut cmd = Command::new(&python);
    cmd.args([
        "-m",
        "uvicorn",
        "app.main:app",
        "--host",
        "127.0.0.1",
        "--port",
        &py_port.to_string(),
        "--log-level",
        "warning",
    ])
    .current_dir(&backend_dir)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null());

    if let Some(path) = build_enriched_path() {
        cmd.env("PATH", path);
    }

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let child = cmd.spawn().map_err(|e| {
        format!(
            "Failed to start Python backend ({}): {e}. Verify Python is installed or run setup.ps1.",
            python.display()
        )
    })?;

    if let Ok(mut guard) = state.child.lock() {
        *guard = Some(child);
    }

    let start = Instant::now();
    let mut py_ready = false;
    while start.elapsed() < BOOT_TIMEOUT {
        // Detect early crash
        if let Ok(mut guard) = state.child.lock() {
            if let Some(c) = guard.as_mut() {
                if let Ok(Some(status)) = c.try_wait() {
                    let _ = guard.take();
                    return Err(format!("Local backend exited early with status {status}."));
                }
            }
        }
        if is_port_healthy(py_port) {
            py_ready = true;
            break;
        }
        std::thread::sleep(POLL_INTERVAL);
    }

    if !py_ready {
        return Err(format!(
            "Timed out waiting for local engine on http://127.0.0.1:{py_port} after {}s.",
            BOOT_TIMEOUT.as_secs()
        ));
    }

    // Start the native Rust Axum gateway (static frontend + /api/economy/* + reverse proxy)
    crate::proxy::start_gateway(root, py_port, public_port)?;

    let gw_start = Instant::now();
    while gw_start.elapsed() < Duration::from_secs(5) {
        if is_port_healthy(public_port) {
            if let Ok(mut guard) = state.port.lock() {
                *guard = Some(public_port);
            }
            return Ok(public_port);
        }
        std::thread::sleep(Duration::from_millis(20));
    }

    Err(format!(
        "Rust gateway started on http://127.0.0.1:{public_port} but health proxy timed out."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_port_healthy_handles_split_tcp_packets() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral port");
        let port = listener.local_addr().expect("local_addr").port();

        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req_buf = [0u8; 512];
                let _ = stream.read(&mut req_buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n",
                );
                let _ = stream.flush();
                std::thread::sleep(Duration::from_millis(20));
                let _ = stream.write_all(br#"{"status":"ok"}"#);
                let _ = stream.flush();
            }
        });

        assert!(is_port_healthy(port));
        let _ = handle.join();
    }
}

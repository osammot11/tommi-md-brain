use reqwest::{Client, Method, Response, Url};
use security_framework::passwords::{get_generic_password, set_generic_password};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Write},
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{mpsc, Arc},
    time::Duration,
};
use tauri::{
    ipc::{InvokeBody, Request},
    webview::NewWindowResponse,
    AppHandle, Manager, RunEvent, State, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tempfile::{NamedTempFile, TempDir};
use tokio::sync::{oneshot, Mutex};
use uuid::Uuid;

const KEYCHAIN_SERVICE: &str = "com.produceavalue.tommi-brain.cloud";
const MAX_UPLOAD: usize = 25 * 1024 * 1024;

#[derive(Clone, Default, Deserialize, Serialize)]
struct Settings {
    vault: Option<PathBuf>,
    cloud: Option<String>,
}

#[derive(Serialize)]
struct ApiError {
    status: u16,
    message: String,
}

struct Backend {
    child: Child,
    base: Url,
    token: String,
}

impl Drop for Backend {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Desktop {
    config_dir: PathBuf,
    runtime: TempDir,
    node: PathBuf,
    http: Client,
    state: Mutex<Session>,
    _lock: File,
}

struct Session {
    settings: Settings,
    backend: Option<Arc<Backend>>,
}

impl Desktop {
    fn new(app: &AppHandle) -> Result<Self, Box<dyn std::error::Error>> {
        let config_dir = app.path().app_config_dir()?;
        fs::DirBuilder::new().recursive(true).mode(0o700).create(&config_dir)?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(config_dir.join("desktop.lock"))?;
        lock.try_lock()?;
        let settings = match fs::read(config_dir.join("settings.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Settings::default(),
            Err(error) => return Err(error.into()),
        };
        let runtime = tempfile::tempdir()?;
        for (file, source) in [
            ("package.json", r#"{"type":"module"}"#),
            ("server.js", include_str!("../../server.js")),
            ("sync-store.js", include_str!("../../sync-store.js")),
            ("desktop-sync.js", include_str!("../../desktop-sync.js")),
        ] {
            fs::write(runtime.path().join(file), source)?;
        }
        let executable = std::env::current_exe()?;
        let node = executable.with_file_name("brain-node");
        #[cfg(debug_assertions)]
        let node = if executable.parent().is_some_and(|dir| dir.ends_with("Contents/MacOS")) {
            node
        } else {
            Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries/brain-node")
        };
        let http = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(3))
            .build()?;
        Ok(Self {
            config_dir,
            runtime,
            node,
            http,
            state: Mutex::new(Session { settings, backend: None }),
            _lock: lock,
        })
    }

    fn write_settings(&self, settings: &Settings) -> Result<(), String> {
        let mut temp = NamedTempFile::new_in(&self.config_dir).map_err(display_error)?;
        serde_json::to_writer(temp.as_file_mut(), settings).map_err(display_error)?;
        temp.as_file().sync_all().map_err(display_error)?;
        temp.persist(self.config_dir.join("settings.json")).map_err(display_error)?;
        Ok(())
    }

    async fn start(&self, vault: &Path) -> Result<Arc<Backend>, String> {
        if !vault.is_dir() {
            return Err("Cartella locale non disponibile. Verifica il disco o scegli un’altra cartella.".into());
        }
        let vault = vault.to_owned();
        let program = self.node.clone();
        let script = self.runtime.path().join("server.js");
        let backups = self.config_dir.join("backups").join(format!("{:x}", Sha256::digest(vault.as_os_str().as_encoded_bytes())));
        if backups.starts_with(&vault) {
            return Err("Scegli una cartella dedicata alle note, senza le impostazioni di Brain.".into());
        }
        tauri::async_runtime::spawn_blocking(move || start_backend(&program, &script, &vault, &backups))
            .await
            .map_err(display_error)?
            .map(Arc::new)
    }

    async fn current_backend(&self, session: &mut Session) -> Result<Arc<Backend>, String> {
        if let Some(backend) = &session.backend {
            return Ok(Arc::clone(backend));
        }
        let vault = session.settings.vault.as_ref().ok_or("Scegli una cartella locale")?;
        let backend = self.start(vault).await?;
        session.backend = Some(Arc::clone(&backend));
        Ok(backend)
    }

    async fn backend(&self) -> Result<Arc<Backend>, String> {
        let mut session = self.state.lock().await;
        self.current_backend(&mut session).await
    }

    async fn send(&self, backend: &Backend, method: Method, path: &str, body: Vec<u8>, content_type: &str) -> Result<Response, ApiError> {
        let url = backend.base.join(path).map_err(internal_error)?;
        if url.origin() != backend.base.origin() || !url.path().starts_with("/api/") {
            return Err(internal_error("Percorso API non valido"));
        }
        let response = self.http.request(method, url)
            .bearer_auth(&backend.token)
            .header("Content-Type", content_type)
            .body(body)
            .send().await.map_err(|_| internal_error("Servizio locale non disponibile. Riapri Brain."))?;
        if response.status().is_success() {
            return Ok(response);
        }
        let status = response.status().as_u16();
        let detail = response.json::<serde_json::Value>().await.ok();
        let message = detail.as_ref().and_then(|data| data["error"].as_str())
            .unwrap_or("Operazione non riuscita").to_string();
        Err(ApiError { status, message })
    }
}

fn start_backend(node: &Path, script: &Path, vault: &Path, backups: &Path) -> Result<Backend, String> {
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let mut child = Command::new(node)
        .arg(script)
        .env_clear()
        .env("PORT", "0")
        .env("BRAIN_DESKTOP", "1")
        .env("BRAIN_DATA_DIR", vault)
        .env("BRAIN_BACKUP_DIR", backups)
        .env("BRAIN_API_TOKEN", &token)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(display_error)?;
    let stdout = child.stdout.take().expect("stdout piped");
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let _ = BufReader::new(stdout).read_line(&mut line);
        let _ = tx.send(line.trim().parse::<u16>().ok().filter(|port| *port != 0));
    });
    let ready = rx.recv_timeout(Duration::from_secs(12));
    let Some(port) = ready.ok().flatten() else {
        let status = child.try_wait().map_err(display_error)?;
        let _ = child.kill();
        let _ = child.wait();
        return Err(match status {
            Some(status) => format!("Il servizio locale di Brain si è arrestato durante l’avvio ({status})."),
            None if ready.is_err() => "Il servizio locale di Brain non ha risposto in tempo.".into(),
            None => "Il servizio locale di Brain non ha completato l’avvio.".into(),
        });
    };
    Ok(Backend { child, token, base: Url::parse(&format!("http://127.0.0.1:{port}/")).unwrap() })
}

fn display_error(error: impl std::fmt::Display) -> String { error.to_string() }
fn internal_error(error: impl std::fmt::Display) -> ApiError {
    ApiError { status: 500, message: display_error(error) }
}

#[tauri::command]
async fn desktop_settings(state: State<'_, Desktop>) -> Result<Settings, String> {
    Ok(state.state.lock().await.settings.clone())
}

#[tauri::command]
async fn choose_vault(app: AppHandle, state: State<'_, Desktop>) -> Result<Option<Settings>, String> {
    let (tx, rx) = oneshot::channel();
    app.dialog().file().set_title("Scegli la cartella delle note")
        .pick_folder(move |choice| { let _ = tx.send(choice); });
    let Some(FilePath::Path(vault)) = rx.await.map_err(display_error)? else { return Ok(None) };
    let vault = vault.canonicalize().map_err(display_error)?;
    let mut session = state.state.lock().await;
    if session.settings.vault.as_ref() == Some(&vault) && session.backend.is_some() {
        return Ok(Some(session.settings.clone()));
    }
    let changed = session.settings.vault.as_ref() != Some(&vault);
    let backend = state.start(&vault).await?;
    let settings = Settings { vault: Some(vault), cloud: if changed { None } else { session.settings.cloud.clone() } };
    state.write_settings(&settings)?;
    session.settings = settings.clone();
    session.backend = Some(backend);
    Ok(Some(settings))
}

#[tauri::command]
async fn open_vault(state: State<'_, Desktop>) -> Result<(), String> {
    let vault = state.state.lock().await.settings.vault.clone().ok_or("Scegli una cartella locale")?;
    Command::new("/usr/bin/open").arg(vault).spawn().map_err(display_error)?;
    Ok(())
}

#[tauri::command]
async fn configure_cloud(state: State<'_, Desktop>, origin: Option<String>, token: Option<String>) -> Result<Settings, String> {
    let mut session = state.state.lock().await;
    let cloud = if let Some(address) = origin {
        let url = Url::parse(address.trim()).map_err(|_| "Inserisci l’URL HTTPS di Brain")?;
        let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
        if (url.scheme() != "https" && !(local && url.scheme() == "http")) || url.host().is_none()
            || !url.username().is_empty() || url.password().is_some() || url.path() != "/"
            || url.query().is_some() || url.fragment().is_some()
        {
            return Err("Inserisci l’indirizzo principale HTTPS di Brain.".into());
        }
        let origin = url.origin().ascii_serialization();
        let credential = token.as_deref().map(str::trim).filter(|token| !token.is_empty());
        if let Some(credential) = credential {
            if credential.len() < 32 || !credential.bytes().all(|byte| (0x21..=0x7e).contains(&byte)) {
                return Err("Il token API richiede almeno 32 caratteri ASCII visibili.".into());
            }
            set_generic_password(KEYCHAIN_SERVICE, &origin, credential.as_bytes())
                .map_err(|_| "Impossibile salvare il token nel Portachiavi di macOS.")?;
        } else if session.settings.cloud.as_ref() != Some(&origin) {
            return Err("Inserisci il token API del server Brain.".into());
        }
        Some(origin)
    } else {
        None
    };
    let settings = Settings { vault: session.settings.vault.clone(), cloud };
    state.write_settings(&settings)?;
    session.settings = settings.clone();
    Ok(settings)
}

#[tauri::command]
async fn sync_now(state: State<'_, Desktop>) -> Result<serde_json::Value, ApiError> {
    let (origin, backend) = {
        let mut session = state.state.lock().await;
        let origin = session.settings.cloud.clone().ok_or_else(|| internal_error("Cloud da configurare"))?;
        let backend = state.current_backend(&mut session).await.map_err(internal_error)?;
        (origin, backend)
    };
    let secret = get_generic_password(KEYCHAIN_SERVICE, &origin)
        .map_err(|_| internal_error("Token non disponibile. Reinseriscilo nelle impostazioni cloud."))?;
    let token = String::from_utf8(secret).map_err(internal_error)?;
    let body = serde_json::to_vec(&serde_json::json!({ "origin": origin, "token": token })).map_err(internal_error)?;
    state.send(&backend, Method::POST, "/api/desktop/sync", body, "application/json").await?
        .json().await.map_err(internal_error)
}

#[tauri::command]
async fn local_api(state: State<'_, Desktop>, request: Request<'_>) -> Result<tauri::ipc::Response, ApiError> {
    let header = |name| request.headers().get(name).and_then(|value| value.to_str().ok());
    let path = header("brain-route").ok_or_else(|| internal_error("Percorso API richiesto"))?;
    let method = Method::from_bytes(header("brain-method").unwrap_or("GET").as_bytes()).map_err(internal_error)?;
    let route = path.split('?').next().unwrap_or_default();
    if !matches!(route, "/api/tree" | "/api/items" | "/api/search" | "/api/file" | "/api/raw" | "/api/trash"
        | "/api/trash/restore" | "/api/versions" | "/api/version" | "/api/versions/restore"
        | "/api/backups" | "/api/templates" | "/api/resolve" | "/api/links" | "/api/graph" | "/api/folders"
        | "/api/files" | "/api/upload" | "/api/move" | "/api/note-compose")
    {
        return Err(internal_error("Operazione locale non disponibile"));
    }
    let content_type = header("brain-content-type").unwrap_or("application/json");
    let body = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(value) if value.is_null() => Vec::new(),
        InvokeBody::Json(value) => {
            serde_json::from_value::<Vec<u8>>(value.clone()).map_err(internal_error)?
        }
    };
    if body.len() > MAX_UPLOAD {
        return Err(ApiError { status: 413, message: "File oltre il limite di 25 MB".into() });
    }
    let backend = state.backend().await.map_err(internal_error)?;
    let result = state.send(&backend, method, path, body, content_type).await?;
    if result.content_length().is_some_and(|size| size > MAX_UPLOAD as u64) {
        return Err(ApiError { status: 413, message: "Anteprima oltre il limite di 25 MB".into() });
    }
    Ok(tauri::ipc::Response::new(result.bytes().await.map_err(internal_error)?.to_vec()))
}

#[tauri::command]
async fn export_file(app: AppHandle, state: State<'_, Desktop>, path: String) -> Result<(), String> {
    let name = path.rsplit('/').next().filter(|value| !value.is_empty()).ok_or("Nome file richiesto")?;
    let mut query = url_query(&path);
    query.push_str("&download=1");
    let backend = state.backend().await?;
    let mut source = state.send(&backend, Method::GET, &format!("/api/file?{query}"), Vec::new(), "application/json")
        .await.map_err(|error| error.message)?;
    let (tx, rx) = oneshot::channel();
    app.dialog().file().set_title("Salva una copia").set_file_name(name)
        .save_file(move |choice| { let _ = tx.send(choice); });
    let Some(FilePath::Path(destination)) = rx.await.map_err(display_error)? else { return Ok(()) };
    let mut temp = NamedTempFile::new_in(destination.parent().ok_or("Destinazione non valida")?).map_err(display_error)?;
    while let Some(chunk) = source.chunk().await.map_err(display_error)? {
        temp.write_all(&chunk).map_err(display_error)?;
    }
    temp.persist(destination).map_err(display_error)?;
    Ok(())
}

fn url_query(path: &str) -> String {
    let mut url = Url::parse("http://localhost/").unwrap();
    url.query_pairs_mut().append_pair("path", path);
    url.query().unwrap_or_default().to_string()
}

#[tauri::command]
async fn copy_path(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut child = Command::new("/usr/bin/pbcopy")
            .env("LC_ALL", "en_US.UTF-8")
            .stdin(Stdio::piped())
            .spawn()
            .map_err(display_error)?;
        let mut input = child.stdin.take().ok_or("Appunti non disponibili")?;
        let written = input.write_all(path.as_bytes());
        drop(input);
        let status = child.wait().map_err(display_error)?;
        written.map_err(display_error)?;
        if !status.success() {
            return Err("Impossibile copiare il percorso negli appunti".into());
        }
        Ok(())
    })
    .await
    .map_err(display_error)?
}

#[tauri::command]
fn close_desktop(app: AppHandle) {
    app.exit(0);
}

fn ask_renderer_to_close(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval("window.dispatchEvent(new Event('brain-close-request'))");
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            desktop_settings, choose_vault, open_vault, configure_cloud, sync_now, local_api,
            export_file, copy_path, close_desktop
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                ask_renderer_to_close(window.app_handle());
            }
        })
        .setup(|app| {
            app.manage(Desktop::new(app.handle())?);
            WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
                .on_navigation(|url| {
                    (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                        || url.scheme() == "blob"
                })
                .on_new_window(|url, _| {
                    if matches!(url.scheme(), "https" | "http") {
                        let _ = Command::new("/usr/bin/open").arg(url.as_str()).spawn();
                    }
                    NewWindowResponse::Deny
                })
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Impossibile avviare Tommi Brain")
        .run(|app, event| {
            if let RunEvent::ExitRequested { api, code: None, .. } = event {
                if app.get_webview_window("main").is_some() {
                    api.prevent_exit();
                    ask_renderer_to_close(app);
                }
            }
        });
}

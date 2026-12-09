use std::fs;
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

static EXPORT_SEQ: AtomicU64 = AtomicU64::new(1);

use base64::Engine;
use nsh_core::file_dialog::{OpenDialog, SaveDialog};
use nsh_core::prelude::*;
use serde::Deserialize;

/// 默认的后台服务连接端点信息。
#[derive(Debug, Clone, JsObject)]
pub struct DaemonEndpoint {
    /// 建议连接的 Unix socket 路径。
    pub socket_path: String,
    /// 本机用户私有运行目录。
    pub run_dir: String,
    /// 当前用户主目录。
    pub home_dir: String,
}

/// 后台服务与安装包运行态检查结果。
#[derive(Debug, Clone, JsObject)]
pub struct BackgroundServiceInfo {
    /// 是否运行在已打包的 .app Bundle 中。
    pub packaged: bool,
    /// 运行模式："packaged" 或 "dev"。
    pub mode: String,
    /// 当前 socket 路径。
    pub socket_path: String,
    /// 当前 socket 是否可连通。
    pub daemon_running: bool,
    /// daemon.json 记录的 PID（若可用）。
    pub daemon_pid: Option<u32>,
    /// daemon.json 记录的 Vault 路径（若可用）。
    pub daemon_vault: Option<String>,
    /// 内嵌的 pipa-daemon 路径（若存在）。
    pub embedded_daemon: Option<String>,
    /// LaunchAgent plist 路径（若存在）。
    pub launch_agent_path: Option<String>,
}

/// 尝试自动拉起后台服务后的返回状态。
#[derive(Debug, Clone, JsObject)]
pub struct DaemonLaunchResult {
    /// 本次调用是否新拉起了进程（false 表示原本已在运行）。
    pub started: bool,
    /// 最终就绪的 Unix socket 路径。
    pub socket_path: String,
    /// 启动来源："existing" | "embedded" | "dev-bun"。
    pub source: String,
}

#[derive(Deserialize)]
struct DaemonMetaFile {
    #[serde(rename = "socketPath")]
    socket_path: Option<String>,
    pid: Option<u32>,
    vault: Option<String>,
}

fn user_home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn expand_home_path(raw: &str) -> PathBuf {
    if raw == "~" {
        return user_home();
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        return user_home().join(rest);
    }
    PathBuf::from(raw)
}

fn private_run_dir() -> PathBuf {
    if let Ok(pipa_home) = std::env::var("PIPA_HOME") {
        let trimmed = pipa_home.trim();
        if !trimmed.is_empty() {
            return expand_home_path(trimmed).join("run");
        }
    }
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return expand_home_path(trimmed).join("pipa").join("run");
        }
    }
    user_home().join(".config").join("pipa").join("run")
}

fn read_daemon_meta(run_dir: &Path) -> Option<DaemonMetaFile> {
    let raw = fs::read_to_string(run_dir.join("daemon.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

fn can_connect_socket(path: &str) -> bool {
    UnixStream::connect(path).is_ok()
}

fn detect_embedded_daemon() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let contents = exe.parent()?.parent()?;
    let candidate = contents.join("Resources").join("pipa-daemon");
    if candidate.is_file() {
        Some(candidate)
    } else {
        None
    }
}

fn detect_sibling_daemon() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let candidate = exe.parent()?.join("pipa-daemon");
    if candidate.is_file() {
        Some(candidate)
    } else {
        None
    }
}

fn detect_dev_repo_root() -> Option<PathBuf> {
    let mut dir = std::env::current_dir().ok()?;
    for _ in 0..5 {
        if dir.join("src").join("cli.ts").is_file() && dir.join("package.json").is_file() {
            return Some(dir);
        }
        if !dir.pop() {
            break;
        }
    }
    None
}

fn find_bun_binary() -> Option<PathBuf> {
    let candidates = [
        user_home().join(".bun").join("bin").join("bun"),
        PathBuf::from("/opt/homebrew/bin/bun"),
        PathBuf::from("/usr/local/bin/bun"),
    ];
    for c in candidates {
        if c.is_file() {
            return Some(c);
        }
    }
    Some(PathBuf::from("bun"))
}

/// pipa macOS 原生能力模块（文件夹选择、安全导出、Finder 定位与后台 Daemon 拉起）。
#[module]
pub struct PipaPlatform;

#[module]
impl PipaPlatform {
    /// 打开系统文件夹选择器让用户选择 Vault 目录；取消时返回 null。
    pub async fn pick_vault_folder(initial_dir: Option<String>) -> Result<Option<String>, String> {
        let mut dialog = OpenDialog::folders()
            .title("选择 pipa Vault 目录")
            .button_label("选择");
        if let Some(dir) = initial_dir.filter(|s| !s.trim().is_empty()) {
            dialog = dialog.directory(PathBuf::from(dir));
        }
        let picked = pick_paths(dialog).await?;
        Ok(picked.and_then(|mut list| list.drain(..).next().map(|p| p.to_string_lossy().to_string())))
    }

    /// 打开系统保存对话框让用户指定产物导出位置；取消时返回 null。
    pub async fn pick_export_path(suggested_name: String) -> Result<Option<String>, String> {
        let clean = Path::new(&suggested_name)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| "artifact.txt".to_string());
        let dialog = SaveDialog::new()
            .file_name(clean)
            .title("导出交付产物")
            .button_label("导出");
        let picked = pick_save_path(dialog).await?;
        Ok(picked.map(|p| p.to_string_lossy().to_string()))
    }

    /// 将 Base64 编码的产物字节原子写入指定路径（支持 `~/` 前缀，供终端文本路径回退复用）。
    pub async fn write_export_file(path: String, bytes_base64: String) -> Result<u32, String> {
        blocking(move || -> Result<u32, String> {
            let trimmed = path.trim();
            if trimmed.is_empty() {
                return Err("请输入导出目标路径".to_string());
            }
            let target = expand_home_path(trimmed);
            let parent = target
                .parent()
                .ok_or_else(|| "导出目标路径缺少父目录".to_string())?;
            if !parent.exists() {
                fs::create_dir_all(parent).map_err(|e| format!("创建导出目录失败: {}", e))?;
            }
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(bytes_base64.as_bytes())
                .map_err(|e| format!("解码产物内容失败: {}", e))?;
            let len = u32::try_from(bytes.len()).map_err(|_| "产物超出导出大小限制".to_string())?;
            let seq = EXPORT_SEQ.fetch_add(1, Ordering::Relaxed);
            let tmp = parent.join(format!(".pipa-export-{}-{}.tmp", std::process::id(), seq));
            fs::write(&tmp, &bytes).map_err(|e| format!("写入临时文件失败: {}", e))?;
            if let Err(e) = fs::rename(&tmp, &target) {
                let _ = fs::remove_file(&tmp);
                return Err(format!("写入导出文件失败: {}", e));
            }
            Ok(len)
        })
        .await
        .map_err(|e| format!("后台任务执行失败: {}", e))?
    }

    /// 在 Finder 中选中并显示本地目录或文件。
    pub async fn reveal_in_finder(path: String) -> Result<(), String> {
        reveal_path(PathBuf::from(path)).await
    }

    /// 读取本机默认的后台服务 socket 端点。
    pub fn default_socket_info() -> DaemonEndpoint {
        let run_dir = private_run_dir();
        let meta = read_daemon_meta(&run_dir);
        let socket_path = meta
            .and_then(|m| m.socket_path)
            .unwrap_or_else(|| run_dir.join("pipa.sock").to_string_lossy().to_string());
        DaemonEndpoint {
            socket_path,
            run_dir: run_dir.to_string_lossy().to_string(),
            home_dir: user_home().to_string_lossy().to_string(),
        }
    }

    /// 检查当前运行形态（App Bundle / 开发模式）、后台服务连通性与自启动文件状态。
    pub fn background_service_status(socket_path: Option<String>) -> BackgroundServiceInfo {
        let run_dir = private_run_dir();
        let meta = read_daemon_meta(&run_dir);
        let sock = socket_path
            .filter(|s| !s.trim().is_empty())
            .or_else(|| meta.as_ref().and_then(|m| m.socket_path.clone()))
            .unwrap_or_else(|| run_dir.join("pipa.sock").to_string_lossy().to_string());
        let embedded = detect_embedded_daemon();
        let packaged = embedded.is_some();
        let launch_agent = user_home()
            .join("Library")
            .join("LaunchAgents")
            .join("io.pipa.daemon.plist");
        BackgroundServiceInfo {
            packaged,
            mode: if packaged {
                "packaged".to_string()
            } else {
                "dev".to_string()
            },
            socket_path: sock.clone(),
            daemon_running: can_connect_socket(&sock),
            daemon_pid: meta.as_ref().and_then(|m| m.pid),
            daemon_vault: meta.as_ref().and_then(|m| m.vault.clone()),
            embedded_daemon: embedded.map(|p| p.to_string_lossy().to_string()),
            launch_agent_path: launch_agent
                .exists()
                .then(|| launch_agent.to_string_lossy().to_string()),
        }
    }

    /// 确保本地后台服务正在运行；若未启动则优先拉起内嵌 daemon，开发态回退到仓库 bun cli。
    pub async fn ensure_daemon_running(
        vault: Option<String>,
        socket_path: Option<String>,
    ) -> Result<DaemonLaunchResult, String> {
        blocking(move || -> Result<DaemonLaunchResult, String> {
            let run_dir = private_run_dir();
            let explicit_sock = socket_path.filter(|s| !s.trim().is_empty());
            let meta = read_daemon_meta(&run_dir);
            let target_sock = explicit_sock
                .clone()
                .or_else(|| meta.and_then(|m| m.socket_path))
                .unwrap_or_else(|| run_dir.join("pipa.sock").to_string_lossy().to_string());

            if can_connect_socket(&target_sock) {
                return Ok(DaemonLaunchResult {
                    started: false,
                    socket_path: target_sock,
                    source: "existing".to_string(),
                });
            }

            let (mut cmd, source) = if let Some(bin) = detect_embedded_daemon() {
                let mut c = Command::new(bin);
                c.arg("daemon");
                (c, "embedded".to_string())
            } else if let Some(bin) = detect_sibling_daemon() {
                let mut c = Command::new(bin);
                c.arg("daemon");
                (c, "sibling".to_string())
            } else if let Some(repo) = detect_dev_repo_root() {
                let bun = find_bun_binary().ok_or_else(|| "未找到 bun 可执行文件".to_string())?;
                let mut c = Command::new(bun);
                c.current_dir(&repo);
                c.arg(repo.join("src").join("cli.ts"));
                c.arg("daemon");
                (c, "dev-bun".to_string())
            } else {
                let mut c = Command::new("pipa");
                c.arg("daemon");
                (c, "path-cli".to_string())
            };

            if let Some(ref sock) = explicit_sock {
                cmd.arg("--socket").arg(sock);
            }
            if let Some(v) = vault.filter(|s| !s.trim().is_empty()) {
                cmd.arg("--vault").arg(v);
            }
            // 让后台服务脱离前台进程组，避免关闭前台或终端信号连带杀掉 daemon。
            cmd.process_group(0);
            cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());

            // CLI 与 TUI 共用握手、并发冷启动和就绪判断。只等待短命的启动器。
            let output = cmd.arg("--ensure").output().map_err(|e| format!("启动后台服务失败：{}", e))?;
            if !output.status.success() {
                return Err(format!("启动后台服务失败：{}", String::from_utf8_lossy(&output.stderr).trim()));
            }
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Ready { started: bool, socket_path: String }
            let ready: Ready = serde_json::from_slice(&output.stdout)
                .map_err(|e| format!("后台服务就绪信息无效：{}", e))?;
            Ok(DaemonLaunchResult {
                started: ready.started,
                socket_path: ready.socket_path,
                source: if ready.started { source } else { "existing".to_string() },
            })
        })
        .await
        .map_err(|e| format!("后台任务执行失败: {}", e))?
    }
}

use std::cell::RefCell;
use std::io::{BufRead, BufReader, Write};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::rc::Rc;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::time::Duration;

use nsh_core::prelude::*;

#[derive(Default)]
struct Listeners {
    next_id: u64,
    lines: Vec<(u64, Callback<String>)>,
    closes: Vec<(u64, Callback<String>)>,
}

struct ActiveConn {
    writer: Mutex<UnixStream>,
    reader_stream: UnixStream,
    closed: Arc<AtomicBool>,
}

enum ReaderMsg {
    Line(String),
    Close(String),
}

/// 面向 pipa 后台服务的 Unix domain socket 行协议客户端。
#[class]
pub struct PipaClient {
    socket_path: String,
    conn: Arc<Mutex<Option<ActiveConn>>>,
    listeners: Rc<RefCell<Listeners>>,
}

#[cfg(target_os = "macos")]
fn verify_peer_uid(stream: &UnixStream) -> Result<(), String> {
    use std::os::fd::AsRawFd;
    let mut euid: libc::uid_t = 0;
    let mut egid: libc::gid_t = 0;
    // SAFETY: getpeereid is standard BSD/macOS API on a valid Unix socket fd.
    let rc = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut euid, &mut egid) };
    if rc != 0 {
        return Err("无法验证后台服务进程身份".to_string());
    }
    // SAFETY: geteuid has no preconditions.
    let self_uid = unsafe { libc::geteuid() };
    if euid != self_uid {
        return Err(format!(
            "拒绝连接非当前用户的后台服务（peer uid={}, self uid={}）",
            euid, self_uid
        ));
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn verify_peer_uid(_stream: &UnixStream) -> Result<(), String> {
    Ok(())
}

fn post_line(listeners: &Rc<RefCell<Listeners>>, line: String) {
    let snapshot: Vec<Callback<String>> = listeners
        .borrow()
        .lines
        .iter()
        .map(|(_, cb)| cb.clone())
        .collect();
    for cb in snapshot {
        cb.post(line.clone());
    }
}

fn post_close(listeners: &Rc<RefCell<Listeners>>, reason: String) {
    let snapshot: Vec<Callback<String>> = listeners
        .borrow()
        .closes
        .iter()
        .map(|(_, cb)| cb.clone())
        .collect();
    for cb in snapshot {
        cb.post(reason.clone());
    }
}

#[class]
impl PipaClient {
    /// 创建指向指定 Unix socket 路径的客户端实例。
    pub fn new(socket_path: String) -> Self {
        Self {
            socket_path,
            conn: Arc::new(Mutex::new(None)),
            listeners: Rc::new(RefCell::new(Listeners::default())),
        }
    }

    /// 异步连接到后台 Unix domain socket 并启动后台逐行读取线程。
    pub async fn connect(this: Instance<Self>, timeout_ms: Option<u32>) -> Result<(), String> {
        let (socket_path, conn_arc, listeners_rc) =
            this.with(|c| (c.socket_path.clone(), Arc::clone(&c.conn), Rc::clone(&c.listeners)));

        if let Some(prev) = conn_arc.lock().unwrap().take() {
            prev.closed.store(true, Ordering::SeqCst);
            let _ = prev.reader_stream.shutdown(Shutdown::Both);
        }

        let wait_ms = timeout_ms.unwrap_or(5_000).max(100) as u64;
        let stream = blocking(move || -> Result<UnixStream, String> {
            let s = UnixStream::connect(&socket_path)
                .map_err(|e| format!("无法连接后台服务 ({}): {}", socket_path, e))?;
            verify_peer_uid(&s)?;
            s.set_write_timeout(Some(Duration::from_millis(wait_ms)))
                .map_err(|e| format!("设置写入超时失败: {}", e))?;
            Ok(s)
        })
        .await
        .map_err(|e| format!("后台任务执行失败: {}", e))??;

        let reader_stream = stream
            .try_clone()
            .map_err(|e| format!("复制 socket 句柄失败: {}", e))?;
        let reader_clone = reader_stream
            .try_clone()
            .map_err(|e| format!("复制读端句柄失败: {}", e))?;
        let closed = Arc::new(AtomicBool::new(false));
        let closed_for_thread = Arc::clone(&closed);

        {
            let mut guard = conn_arc.lock().unwrap();
            *guard = Some(ActiveConn {
                writer: Mutex::new(stream),
                reader_stream,
                closed,
            });
        }

        let (tx, mut rx) = mpsc::channel::<ReaderMsg>();
        let conn_weak = Arc::downgrade(&conn_arc);
        std::thread::Builder::new()
            .name("pipa-ipc-reader".to_string())
            .spawn(move || {
                let mut reader = BufReader::new(reader_clone);
                let mut line = String::new();
                let close_reason = loop {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) => break "eof".to_string(),
                        Ok(_) => {
                            if line.len() > 32 * 1024 * 1024 {
                                break "frame_too_large".to_string();
                            }
                            let trimmed = line.trim_end_matches(['\r', '\n']);
                            if !trimmed.is_empty() && tx.send(ReaderMsg::Line(trimmed.to_string())).is_err() {
                                break "receiver_dropped".to_string();
                            }
                        }
                        Err(e) => {
                            if closed_for_thread.load(Ordering::SeqCst) {
                                break "closed".to_string();
                            }
                            break format!("read_error: {}", e);
                        }
                    }
                };
                if let Some(conn_ref) = conn_weak.upgrade() {
                    let mut guard = conn_ref.lock().unwrap();
                    if let Some(active) = guard.as_ref() {
                        if Arc::ptr_eq(&active.closed, &closed_for_thread) {
                            *guard = None;
                        }
                    }
                }
                if !closed_for_thread.load(Ordering::SeqCst) {
                    let _ = tx.send(ReaderMsg::Close(close_reason));
                }
            })
            .map_err(|e| format!("启动读线程失败: {}", e))?;

        let _pump = spawn(async move {
            loop {
                let Ok((next_rx, msg)) = blocking(move || {
                    let msg = rx.recv();
                    (rx, msg)
                })
                .await
                else {
                    break;
                };
                rx = next_rx;
                match msg {
                    Ok(ReaderMsg::Line(l)) => post_line(&listeners_rc, l),
                    Ok(ReaderMsg::Close(reason)) => {
                        post_close(&listeners_rc, reason);
                        break;
                    }
                    Err(_) => break,
                }
            }
        });

        Ok(())
    }

    /// 异步发送一行 NDJSON 帧（自动追加换行符）。
    pub async fn send_line(this: Instance<Self>, line: String) -> Result<(), String> {
        let conn_arc = this.with(|c| Arc::clone(&c.conn));
        blocking(move || -> Result<(), String> {
            let guard = conn_arc.lock().unwrap();
            let active = guard
                .as_ref()
                .ok_or_else(|| "后台服务未连接".to_string())?;
            let mut writer = active.writer.lock().unwrap();
            writer
                .write_all(line.as_bytes())
                .and_then(|_| writer.write_all(b"\n"))
                .and_then(|_| writer.flush())
                .map_err(|e| format!("发送请求失败: {}", e))
        })
        .await
        .map_err(|e| format!("后台任务执行失败: {}", e))?
    }

    /// 订阅后台服务推送的每一行 NDJSON 消息。
    pub fn on_line(&mut self, #[args(line)] listener: Callback<String>) -> Stop {
        let listeners = Rc::clone(&self.listeners);
        let id = {
            let mut guard = listeners.borrow_mut();
            guard.next_id += 1;
            let id = guard.next_id;
            guard.lines.push((id, listener));
            id
        };
        Stop::new(move || {
            let mut guard = listeners.borrow_mut();
            guard.lines.retain(|(item_id, _)| *item_id != id);
        })
    }

    /// 订阅连接关闭或读取异常事件。
    pub fn on_close(&mut self, #[args(reason)] listener: Callback<String>) -> Stop {
        let listeners = Rc::clone(&self.listeners);
        let id = {
            let mut guard = listeners.borrow_mut();
            guard.next_id += 1;
            let id = guard.next_id;
            guard.closes.push((id, listener));
            id
        };
        Stop::new(move || {
            let mut guard = listeners.borrow_mut();
            guard.closes.retain(|(item_id, _)| *item_id != id);
        })
    }

    /// 当前是否持有活跃连接。
    pub fn is_connected(&self) -> bool {
        self.conn.lock().unwrap().is_some()
    }

    /// 主动断开连接并唤醒读线程退出。
    pub fn close(&mut self) {
        if let Some(active) = self.conn.lock().unwrap().take() {
            active.closed.store(true, Ordering::SeqCst);
            let _ = active.reader_stream.shutdown(Shutdown::Both);
        }
    }
}

impl Drop for PipaClient {
    fn drop(&mut self) {
        self.close();
    }
}

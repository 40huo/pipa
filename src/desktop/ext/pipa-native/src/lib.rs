mod client;
mod platform;

use nsh_core::prelude::*;

pub use client::PipaClient;
pub use platform::{BackgroundServiceInfo, DaemonEndpoint, DaemonLaunchResult, PipaPlatform};

#[native_module("pipa-native")]
fn native(registry: &mut Registry) {
    registry.class::<PipaClient>().module::<PipaPlatform>();
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixListener;
    use std::path::PathBuf;

    use serde_json::Value;

    #[test]
    fn protocol_samples_parse_cleanly() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("..")
            .join("..")
            .join("tests")
            .join("fixtures")
            .join("protocol-samples.json");
        let raw = std::fs::read_to_string(&path).expect("read protocol-samples.json");
        let doc: Value = serde_json::from_str(&raw).expect("valid JSON");
        assert_eq!(doc["protocolVersion"], 1);
        assert!(!doc["clientFrames"].as_array().unwrap().is_empty());
        assert!(!doc["serverFrames"].as_array().unwrap().is_empty());
        for frame in doc["serverFrames"].as_array().unwrap() {
            assert!(frame["type"].as_str().is_some());
        }
    }

    #[test]
    fn unix_socket_ndjson_roundtrip() {
        let sock = PathBuf::from(format!("/tmp/pipa-rust-test-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&sock);
        let listener = UnixListener::bind(&sock).expect("bind test unix socket");
        let sock_client = sock.clone();

        let server = std::thread::spawn(move || {
            let (mut conn, _) = listener.accept().expect("accept");
            let mut reader = BufReader::new(conn.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let req: Value = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(req["type"], "ping");
            let pong = serde_json::json!({ "type": "pong", "id": req["id"], "now": "2026-12-05T02:00:00" });
            conn.write_all(format!("{pong}\n").as_bytes()).unwrap();
            conn.flush().unwrap();
        });

        let mut client = std::os::unix::net::UnixStream::connect(&sock_client).expect("connect");
        let ping = serde_json::json!({ "type": "ping", "id": "p-1" });
        client.write_all(format!("{ping}\n").as_bytes()).unwrap();
        client.flush().unwrap();
        let mut reader = BufReader::new(client);
        let mut resp = String::new();
        reader.read_line(&mut resp).unwrap();
        let val: Value = serde_json::from_str(resp.trim()).unwrap();
        assert_eq!(val["type"], "pong");
        assert_eq!(val["id"], "p-1");

        server.join().unwrap();
        let _ = std::fs::remove_file(&sock);
    }
}

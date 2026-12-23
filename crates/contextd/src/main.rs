//! `op-contextd` — One Persona v2 L4 context gateway daemon.
//!
//! Usage: `op-contextd --socket <path> --state-dir <dir> [--config <path>]`

use std::path::PathBuf;
use std::sync::Arc;

use contextd::server::{apply_config, build_state, run_server};
use tokio::sync::watch;

#[derive(Debug)]
struct Args {
    socket: PathBuf,
    state_dir: PathBuf,
    config: Option<PathBuf>,
}

fn parse_args() -> Result<Args, String> {
    let mut socket: Option<PathBuf> = None;
    let mut state_dir: Option<PathBuf> = None;
    let mut config: Option<PathBuf> = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--socket" => {
                socket = Some(PathBuf::from(
                    args.next().ok_or("--socket requires a path")?,
                ));
            }
            "--state-dir" => {
                state_dir = Some(PathBuf::from(
                    args.next().ok_or("--state-dir requires a path")?,
                ));
            }
            "--config" => {
                config = Some(PathBuf::from(
                    args.next().ok_or("--config requires a path")?,
                ));
            }
            "-h" | "--help" => {
                println!(
                    "op-contextd --socket <path> --state-dir <dir> [--config <path>]"
                );
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }
    Ok(Args {
        socket: socket.ok_or("--socket is required")?,
        state_dir: state_dir.ok_or("--state-dir is required")?,
        config,
    })
}

#[tokio::main]
async fn main() {
    if let Err(err) = run().await {
        eprintln!("op-contextd: {err}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let args = parse_args()?;
    let (state, cfg) = build_state(&args.state_dir, args.config.as_deref())
        .await
        .map_err(|e| e.message)?;
    if let Some(cfg) = &cfg {
        apply_config(&state, cfg).await.map_err(|e| e.message)?;
    }

    // Graceful shutdown on SIGINT/SIGTERM.
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let tx_signal = shutdown_tx.clone();
    tokio::spawn(async move {
        let mut sigint =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())
                .expect("install SIGINT handler");
        let mut sigterm =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                .expect("install SIGTERM handler");
        tokio::select! {
            _ = sigint.recv() => {}
            _ = sigterm.recv() => {}
        }
        let _ = tx_signal.send(true);
    });

    let state: Arc<contextd::policy::ContextdState> = state;
    run_server(args.socket.clone(), state, shutdown_rx)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

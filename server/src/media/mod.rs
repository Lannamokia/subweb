//! Media probing, transcoding, spectrum generation and the job queue.

pub mod audio;
pub mod probe;
pub mod progress;
pub mod queue;
pub mod spectrum;
pub mod transcode;

use std::path::Path;

use tokio::io::AsyncBufReadExt;

use crate::config::AppConfig;
use crate::error::AppError;

/// Ensure a path is inside the configured asset directory.
///
/// # Errors
///
/// Returns an error when the resolved path escapes the asset directory.
pub fn safe_asset_path(
    config: &AppConfig,
    asset_id: &str,
    relative: &str,
) -> Result<std::path::PathBuf, AppError> {
    let base = config.asset_dir(asset_id);
    let mut path = base.join(relative);
    let normalized = path
        .components()
        .try_fold(std::path::PathBuf::new(), |mut acc, component| {
            use std::path::Component;
            match component {
                Component::ParentDir => {
                    acc.pop();
                }
                Component::CurDir => {}
                other => acc.push(other.as_os_str()),
            }
            Some(acc)
        })
        .ok_or_else(|| AppError::Invalid("invalid media path".to_owned()))?;
    path = normalized;
    if !path.starts_with(base) {
        return Err(AppError::Forbidden(
            "media path escapes asset directory".to_owned(),
        ));
    }
    Ok(path)
}

/// Probe whether a file exists and is a regular file.
#[must_use]
pub fn is_regular_file(path: &Path) -> bool {
    path.metadata().is_ok_and(|metadata| metadata.is_file())
}

/// Run an external command without a shell, with timeout and cancellation.
///
/// # Errors
///
/// Returns an error for spawn failures, non-zero exits, timeouts and cancellation.
pub async fn run_command(
    program: &str,
    args: &[String],
    timeout: std::time::Duration,
    cancel: Option<&tokio_util::sync::CancellationToken>,
) -> Result<std::process::Output, AppError> {
    let mut command = tokio::process::Command::new(program);
    command.args(args).kill_on_drop(true);
    let output = if let Some(token) = cancel {
        tokio::select! {
            result = tokio::time::timeout(timeout, command.output()) => result,
            () = token.cancelled() => {
                return Err(AppError::Media("media job cancelled".to_owned()));
            }
        }
    } else {
        tokio::time::timeout(timeout, command.output()).await
    };
    match output {
        Ok(Ok(output)) => Ok(output),
        Ok(Err(err)) => Err(AppError::Media(format!("cannot run {program}: {err}"))),
        Err(_) => Err(AppError::Media(format!(
            "{program} exceeded the {}s timeout",
            timeout.as_secs()
        ))),
    }
}

/// Run a command and require a successful exit status.
///
/// # Errors
///
/// Returns a sanitized media error containing the last stderr lines.
pub async fn run_command_checked(
    program: &str,
    args: &[String],
    timeout: std::time::Duration,
    cancel: Option<&tokio_util::sync::CancellationToken>,
) -> Result<std::process::Output, AppError> {
    let output = run_command(program, args, timeout, cancel).await?;
    if output.status.success() {
        return Ok(output);
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let tail: String = stderr
        .lines()
        .rev()
        .take(6)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join("\n");
    Err(AppError::Media(format!(
        "{program} exited with {}: {}",
        output.status,
        sanitize_message(&tail)
    )))
}

/// Run `FFmpeg` with `-progress pipe:1`, streaming parsed fractions to a channel.
///
/// Stderr is retained as a bounded tail so a failed command still produces the
/// same diagnostic quality as [`run_command_checked`]. Progress updates are
/// best-effort: a full channel drops samples instead of blocking the child.
///
/// # Errors
///
/// Returns an error for spawn failures, non-zero exits, timeouts and cancellation.
#[expect(
    clippy::too_many_lines,
    reason = "spawn, stream and timeout handling share one child lifecycle"
)]
pub async fn run_command_with_progress(
    program: &str,
    args: &[String],
    timeout: std::time::Duration,
    cancel: Option<&tokio_util::sync::CancellationToken>,
    duration_ms: i64,
    progress: Option<tokio::sync::mpsc::Sender<f64>>,
) -> Result<std::process::Output, AppError> {
    use std::process::Stdio;

    enum WaitOutcome {
        Exited(std::io::Result<std::process::ExitStatus>),
        TimedOut,
        Cancelled,
    }

    let mut command = tokio::process::Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|err| AppError::Media(format!("cannot run {program}: {err}")))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::internal("ffmpeg stdout pipe unavailable"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| AppError::internal("ffmpeg stderr pipe unavailable"))?;

    let stdout_task = tokio::spawn(async move {
        let mut lines = tokio::io::BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(fraction) = progress::parse_ffmpeg_progress_line(&line, duration_ms) {
                if let Some(sender) = &progress {
                    let _ = sender.try_send(fraction);
                }
            }
        }
    });
    let stderr_task = tokio::spawn(async move {
        let mut reader = tokio::io::BufReader::new(stderr);
        let mut tail: Vec<String> = Vec::new();
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let trimmed = line.trim_end();
                    if !trimmed.is_empty() {
                        tail.push(trimmed.chars().take(2048).collect());
                        if tail.len() > 12 {
                            tail.remove(0);
                        }
                    }
                }
            }
        }
        tail.join("\n")
    });

    let outcome = if let Some(token) = cancel {
        tokio::select! {
            result = tokio::time::timeout(timeout, child.wait()) => match result {
                Ok(status) => WaitOutcome::Exited(status),
                Err(_) => WaitOutcome::TimedOut,
            },
            () = token.cancelled() => WaitOutcome::Cancelled,
        }
    } else {
        match tokio::time::timeout(timeout, child.wait()).await {
            Ok(status) => WaitOutcome::Exited(status),
            Err(_) => WaitOutcome::TimedOut,
        }
    };

    match outcome {
        WaitOutcome::Exited(Ok(status)) => {
            let _ = stdout_task.await;
            let stderr = stderr_task.await.unwrap_or_default();
            if status.success() {
                Ok(std::process::Output {
                    status,
                    stdout: Vec::new(),
                    stderr: stderr.into_bytes(),
                })
            } else {
                Err(AppError::Media(format!(
                    "{program} exited with {status}: {}",
                    sanitize_message(&stderr)
                )))
            }
        }
        WaitOutcome::Exited(Err(err)) => {
            let _ = child.kill().await;
            stdout_task.abort();
            stderr_task.abort();
            Err(AppError::Media(format!("cannot run {program}: {err}")))
        }
        WaitOutcome::TimedOut => {
            let _ = child.kill().await;
            stdout_task.abort();
            stderr_task.abort();
            Err(AppError::Media(format!(
                "{program} exceeded the {}s timeout",
                timeout.as_secs()
            )))
        }
        WaitOutcome::Cancelled => {
            let _ = child.kill().await;
            stdout_task.abort();
            stderr_task.abort();
            Err(AppError::Media("media job cancelled".to_owned()))
        }
    }
}

/// Remove absolute temporary paths from messages shown to clients.
#[must_use]
pub fn sanitize_message(message: &str) -> String {
    let mut result = String::with_capacity(message.len().min(2000));
    for part in message.split_whitespace() {
        let absolute_path = part.starts_with('/') && !part.starts_with("/dev/");
        if !absolute_path && !part.contains("/data/") && !part.contains("/tmp/") && part.len() < 300
        {
            if !result.is_empty() {
                result.push(' ');
            }
            result.push_str(part);
        }
    }
    result.chars().take(2000).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn command_cancellation_stops_the_child_promptly() {
        let token = tokio_util::sync::CancellationToken::new();
        let cancel = token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            cancel.cancel();
        });
        let started = std::time::Instant::now();
        let error = run_command(
            "sleep",
            &["5".to_owned()],
            std::time::Duration::from_secs(10),
            Some(&token),
        )
        .await
        .expect_err("cancelled command");
        assert!(error.to_string().contains("cancelled"));
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }
}

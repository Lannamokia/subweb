//! SQLite write-transaction concurrency and busy retries.

#[expect(
    dead_code,
    reason = "shared test helpers are used by different integration binaries"
)]
mod common;

use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use subweb_server::db::{Db, retry_busy};
use subweb_server::error::AppError;

async fn open(dir: &Path) -> Db {
    Db::connect(&common::test_config(dir))
        .await
        .expect("connect sqlite")
}

async fn seed(db: &Db) {
    sqlx::query("CREATE TABLE counters (id INTEGER PRIMARY KEY, value TEXT NOT NULL)")
        .execute(&db.pool)
        .await
        .expect("create table");
    sqlx::query("INSERT INTO counters (id, value) VALUES (1, 'initial')")
        .execute(&db.pool)
        .await
        .expect("insert row");
}

#[tokio::test]
async fn write_transaction_waits_for_the_writer_lock() {
    let dir = tempfile::tempdir().expect("tempdir");
    let holder = open(dir.path()).await;
    let contender = open(dir.path()).await;
    seed(&holder).await;

    let mut held = holder.begin_write().await.expect("begin holder");
    sqlx::query("UPDATE counters SET value = 'held' WHERE id = 1")
        .execute(&mut *held)
        .await
        .expect("hold write lock");

    // The contender reads before it writes. A deferred transaction fails that
    // immediately with SQLITE_BUSY; BEGIN IMMEDIATE waits for the commit.
    let (outcome, ()) = tokio::join!(
        async {
            let mut tx = contender.begin_write().await?;
            let value: String = sqlx::query_scalar("SELECT value FROM counters WHERE id = 1")
                .fetch_one(&mut *tx)
                .await?;
            sqlx::query("UPDATE counters SET value = 'contender' WHERE id = 1")
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
            Ok::<String, AppError>(value)
        },
        async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            held.commit().await.expect("commit holder");
        }
    );

    assert_eq!(
        outcome.expect("write transaction must wait instead of failing"),
        "held"
    );
}

#[tokio::test]
async fn snapshot_conflict_is_classified_as_busy() {
    let dir = tempfile::tempdir().expect("tempdir");
    let reader = open(dir.path()).await;
    let writer = open(dir.path()).await;
    seed(&reader).await;

    let mut deferred = reader.pool.begin().await.expect("deferred begin");
    let value: String = sqlx::query_scalar("SELECT value FROM counters WHERE id = 1")
        .fetch_one(&mut *deferred)
        .await
        .expect("read snapshot");
    assert_eq!(value, "initial");

    let mut immediate = writer.begin_write().await.expect("begin writer");
    sqlx::query("UPDATE counters SET value = 'committed' WHERE id = 1")
        .execute(&mut *immediate)
        .await
        .expect("write");
    immediate.commit().await.expect("commit");

    let error = sqlx::query("UPDATE counters SET value = 'stale' WHERE id = 1")
        .execute(&mut *deferred)
        .await
        .expect_err("snapshot upgrade must fail");
    let error = AppError::from(error);
    assert!(error.is_busy(), "expected a busy error, got {error}");
}

#[tokio::test]
async fn retry_busy_replays_transient_failures() {
    let attempts = AtomicU32::new(0);
    let result = retry_busy(
        || async {
            let attempt = attempts.fetch_add(1, Ordering::SeqCst) + 1;
            if attempt < 3 {
                Err(AppError::Busy(format!("attempt {attempt}")))
            } else {
                Ok(attempt)
            }
        },
        AppError::is_busy,
    )
    .await;

    assert_eq!(result.expect("third attempt succeeds"), 3);
}

#[tokio::test]
async fn retry_busy_stops_on_fatal_errors_and_exhaustion() {
    let attempts = AtomicU32::new(0);
    let fatal = retry_busy(
        || async {
            attempts.fetch_add(1, Ordering::SeqCst);
            Err::<(), _>(AppError::Invalid("bad input".to_owned()))
        },
        AppError::is_busy,
    )
    .await;
    assert!(fatal.is_err());
    assert_eq!(attempts.load(Ordering::SeqCst), 1);

    let attempts = AtomicU32::new(0);
    let exhausted = retry_busy(
        || async {
            attempts.fetch_add(1, Ordering::SeqCst);
            Err::<(), _>(AppError::Busy("locked".to_owned()))
        },
        AppError::is_busy,
    )
    .await;
    assert!(exhausted.is_err());
    assert_eq!(attempts.load(Ordering::SeqCst), 4);
}

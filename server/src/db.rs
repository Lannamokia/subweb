//! `SQLx` pool setup and per-database migrations.

use std::future::Future;
use std::str::FromStr;
use std::time::Duration;

use sqlx::Any;
use sqlx::AnyPool;
use sqlx::Transaction;
use sqlx::any::AnyPoolOptions;

use crate::config::{AppConfig, sqlite_file_path};
use crate::error::AppError;

/// Database flavour.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DbKind {
    /// SQLite.
    Sqlite,
    /// PostgreSQL.
    Postgres,
    /// MySQL or MariaDB.
    Mysql,
}

/// Connected database.
#[derive(Debug, Clone)]
pub struct Db {
    /// Shared `SQLx` pool.
    pub pool: AnyPool,
    /// Flavour for placeholder and migration decisions.
    pub kind: DbKind,
}

fn detect_kind(url: &str) -> Result<DbKind, AppError> {
    if url.starts_with("sqlite:") {
        Ok(DbKind::Sqlite)
    } else if url.starts_with("postgres:") || url.starts_with("postgresql:") {
        Ok(DbKind::Postgres)
    } else if url.starts_with("mysql:") || url.starts_with("mariadb:") {
        Ok(DbKind::Mysql)
    } else {
        Err(AppError::config(
            "DATABASE_URL must start with sqlite:, postgres:, postgresql:, mysql: or mariadb:",
        ))
    }
}

impl Db {
    /// Connect to the configured database.
    ///
    /// # Errors
    ///
    /// Returns an error when the URL is unsupported or the pool cannot connect.
    pub async fn connect(config: &AppConfig) -> Result<Self, AppError> {
        sqlx::any::install_default_drivers();
        let kind = detect_kind(&config.database_url)?;
        set_kind(kind);
        if kind == DbKind::Sqlite {
            if let Some(path) = sqlite_file_path(&config.database_url) {
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                if !path.exists() {
                    std::fs::OpenOptions::new()
                        .create(true)
                        .write(true)
                        .truncate(false)
                        .open(&path)?;
                }
            }
        }
        let max_connections = if kind == DbKind::Sqlite { 5 } else { 10 };
        let mut options = AnyPoolOptions::new()
            .max_connections(max_connections)
            .acquire_timeout(Duration::from_secs(10))
            .idle_timeout(Duration::from_secs(300));
        if kind == DbKind::Sqlite {
            options = options.after_connect(|connection, _meta| {
                Box::pin(async move {
                    for pragma in [
                        "PRAGMA journal_mode=WAL",
                        "PRAGMA foreign_keys=ON",
                        "PRAGMA busy_timeout=5000",
                        "PRAGMA synchronous=NORMAL",
                    ] {
                        sqlx::query(pragma).execute(&mut *connection).await?;
                    }
                    Ok(())
                })
            });
        }
        let pool = options
            .connect(&config.database_url)
            .await
            .map_err(|err| AppError::db(format!("cannot connect to database: {err}")))?;
        Ok(Self { pool, kind })
    }

    /// Run the migrations for the detected database.
    ///
    /// # Errors
    ///
    /// Returns an error when a migration fails.
    pub async fn migrate(&self) -> Result<(), AppError> {
        match self.kind {
            DbKind::Sqlite => sqlx::migrate!("./migrations/sqlite")
                .run(&self.pool)
                .await
                .map_err(|err| AppError::db(format!("sqlite migration failed: {err}"))),
            DbKind::Postgres => sqlx::migrate!("./migrations/postgres")
                .run(&self.pool)
                .await
                .map_err(|err| AppError::db(format!("postgres migration failed: {err}"))),
            DbKind::Mysql => sqlx::migrate!("./migrations/mysql")
                .run(&self.pool)
                .await
                .map_err(|err| AppError::db(format!("mysql migration failed: {err}"))),
        }
    }

    /// Begin a transaction that will write.
    ///
    /// SQLite starts transactions with a deferred `BEGIN`. A transaction that
    /// reads before it writes can then fail immediately with `SQLITE_BUSY` or
    /// `SQLITE_BUSY_SNAPSHOT` when another connection commits in between, and
    /// neither failure is covered by `busy_timeout`. `BEGIN IMMEDIATE` takes
    /// the write lock up front, so contention reaches the busy handler and
    /// waits instead of failing.
    ///
    /// # Errors
    ///
    /// Returns an error when the transaction cannot be started.
    pub async fn begin_write(&self) -> Result<Transaction<'static, Any>, AppError> {
        if self.kind == DbKind::Sqlite {
            Ok(self.pool.begin_with(SQLITE_BEGIN_IMMEDIATE).await?)
        } else {
            Ok(self.pool.begin().await?)
        }
    }

    /// Verify the database answers a trivial query.
    ///
    /// # Errors
    ///
    /// Returns an error when the database is unavailable.
    pub async fn ping(&self) -> Result<(), AppError> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }
}

/// SQLite statement that acquires the write lock when the transaction starts.
const SQLITE_BEGIN_IMMEDIATE: &str = "BEGIN IMMEDIATE";

/// Attempts for a write transaction that reports a busy database.
const BUSY_ATTEMPTS: u32 = 4;

/// Retry a database operation that failed because the database was busy.
///
/// SQLite rejects conflicting write transactions immediately instead of
/// consulting `busy_timeout`, so the whole transaction is replayed with a
/// short backoff.
///
/// # Errors
///
/// Returns the last error when the operation keeps failing or the error is not
/// classified as busy.
pub async fn retry_busy<T, E, F, Fut>(
    mut operation: F,
    is_busy: impl Fn(&E) -> bool,
) -> Result<T, E>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, E>>,
{
    let mut attempt = 1_u32;
    loop {
        match operation().await {
            Ok(value) => return Ok(value),
            Err(error) => {
                if attempt >= BUSY_ATTEMPTS || !is_busy(&error) {
                    return Err(error);
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(5) * attempt).await;
        attempt += 1;
    }
}

/// Parse a database URL prefix for diagnostics.
///
/// # Errors
///
/// Returns an error for unsupported URLs.
pub fn kind_name(url: &str) -> Result<&'static str, AppError> {
    match detect_kind(url)? {
        DbKind::Sqlite => Ok("sqlite"),
        DbKind::Postgres => Ok("postgres"),
        DbKind::Mysql => Ok("mysql"),
    }
}

impl std::fmt::Display for DbKind {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Sqlite => formatter.write_str("sqlite"),
            Self::Postgres => formatter.write_str("postgres"),
            Self::Mysql => formatter.write_str("mysql"),
        }
    }
}

impl FromStr for DbKind {
    type Err = AppError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        detect_kind(value)
    }
}

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, OnceLock};

static DB_KIND: OnceLock<DbKind> = OnceLock::new();
static SQL_CACHE: LazyLock<Mutex<HashMap<String, &'static str>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn set_kind(kind: DbKind) {
    let _ = DB_KIND.set(kind);
}

fn current_kind() -> DbKind {
    DB_KIND.get().copied().unwrap_or(DbKind::Sqlite)
}

fn rewrite_placeholders(sql: &str) -> String {
    let mut output = String::with_capacity(sql.len() + 16);
    let mut index = 0_u32;
    let mut in_string = false;
    for character in sql.chars() {
        if character == '\'' {
            in_string = !in_string;
            output.push(character);
        } else if character == '?' && !in_string {
            index += 1;
            output.push('$');
            output.push_str(&index.to_string());
        } else {
            output.push(character);
        }
    }
    output
}

/// Rewrite `?` placeholders for PostgreSQL and cache the result.
#[must_use]
pub fn sql_for(sql: &str) -> &str {
    if current_kind() != DbKind::Postgres {
        return sql;
    }
    let mut cache = SQL_CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(rewritten) = cache.get(sql) {
        return rewritten;
    }
    let rewritten: &'static str = Box::leak(rewrite_placeholders(sql).into_boxed_str());
    cache.insert(sql.to_owned(), rewritten);
    rewritten
}

/// Start a query with dialect-appropriate placeholders.
#[macro_export]
macro_rules! db_query {
    ($sql:expr $(,)?) => {
        sqlx::query($crate::db::sql_for($sql))
    };
}

/// Start a scalar query with dialect-appropriate placeholders.
#[macro_export]
macro_rules! db_query_scalar {
    ($sql:expr $(,)?) => {
        sqlx::query_scalar($crate::db::sql_for($sql))
    };
}

#[expect(
    dead_code,
    reason = "shared test helpers are used by different integration binaries"
)]
mod common;

use common::TestApp;

#[tokio::test(flavor = "multi_thread")]
async fn mysql_workflow() {
    let Ok(url) = std::env::var("TEST_MYSQL_URL") else {
        eprintln!("TEST_MYSQL_URL not set; skipping MySQL/MariaDB integration test");
        return;
    };
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new_with_url(temp.path(), Some(url)).await;
    common::matrix_workflow(&app).await;
}

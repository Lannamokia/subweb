//! Operation summary persistence, payload forward/inverse and single-step revert.

#[expect(
    dead_code,
    reason = "shared test helpers are used by different integration binaries"
)]
mod common;

use axum::http::StatusCode;
use common::TestApp;
use serde_json::{Value, json};

async fn apply(
    app: &TestApp,
    project_id: &str,
    operation_id: &str,
    mutations: Value,
    summary: Option<&str>,
    base_revision: i64,
) -> Value {
    let mut meta = json!({ "isUndo": false });
    if let Some(summary) = summary {
        meta["summary"] = json!(summary);
    }
    let response = app
        .request(
            "POST",
            &format!("/api/projects/{project_id}/operations"),
            Some(json!({
                "operationId": operation_id,
                "baseRevision": base_revision,
                "mutations": mutations,
                "meta": meta,
            })),
            &app.admin,
            true,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    response.json()
}

async fn revert(
    app: &TestApp,
    project_id: &str,
    target_id: &str,
    operation_id: &str,
    base_revision: i64,
) -> common::ResponseParts {
    app.request(
        "POST",
        &format!("/api/projects/{project_id}/operations/{target_id}/revert"),
        Some(json!({ "operationId": operation_id, "baseRevision": base_revision })),
        &app.admin,
        true,
    )
    .await
}

async fn payload(app: &TestApp, project_id: &str, operation_id: &str) -> Value {
    let response = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/operations/{operation_id}/payload"),
            None,
            &app.admin,
            false,
        )
        .await;
    assert_eq!(response.status, StatusCode::OK, "{}", response.text());
    response.json()
}

#[tokio::test(flavor = "multi_thread")]
async fn summary_payload_and_text_revert_are_additive_and_idempotent() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let snapshot = app.snapshot(&project_id).await;
    let line_id = snapshot["lines"][0]["id"]
        .as_str()
        .expect("line")
        .to_owned();
    let original = snapshot["lines"][0]["text"]
        .as_str()
        .expect("text")
        .to_owned();

    let op_id = uuid::Uuid::new_v4().to_string();
    apply(
        &app,
        &project_id,
        &op_id,
        json!([{
            "kind": "update-lines",
            "updates": [{ "id": line_id, "baseVersion": 1, "patch": { "text": "回滚前文本" } }]
        }]),
        Some("客户端摘要：改文本"),
        1,
    )
    .await;

    let operations = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/operations?after=0"),
            None,
            &app.admin,
            false,
        )
        .await;
    let entries = operations.json();
    let entry = entries
        .as_array()
        .expect("operations")
        .iter()
        .find(|entry| entry["id"] == op_id)
        .expect("operation entry");
    assert_eq!(entry["summary"], "客户端摘要：改文本");

    let detail = payload(&app, &project_id, &op_id).await;
    assert_eq!(detail["forward"].as_array().expect("forward").len(), 1);
    let inverse = detail["inverse"].as_array().expect("inverse");
    assert_eq!(inverse.len(), 1);
    assert_eq!(inverse[0]["kind"], "update-lines");
    assert_eq!(inverse[0]["updates"][0]["baseVersion"], 2);
    assert_eq!(inverse[0]["updates"][0]["patch"]["text"], original);

    let revert_id = uuid::Uuid::new_v4().to_string();
    let reverted = revert(&app, &project_id, &op_id, &revert_id, 2).await;
    assert_eq!(reverted.status, StatusCode::OK, "{}", reverted.text());
    assert_eq!(reverted.json()["revision"], 3);
    let after = app.snapshot(&project_id).await;
    assert_eq!(after["revision"], 3);
    assert_eq!(after["lines"][0]["text"], original);
    let operations = app
        .request(
            "GET",
            &format!("/api/projects/{project_id}/operations?after=0"),
            None,
            &app.admin,
            false,
        )
        .await
        .json();
    let entries = operations.as_array().expect("operations");
    assert_eq!(entries.len(), 3);
    let revert_entry = entries
        .iter()
        .find(|entry| entry["id"] == revert_id)
        .expect("revert entry");
    assert_eq!(revert_entry["summary"], "回溯：客户端摘要：改文本");
    assert_eq!(revert_entry["isUndo"], true);
    let revert_detail = payload(&app, &project_id, &revert_id).await;
    assert_eq!(
        revert_detail["forward"].as_array().expect("forward").len(),
        1
    );
    assert_eq!(
        revert_detail["inverse"].as_array().expect("inverse").len(),
        1
    );

    // Same operation id is an idempotent replay, not a second revert.
    let replay = revert(&app, &project_id, &op_id, &revert_id, 3).await;
    assert_eq!(replay.status, StatusCode::OK, "{}", replay.text());
    assert_eq!(replay.json()["duplicate"], true);
    assert_eq!(app.snapshot(&project_id).await["revision"], 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn revert_rejects_later_edits_without_overwriting() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let snapshot = app.snapshot(&project_id).await;
    let line_id = snapshot["lines"][0]["id"]
        .as_str()
        .expect("line")
        .to_owned();

    let first = uuid::Uuid::new_v4().to_string();
    apply(
        &app,
        &project_id,
        &first,
        json!([{
            "kind": "update-lines",
            "updates": [{ "id": line_id, "baseVersion": 1, "patch": { "text": "第一次" } }]
        }]),
        None,
        1,
    )
    .await;
    let second = uuid::Uuid::new_v4().to_string();
    apply(
        &app,
        &project_id,
        &second,
        json!([{
            "kind": "update-lines",
            "updates": [{ "id": line_id, "baseVersion": 2, "patch": { "text": "第二次" } }]
        }]),
        None,
        2,
    )
    .await;

    let conflict = revert(
        &app,
        &project_id,
        &first,
        &uuid::Uuid::new_v4().to_string(),
        3,
    )
    .await;
    assert_eq!(conflict.status, StatusCode::CONFLICT, "{}", conflict.text());
    let after = app.snapshot(&project_id).await;
    assert_eq!(after["lines"][0]["text"], "第二次");
    assert_eq!(after["revision"], 3);

    // Stale client revision is rejected before applying anything.
    let stale = revert(
        &app,
        &project_id,
        &second,
        &uuid::Uuid::new_v4().to_string(),
        2,
    )
    .await;
    assert_eq!(stale.status, StatusCode::CONFLICT, "{}", stale.text());
    assert_eq!(app.snapshot(&project_id).await["revision"], 3);
}

#[tokio::test(flavor = "multi_thread")]
#[expect(
    clippy::too_many_lines,
    reason = "one scenario covers insert/delete, speaker, style and time inverses"
)]
async fn revert_covers_insert_delete_time_speaker_and_style() {
    let temp = tempfile::tempdir().expect("tempdir");
    let app = TestApp::new(temp.path()).await;
    let project_id = app.create_project().await;
    let snapshot = app.snapshot(&project_id).await;
    let original_style_count = snapshot["styles"].as_array().expect("styles").len();
    let speaker = snapshot["speakers"]
        .as_array()
        .expect("speakers")
        .iter()
        .find(|speaker| speaker["lineCount"].as_i64().unwrap_or(0) > 0)
        .expect("speaker with lines")
        .clone();
    let speaker_id = speaker["id"].as_str().expect("speaker id").to_owned();
    let speaker_name = speaker["name"].as_str().expect("speaker name").to_owned();

    // Insert a line, then revert the insert.
    let mut inserted = snapshot["lines"][0].clone();
    inserted["id"] = json!(uuid::Uuid::new_v4().to_string());
    inserted["text"] = json!("新增行");
    inserted["version"] = json!(1);
    let insert_op = uuid::Uuid::new_v4().to_string();
    apply(
        &app,
        &project_id,
        &insert_op,
        json!([{ "kind": "insert-lines", "afterId": null, "lines": [inserted.clone()] }]),
        Some("插入一行"),
        1,
    )
    .await;
    let detail = payload(&app, &project_id, &insert_op).await;
    assert_eq!(detail["inverse"][0]["kind"], "delete-lines");
    let inserted_id = inserted["id"].as_str().expect("inserted id").to_owned();
    let mut after = app.snapshot(&project_id).await;
    assert!(
        after["lines"]
            .as_array()
            .expect("lines")
            .iter()
            .any(|line| line["id"] == inserted_id)
    );
    let revert_insert = revert(
        &app,
        &project_id,
        &insert_op,
        &uuid::Uuid::new_v4().to_string(),
        2,
    )
    .await;
    assert_eq!(
        revert_insert.status,
        StatusCode::OK,
        "{}",
        revert_insert.text()
    );
    after = app.snapshot(&project_id).await;
    assert!(
        !after["lines"]
            .as_array()
            .expect("lines")
            .iter()
            .any(|line| line["id"] == inserted_id)
    );

    // Delete an existing line, then revert the delete.
    let target = after["lines"][0].clone();
    let deleted_id = target["id"].as_str().expect("deleted id").to_owned();
    let delete_op = uuid::Uuid::new_v4().to_string();
    apply(
        &app,
        &project_id,
        &delete_op,
        json!([{ "kind": "delete-lines", "lines": [target] }]),
        Some("删除一行"),
        after["revision"].as_i64().expect("revision"),
    )
    .await;
    let revert_delete = revert(
        &app,
        &project_id,
        &delete_op,
        &uuid::Uuid::new_v4().to_string(),
        after["revision"].as_i64().expect("revision") + 1,
    )
    .await;
    assert_eq!(
        revert_delete.status,
        StatusCode::OK,
        "{}",
        revert_delete.text()
    );
    let restored = app.snapshot(&project_id).await;
    assert!(
        restored["lines"]
            .as_array()
            .expect("lines")
            .iter()
            .any(|line| line["id"] == deleted_id)
    );

    // Time update revert.
    let time_line = restored["lines"][0].clone();
    let time_id = time_line["id"].as_str().expect("id").to_owned();
    let old_start = time_line["startMs"].as_i64().expect("start");
    let old_end = time_line["endMs"].as_i64().expect("end");
    let time_op = uuid::Uuid::new_v4().to_string();
    apply(
        &app,
        &project_id,
        &time_op,
        json!([{
            "kind": "update-lines",
            "updates": [{ "id": time_id, "baseVersion": time_line["version"], "patch": {
                "startMs": old_start + 100, "endMs": old_end + 100
            }}]
        }]),
        None,
        restored["revision"].as_i64().expect("revision"),
    )
    .await;
    let time_revert = revert(
        &app,
        &project_id,
        &time_op,
        &uuid::Uuid::new_v4().to_string(),
        restored["revision"].as_i64().expect("revision") + 1,
    )
    .await;
    assert_eq!(time_revert.status, StatusCode::OK, "{}", time_revert.text());
    let timed = app.snapshot(&project_id).await;
    let line = timed["lines"]
        .as_array()
        .expect("lines")
        .iter()
        .find(|line| line["id"] == time_id)
        .expect("line");
    assert_eq!(line["startMs"], old_start);
    assert_eq!(line["endMs"], old_end);

    // Add speaker then revert; rename then revert; delete-with-clear then revert.
    let new_speaker_id = uuid::Uuid::new_v4().to_string();
    let speaker_op = uuid::Uuid::new_v4().to_string();
    apply(
        &app,
        &project_id,
        &speaker_op,
        json!([{
            "kind": "add-speaker",
            "speaker": {
                "id": new_speaker_id,
                "name": "回滚测试说话人",
                "color": "#123456",
                "order": 99,
                "lineCount": 0
            }
        }]),
        None,
        timed["revision"].as_i64().expect("revision"),
    )
    .await;
    let speaker_revert = revert(
        &app,
        &project_id,
        &speaker_op,
        &uuid::Uuid::new_v4().to_string(),
        timed["revision"].as_i64().expect("revision") + 1,
    )
    .await;
    assert_eq!(
        speaker_revert.status,
        StatusCode::OK,
        "{}",
        speaker_revert.text()
    );
    let speakers_after = app.snapshot(&project_id).await;
    assert!(
        !speakers_after["speakers"]
            .as_array()
            .expect("speakers")
            .iter()
            .any(|speaker| speaker["id"] == new_speaker_id)
    );

    let rename_op = uuid::Uuid::new_v4().to_string();
    let renamed = format!("{speaker_name}-Renamed");
    apply(
        &app,
        &project_id,
        &rename_op,
        json!([{ "kind": "rename-speaker", "id": speaker_id, "name": renamed }]),
        None,
        speakers_after["revision"].as_i64().expect("revision"),
    )
    .await;
    let rename_revert = revert(
        &app,
        &project_id,
        &rename_op,
        &uuid::Uuid::new_v4().to_string(),
        speakers_after["revision"].as_i64().expect("revision") + 1,
    )
    .await;
    assert_eq!(
        rename_revert.status,
        StatusCode::OK,
        "{}",
        rename_revert.text()
    );
    let renamed_back = app.snapshot(&project_id).await;
    assert!(
        renamed_back["speakers"]
            .as_array()
            .expect("speakers")
            .iter()
            .any(|speaker| speaker["id"] == speaker_id && speaker["name"] == speaker_name)
    );
    assert!(
        renamed_back["lines"]
            .as_array()
            .expect("lines")
            .iter()
            .any(|line| line["actor"] == speaker_name)
    );

    let delete_speaker_op = uuid::Uuid::new_v4().to_string();
    apply(
        &app,
        &project_id,
        &delete_speaker_op,
        json!([{ "kind": "delete-speaker", "id": speaker_id, "mode": "clear" }]),
        None,
        renamed_back["revision"].as_i64().expect("revision"),
    )
    .await;
    let deleted_speaker = app.snapshot(&project_id).await;
    assert!(
        !deleted_speaker["speakers"]
            .as_array()
            .expect("speakers")
            .iter()
            .any(|speaker| speaker["id"] == speaker_id)
    );
    let speaker_restore = revert(
        &app,
        &project_id,
        &delete_speaker_op,
        &uuid::Uuid::new_v4().to_string(),
        deleted_speaker["revision"].as_i64().expect("revision"),
    )
    .await;
    assert_eq!(
        speaker_restore.status,
        StatusCode::OK,
        "{}",
        speaker_restore.text()
    );
    let restored_speaker = app.snapshot(&project_id).await;
    assert!(
        restored_speaker["speakers"]
            .as_array()
            .expect("speakers")
            .iter()
            .any(|speaker| speaker["id"] == speaker_id && speaker["name"] == speaker_name)
    );
    assert!(
        restored_speaker["lines"]
            .as_array()
            .expect("lines")
            .iter()
            .any(|line| line["actor"] == speaker_name)
    );

    // Replace styles then revert the whole table.
    let mut styles = restored_speaker["styles"].clone();
    let mut extra = styles.as_array().expect("styles")[0].clone();
    extra["name"] = json!("回滚样式");
    styles.as_array_mut().expect("styles").push(extra);
    let style_op = uuid::Uuid::new_v4().to_string();
    apply(
        &app,
        &project_id,
        &style_op,
        json!([{ "kind": "replace-styles", "styles": styles }]),
        None,
        restored_speaker["revision"].as_i64().expect("revision"),
    )
    .await;
    assert_eq!(
        app.snapshot(&project_id).await["styles"]
            .as_array()
            .expect("styles")
            .len(),
        original_style_count + 1
    );
    let style_revert = revert(
        &app,
        &project_id,
        &style_op,
        &uuid::Uuid::new_v4().to_string(),
        restored_speaker["revision"].as_i64().expect("revision") + 1,
    )
    .await;
    assert_eq!(
        style_revert.status,
        StatusCode::OK,
        "{}",
        style_revert.text()
    );
    assert_eq!(
        app.snapshot(&project_id).await["styles"]
            .as_array()
            .expect("styles")
            .len(),
        original_style_count
    );
}

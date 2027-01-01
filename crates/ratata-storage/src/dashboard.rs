//! Project-scoped dashboard definitions. Analytics results are never stored here.

use crate::{Storage, StorageError};
use chrono::{SecondsFormat, Utc};
use ratata_core::ProjectId;
use rusqlite::{params, Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub settings: Value,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardItem {
    pub report_id: String,
    #[serde(default)]
    pub wide: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Board {
    pub id: String,
    pub name: String,
    pub color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date_range: Option<Value>,
    pub items: Vec<BoardItem>,
}

#[derive(Debug, Deserialize, Serialize, Default)]
pub struct ReportLibrary {
    pub boards: Vec<Board>,
    pub reports: Vec<Report>,
}

/// Each request changes one report or board. Creating a board from the save
/// dialog and linking the report to it is a single transaction.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ReportLibraryChange {
    SaveBoard {
        board: Board,
    },
    DeleteBoard {
        id: String,
    },
    SaveReport {
        report: Report,
        board_ids: Vec<String>,
        new_board: Option<Board>,
    },
    DeleteReport {
        id: String,
    },
    Import {
        library: ReportLibrary,
    },
}

impl Storage {
    pub fn report_library(&self, project_id: ProjectId) -> Result<ReportLibrary, StorageError> {
        self.with_reader_snapshot(|conn| read_library(conn, project_id))
    }

    pub fn change_report_library(
        &self,
        project_id: ProjectId,
        change: ReportLibraryChange,
    ) -> Result<ReportLibrary, StorageError> {
        use ReportLibraryChange::*;
        self.with_core_writer(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            match change {
                SaveBoard { board } => write_board(&tx, project_id, &board)?,
                DeleteBoard { id } => {
                    tx.execute(
                        "DELETE FROM dashboard_boards WHERE project_id = ?1 AND id = ?2",
                        params![project_id, id],
                    )?;
                }
                SaveReport {
                    report,
                    board_ids,
                    new_board,
                } => {
                    if let Some(board) = new_board {
                        if !board.items.is_empty() || !board_ids.contains(&board.id) {
                            return Err(invalid("New board must be empty and selected"));
                        }
                        write_board(&tx, project_id, &board)?;
                    }
                    write_report(&tx, project_id, &report, false)?;
                    set_memberships(&tx, project_id, &report.id, &board_ids)?;
                }
                DeleteReport { id } => {
                    tx.execute(
                        "DELETE FROM dashboard_reports WHERE project_id = ?1 AND id = ?2",
                        params![project_id, id],
                    )?;
                }
                Import { library } => import_library(&tx, project_id, library)?,
            }
            tx.commit()?;
            Ok(())
        })?;
        self.report_library(project_id)
    }
}

fn read_library(conn: &Connection, pid: ProjectId) -> Result<ReportLibrary, StorageError> {
    let mut library = ReportLibrary::default();
    let mut reports = conn.prepare(
        "SELECT id, title, kind, settings, updated_at FROM dashboard_reports
         WHERE project_id = ?1 ORDER BY updated_at DESC, rowid DESC",
    )?;
    let mut rows = reports.query([pid])?;
    while let Some(row) = rows.next()? {
        library.reports.push(Report {
            id: row.get(0)?,
            title: row.get(1)?,
            kind: row.get(2)?,
            settings: serde_json::from_str(&row.get::<_, String>(3)?)?,
            updated_at: row.get(4)?,
        });
    }
    let mut boards = conn.prepare(
        "SELECT b.id, b.name, b.color, b.date_range, i.report_id, i.wide
         FROM dashboard_boards b LEFT JOIN dashboard_board_items i
           ON b.project_id = i.project_id AND b.id = i.board_id
         WHERE b.project_id = ?1 ORDER BY b.rowid DESC, i.position",
    )?;
    let mut rows = boards.query([pid])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        if library.boards.last().is_none_or(|board| board.id != id) {
            let range: Option<String> = row.get(3)?;
            library.boards.push(Board {
                id,
                name: row.get(1)?,
                color: row.get(2)?,
                date_range: range.as_deref().map(serde_json::from_str).transpose()?,
                items: Vec::new(),
            });
        }
        if let (Some(board), Some(report_id)) =
            (library.boards.last_mut(), row.get::<_, Option<String>>(4)?)
        {
            board.items.push(BoardItem {
                report_id,
                wide: row.get(5)?,
            });
        }
    }
    Ok(library)
}

fn invalid(message: &str) -> StorageError {
    StorageError::InvalidInput(message.to_owned())
}

fn has_strings(value: &Value, fields: &[&str]) -> bool {
    fields.iter().all(|key| value[*key].is_string())
}

fn valid_range(range: &Value) -> bool {
    has_strings(
        range,
        &["preset", "from", "to", "customStartDate", "customEndDate"],
    )
}

fn valid_filters(filters: &Value) -> bool {
    filters.as_array().is_some_and(|items| {
        items
            .iter()
            .all(|filter| has_strings(filter, &["id", "type", "key", "operator", "value"]))
    })
}

// Keep chart preferences as JSON, but require the fields the editors and
// analytics request builders need to reopen a report.
fn valid_settings(kind: &str, settings: &Value) -> bool {
    if !valid_range(&settings["dateRange"]) || !valid_filters(&settings["filters"]) {
        return false;
    }
    match kind {
        "insights" => {
            has_strings(
                settings,
                &["interval", "breakdown", "breakdownType", "chartMode"],
            ) && settings["metrics"].as_array().is_some_and(|metrics| {
                !metrics.is_empty()
                    && metrics.iter().all(|metric| {
                        has_strings(
                            metric,
                            &["id", "event", "math", "mathProperty", "groupIndex"],
                        )
                    })
            })
        }
        "funnel" => {
            has_strings(
                settings,
                &[
                    "orderType",
                    "windowSeconds",
                    "breakdown",
                    "breakdownType",
                    "groupAggregation",
                ],
            ) && settings["steps"].as_array().is_some_and(|steps| {
                steps.len() >= 2
                    && steps.iter().all(|step| {
                        has_strings(step, &["event", "name"]) && valid_filters(&step["filters"])
                    })
            })
        }
        "retention" => has_strings(
            settings,
            &[
                "targetEvent",
                "returningEvent",
                "period",
                "periodsCount",
                "retentionType",
                "windowType",
            ],
        ),
        _ => false,
    }
}

fn write_report(
    conn: &Connection,
    pid: ProjectId,
    report: &Report,
    importing: bool,
) -> Result<(), StorageError> {
    if report.id.trim().is_empty()
        || report.title.trim().is_empty()
        || !valid_settings(&report.kind, &report.settings)
    {
        return Err(invalid("Invalid report name, ID or settings"));
    }
    let updated_at = if importing && !report.updated_at.is_empty() {
        report.updated_at.clone()
    } else {
        Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
    };
    conn.execute(
        "INSERT INTO dashboard_reports(project_id, id, title, kind, settings, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(project_id, id) DO UPDATE SET title = excluded.title,
             kind = excluded.kind, settings = excluded.settings, updated_at = excluded.updated_at
         WHERE NOT ?7",
        params![
            pid,
            report.id,
            report.title.trim(),
            report.kind,
            serde_json::to_string(&report.settings)?,
            updated_at,
            importing
        ],
    )?;
    Ok(())
}

fn write_board(conn: &Connection, pid: ProjectId, board: &Board) -> Result<(), StorageError> {
    if board.id.trim().is_empty()
        || board.name.trim().is_empty()
        || !matches!(
            board.color.as_str(),
            "violet" | "teal" | "blue" | "orange" | "rose"
        )
        || board
            .date_range
            .as_ref()
            .is_some_and(|range| !valid_range(range))
    {
        return Err(invalid("Invalid board name, ID, color or date range"));
    }
    let range = board
        .date_range
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;
    conn.execute(
        "INSERT INTO dashboard_boards(project_id, id, name, color, date_range)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(project_id, id) DO UPDATE SET name = excluded.name,
             color = excluded.color, date_range = excluded.date_range",
        params![pid, board.id, board.name.trim(), board.color, range],
    )
    .map_err(|err| {
        StorageError::from_sqlite_conflict(err, "A board with this name already exists")
    })?;
    conn.execute(
        "DELETE FROM dashboard_board_items WHERE project_id = ?1 AND board_id = ?2",
        params![pid, board.id],
    )?;
    let mut insert = conn.prepare(
        "INSERT INTO dashboard_board_items(project_id, board_id, report_id, position, wide)
         VALUES (?1, ?2, ?3, ?4, ?5)",
    )?;
    for (position, item) in board.items.iter().enumerate() {
        insert
            .execute(params![
                pid,
                board.id,
                item.report_id,
                position as i64,
                item.wide
            ])
            .map_err(|err| {
                StorageError::from_sqlite_fk_or_conflict(
                    err,
                    "Report appears twice on this board",
                    "Report not found in this project",
                )
            })?;
    }
    Ok(())
}

fn set_memberships(
    conn: &Connection,
    pid: ProjectId,
    report_id: &str,
    board_ids: &[String],
) -> Result<(), StorageError> {
    // Keep position and width for existing cards. Only append new memberships.
    conn.execute(
        "DELETE FROM dashboard_board_items WHERE project_id = ?1 AND report_id = ?2
         AND board_id NOT IN (SELECT value FROM json_each(?3))",
        params![pid, report_id, serde_json::to_string(board_ids)?],
    )?;
    let mut link = conn.prepare(
        "INSERT INTO dashboard_board_items(project_id, board_id, report_id, position)
         SELECT ?1, ?2, ?3, COALESCE(MAX(position), -1) + 1 FROM dashboard_board_items
         WHERE project_id = ?1 AND board_id = ?2
         ON CONFLICT(project_id, board_id, report_id) DO NOTHING",
    )?;
    for id in board_ids {
        link.execute(params![pid, id, report_id]).map_err(|err| {
            StorageError::from_sqlite_fk_or_conflict(
                err,
                "Duplicate board item",
                "Board not found in this project",
            )
        })?;
    }
    Ok(())
}

fn import_library(
    conn: &Connection,
    pid: ProjectId,
    library: ReportLibrary,
) -> Result<(), StorageError> {
    // Keep existing IDs, links and edits if a browser retries a completed import.
    for report in library.reports.iter().rev() {
        write_report(conn, pid, report, true)?;
    }
    let mut existing =
        conn.prepare("SELECT id, name FROM dashboard_boards WHERE project_id = ?1")?;
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    let mut rows = existing.query([pid])?;
    while let Some(row) = rows.next()? {
        ids.insert(row.get::<_, String>(0)?);
        names.insert(row.get::<_, String>(1)?.to_lowercase());
    }
    for mut board in library.boards.into_iter().rev() {
        if !ids.insert(board.id.clone()) {
            continue;
        }
        let base = board.name.trim().to_owned();
        let mut index = 2;
        while !names.insert(board.name.trim().to_lowercase()) {
            board.name = format!("{base} ({index})");
            index += 1;
        }
        write_board(conn, pid, &board)?;
    }
    Ok(())
}

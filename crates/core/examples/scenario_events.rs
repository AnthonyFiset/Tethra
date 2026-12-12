//! Runs recorded shell output through the production mark parser and reports
//! the events the app would send to the UI, each with its place in the stream.
//!
//! A replay scenario (`apps/ui/tests/replay/scenarios/*.json`) stores that
//! event list next to the recorded bytes. The UI tests check that the mock
//! backend produces the same list from the same bytes; `--check` here proves
//! the list is still what the production parser produces. Together they keep
//! the mock and the app in step: a mark one side reads and the other does not
//! fails one of the two.
//!
//! ```text
//! scenario_events <file-or-dir>...           print {"name", "events"} per scenario
//! scenario_events --check <file-or-dir>...   compare with each scenario's "events"
//! ```

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use base64::Engine;
use serde_json::{Value, json};
use ssh_client_core::terminal::{KeyCutter, MarkKey, Segment, ShellMark, ShellMarkParser, segment};

/// One event and the number of stream bytes delivered to the terminal before
/// it. The app delivers the bytes up to and including a mark, then the event.
#[derive(Debug, Clone, PartialEq)]
struct Placed {
    at: u64,
    event: Value,
}

impl Placed {
    fn to_json(&self) -> Value {
        json!({ "at": self.at, "event": self.event })
    }
}

/// The event as the app serializes it for the UI (`TerminalEvent` of the app
/// crate). The UI tests compare it field by field with the mock backend's,
/// whose type is generated from that one.
fn wire_event(mark: &ShellMark) -> Value {
    let block = |phase: &str, exit_code: Option<i32>, command: Value, integration: Value| {
        json!({
            "kind": "block",
            "phase": phase,
            "exit_code": exit_code,
            "command": command,
            "integration": integration,
        })
    };
    match mark {
        ShellMark::PromptStart { integration } => {
            let integration = integration.as_ref().map(|it| {
                json!({
                    "version": it.version,
                    "shell": it.shell,
                    "bracketed_paste": it.bracketed_paste,
                })
            });
            block("promptStart", None, Value::Null, json!(integration))
        }
        ShellMark::CommandStart { keyed } => {
            let integration =
                keyed.then(|| json!({"version": 2, "shell": "", "bracketed_paste": null}));
            block("commandStart", None, Value::Null, json!(integration))
        }
        ShellMark::OutputStart { command } => {
            let command = command.as_ref().map(|it| {
                json!({
                    "text": it.text,
                    "truncated": it.truncated,
                    "partial": it.partial,
                    "late": it.late,
                })
            });
            block("outputStart", None, json!(command), Value::Null)
        }
        ShellMark::CommandEnd { exit_code } => {
            block("commandEnd", *exit_code, Value::Null, Value::Null)
        }
        ShellMark::Cwd {
            host,
            path,
            verified,
        } => json!({ "kind": "cwd", "host": host, "path": path, "verified": verified }),
        ShellMark::Branch {
            name,
            detached,
            verified,
        } => json!({ "kind": "branch", "name": name, "detached": detached, "verified": verified }),
        ShellMark::LineReport { body } => json!({ "kind": "lineReport", "body": body }),
    }
}

/// The production parser over one recorded stream. The single place that names
/// the parser, so replacing it is one edit. The terminal gets the bytes
/// without the key, and that is where a place in the stream counts.
fn parse_marks(chunks: &[Chunk], mark_key: Option<&str>) -> Vec<Placed> {
    let key = mark_key.and_then(MarkKey::from_hex);
    let mut cutter = key.as_ref().map(KeyCutter::new);
    let mut parser = ShellMarkParser::with_key(key.clone());
    let mut delivered: u64 = 0;
    let mut events = Vec::new();
    for Chunk { bytes: chunk, anew } in chunks {
        // A tab that comes back to its tmux session is a new stream.
        if *anew {
            cutter = key.as_ref().map(KeyCutter::new);
            parser = ShellMarkParser::with_key(key.clone());
        }
        for part in segment(&mut parser, chunk) {
            match part {
                Segment::Data(range) => match &mut cutter {
                    Some(cutter) => {
                        cutter.push(&chunk[range], |bytes| delivered += bytes.len() as u64);
                    }
                    None => delivered += range.len() as u64,
                },
                Segment::Mark(mark) => events.push(Placed {
                    at: delivered,
                    event: wire_event(&mark),
                }),
            }
        }
    }
    events
}

/// What the shell wrote after one step.
struct Chunk {
    bytes: Vec<u8>,
    /// The tab was opened again before it.
    anew: bool,
}

struct Scenario {
    name: String,
    chunks: Vec<Chunk>,
    mark_key: Option<String>,
    recorded: Option<Vec<Placed>>,
}

fn load(path: &Path) -> Result<Scenario, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("read: {e}"))?;
    let doc: Value = serde_json::from_str(&text).map_err(|e| format!("json: {e}"))?;
    let name = doc
        .get("name")
        .and_then(Value::as_str)
        .ok_or("no \"name\"")?
        .to_string();
    let steps = doc
        .get("steps")
        .and_then(Value::as_array)
        .ok_or("no \"steps\"")?;
    let mut chunks = Vec::with_capacity(steps.len());
    for (index, step) in steps.iter().enumerate() {
        let out = step.get("out").and_then(Value::as_str).unwrap_or("");
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(out)
            .map_err(|e| format!("step {index}: \"out\" is not base64: {e}"))?;
        let anew = step.get("reattach").and_then(Value::as_bool) == Some(true);
        chunks.push(Chunk { bytes, anew });
    }
    let mark_key = doc
        .get("markKey")
        .and_then(Value::as_str)
        .map(str::to_string);
    let recorded = match doc.get("events") {
        None | Some(Value::Null) => None,
        Some(Value::Array(items)) => {
            let mut list = Vec::with_capacity(items.len());
            for (index, item) in items.iter().enumerate() {
                let at = item
                    .get("at")
                    .and_then(Value::as_u64)
                    .ok_or(format!("events[{index}]: no \"at\""))?;
                let event = item
                    .get("event")
                    .cloned()
                    .ok_or(format!("events[{index}]: no \"event\""))?;
                list.push(Placed { at, event });
            }
            Some(list)
        }
        Some(_) => return Err("\"events\" is not a list".to_string()),
    };
    Ok(Scenario {
        name,
        chunks,
        mark_key,
        recorded,
    })
}

/// Scenario files named directly, plus every `*.json` of a named directory,
/// in name order.
fn scenario_files(args: &[String]) -> Result<Vec<PathBuf>, String> {
    let mut files = Vec::new();
    for arg in args {
        let path = PathBuf::from(arg);
        if path.is_dir() {
            let mut found: Vec<PathBuf> = std::fs::read_dir(&path)
                .map_err(|e| format!("{arg}: {e}"))?
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|p| p.extension().is_some_and(|ext| ext == "json"))
                .collect();
            found.sort();
            files.extend(found);
        } else if path.is_file() {
            files.push(path);
        } else {
            return Err(format!("{arg}: no such file or directory"));
        }
    }
    Ok(files)
}

/// Why the recorded list differs from the parser's, or `None` when equal.
fn first_difference(recorded: &[Placed], parsed: &[Placed]) -> Option<String> {
    for (index, (want, got)) in recorded.iter().zip(parsed).enumerate() {
        if want != got {
            return Some(format!(
                "event {index}: recorded {} but the parser gives {}",
                want.to_json(),
                got.to_json()
            ));
        }
    }
    if recorded.len() != parsed.len() {
        return Some(format!(
            "recorded {} events but the parser gives {}",
            recorded.len(),
            parsed.len()
        ));
    }
    None
}

fn main() -> ExitCode {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let check = args.first().is_some_and(|a| a == "--check");
    if check {
        args.remove(0);
    }
    if args.is_empty() || args.iter().any(|a| a.starts_with("--")) {
        eprintln!("usage: scenario_events [--check] <scenario.json | directory>...");
        return ExitCode::from(2);
    }
    let files = match scenario_files(&args) {
        Ok(files) => files,
        Err(message) => {
            eprintln!("scenario_events: {message}");
            return ExitCode::from(2);
        }
    };
    if files.is_empty() {
        eprintln!("scenario_events: no scenario files in {}", args.join(" "));
        return ExitCode::from(2);
    }

    let mut failed = 0usize;
    for file in &files {
        let scenario = match load(file) {
            Ok(scenario) => scenario,
            Err(message) => {
                eprintln!("FAIL {}: {message}", file.display());
                failed += 1;
                continue;
            }
        };
        let parsed = parse_marks(&scenario.chunks, scenario.mark_key.as_deref());
        if !check {
            let events: Vec<Value> = parsed.iter().map(Placed::to_json).collect();
            println!("{}", json!({ "name": scenario.name, "events": events }));
            continue;
        }
        match scenario.recorded.as_deref() {
            None => {
                eprintln!(
                    "FAIL {}: no \"events\" list; record it with `node scripts/replay.mjs events`",
                    scenario.name
                );
                failed += 1;
            }
            Some(recorded) => match first_difference(recorded, &parsed) {
                None => println!("ok   {} ({} events)", scenario.name, parsed.len()),
                Some(difference) => {
                    eprintln!("FAIL {}: {difference}", scenario.name);
                    failed += 1;
                }
            },
        }
    }
    if failed > 0 {
        eprintln!(
            "scenario_events: {failed} of {} scenarios do not match the production parser",
            files.len()
        );
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}

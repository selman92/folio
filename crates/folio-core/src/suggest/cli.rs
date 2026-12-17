//! The one generic CLI adapter: a command template run as a child process with the payload
//! on stdin and one JSON object expected on stdout. No shell: the template is split into
//! argv. The child runs print-only with tools disabled, in an empty temporary directory,
//! with a minimal environment, a strict timeout and bounded stdout (plan §07).

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::Value;

use super::{DateClaim, Proposal, Quote};
use crate::contract::{AiSettings, CliPreset, DatePrecision, FieldKey, PersonLink};
use crate::db::new_id;

/// Wall-clock limit for one CLI run, in milliseconds. Tests shorten it.
pub static CLI_TIMEOUT_MS: AtomicU64 = AtomicU64::new(90_000);
/// Larger stdout is rejected unread.
pub(super) const MAX_OUTPUT: usize = 64 * 1024;
const MAX_STDERR: usize = 4096;
const MAX_ITEMS: usize = 50;

pub(super) fn timeout() -> Duration {
    Duration::from_millis(CLI_TIMEOUT_MS.load(Ordering::Relaxed))
}

/// Claude Code, print mode: no built-in tools, user/project settings, hooks, plugins, MCP
/// servers or slash commands; nothing that would prompt is allowed; no session saved.
/// Flags checked against `claude --help` 2.1.341.
const CLAUDE_ARGS: &[&str] = &[
    "-p",
    "--output-format",
    "text",
    "--tools",
    "",
    "--restricted",
    "--safe-mode",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
    "--no-session-persistence",
];

/// Codex, `exec` with the prompt on stdin (`-`): read-only sandbox, shell and exec tools,
/// apps, plugins, hooks, memories, browser, computer use, sub-agents and image generation
/// off, web search off, never ask for approval, user config and rules ignored, nothing saved.
/// Flags checked against `codex exec --help` and `codex features list` 0.163.0.
const CODEX_ARGS: &[&str] = &[
    "exec",
    "--sandbox",
    "read-only",
    "--skip-git-repo-check",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--color",
    "never",
    "--disable",
    "shell_tool",
    "--disable",
    "unified_exec",
    "--disable",
    "apps",
    "--disable",
    "plugins",
    "--disable",
    "hooks",
    "--disable",
    "memories",
    "--disable",
    "browser_use",
    "--disable",
    "computer_use",
    "--disable",
    "multi_agent",
    "--disable",
    "image_generation",
    "-c",
    "approval_policy=never",
    "-c",
    "web_search=disabled",
    "-",
];

/// Antigravity CLI (`agy`), print mode: plain text output, read-only plan mode,
/// slash commands/skills disabled, terminal sandbox enabled.
const AGY_ARGS: &[&str] = &[
    "--print",
    "--output-format",
    "text",
    "--mode",
    "plan",
    "--disable-slash-commands",
    "--sandbox",
];

/// Gemini CLI, non-interactive print mode (`-p ""` reads stdin), text output, read-only plan mode.
const GEMINI_ARGS: &[&str] = &["-p", "", "--output-format", "text", "--approval-mode", "plan"];

/// OpenCode CLI, non-interactive run subcommand reading stdin with read-only plan agent.
const OPENCODE_ARGS: &[&str] = &["run", "--agent", "plan"];

/// GitHub Copilot CLI, silent print mode reading stdin.
const COPILOT_ARGS: &[&str] = &["-s"];

/// Passed through when set: what a CLI needs to start, find its login and reach its API.
/// `TEMP`, `TMP` and `TMPDIR` are pointed at the empty working directory instead.
pub(super) const BASE_ENV: &[&str] = &[
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "COMSPEC",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "HOME",
    "USER",
    "LANG",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
];

pub(super) struct Call {
    /// Stored as `suggestion.provider`.
    pub provider: String,
    /// Part of the input hash: a different command is a different input.
    pub config: String,
    pub argv: Vec<String>,
    /// Credentials this preset may need, on top of `BASE_ENV`.
    pub env: &'static [&'static str],
}

/// The command for the configured preset, `None` when it is not installed or not set.
pub(super) fn call(ai: &AiSettings) -> Option<Call> {
    let (name, argv, env): (&str, Vec<String>, &'static [&'static str]) = match ai.cli_preset {
        CliPreset::Claude => ("claude", preset("claude", CLAUDE_ARGS)?, &["ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR"]),
        CliPreset::Codex => ("codex", preset("codex", CODEX_ARGS)?, &["OPENAI_API_KEY", "CODEX_HOME"]),
        CliPreset::Agy => ("agy", preset("agy", AGY_ARGS)?, &["GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTIGRAVITY_API_KEY", "AGY_CONFIG_DIR", "XDG_CONFIG_HOME"]),
        CliPreset::Gemini => ("gemini", preset("gemini", GEMINI_ARGS)?, &["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT", "GOOGLE_APPLICATION_CREDENTIALS", "GEMINI_CLI_HOME"]),
        CliPreset::Opencode => ("opencode", preset("opencode", OPENCODE_ARGS)?, &["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "OPENCODE_CONFIG"]),
        CliPreset::Copilot => ("copilot", preset("copilot", COPILOT_ARGS)?, &["GITHUB_TOKEN", "GH_TOKEN", "COPILOT_GITHUB_TOKEN", "XDG_CONFIG_HOME"]),
        // Never a batch script: Windows runs those through cmd.exe, which re-parses the
        // user's arguments. The presets may resolve to npm's `codex.cmd`/`claude.cmd` shims;
        // their arguments are our constants and the payload goes on stdin, and std refuses
        // arguments it cannot quote safely for cmd.exe, so that stays allowed.
        CliPreset::Custom if batch_file(&ai.cli_command) => return None,
        CliPreset::Custom => {
            let mut argv = split_command(&ai.cli_command);
            let program = which(argv.first()?)?;
            argv[0] = program.display().to_string();
            ("custom", argv, &[])
        }
    };
    Some(Call { provider: format!("cli:{name}"), config: format!("cli:{name}:{}", ai.cli_command), argv, env })
}

/// Whether a custom command's program is (or resolves to) a `.cmd`/`.bat` script.
pub(super) fn batch_file(command: &str) -> bool {
    let is_batch = |p: &Path| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));
    split_command(command).first().is_some_and(|name| is_batch(Path::new(name)) || which(name).is_some_and(|p| is_batch(&p)))
}

fn preset(name: &str, args: &[&str]) -> Option<Vec<String>> {
    let program = which(name)?;
    Some(std::iter::once(program.display().to_string()).chain(args.iter().map(|a| a.to_string())).collect())
}

/// A command template split into argv: whitespace separates, double quotes group.
fn split_command(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let (mut cur, mut quoted, mut started) = (String::new(), false, false);
    for c in s.chars() {
        match c {
            '"' => (quoted, started) = (!quoted, true),
            c if c.is_whitespace() && !quoted => {
                if started {
                    out.push(std::mem::take(&mut cur));
                }
                started = false;
            }
            c => {
                cur.push(c);
                started = true;
            }
        }
    }
    if started {
        out.push(cur);
    }
    out
}

/// The program `name` resolves to on `PATH` (with `.exe`/`.cmd`/`.bat`/`.com` on Windows),
/// or `name` itself when it is a path to a file.
pub(super) fn which(name: &str) -> Option<PathBuf> {
    let p = Path::new(name);
    if p.is_absolute() || p.components().count() > 1 {
        return p.is_file().then(|| p.to_path_buf());
    }
    let exts: &[&str] = if cfg!(windows) && p.extension().is_none() { &[".exe", ".cmd", ".bat", ".com"] } else { &[""] };
    std::env::split_paths(&std::env::var_os("PATH")?)
        .find_map(|dir| exts.iter().map(|e| dir.join(format!("{name}{e}"))).find(|c| c.is_file()))
}

/// Runs `argv` with `input` on stdin in a fresh empty directory and returns stdout. Fails on
/// a spawn error, timeout, more than `max_out` bytes of output or a non-zero exit; the
/// process tree is killed on failure.
pub(super) fn run(argv: &[String], env: &[&str], input: &[u8], timeout: Duration, max_out: usize) -> Result<Vec<u8>, String> {
    let (program, args) = argv.split_first().ok_or("empty command")?;
    let dir = std::env::temp_dir().join(new_id("folio-cli"));
    std::fs::create_dir(&dir).map_err(|e| format!("cannot create a working directory: {e}"))?;
    let out = run_in(&dir, program, args, env, input, timeout, max_out);
    let _ = std::fs::remove_dir_all(&dir);
    out
}

fn run_in(
    dir: &Path,
    program: &str,
    args: &[String],
    env: &[&str],
    input: &[u8],
    timeout: Duration,
    max_out: usize,
) -> Result<Vec<u8>, String> {
    let mut cmd = Command::new(program);
    cmd.args(args).current_dir(dir).env_clear().stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for k in BASE_ENV.iter().chain(env) {
        if let Some(v) = std::env::var_os(k) {
            cmd.env(k, v);
        }
    }
    for k in ["TEMP", "TMP", "TMPDIR"] {
        cmd.env(k, dir);
    }
    no_window(&mut cmd);
    let deadline = Instant::now() + timeout;
    let mut child = cmd.spawn().map_err(|e| format!("cannot start {program}: {e}"))?;

    let mut stdin = child.stdin.take().ok_or("no stdin")?;
    let input = input.to_vec();
    std::thread::spawn(move || stdin.write_all(&input)); // dropping stdin closes it
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let r = stdout.take(max_out as u64 + 1).read_to_end(&mut buf);
        let _ = tx.send(r.map(|_| buf));
    });
    let stderr = child.stderr.take();
    let (err_tx, err_rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(s) = stderr {
            let _ = s.take(MAX_STDERR as u64).read_to_end(&mut buf);
        }
        let _ = err_tx.send(buf);
    });

    let result = match rx.recv_timeout(timeout) {
        Ok(Ok(buf)) if buf.len() > max_out => Err(format!("output larger than {max_out} bytes")),
        Ok(Ok(buf)) => wait_until(&mut child, deadline).and_then(|status| {
            if status.success() {
                Ok(buf)
            } else {
                let err_bytes = err_rx.recv_timeout(Duration::from_millis(100)).unwrap_or_default();
                match stderr_snippet(&err_bytes) {
                    Some(snippet) => Err(format!("exited with {status}: {snippet}")),
                    None => Err(format!("exited with {status}")),
                }
            }
        }),
        Ok(Err(e)) => Err(format!("reading output: {e}")),
        Err(_) => Err("timed out".into()),
    };
    if result.is_err() {
        kill_tree(&mut child);
    }
    let _ = child.wait();
    result
}

/// Extracts a concise single-line snippet from bounded stderr output, stripping ANSI CSI escapes.
fn stderr_snippet(bytes: &[u8]) -> Option<String> {
    let raw = String::from_utf8_lossy(bytes);
    let cleaned = strip_ansi(&raw);
    for line in cleaned.lines() {
        let collapsed: String = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if collapsed.is_empty() {
            continue;
        }
        let mut out: String = collapsed.chars().take(140).collect();
        if collapsed.chars().count() > 140 {
            out.push('…');
        }
        return Some(out);
    }
    None
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.peek() == Some(&'[') {
            chars.next();
            for next in chars.by_ref() {
                if ('\u{0040}'..='\u{007E}').contains(&next) {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn wait_until(child: &mut Child, deadline: Instant) -> Result<ExitStatus, String> {
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            return Ok(status);
        }
        if Instant::now() >= deadline {
            return Err("timed out".into());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Kills the child and, on Windows, everything it started (`.cmd` shims start node).
fn kill_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        let mut t = Command::new("taskkill");
        t.args(["/T", "/F", "/PID", &child.id().to_string()]).stdout(Stdio::null()).stderr(Stdio::null());
        no_window(&mut t);
        let _ = t.status();
    }
    // ponytail: on Unix only the direct child is killed; use a process group if a preset
    // ever turns out to fork helpers that outlive it.
    let _ = child.kill();
}

fn no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

// ---------------------------------------------------------------------------
// Output schema
// ---------------------------------------------------------------------------

/// The one JSON object in a model's answer. Tolerates `<think>` reasoning blocks, one
/// Markdown code fence, and a single object wrapped in brief prose; refuses anything else:
/// a second JSON value, an array or scalar, or prose holding brackets.
pub(crate) fn json_object(out: &[u8]) -> Result<serde_json::Map<String, Value>, String> {
    let raw = std::str::from_utf8(out).map_err(|_| "output is not UTF-8")?;
    let stripped = super::local::strip_thinking(raw);
    let s = stripped.trim();
    // Tolerate one Markdown code fence around the object.
    let s = match s.strip_prefix("```") {
        Some(rest) => rest.split_once('\n').map_or("", |(_, body)| body).trim_end().strip_suffix("```").unwrap_or("").trim(),
        None => s,
    };
    let v: Value = match serde_json::from_str(s) {
        Ok(v) => v,
        Err(e) => wrapped_object(s).ok_or_else(|| format!("output is not one JSON object: {e}"))?,
    };
    match v {
        Value::Object(o) => Ok(o),
        _ => Err("output is not a JSON object".into()),
    }
}

/// Most prose accepted around a wrapped object.
const MAX_PROSE_CHARS: usize = 600;

/// A single object inside brief prose (`Here it is: {…} Done.`), when the prose around it has
/// no brackets that could hide a second value.
fn wrapped_object(s: &str) -> Option<Value> {
    let start = s.find('{')?;
    let mut values = serde_json::Deserializer::from_str(&s[start..]).into_iter::<Value>();
    let v = values.next()?.ok()?;
    let end = start + values.byte_offset();
    let (before, after) = (&s[..start], &s[end..]);
    let bracket = |t: &str| t.contains(['{', '}', '[', ']']);
    let brief = before.chars().count() + after.chars().count() <= MAX_PROSE_CHARS;
    (v.is_object() && brief && !bracket(before) && !bracket(after)).then_some(v)
}

/// Strict parse of the CLI's answer. Unknown or extra fields are dropped; a known field of
/// the wrong type, more than one JSON value, or anything but an object is rejected.
pub(super) fn parse(out: &[u8]) -> Result<Proposal, String> {
    let o = &json_object(out)?;

    let string = |v: Option<&Value>, what: &str| -> Result<Option<String>, String> {
        match v {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => Ok(Some(s.clone())),
            Some(_) => Err(format!("{what} must be a string or null")),
        }
    };
    let list = |key: &str| -> Result<Vec<Value>, String> {
        match o.get(key) {
            None | Some(Value::Null) => Ok(vec![]),
            Some(Value::Array(a)) if a.len() <= MAX_ITEMS => Ok(a.clone()),
            Some(_) => Err(format!("{key} must be an array of at most {MAX_ITEMS} items")),
        }
    };
    let page = |v: Option<&Value>| -> Result<u32, String> {
        v.and_then(Value::as_u64).filter(|p| (1..=100_000).contains(p)).map(|p| p as u32).ok_or("page must be a positive integer".into())
    };
    let quote = |v: &Value| -> Result<Quote, String> {
        let q = v.as_object().ok_or("evidence must be objects")?;
        Ok(Quote { page: page(q.get("page"))?, text: string(q.get("text"), "evidence text")?.ok_or("evidence needs text")? })
    };

    match o.get("abstain") {
        None | Some(Value::Bool(false)) => {}
        Some(Value::Bool(true)) => return Ok(Proposal::default()),
        Some(_) => return Err("abstain must be a boolean".into()),
    }
    let date = match o.get("date") {
        None | Some(Value::Null) => None,
        Some(Value::Object(d)) => Some(DateClaim {
            value: string(d.get("value"), "date value")?.ok_or("date needs a value")?,
            precision: match d.get("precision").and_then(Value::as_str).unwrap_or("day") {
                "day" => DatePrecision::Day,
                "month" => DatePrecision::Month,
                "year" => DatePrecision::Year,
                p => return Err(format!("unknown date precision {p:?}")),
            },
            quote: Quote {
                page: page(d.get("page"))?,
                text: string(d.get("text"), "date text")?.ok_or("date needs its quote")?,
            },
            verified: true,
        }),
        Some(_) => return Err("date must be an object or null".into()),
    };
    let tag_ids = list("tagIds")?
        .into_iter()
        .map(|t| t.as_str().map(str::to_owned).ok_or("tagIds must be strings".to_owned()))
        .collect::<Result<_, _>>()?;
    let new_tags = list("newTags")?
        .into_iter()
        .map(|t| t.as_str().map(str::to_owned).ok_or("newTags must be strings".to_owned()))
        .collect::<Result<_, _>>()?;
    let people = list("people")?
        .iter()
        .map(|p| {
            let p = p.as_object().ok_or("people must be objects")?;
            Ok(PersonLink {
                person_id: string(p.get("personId"), "personId")?.ok_or("a person needs a personId")?,
                role: string(p.get("role"), "role")?,
            })
        })
        .collect::<Result<_, String>>()?;
    Ok(Proposal {
        title: string(o.get("title"), "title")?,
        date,
        folder_id: string(o.get("folderId"), "folderId")?,
        new_folder: string(o.get("newFolder"), "newFolder")?,
        category_id: string(o.get("categoryId"), "categoryId")?,
        new_category: string(o.get("newCategory"), "newCategory")?,
        tag_ids,
        new_tags,
        people,
        evidence: list("evidence")?.iter().map(quote).collect::<Result<_, _>>()?,
        // Only the date is checked against our own parser; everything else stays unchecked.
        preselect: vec![FieldKey::Date],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_templates_without_a_shell() {
        assert_eq!(split_command(r#"node "C:\a b\fake.js" x "" y"#), ["node", r"C:\a b\fake.js", "x", "", "y"]);
        assert_eq!(split_command("  a   b "), ["a", "b"]);
    }

    #[test]
    fn parses_strictly_and_drops_extra_fields() {
        let p = parse(br#"```json
{"title":"T","extra":{"rm":"-rf"},"tagIds":["t_1"],"evidence":[{"page":1,"text":"x","more":1}]}
```"#)
        .unwrap();
        assert_eq!(p.title.as_deref(), Some("T"));
        assert_eq!(p.tag_ids, ["t_1"]);
        assert!(parse(br#"{"title":5}"#).is_err());
        assert!(parse(br#"{"title":"a"} {"title":"b"}"#).is_err());
        assert!(parse(br#"["a"]"#).is_err());
        assert!(parse(br#"{"abstain":true,"title":"ignored"}"#).unwrap().title.is_none());
    }

    #[test]
    fn tolerates_reasoning_and_brief_prose_around_one_object() {
        assert_eq!(parse(b"<think>let me see {x}</think>\n{\"title\":\"T\"}").unwrap().title.as_deref(), Some("T"));
        assert_eq!(parse(b"Here is the JSON:\n{\"title\":\"T\"}\nHope it helps.").unwrap().title.as_deref(), Some("T"));
        assert_eq!(parse(b"Sure:\n```json\n{\"title\":\"T\"}\n```").unwrap().title.as_deref(), Some("T"));
        assert!(parse(b"Here: {\"title\":\"a\"} and {\"title\":\"b\"}").is_err());
        assert!(parse(b"[1] {\"title\":\"a\"}").is_err());
        assert!(parse(b"{\"title\":\"a\"} [\"b\"]").is_err());
        assert!(parse(b"no json here").is_err());
        let long = format!("{} {{\"title\":\"a\"}}", "word ".repeat(200));
        assert!(parse(long.as_bytes()).is_err());
    }
}

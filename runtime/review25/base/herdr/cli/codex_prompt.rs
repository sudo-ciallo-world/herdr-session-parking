//! Local Codex keymap support over the existing API, including already-running servers.
use std::io::{self, Write};
use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::api::schema::{
    AgentStatus, AgentTarget, EventsSubscribeParams, Method, PaneSendInputParams, Request,
    Subscription,
};

fn binding(config: &toml::Value) -> Option<String> {
    let value = config
        .get("tui")?
        .get("keymap")?
        .get("composer")?
        .get("submit")?;
    value
        .as_str()
        .or_else(|| value.as_array()?.first()?.as_str())
        .map(str::to_owned)
}

fn read_config(path: &Path) -> io::Result<Option<toml::Value>> {
    match std::fs::read_to_string(path) {
        Ok(text) => text.parse().map(Some).map_err(io::Error::other),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn submit_key(agent: &Value) -> io::Result<String> {
    let home = crate::integration::codex_dir()?;
    let mut key = read_config(&home.join("config.toml"))?
        .as_ref()
        .and_then(binding)
        .unwrap_or_else(|| "enter".into());
    if let Some(cwd) = agent["foreground_cwd"]
        .as_str()
        .or_else(|| agent["cwd"].as_str())
    {
        let mut ancestors: Vec<_> = Path::new(cwd).ancestors().collect();
        ancestors.reverse();
        for directory in ancestors {
            if let Some(value) = read_config(&directory.join(".codex/config.toml"))?
                .as_ref()
                .and_then(binding)
            {
                key = value;
            }
        }
    }
    Ok(key.replace('-', "+"))
}

fn error(code: &str, message: &str) -> Value {
    json!({"id":"cli:agent:prompt","error":{"code":code,"message":message}})
}

fn get_agent(target: &str) -> io::Result<Value> {
    super::send_request(&Request {
        id: "cli:agent:prompt:target".into(),
        method: Method::AgentGet(AgentTarget {
            target: target.into(),
        }),
    })
}

struct Events {
    stream: crate::ipc::LocalStream,
    buffer: Vec<u8>,
}

impl Events {
    fn next(&mut self, deadline: Instant) -> io::Result<Option<Value>> {
        loop {
            if let Some(end) = self.buffer.iter().position(|byte| *byte == b'\n') {
                let line: Vec<_> = self.buffer.drain(..=end).collect();
                return serde_json::from_slice(&line)
                    .map(Some)
                    .map_err(io::Error::other);
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            let mut bytes = [0; 8192];
            match crate::ipc::poll_local_stream_read_count(&mut self.stream, &mut bytes)? {
                crate::ipc::LocalStreamReadCount::Data(count) => {
                    self.buffer.extend_from_slice(&bytes[..count])
                }
                crate::ipc::LocalStreamReadCount::Closed => {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "agent event stream closed",
                    ))
                }
                crate::ipc::LocalStreamReadCount::Pending => {
                    std::thread::sleep(Duration::from_millis(10))
                }
            }
        }
    }
}

pub(super) fn prompt(
    target: &str,
    text: &str,
    wait: bool,
    until: &[AgentStatus],
    timeout_ms: Option<u64>,
) -> io::Result<Option<Value>> {
    // Remote hosts own their config; do not apply this machine's keymap to them.
    if super::target::is_remote() {
        return Ok(None);
    }
    let started = Instant::now();
    let resolved = get_agent(target)?;
    let agent = &resolved["result"]["agent"];
    if resolved.get("error").is_some() {
        return Ok(Some(resolved));
    }
    if agent["agent"] != "codex" {
        return Ok(None);
    }
    let key = submit_key(agent)?;
    if key.eq_ignore_ascii_case("enter") {
        return Ok(None);
    }
    if text.is_empty() {
        return Ok(Some(error(
            "empty_agent_prompt",
            "agent prompt must not be empty",
        )));
    }
    if agent["agent_status"] == "blocked" {
        return Ok(Some(error(
            "agent_blocked",
            "agent requires interactive input",
        )));
    }
    if agent["interactive_ready"] == false || agent["launch_pending"] == true {
        return Ok(Some(error(
            "agent_not_ready",
            "agent is not ready for input",
        )));
    }
    let pane = agent["pane_id"]
        .as_str()
        .ok_or_else(|| io::Error::other("missing pane identity"))?;
    let client = super::target::api_client()?;
    let deadline = timeout_ms.map(|ms| started + Duration::from_millis(ms));
    let mut events = if wait {
        let mut stream = crate::ipc::connect_local_stream(&client.socket_path())?;
        let request = Request {
            id: "cli:agent:prompt:subscribe".into(),
            method: Method::EventsSubscribe(EventsSubscribeParams {
                subscriptions: vec![Subscription::PaneAgentStatusChanged {
                    pane_id: pane.into(),
                    agent_status: None,
                }],
            }),
        };
        writeln!(stream, "{}", serde_json::to_string(&request)?)?;
        stream.flush()?;
        crate::ipc::set_local_stream_polling(&mut stream, true)?;
        let mut events = Events {
            stream,
            buffer: Vec::new(),
        };
        let ready = events.next(deadline.unwrap_or(started + Duration::from_secs(5)))?;
        match ready {
            Some(value) if value.get("result").is_some() => Some(events),
            Some(value) => return Ok(Some(value)),
            None => return Ok(Some(error("timeout", "agent event subscription timed out"))),
        }
    } else {
        None
    };
    // Resolve immediately before input, and pin the occupant throughout the wait.
    let current = get_agent(target)?;
    if current["result"]["agent"]["terminal_id"] != agent["terminal_id"]
        || current["result"]["agent"]["agent"] != "codex"
        || (agent.get("agent_session").is_some()
            && current["result"]["agent"]["agent_session"] != agent["agent_session"])
    {
        return Ok(Some(error(
            "agent_not_running",
            "agent identity changed before submission",
        )));
    }
    if current["result"]["agent"]["agent_status"] == "blocked" {
        return Ok(Some(error(
            "agent_blocked",
            "agent requires interactive input",
        )));
    }
    if deadline.is_some_and(|end| Instant::now() >= end) {
        return Ok(Some(error(
            "timeout",
            "agent prompt deadline expired before submission",
        )));
    }
    // Right synchronously flushes Codex's paste burst before the configured submit key.
    #[cfg(windows)]
    let native_text = crate::platform::codex_api_submission(text, &key);
    #[cfg(not(windows))]
    let native_text: Option<String> = None;
    let (text, keys) = match native_text {
        Some(text) => (text, Vec::new()),
        None => (text.into(), vec!["right".into(), key]),
    };
    let submitted = super::send_request(&Request {
        id: "cli:agent:prompt:input".into(),
        method: Method::PaneSendInput(PaneSendInputParams {
            pane_id: pane.into(),
            text,
            keys,
        }),
    })?;
    if submitted.get("error").is_some() {
        return Ok(Some(submitted));
    }
    if let Some(events) = events.as_mut() {
        let mut active = agent["agent_status"] == "working";
        let effect_deadline = deadline
            .unwrap_or(Instant::now() + Duration::from_secs(5))
            .min(Instant::now() + Duration::from_secs(5));
        loop {
            let next_deadline = if active {
                deadline.unwrap_or(Instant::now() + Duration::from_secs(60))
            } else {
                effect_deadline
            };
            let Some(event) = events.next(next_deadline)? else {
                if active && deadline.is_none() {
                    continue;
                }
                return Ok(Some(if deadline.is_some_and(|end| Instant::now() >= end) {
                    error("timeout", "agent prompt wait timed out")
                } else {
                    error(
                        "agent_prompt_stalled",
                        "agent prompt produced no observed working or blocked state within 5000 ms",
                    )
                }));
            };
            let status = event["data"]["agent_status"].as_str().unwrap_or("");
            active |= matches!(status, "working" | "blocked");
            let settled = if until.is_empty() {
                matches!(status, "idle" | "done" | "blocked")
            } else {
                until.iter().any(|wanted| {
                    serde_json::to_value(wanted).ok().as_ref()
                        == Some(&event["data"]["agent_status"])
                })
            };
            if active && settled {
                break;
            }
        }
    }
    let current = get_agent(target)?;
    let final_agent = &current["result"]["agent"];
    if final_agent["terminal_id"] != agent["terminal_id"]
        || final_agent["agent"] != "codex"
        || (agent.get("agent_session").is_some()
            && final_agent["agent_session"] != agent["agent_session"])
    {
        return Ok(Some(error(
            "agent_not_running",
            "agent identity changed after submission",
        )));
    }
    Ok(Some(
        json!({"id":"cli:agent:prompt","result":{"type":"agent_prompted","agent":final_agent}}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn configured_submit_preserves_custom_keys_and_array_order() {
        let config: toml::Value = "[tui.keymap.composer]\nsubmit='ctrl-shift-enter'"
            .parse()
            .unwrap();
        assert_eq!(binding(&config).as_deref(), Some("ctrl-shift-enter"));
        let config: toml::Value = "[tui.keymap.composer]\nsubmit=['alt-enter','ctrl-shift-enter']"
            .parse()
            .unwrap();
        assert_eq!(binding(&config).as_deref(), Some("alt-enter"));
        assert_eq!(binding(&toml::Value::Table(Default::default())), None);
    }
}

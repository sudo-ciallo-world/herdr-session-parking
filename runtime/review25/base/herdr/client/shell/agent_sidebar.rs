use std::collections::HashMap;

use ratatui::{
    buffer::Buffer,
    layout::Rect,
    style::{Modifier, Style},
    text::Line,
    widgets::{Paragraph, Widget},
};

use super::*;

pub(super) struct AgentRow {
    pub(super) pane_id: String,
    pub(super) status: crate::api::schema::AgentStatus,
    question_pending: bool,
    pub(super) focused: bool,
    pub(super) rows: Vec<Vec<crate::ui::ResolvedToken>>,
    /// Local patch: pane carries a `spawned_by` token (a delegated child session).
    pub(super) child: bool,
    /// Local patch: herdr-session-parking separator row (not a task).
    pub(super) separator: bool,
    /// Local patch: number of child rows that belong to this row.
    pub(super) folded_children: usize,
    /// Local patch: this row's children are currently shown.
    pub(super) children_expanded: bool,
}

/// Local patch: badge colors (dark text on teal) so parents with children stand out.
const CHILD_BADGE_FG: ratatui::style::Color = ratatui::style::Color::Rgb(17, 17, 27);
const CHILD_BADGE_BG: ratatui::style::Color = ratatui::style::Color::Rgb(148, 226, 213);

/// Local patch: fold delegated child sessions under their parent. The parking
/// listener keeps children directly after their parent, so a child row belongs to
/// the nearest preceding non-child row. When collapsed, children are dropped and
/// counted on the parent; a focused hidden child highlights its parent instead.
pub(super) fn fold_child_rows<T>(
    rows: Vec<T>,
    expanded_all: bool,
    expanded_panes: &std::collections::HashSet<String>,
    agent: impl Fn(&mut T) -> &mut AgentRow,
) -> Vec<T> {
    let mut out: Vec<T> = Vec::with_capacity(rows.len());
    let mut parent_index: Option<usize> = None;
    for mut row in rows {
        let (is_child, focused) = {
            let current = agent(&mut row);
            (current.child, current.focused)
        };
        if !is_child {
            parent_index = {
                let current = agent(&mut row);
                current.children_expanded =
                    expanded_all || expanded_panes.contains(&current.pane_id);
                (!current.separator).then_some(out.len())
            };
            out.push(row);
            continue;
        }
        let Some(index) = parent_index else {
            out.push(row);
            continue;
        };
        let parent = agent(&mut out[index]);
        parent.folded_children += 1;
        if parent.children_expanded {
            out.push(row);
        } else {
            parent.focused |= focused;
        }
    }
    out
}

/// Local patch: number of top-level tasks (no children, no separators).
pub(super) fn main_task_count<'a>(rows: impl Iterator<Item = &'a AgentRow>) -> usize {
    rows.filter(|row| !row.child && !row.separator).count()
}

pub(super) fn ordered_agent_pane_ids(
    snapshot: &ClientShellSnapshot,
    sort: crate::config::AgentPanelSortConfig,
) -> Vec<String> {
    if snapshot.agent_view_label.is_some() {
        return snapshot
            .agent_order
            .iter()
            .filter(|pane_id| {
                snapshot
                    .agents
                    .iter()
                    .any(|agent| agent.pane_id == pane_id.as_str())
            })
            .cloned()
            .collect();
    }
    let mut agents = snapshot.agents.iter().collect::<Vec<_>>();
    if sort == crate::config::AgentPanelSortConfig::Priority {
        agents.sort_by_key(|agent| {
            (
                std::cmp::Reverse(status_priority(agent.agent_status)),
                std::cmp::Reverse(agent.state_change_seq),
            )
        });
    }
    agents
        .into_iter()
        .map(|agent| agent.pane_id.clone())
        .collect()
}

pub(super) fn render_agent_panel(
    buffer: &mut Buffer,
    area: Rect,
    snapshot: &ClientShellSnapshot,
    config: &ClientShellConfig,
    agent_scroll: &mut usize,
    hits: &mut ShellHitMap,
) {
    let all_rows = agent_rows(snapshot, config, None);
    let task_count = main_task_count(all_rows.iter());
    if !render_agent_panel_header(
        buffer,
        area,
        snapshot.agent_view_label.as_deref(),
        Some(task_count),
        config,
        hits,
    ) {
        return;
    }

    let rows = fold_child_rows(
        all_rows,
        config.agent_children_expanded,
        &config.agent_children_expanded_panes,
        |row| row,
    );
    render_agent_list(
        buffer,
        area,
        &rows,
        snapshot
            .agent_view_label
            .as_ref()
            .map(|_| " no matching agents"),
        config,
        agent_scroll,
        hits,
        |row| row.rows.len(),
        |buffer, rect, row, hits| {
            hits.agents.push((rect, row.pane_id.clone()));
            if let Some(badge) = render_agent_row(buffer, rect, row, config) {
                hits.agent_child_badges.push((badge, row.pane_id.clone()));
            }
        },
    );
}

pub(super) fn render_agent_panel_header(
    buffer: &mut Buffer,
    area: Rect,
    agent_view_label: Option<&str>,
    task_count: Option<usize>,
    config: &ClientShellConfig,
    hits: &mut ShellHitMap,
) -> bool {
    if area.height == 0 {
        return false;
    }
    put_text(
        buffer,
        area.x,
        area.y,
        area.width,
        &"─".repeat(area.width as usize),
        Style::default().fg(config.palette.surface_dim),
    );
    if area.height < 2 {
        return false;
    }
    let sort_label = agent_view_label.unwrap_or(match config.agent_panel_sort {
        crate::config::AgentPanelSortConfig::Spaces => "grouped",
        crate::config::AgentPanelSortConfig::Priority => "priority",
    });
    let sort_width = display_width(sort_label).min(area.width as usize) as u16;
    let sort_rect = Rect::new(
        area.right().saturating_sub(sort_width),
        area.y + 1,
        sort_width,
        1,
    );
    hits.agent_sort_toggle = if config.mouse_capture && agent_view_label.is_none() {
        sort_rect
    } else {
        Rect::default()
    };
    // Local patch: title never runs into the sort label on the right.
    let title_room = (sort_rect.x.saturating_sub(area.x) as usize).saturating_sub(1);
    let title = match task_count {
        Some(count) => format!(" 主任务 {count} "),
        None => " agents".to_string(),
    };
    let title_width = display_width(&title).min(title_room);
    buffer.set_stringn(
        area.x,
        area.y + 1,
        &title,
        title_width,
        Style::default()
            .fg(config.palette.overlay0)
            .add_modifier(Modifier::BOLD),
    );
    let mut toggle_width = title_width;
    if task_count.is_some() {
        let button = if config.agent_children_expanded { " 全部收起 " } else { " 全部展开 " };
        let button_width = display_width(button);
        if title_width + button_width <= title_room {
            buffer.set_stringn(
                area.x + title_width as u16,
                area.y + 1,
                button,
                button_width,
                Style::default()
                    .fg(CHILD_BADGE_FG)
                    .bg(CHILD_BADGE_BG)
                    .add_modifier(Modifier::BOLD),
            );
            toggle_width += button_width;
        }
    }
    hits.agent_children_toggle = if config.mouse_capture && task_count.is_some() {
        Rect::new(area.x, area.y + 1, toggle_width as u16, 1)
    } else {
        Rect::default()
    };
    put_text(
        buffer,
        sort_rect.x,
        sort_rect.y,
        sort_rect.width,
        sort_label,
        Style::default()
            .fg(if agent_view_label.is_some() {
                config.palette.accent
            } else {
                config.palette.overlay0
            })
            .add_modifier(Modifier::BOLD),
    );
    true
}

pub(super) fn render_agent_list<T>(
    buffer: &mut Buffer,
    area: Rect,
    rows: &[T],
    empty_message: Option<&str>,
    config: &ClientShellConfig,
    agent_scroll: &mut usize,
    hits: &mut ShellHitMap,
    row_lines: impl Fn(&T) -> usize,
    mut render_row: impl FnMut(&mut Buffer, Rect, &T, &mut ShellHitMap),
) {
    let body = Rect::new(
        area.x,
        area.y.saturating_add(3),
        area.width,
        area.height.saturating_sub(3),
    );
    hits.agent_body = body;
    if body.is_empty() || rows.is_empty() {
        *agent_scroll = 0;
        if let Some(message) = empty_message.filter(|_| !body.is_empty()) {
            put_text(
                buffer,
                body.x,
                body.y,
                body.width,
                message,
                Style::default()
                    .fg(config.palette.overlay0)
                    .add_modifier(Modifier::DIM),
            );
        }
        return;
    }

    let row_heights = rows
        .iter()
        .map(|row| row_lines(row).max(1).min(u16::MAX as usize) as u16)
        .collect::<Vec<_>>();
    let gaps = rows
        .iter()
        .enumerate()
        .map(|(index, _)| {
            if index + 1 < rows.len() {
                config.agents.row_gap
            } else {
                0
            }
        })
        .collect::<Vec<_>>();
    let metrics =
        super::scroll::list_scroll_metrics(&row_heights, &gaps, body.height, *agent_scroll);
    hits.agent_max_scroll = metrics.max_offset_from_bottom;
    hits.agent_scroll_metrics = Some(metrics);
    *agent_scroll = metrics
        .max_offset_from_bottom
        .saturating_sub(metrics.offset_from_bottom);
    let show_scrollbar = metrics.max_offset_from_bottom > 0 && body.width > 1;
    let content_width = body.width.saturating_sub(u16::from(show_scrollbar));
    let mut y = body.y;
    for (index, row) in rows.iter().enumerate().skip(*agent_scroll) {
        let height = row_heights[index].min(body.height);
        if y.saturating_add(height) > body.bottom() {
            break;
        }
        let rect = Rect::new(body.x, y, content_width, height);
        render_row(buffer, rect, row, hits);
        y = y
            .saturating_add(height)
            .saturating_add(if index + 1 < rows.len() {
                config.agents.row_gap
            } else {
                0
            });
    }

    if show_scrollbar {
        let track = Rect::new(body.right().saturating_sub(1), body.y, 1, body.height);
        hits.agent_scrollbar = track;
        super::scroll::render_list_scrollbar(buffer, track, metrics, &config.palette);
    }
}

pub(super) fn agent_rows(
    snapshot: &ClientShellSnapshot,
    config: &ClientShellConfig,
    machine: Option<&str>,
) -> Vec<AgentRow> {
    ordered_agent_pane_ids(snapshot, config.agent_panel_sort)
        .into_iter()
        .filter_map(|pane_id| agent_row(snapshot, &pane_id, config, machine))
        .collect()
}

pub(super) fn agent_row(
    snapshot: &ClientShellSnapshot,
    pane_id: &str,
    config: &ClientShellConfig,
    machine: Option<&str>,
) -> Option<AgentRow> {
    let agent = snapshot
        .agents
        .iter()
        .find(|agent| agent.pane_id == pane_id)?;
    let workspace = snapshot
        .workspaces
        .iter()
        .find(|workspace| workspace.workspace_id == agent.workspace_id)?;
    let tab = snapshot.tabs.iter().find(|tab| tab.tab_id == agent.tab_id);
    let pane = snapshot
        .panes
        .iter()
        .find(|pane| pane.pane_id == agent.pane_id);
    let tab_count = snapshot
        .tabs
        .iter()
        .filter(|candidate| candidate.workspace_id == agent.workspace_id)
        .count();
    let tab_label = tab
        .filter(|tab| tab_count > 1 || tab.custom_label)
        .map(|tab| tab.label.as_str());
    let agent_label = agent
        .display_agent
        .as_deref()
        .or(agent.name.as_deref())
        .or(agent.agent.as_deref())
        .or(agent.title.as_deref());
    let labels = agent
        .state_labels
        .iter()
        .cloned()
        .collect::<HashMap<_, _>>();
    let tokens = agent.tokens.iter().cloned().collect::<HashMap<_, _>>();
    let status = child_running_status(agent.agent_status, &tokens);
    let child = tokens
        .get("spawned_by")
        .is_some_and(|value| !value.trim().is_empty());
    let separator = agent
        .display_agent
        .as_deref()
        .is_some_and(|label| label.contains("━━"));
    let state_text = labels
        .get(status_text(status))
        .map(String::as_str)
        .unwrap_or_else(|| sidebar_status_text(status));
    let canonical_agent = agent
        .agent
        .as_deref()
        .and_then(crate::detect::parse_agent_label);
    let rows = crate::ui::sidebar_agent_rows(
        &config.agents,
        crate::ui::AgentTokenContext {
            machine,
            workspace: &workspace.label,
            tab: tab_label,
            pane: agent
                .title
                .as_deref()
                .or_else(|| pane.and_then(|pane| pane.label.as_deref())),
            agent_label,
            terminal_title: agent.terminal_title.as_deref(),
            terminal_title_stripped: agent.terminal_title_stripped.as_deref(),
            canonical_agent,
            tokens: &tokens,
        },
        state_text,
    );
    Some(AgentRow {
        pane_id: agent.pane_id.clone(),
        status,
        question_pending: canonical_agent == Some(crate::detect::Agent::Codex)
            && tokens
                .get("codex_question")
                .is_some_and(|value| value == "pending"),
        focused: agent.focused,
        rows,
        child,
        separator,
        folded_children: 0,
        children_expanded: false,
    })
}

/// Local patch: herdr-session-parking marks a parent pane with the `child_running`
/// token while one of its spawned children is working. The parent's sidebar dot then
/// stays "working" after its own reply; blocked and unknown keep their own state.
pub(super) fn child_running_status(
    status: crate::api::schema::AgentStatus,
    tokens: &HashMap<String, String>,
) -> crate::api::schema::AgentStatus {
    use crate::api::schema::AgentStatus;
    if status == AgentStatus::Blocked || tokens.get("session_parked").is_some_and(|v| v == "true") {
        return status;
    }
    let child_running = tokens
        .get("child_running")
        .is_some_and(|value| !value.is_empty());
    let flagged = |key: &str, value: &str| tokens.get(key).is_some_and(|v| v == value);
    if flagged("agy_db_state", "working") || flagged("bg_running", "true") {
        return AgentStatus::Working;
    }
    match status {
        AgentStatus::Idle | AgentStatus::Done if child_running => AgentStatus::Working,
        AgentStatus::Working | AgentStatus::Unknown if flagged("agy_db_state", "idle") => {
            if child_running { AgentStatus::Working } else { AgentStatus::Idle }
        }
        other => other,
    }
}

/// Returns the clickable child badge rect when the row owns children.
pub(super) fn render_agent_row(
    buffer: &mut Buffer,
    rect: Rect,
    row: &AgentRow,
    config: &ClientShellConfig,
) -> Option<Rect> {
    let palette = &config.palette;
    let row_style = if row.focused {
        Style::default().bg(palette.active_row_bg)
    } else {
        Style::default()
    };
    let name_style = if row.focused {
        Style::default()
            .fg(palette.text)
            .add_modifier(Modifier::BOLD)
    } else {
        Style::default()
            .fg(palette.subtext0)
            .add_modifier(Modifier::BOLD)
    };
    let status_style = Style::default().fg(status_color(row.status, palette));
    let secondary = Style::default().fg(palette.overlay0);
    let icon = (
        if row.question_pending {
            "\u{25cf}"
        } else {
            status_icon(row.status, config.status_indicators)
        },
        Style::default().fg(if row.question_pending {
            ratatui::style::Color::Rgb(255, 92, 173)
        } else {
            status_color(row.status, palette)
        }),
    );
    let rows = if row.rows.is_empty() {
        vec![vec![crate::ui::ResolvedToken {
            kind: crate::ui::ResolvedTokenKind::StateIcon,
            style: Default::default(),
        }]]
    } else {
        row.rows.clone()
    };
    let badge_text = (row.folded_children > 0).then(|| {
        format!(
            " 子任务 {} {} ",
            row.folded_children,
            if row.children_expanded { "▾" } else { "▸" }
        )
    });
    let badge_width = badge_text.as_deref().map(display_width).unwrap_or(0);
    let badge_fits = badge_width > 0 && (rect.width as usize) >= badge_width + 8;
    for (index, tokens) in rows.iter().take(rect.height as usize).enumerate() {
        let indent = if index == 0 { 1 } else { 3 };
        let suffix_width = if index == 0 && badge_fits { badge_width + 1 } else { 0 };
        let mut spans = vec![ratatui::text::Span::raw(" ".repeat(indent))];
        spans.extend(crate::ui::resolved_token_spans(
            tokens,
            icon,
            status_style,
            name_style,
            secondary,
            secondary,
            palette,
            (rect.width as usize)
                .saturating_sub(indent)
                .saturating_sub(suffix_width),
        ));

        Paragraph::new(Line::from(spans)).style(row_style).render(
            Rect::new(rect.x, rect.y + index as u16, rect.width, 1),
            buffer,
        );
    }
    let text = badge_text.filter(|_| badge_fits && rect.height > 0)?;
    let badge = Rect::new(
        rect.right().saturating_sub(badge_width as u16),
        rect.y,
        badge_width as u16,
        1,
    );
    buffer.set_stringn(
        badge.x,
        badge.y,
        &text,
        badge_width,
        Style::default()
            .fg(CHILD_BADGE_FG)
            .bg(CHILD_BADGE_BG)
            .add_modifier(Modifier::BOLD),
    );
    Some(badge)
}

fn put_text(buffer: &mut Buffer, x: u16, y: u16, width: u16, text: &str, style: Style) {
    for (offset, character) in text.chars().take(width as usize).enumerate() {
        if let Some(cell) = buffer.cell_mut((x + offset as u16, y)) {
            cell.set_char(character).set_style(style);
        }
    }
}

fn display_width(text: &str) -> usize {
    unicode_width::UnicodeWidthStr::width(text)
}

fn sidebar_status_text(status: crate::api::schema::AgentStatus) -> &'static str {
    use crate::api::schema::AgentStatus;
    match status {
        AgentStatus::Blocked => "blocked",
        AgentStatus::Done => "done",
        AgentStatus::Working => "working",
        AgentStatus::Idle | AgentStatus::Unknown => "idle",
    }
}

#[cfg(test)]
mod child_running_tests {
    use super::*;
    use crate::api::schema::AgentStatus;

    #[test]
    fn child_running_parent_draws_as_working() {
        let mut tokens = HashMap::new();
        assert_eq!(child_running_status(AgentStatus::Done, &tokens), AgentStatus::Done);
        tokens.insert("child_running".to_string(), String::new());
        assert_eq!(child_running_status(AgentStatus::Idle, &tokens), AgentStatus::Idle);
        tokens.insert("child_running".to_string(), "1".to_string());
        for status in [AgentStatus::Idle, AgentStatus::Done, AgentStatus::Working] {
            assert_eq!(child_running_status(status, &tokens), AgentStatus::Working);
        }
        for status in [AgentStatus::Blocked, AgentStatus::Unknown] {
            assert_eq!(child_running_status(status, &tokens), status);
        }
    }

    #[test]
    fn agy_database_state_overrides_screen_except_blockers() {
        let mut tokens = HashMap::from([("agy_db_state".into(), "working".into())]);
        assert_eq!(child_running_status(AgentStatus::Done, &tokens), AgentStatus::Working);
        assert_eq!(child_running_status(AgentStatus::Blocked, &tokens), AgentStatus::Blocked);
        tokens.insert("agy_db_state".into(), "idle".into());
        assert_eq!(child_running_status(AgentStatus::Working, &tokens), AgentStatus::Idle);
    }
}

#[cfg(test)]
mod spawned_child_fold_tests {
    use super::*;

    fn row(id: &str, child: bool, separator: bool, focused: bool) -> AgentRow {
        AgentRow {
            pane_id: id.to_string(),
            status: crate::api::schema::AgentStatus::Idle,
            question_pending: false,
            focused,
            rows: Vec::new(),
            child,
            separator,
            folded_children: 0,
            children_expanded: false,
        }
    }

    #[test]
    fn codex_question_recolors_the_existing_status_dot() {
        use crate::api::schema::AgentStatus;
        use ratatui::style::Color;

        let mut row = row("test", false, false, false);
        row.status = AgentStatus::Working;
        let mut config = ClientShellConfig::from_config(&crate::config::Config::default());
        config.status_indicators = crate::config::StatusIndicatorStyle::Dots;
        let rect = Rect::new(0, 0, 28, 1);
        let mut buffer = Buffer::empty(rect);
        for (pending, color) in [
            (true, Color::Rgb(255, 92, 173)),
            (false, config.palette.yellow),
        ] {
            row.question_pending = pending;
            render_agent_row(&mut buffer, rect, &row, &config);
            let dot = buffer.cell((1, 0)).unwrap();
            assert_eq!(dot.symbol(), "\u{25cf}");
            assert_eq!(dot.fg, color);
        }
    }

    #[test]
    fn spawned_child_rows_fold_under_parent() {
        let rows = vec![
            row("sep", false, true, false),
            row("parent", false, false, false),
            row("child1", true, false, true),
            row("child2", true, false, false),
            row("solo", false, false, false),
        ];
        assert_eq!(main_task_count(rows.iter()), 2);
        let none = std::collections::HashSet::new();
        let folded = fold_child_rows(rows, false, &none, |row| row);
        let ids = folded.iter().map(|row| row.pane_id.as_str()).collect::<Vec<_>>();
        assert_eq!(ids, ["sep", "parent", "solo"]);
        assert_eq!(folded[1].folded_children, 2);
        assert!(folded[1].focused);
        assert_eq!(folded[2].folded_children, 0);
    }

    #[test]
    fn spawned_child_rows_stay_when_expanded_or_orphaned() {
        let none = std::collections::HashSet::new();
        let rows = vec![row("sep", false, true, false), row("orphan", true, false, false)];
        assert_eq!(fold_child_rows(rows, false, &none, |row| row).len(), 2);
        let rows = vec![row("p", false, false, false), row("c", true, false, false)];
        let all = fold_child_rows(rows, true, &none, |row| row);
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].folded_children, 1);
        assert!(all[0].children_expanded);
    }

    #[test]
    fn spawned_child_rows_expand_one_parent_only() {
        let rows = vec![
            row("p1", false, false, false),
            row("c1", true, false, false),
            row("c2", true, false, false),
            row("p2", false, false, false),
            row("c3", true, false, false),
        ];
        let open = ["p1".to_string()].into_iter().collect();
        let folded = fold_child_rows(rows, false, &open, |row| row);
        let ids = folded.iter().map(|row| row.pane_id.as_str()).collect::<Vec<_>>();
        assert_eq!(ids, ["p1", "c1", "c2", "p2"]);
        assert_eq!(folded[0].folded_children, 2);
        assert!(folded[0].children_expanded);
        assert_eq!(folded[3].folded_children, 1);
        assert!(!folded[3].children_expanded);
    }
}

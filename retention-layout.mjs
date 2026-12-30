const source = 'custom:session-parking-layout';
const retentionToken = 'workspace-retention';
const rule = '\u2500'.repeat(36);
// Separator caption per workspace label; it names the section below the line.
const captions = {
  osint: '\u5176\u4ed6\u4f11\u7720',
  '\u8d5a\u94b1': '\u5176\u4ed6\u4f11\u7720',
  'debug+dev': '\u8fd0\u884c\u4e2d',
  'Vikunja Task Queue': 'Vikunja',
};
const defaultCaption = '\u4fdd\u7559\u5206\u9694';

export function separatorTitle(workspaceLabel) {
  const text = [...(captions[workspaceLabel] || defaultCaption)].join(' ');
  const width = [...text].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
  const left = Math.max(2, Math.floor((27 - width) / 2));
  const right = Math.max(2, 27 - width - left);
  return '\u2501'.repeat(left) + ' ' + text + ' ' + '\u2501'.repeat(right);
}

function titleFor(snapshot, pane) {
  return separatorTitle(snapshot.workspaces
    .find(item => item.workspace_id === pane.workspace_id)?.label);
}

export function separatorPanes(snapshot, token, label) {
  const tabById = new Map(snapshot.tabs.map(tab => [tab.tab_id, tab]));
  return snapshot.panes.filter(pane =>
    pane.tokens?.sidebar_separator === token
    || ((!pane.agent || pane.agent === 'maki')
      && tabById.get(pane.tab_id)?.label === label
      && snapshot.panes.filter(item => item.tab_id === pane.tab_id).length === 1));
}

export function primaryRetention(snapshot, primaryTerminal, primaryWorkspace) {
  const labeled = snapshot.workspaces.find(item => item.label === 'debug+dev')?.workspace_id;
  return [...retentionMarkers(snapshot, null).values()].find(pane => pane.workspace_id === labeled)
    || snapshot.panes.find(pane => pane.terminal_id === primaryTerminal)
    || [...retentionMarkers(snapshot, null).values()].find(
      pane => pane.workspace_id === primaryWorkspace)
    || [...retentionMarkers(snapshot, null).values()][0];
}

export function retentionMarkers(snapshot, primaryTerminal, primaryWorkspace) {
  const markerPanes = separatorPanes(snapshot, retentionToken, '\u4fdd\u7559\u7ebf');
  const primary = snapshot.panes.find(pane => pane.terminal_id === primaryTerminal)
    || markerPanes.find(pane => pane.workspace_id === primaryWorkspace)
    || markerPanes[0];
  const markers = new Map(primary ? [[primary.workspace_id, primary]] : []);
  for (const pane of markerPanes) {
    if (pane === primary) continue;
    if (markers.has(pane.workspace_id)) continue;
    markers.set(pane.workspace_id, pane);
  }
  return markers;
}

export function positionMap(snapshot, primaryTerminal, primaryWorkspace) {
  const markers = retentionMarkers(snapshot, primaryTerminal, primaryWorkspace);
  const tabPositions = new Map();
  const next = new Map();
  for (const tab of snapshot.tabs) {
    const index = next.get(tab.workspace_id) || 0;
    tabPositions.set(tab.tab_id, index);
    next.set(tab.workspace_id, index + 1);
  }
  return new Map(snapshot.panes.map(pane => {
    const marker = markers.get(pane.workspace_id);
    return [pane.terminal_id, {
      pane,
      above: !!marker && tabPositions.get(pane.tab_id) < tabPositions.get(marker.tab_id),
      below: !!marker && tabPositions.get(pane.tab_id) > tabPositions.get(marker.tab_id),
    }];
  }));
}

export async function reconcileRetentionMarkers(pipe, snapshot, primaryTerminal, primaryWorkspace) {
  const markers = retentionMarkers(snapshot, primaryTerminal, primaryWorkspace);
  let changed = false;
  const primary = primaryRetention(snapshot, primaryTerminal, primaryWorkspace);
  const errors = [];
  const candidates = separatorPanes(snapshot, retentionToken, '\u4fdd\u7559\u7ebf');
  const mainDebugWorkspace = snapshot.workspaces.find(item => item.label === 'debug+dev')?.workspace_id;
  for (const workspace of snapshot.workspaces) {
    try {
    const panes = snapshot.panes.filter(pane => pane.workspace_id === workspace.workspace_id);
    // Task launchers can create same-label workspaces; only the main one owns a retention line.
    if (workspace.label === 'debug+dev' && workspace.workspace_id !== mainDebugWorkspace) {
      for (const marker of candidates.filter(pane => pane.workspace_id === workspace.workspace_id
        && (!pane.agent || pane.agent === 'maki')
        && panes.filter(item => item.tab_id === pane.tab_id).length === 1)) {
        await pipe.call('tab.close', { tab_id: marker.tab_id });
        changed = true;
      }
      continue;
    }
    const persistent = workspace.label === 'Vikunja Task Queue' || workspace.label === 'debug+dev';
    let marker = markers.get(workspace.workspace_id);
    for (const duplicate of candidates.filter(pane => pane.workspace_id === workspace.workspace_id
      && pane !== marker && (!pane.agent || pane.agent === 'maki')
      && panes.filter(item => item.tab_id === pane.tab_id).length === 1)) {
      await pipe.call('tab.close', { tab_id: duplicate.tab_id });
      changed = true;
    }
    const hasAgents = panes.some(pane => pane.agent && pane.agent !== 'maki');
    if (marker && !persistent && marker !== primary && !hasAgents
      && panes.filter(item => item.tab_id === marker.tab_id).length === 1) {
      await pipe.call('tab.close', { tab_id: marker.tab_id });
      changed = true;
      continue;
    }
    if (marker) {
      const title = titleFor(snapshot, marker);
      if (marker.tokens?.sidebar_separator !== retentionToken || marker.agent !== 'maki'
        || marker.display_agent !== title) {
        await pipe.call('pane.report_metadata', {
          pane_id: marker.pane_id, source, display_agent: title, title: rule,
          tokens: { sidebar_separator: retentionToken },
        });
        await pipe.call('pane.report_agent', {
          pane_id: marker.pane_id, source, agent: 'maki', state: 'idle',
        });
        changed = true;
      }
      continue;
    }
    if (!persistent && !hasAgents) continue;
    const tabs = snapshot.tabs.filter(tab => tab.workspace_id === workspace.workspace_id);
    const retained = tabs.findIndex(tab => !panes.filter(pane => pane.tab_id === tab.tab_id)
      .every(pane => pane.tokens?.session_parked === 'true'));
    const created = await pipe.call('tab.create', {
      workspace_id: workspace.workspace_id,
      cwd: panes.find(pane => pane.cwd)?.cwd || 'X:\\projects\\debug+dev',
      label: '\u4fdd\u7559\u7ebf', focus: false,
    });
    const pane = created.root_pane;
    await pipe.call('pane.report_metadata', {
      pane_id: pane.pane_id, source, display_agent: separatorTitle(workspace.label), title: rule,
      tokens: { sidebar_separator: retentionToken },
    });
    await pipe.call('pane.report_agent', {
      pane_id: pane.pane_id, source, agent: 'maki', state: 'idle',
    });
    await pipe.call('tab.move', {
      tab_id: created.tab.tab_id, insert_index: retained < 0 ? tabs.length : retained,
    });
    changed = true;
    } catch (error) {
      errors.push({ workspace: workspace.workspace_id, error: error.message });
    }
  }
  const result = changed ? (await pipe.call('session.snapshot')).snapshot : snapshot;
  result.retention_errors = errors;
  return result;
}

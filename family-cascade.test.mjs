import assert from 'node:assert/strict';
import test from 'node:test';
import { descendantTabs, families, orphanedChildTabs, rebindParentLinks } from './spawn-links.mjs';

// parent -> child -> grandchild, plus an unrelated agent; one pane per tab.
function fixture({ without = [] } = {}) {
  const specs = [['parent'], ['child', 'parent'], ['grand', 'child'], ['other']]
    .filter(([id]) => !without.includes(id));
  return {
    workspaces: [{ workspace_id: 'w' }],
    tabs: specs.map(([id]) => ({ tab_id: 't-' + id, workspace_id: 'w' })),
    panes: specs.map(([id, parent]) => ({
      tab_id: 't-' + id, pane_id: 'p-' + id, terminal_id: 'term-' + id, workspace_id: 'w',
      agent: 'claude', agent_status: 'idle', agent_session: { agent: 'claude', value: 's-' + id },
      tokens: parent ? { spawned_by: 's-' + parent } : {},
    })),
  };
}

test('parking a parent pulls in every descendant tab', () => {
  assert.deepEqual([...descendantTabs(fixture(), ['t-parent'])].sort(), ['t-child', 't-grand']);
  assert.deepEqual([...descendantTabs(fixture(), ['t-child'])], ['t-grand']);
  assert.equal(descendantTabs(fixture(), ['t-other']).size, 0);
});

test('closing a parent closes its direct children, grandchildren on the next pass', () => {
  const memory = families(fixture());
  const afterParentClosed = fixture({ without: ['parent'] });
  assert.deepEqual(orphanedChildTabs(memory, afterParentClosed), ['t-child']);
  const afterChildClosed = fixture({ without: ['parent', 'child'] });
  const carried = new Map(memory);
  assert.deepEqual(orphanedChildTabs(carried, afterChildClosed), ['t-child', 't-grand']
    .filter(tab => afterChildClosed.tabs.some(t => t.tab_id === tab)));
});

test('a parked or moved parent is not treated as closed', () => {
  const memory = families(fixture());
  const parked = fixture();
  parked.panes[0] = { ...parked.panes[0], agent: 'parked-claude', agent_session: undefined,
    tokens: { parked_session_id: 's-parent', session_parked: 'true' } };
  assert.deepEqual(orphanedChildTabs(memory, parked), []);
  const moved = fixture();
  moved.tabs[0].tab_id = 'x-parent';
  moved.panes[0].tab_id = 'x-parent';
  assert.deepEqual(orphanedChildTabs(memory, moved), []);
});

test('no memory yet means nothing is closed', () => {
  assert.deepEqual(orphanedChildTabs(new Map(), fixture({ without: ['parent'] })), []);
});

test('parent /clear rotating session ID in the same tab rebinds its children instead of detaching them', () => {
  const before = fixture();
  const memory = families(before);
  const afterClear = fixture();
  afterClear.panes[0] = {
    ...afterClear.panes[0],
    agent_session: { agent: 'claude', value: 's-parent-new' },
  };
  assert.deepEqual(orphanedChildTabs(memory, afterClear), []);
  assert.deepEqual(rebindParentLinks(memory, afterClear), [{
    pane_id: 'p-child',
    terminal_id: 'term-child',
    old_parent: 's-parent',
    parent: 's-parent-new',
    parent_tab: 't-parent',
  }]);
});

test('rebindParentLinks does nothing when parent still owns the old session or tab was closed', () => {
  const before = fixture();
  const memory = families(before);
  assert.deepEqual(rebindParentLinks(memory, before), []);
  assert.deepEqual(rebindParentLinks(memory, fixture({ without: ['parent'] })), []);
});

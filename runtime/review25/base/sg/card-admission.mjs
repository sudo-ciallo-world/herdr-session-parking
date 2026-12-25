const marker = /(?:^|[:/])(?:test[ _-]+only(?=$|[\s_:-])|\[test\]|fu5e-test-|test-(?:recurring|wait-cancel|verify)-)|^(?:fu5e\s+test\s+only\b|reply exactly sol_fresh_ok[.!]?)$/iu;
const names = new Set(['', '新等待任务', '新项目', '新任务', '新目标', '新分支', '新步骤', '新小步', '未命名节点', '未命名任务']);
const trim = value => typeof value === 'string' ? value.trim() : '';
export const testMarker = (...values) => values.some(value =>
  marker.test(trim(value)) || /^fu5e\s+test\s+only\b/iu.test(trim(value)));
export const fixture = input => input?.testOnly === true || input?.fixture === true ||
  testMarker(input?.id, input?.nodeId, input?.node_id, input?.conversationId, input?.title);
export const blankManualCard = (title, summary) => names.has(trim(title)) && !trim(summary);
export const admissionError = code => Object.assign(new Error(code), { status: 422 });

export function checkInteraction(input) {
  const p = input?.payload;
  // Keep deletion and restoration available for previously admitted fixtures.
  if (['SG_DELETE_NODE', 'SG_UNDELETE_NODE'].includes(input?.type)) return;
  if (fixture(input) || fixture(p) || fixture(p?.patch) ||
      (Array.isArray(p?.items) && p.items.some(fixture)))
    throw admissionError('test_fixture_not_allowed');
}

export function checkNewNode(id, data) {
  if (fixture({ ...data, id }) || fixture(data.source) || fixture(data.user) || fixture(data.auto))
    throw admissionError('test_fixture_not_allowed');
  if (['user', 'desktop', 'daily'].includes(data.source?.createdBy) &&
      blankManualCard(data.title, data.summary))
    throw admissionError('empty_card_not_allowed');
}

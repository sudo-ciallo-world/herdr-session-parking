// The fourth tier may only be granted/changed via paired overlay (desktop or paired phone)
// manual create or manual edit. Browser extensions, raw writes, and AI reviews cannot grant it.
export const EXTREME = 'extreme';
const MANUAL_ORIGINS = new Set(['overlay-create', 'overlay-edit']);
export const isExtreme = node => node?.user?.priority === EXTREME &&
  ((node?.source?.createdBy === 'desktop' && node.id?.startsWith('desktop:')) ||
    MANUAL_ORIGINS.has(node?.user?.priorityOrigin));
export const displayPriority = (node, item) => {
  const value = node?.user?.priority || item?.importanceTier;
  return isExtreme(node) ? EXTREME : ['high', 'medium', 'low'].includes(value) ? value : null;
};
export const priorityError = () => Object.assign(new Error('极高优先级仅可在悬浮窗新建或编辑时手动选择'), { status: 422 });

export function desktopPriority(value, origin, pairedOverlay, nodeId) {
  if (value !== EXTREME) return ['low', 'medium', 'high'].includes(value) ? value : '';
  if (!pairedOverlay || !MANUAL_ORIGINS.has(origin) || !nodeId?.startsWith('desktop:')) throw priorityError();
  return EXTREME;
}

export function canEditExtreme(origin, pairedOverlay) {
  return Boolean(pairedOverlay && origin === 'overlay-edit');
}

// /operation is also used by legacy and extension clients for full-card writes.
// Allow an unchanged priority to round-trip, never a new grant via that path.
export function checkPriorityWrites(store, ops) {
  for (const op of ops) {
    if (op?.entity === 'nodes' && op.data && typeof op.id === 'string') {
      const requested = op.data.user?.priority === EXTREME || op.data.priority === EXTREME;
      if (requested || op.id.startsWith('desktop:')) {
        const previous = isExtreme(store.row('nodes', op.id)?.data);
        if (requested !== previous || (requested && (!isExtreme(op.data) || op.id !== op.data.id))) throw priorityError();
      }
    }
    if (op?.entity === 'rewards' && op.data?.entry?.tier === EXTREME) throw priorityError();
  }
}

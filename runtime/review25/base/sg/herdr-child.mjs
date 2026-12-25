export const childParent = row => row?.spawned_by || row?.tokens?.spawned_by ||
  row?.metadata?.spawned_by || row?.parentSessionId || row?.parent_session_id || '';

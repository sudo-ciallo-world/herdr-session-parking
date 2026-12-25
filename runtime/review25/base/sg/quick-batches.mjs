import { FAST_INPUT_LIMIT } from './legacy-models.mjs';

export function selectQuickBatch(context, estimate) {
  const { messages } = context;
  if (!estimate || !messages.length) return { messages };
  // A quick patch has one conversation binding. Keep each request within that source.
  const differentSource = messages.findIndex(entry => entry.source !== messages[0].source);
  const total = differentSource < 0 ? messages.length : differentSource;
  if (estimate(messages.slice(0, total)) <= FAST_INPUT_LIMIT) return { messages: messages.slice(0, total) };
  let low = 0, high = total;
  while (high - low > 1) {
    const mid = (low + high) >> 1;
    if (estimate(messages.slice(0, mid)) <= FAST_INPUT_LIMIT) low = mid;
    else high = mid;
  }
  if (low) return { messages: messages.slice(0, low) };

  const first = messages[0], text = String(first.data.text ?? first.data.source?.text ?? '');
  const shortened = size => [{ ...first, quickText: text.slice(0, size).replace(/[\uD800-\uDBFF]$/, '') }];
  if (estimate(shortened(0)) > FAST_INPUT_LIMIT) return { messages: [], blocked: true };
  low = 0; high = text.length;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (estimate(shortened(mid)) <= FAST_INPUT_LIMIT) low = mid;
    else high = mid;
  }
  return { messages: shortened(low), truncated: { originalChars: text.length, sentChars: shortened(low)[0].quickText.length } };
}

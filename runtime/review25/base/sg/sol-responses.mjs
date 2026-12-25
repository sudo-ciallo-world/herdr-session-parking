import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const SOL121 = Object.freeze({ route: '#121 AnyRouter', model: 'gpt-6.1-sol', effort: 'xhigh' });
export const SOL_STOP = 'reorg:quota-stop';
const exec = promisify(execFile);
const quotaText = /quota|insufficient[\s_-]*(?:credits?|balance|funds)|(?:balance|credits?)[\s_-]*(?:insufficient|exhausted|depleted)|额度不足|额度耗尽|余额不足|余额耗尽|用量已用完/iu;
export const solQuota = error => error?.status === 429 || quotaText.test(`${error?.code ?? ''} ${error?.message ?? ''}`);
const fail = (code, message, status, streamEvent) => Object.assign(new Error(message), { code, status, streamEvent });

// docker exec can pass its 10 s limit on a saturated PC; the last key read (memory only) then keeps merges going.
let lastKey = null;
export async function readSol121Key(signal, run = exec) {
  try {
    const { stdout } = await run('docker.exe', ['exec', 'sub2api-postgres', 'sh', '-c',
      `psql -XqAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT credentials->>'api_key' FROM accounts WHERE id=121 AND deleted_at IS NULL AND credentials->>'base_url'='https://anyrouter.top/v1'"`],
    { windowsHide: true, timeout: 10_000, maxBuffer: 8192, signal });
    const key = stdout.trim();
    if (/^sk-[A-Za-z0-9_.-]{8,}$/u.test(key)) return lastKey = key;
    lastKey = null; // Read fine and there is no usable key: the account was removed.
  } catch { /* The child error can contain stdout. Keep it out of diagnostics. */ }
  if (lastKey && !signal?.aborted) return lastKey;
  throw fail('SOL121_CREDENTIAL_UNAVAILABLE', '无法读取 #121 的本机凭据');
}

export function sol121Endpoint(readKey = readSol121Key) {
  return { ...SOL121, baseUrl: 'https://anyrouter.top/v1', cacheKey: 'sg-core-sol121', readKey };
}

function upstreamError(error, status, streamEvent) {
  const rawStatus = Number(error?.status ?? error?.status_code);
  if (rawStatus >= 400 && rawStatus < 600) status = rawStatus;
  if (solQuota({ status, code: error?.code, message: `${error?.type ?? ''} ${error?.message ?? ''}` }))
    return fail('SOL_QUOTA', 'Sol 额度不足或请求过多', status === 429 ? 429 : status, streamEvent);
  if (typeof error?.message === 'string' && /input messages must contain the word\s+['"]?json\b/iu.test(error.message))
    return Object.assign(fail('MODEL_REQUEST_FORMAT', 'JSON object mode requires JSON in the request input messages', status, streamEvent),
      { upstreamStatus: 400 });
  return fail('MODEL_REQUEST_FAILED', 'Sol 请求失败', status, streamEvent);
}

export async function solResponses(endpoint, input, { signal, systemPrompt, maxTokens, schema, schemaName,
  fetchImpl = fetch } = {}) {
  const deadline = AbortSignal.timeout(endpoint.timeout ?? 240_000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const timeout = () => fail('MODEL_REQUEST_TIMEOUT', 'Sol 请求超时');
  const key = await endpoint.readKey(requestSignal);
  if (!key) throw fail('MODEL_NOT_CONFIGURED', 'Sol 未配置凭据');
  const content = JSON.stringify({ ...input, response_format_instruction: 'Return only a JSON object.' });
  const body = {
    model: endpoint.model, instructions: systemPrompt,
    input: endpoint.cacheKey ? [{ role: 'user', content: [{ type: 'input_text', text: content }] }] : content,
    ...(endpoint.cacheKey && { prompt_cache_key: endpoint.cacheKey }),
    reasoning: { effort: endpoint.effort }, stream: true, store: false, max_output_tokens: maxTokens,
    text: { format: schema ? { type: 'json_schema', name: schemaName, strict: true, schema } : { type: 'json_object' } },
  };
  let response, wire;
  try {
    response = await fetchImpl(`${endpoint.baseUrl.replace(/\/+$/u, '')}/responses`, {
      redirect: 'error', method: 'POST', signal: requestSignal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'User-Agent': 'FocusFlow/1.0' },
      body: JSON.stringify(body),
    });
    wire = await response.text();
  } catch {
    if (deadline.aborted) throw timeout();
    throw fail('MODEL_REQUEST_FAILED', 'Sol 连接或响应读取失败');
  }
  if (!response.ok) {
    let parsed;
    try { parsed = JSON.parse(wire); } catch { parsed = { message: wire }; }
    throw upstreamError(parsed?.error ?? parsed, response.status);
  }
  let completed;
  for (const line of wire.split(/\r?\n/u)) {
    if (!line.startsWith('data:')) continue;
    let event;
    try { event = JSON.parse(line.slice(5)); } catch { continue; }
    if (event?.type === 'response.completed') completed = event.response;
    if (event?.type === 'response.failed' || event?.type === 'error')
      throw upstreamError(event.response?.error ?? event.error ?? event, response.status, event.type);
    if (event?.type === 'response.incomplete')
      throw fail('MODEL_OUTPUT_TRUNCATED', 'Sol 未完成输出', response.status, event.type);
  }
  const text = (completed?.output ?? []).flatMap(row => row.content ?? []).filter(part => part.type === 'output_text')
    .map(part => part.text).join('').trim();
  try {
    const patch = JSON.parse(text.startsWith('```') ? text.replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '') : text);
    return { patch, model: endpoint.model, usage: completed.usage, provider: 'api' };
  } catch {
    // JSON.parse errors and upstream responses can contain request or credential fragments.
    throw fail('MODEL_RESPONSE_INVALID', 'Sol 返回的结果不是有效 JSON', response.status);
  }
}

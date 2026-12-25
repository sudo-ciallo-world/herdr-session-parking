const pacificDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: 'numeric', day: 'numeric',
});

export function nextVertexReset(at) {
  const p = Object.fromEntries(pacificDate.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  // Pacific midnight is 07:00 UTC in daylight time and 08:00 in standard time.
  const day = Date.UTC(p.year, p.month - 1, p.day + 1);
  const early = day + 7 * 3_600_000;
  return early + (pacificDate.format(early) === pacificDate.format(day + 8 * 3_600_000) ? 0 : 3_600_000) + 60_000;
}

export const httpStatus = error => Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599
  ? error.status : null;

export function serviceStack(error) {
  return String(error?.stack ?? '').split(/\r?\n/).flatMap(line => {
    // Keep only source locations in this workspace; omit the message, arguments and URLs.
    const match = /^ +at .*(?:\/sg-core\/)((?:\.candidate-extension\/)?[a-z][a-z0-9-]*\.m?js:\d+:\d+)\)?$/.exec(line);
    return match ? [match[1]] : [];
  }).slice(0, 5);
}

export function modelErrorLog(error, secrets = []) {
  const status = httpStatus(error);
  let message = String(error?.message ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 8) message = message.replaceAll(secret, '[REDACTED]');
  }
  message = message.replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
    .replace(/\b(?:Bearer|Basic)\s+[\w+/=.~-]+/gi, '[AUTH REDACTED]')
    .replace(/((?:[\w-]*(?:token|api[_-]?key|secret|password|authorization|cookie|credential))["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^,\s;}\]]+)/gi, '$1[REDACTED]')
    .replace(/\b(?:sk-[\w-]+|AIza[\w-]+|ya29\.[\w.-]+|eyJ[\w.-]+)\b/g, '[REDACTED]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ');
  const streamEvent = error?.streamEvent;
  return { status, message: Array.from(message).slice(0, 200).join(''),
    ...(error?.code === 'MODEL_REQUEST_FORMAT' && error.upstreamStatus === 400 && { upstreamStatus: 400 }),
    ...(['response.failed', 'response.incomplete', 'error'].includes(streamEvent) && { streamEvent }) };
}

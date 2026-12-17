import { scrubError } from "@ae/infra";

/**
 * Review fix 10 (2026-12-14): what the app's error handler may log. Never the raw error object (whose
 * message, stack or attached `cause`/request can carry keys, tokens, signatures, emails or bodies): only
 * the error's name and message, with key-like strings and email addresses removed, cut to 500
 * characters, and the request's method and path (no query string, no headers, no body).
 */
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** An error (or anything thrown) as one scrubbed string: no keys, tokens, long hex or emails. */
function scrubbed(err: unknown): string {
  const e = err instanceof Error ? err : new Error(String(err));
  return scrubError(`${e.name}: ${e.message}`.replace(EMAIL, "[email]"));
}

export function safeErrorLine(err: unknown, method: string, url: string): string {
  let path = "?";
  try {
    path = new URL(url).pathname;
  } catch {
    // keep "?"
  }
  // Long path segments (offer tokens, ids) are dropped too: a path can carry a secret link.
  const safePath = path.replace(/\/[A-Za-z0-9_-]{24,}/g, "/[token]");
  return `${method} ${safePath} failed: ${scrubbed(err)}`;
}

/**
 * Review M3 (2026-12-14): the same scrubbing for log lines outside a request (the queue consumer, a
 * workflow event). `what` names the failing thing (a job kind, an event type); it is scrubbed too, since
 * it can come from a queue message.
 */
export function safeLogLine(what: string, err: unknown): string {
  return `${safeName(what)} failed: ${scrubbed(err)}`;
}

/** A name for a log line (a job kind, an event type) that may come from a queue message: scrubbed. */
export function safeName(what: string): string {
  return scrubError(String(what).replace(EMAIL, "[email]")).slice(0, 120);
}

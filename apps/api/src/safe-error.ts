import { scrubError } from "@ae/infra";

/**
 * Review fix 10 (2026-12-14): what the app's error handler may log. Never the raw error object (whose
 * message, stack or attached `cause`/request can carry keys, tokens, signatures, emails or bodies): only
 * the error's name and message, with key-like strings and email addresses removed, cut to 500
 * characters, and the request's method and path (no query string, no headers, no body).
 */
export function safeErrorLine(err: unknown, method: string, url: string): string {
  const e = err instanceof Error ? err : new Error(String(err));
  let path = "?";
  try {
    path = new URL(url).pathname;
  } catch {
    // keep "?"
  }
  const text = `${e.name}: ${e.message}`.replace(
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    "[email]",
  );
  // Long path segments (offer tokens, ids) are dropped too: a path can carry a secret link.
  const safePath = path.replace(/\/[A-Za-z0-9_-]{24,}/g, "/[token]");
  return `${method} ${safePath} failed: ${scrubError(text)}`;
}

import { loadSendRulesConfig, type SendRulesConfig } from "@ae/config";
import type { WebFetcher } from "@ae/ports";

/**
 * Decision D11 (Archie, 2026-12-07): named people are emailed only when ALL hold:
 *   1. `lia_ref` is set in send-rules.json;
 *   2. the Article 14 notice page URL (`named_person.notice_url`) is configured and answers 200;
 *   3. the business is a UK Companies House-matched corporate subscriber;
 *   4. the contact is verified valid, with its provenance.
 * 1 and 2 are the switch, read here once per run; 3 and 4 are per contact (comply's
 * `named_person_switch` rule and send_email's own check). Fail closed: a page we couldn't reach, or
 * anything but 200, keeps named people off. Deterministic; one GET of our own page, no model.
 */
export interface NamedSwitch {
  on: boolean;
  lia_ref: string | null;
  notice_url: string | null;
  notice_status: number | null;
  missing: string[];
}

export async function noticePageStatus(
  web: WebFetcher | undefined,
  url: string | null,
): Promise<number | null> {
  if (!url || !web) return null;
  try {
    return (await web.fetch(url)).status;
  } catch {
    return null;
  }
}

export async function namedSwitch(
  web: WebFetcher | undefined,
  cfg: SendRulesConfig = loadSendRulesConfig(),
): Promise<NamedSwitch> {
  const url = cfg.named_person.notice_url;
  const status = await noticePageStatus(web, url);
  const missing = [
    ...(cfg.lia_ref ? [] : ["lia_ref isn't set"]),
    ...(url ? [] : ["the Article 14 notice page URL isn't configured"]),
    ...(url && status !== 200 ? [`the notice page answered ${status ?? "nothing"}`] : []),
  ];
  return {
    on: missing.length === 0,
    lia_ref: cfg.lia_ref,
    notice_url: url,
    notice_status: status,
    missing,
  };
}

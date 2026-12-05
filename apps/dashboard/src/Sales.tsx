import { useCallback, useEffect, useState } from "react";
import { getJson } from "./api.ts";

interface SalesTouch {
  touch_id: string;
  opportunity_id: string;
  version: number;
  status: string;
  sent_at: string | null;
  dry_run: boolean;
  price_arm: string | null;
  offer_links: { url: string; setup_gbp: number; monthly_gbp: number; expires_at: string }[];
}

/**
 * A company's emails from an opportunity, and the checkout links for them. A checkout link charges the
 * opportunity's price for that email's price arm and carries the email, so the payment is linked to the
 * opportunity it came from. Send it to the buyer yourself (for example, in your reply to them).
 */
export function SalesLinks({ entity }: { entity: string }) {
  const [touches, setTouches] = useState<SalesTouch[] | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const load = useCallback(() => {
    getJson<{ touches: SalesTouch[] }>(`/api/sales/business/${entity}?synthetic=1`).then(
      (r) => setTouches(r.touches),
      () => setTouches([]),
    );
  }, [entity]);
  useEffect(load, [load]);
  const make = async (touch_id: string) => {
    setMsg(null);
    const r = await fetch("/api/sales/offer-links", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ touch_id }),
    });
    const body = (await r.json()) as { url?: string; error?: string };
    setMsg(r.ok ? `Checkout link made: ${body.url}` : `Not made: ${body.error}`);
    load();
  };
  if (!touches || touches.length === 0) return null;
  return (
    <>
      <h3>Opportunity emails and checkout links</h3>
      <table>
        <tbody>
          {touches.map((t) => (
            <tr key={t.touch_id}>
              <td>{(t.sent_at ?? "").slice(0, 10)}</td>
              <td>
                {t.opportunity_id} v{t.version} · {t.status}
                {t.dry_run && <span className="kind kind-dry_run">dry run</span>}
              </td>
              <td>
                {t.offer_links.map((l) => (
                  <div key={l.url}>
                    <code>{l.url}</code>{" "}
                    <small className="muted">
                      £{l.setup_gbp} + £{l.monthly_gbp}/month · until {l.expires_at.slice(0, 10)}
                    </small>
                  </div>
                ))}
              </td>
              <td>
                {t.status === "sent" && (
                  <button type="button" onClick={() => make(t.touch_id)}>
                    Make checkout link
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {msg && <p>{msg}</p>}
    </>
  );
}

import { describe, expect, it } from "vitest";
import { HttpSmartleadApi, redactEmails, SmartleadHttpError } from "./smartlead.ts";

/** Review M3 (2026-12-14): a Smartlead error never carries an email address into our logs. */
describe("Smartlead errors are redacted", () => {
  it("redactEmails replaces every address", () => {
    expect(redactEmails("lead jo.bloggs+x@example.co.uk exists; also ops@sub.example.com")).toBe(
      "lead [email] exists; also [email]",
    );
  });

  it("an HTTP error quoting a lead's address throws without it (nor the key)", async () => {
    const api = new HttpSmartleadApi({
      apiKey: "smartlead-key-0123456789abcdef",
      baseUrl: "https://server.smartlead.example/api/v1",
      timeoutMs: 1000,
      fetch: (async () =>
        new Response(
          JSON.stringify({ error: "Lead owner@customer.example is already in campaign 42" }),
          { status: 400 },
        )) as unknown as typeof fetch,
    });
    const e = await api
      .addLead("42", { email: "owner@customer.example", custom_fields: {} })
      .then(() => null)
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SmartleadHttpError);
    const msg = (e as Error).message;
    expect(msg).toMatch(/400/);
    expect(msg).toMatch(/\[email\]/);
    expect(msg).not.toMatch(/owner@customer\.example/);
    expect(msg).not.toMatch(/smartlead-key-0123456789abcdef/);
  });
});

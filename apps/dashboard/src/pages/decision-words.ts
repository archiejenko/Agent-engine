/** How a closed decision ended, for the Decisions page (a plain .ts file so tests can import it). */
export interface ClosedDecisionWords {
  status: string;
  chosen_option: string | null;
  options: { key: string; label: string }[];
  channel: "dashboard" | "telegram" | null;
}

/** Plain words for how a closed decision ended. A default is never called an approval (rule 19). */
export function closedWord(d: ClosedDecisionWords) {
  const opt = d.options.find((o) => o.key === d.chosen_option)?.label ?? d.chosen_option;
  if (d.status === "defaulted") return `Defaulted (deadline passed)${opt ? `: ${opt}` : ""}`;
  if (d.status === "decided")
    return `You chose ${opt ?? "an option"}${d.channel === "telegram" ? " on Telegram" : ""}`;
  return d.status.replace(/_/g, " ");
}

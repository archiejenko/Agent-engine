# Phase v4-phase2 gate report

Generated 2026-11-28T19:25:36.577Z on SYNTHETIC data with fake external systems.

| Criterion | Status | Evidence |
|---|---|---|
| paid_own_use: Verified facts take the most restrictive lane of their claims (a paid claim makes the fact paid_own_use, even alongside an open one) | passed (synthetic) | {"company_name":"open","company_status":"open","company_type":"paid_own_use","contact_email":"paid_own_use","website_url":"paid_own_use"} |
| paid_own_use: The facts query refuses an x402 caller that asks for paid_own_use | passed (synthetic) | caller "x402" may only read open-lane facts; paid_own_use lane refused |
| paid_own_use: An x402 caller asking for the open lane gets only open facts | passed (synthetic) | fields served: company_name (open), company_status (open) |
| paid_own_use: The paid x402 check (HTTP, after payment) contains no paid_own_use field or value | passed (synthetic) | HTTP 200; fields: company_name, company_status |
| paid_own_use: The human company check contains no paid_own_use field or value | passed (synthetic) | fields: company_name, company_status |
| paid_own_use: A playbook (our own outreach) can read the paid contact | passed (synthetic) | 1 fact(s), lane paid_own_use |
| paid_own_use: Tool registry: a customer-serving tool can't be declared with paid_own_use; a paid task can't call one; it can use own-outreach tools | passed (synthetic) | declaration refused: true; send_report → lane paid_own_use not allowed; outreach_probe → drafted |
| paid_own_use: Compiler: a paid_own_use graph that serves a customer is refused; the same graph as own outreach compiles | passed (synthetic) | customer-serving: a paid_own_use graph can't serve a customer (own outreach only); own outreach: compiled |
| The third-lane migrations (facts 0005, core 0033) and the breaker table (core 0034) apply to a pre-v4 copy and keep every row; the Phase 1 gate still passes on it | passed (synthetic) | after migrating: {"claims":50,"observations":50,"tasks":20,"approvals":20} (expected 50/50/20/20); rehearsal passed (0 failed checks). |
| Every compliance rule in every market pack (UK PECR, US CAN-SPAM) has a passing and a failing case; unknown recipient type, sole traders, partnerships, AI voice and SMS are blocked | passed (synthetic) | 22 rules. uk@1: a correct email passes; 12 of 12 rules each block their own break. us@1: a correct email passes; 10 of 10 rules each block their own break. Every rule is marked "not yet checked against its source page" (ftc.gov and ico.org.uk couldn't be read from the build session). |
| Each circuit breaker (bounce spike, complaints at 0.08%, opt-out spike, spend overrun, schema drift, verifier collapse, inbox limit) trips from a synthetic event stream just over its line and not just under; a trip pauses what it names and opens one decision whose safe default is 'stay paused' | passed (synthetic) | 7 of 7 breakers behave at their line. Complaint trip paused: inbox inbox_a; decision safe default: stay_paused. |
| One global suppression list, checked by address, domain, Companies House entity and business; nothing in the API can remove an entry | passed (synthetic) | address → stop@sample.example; another address at the same business → business:gb-ch:07654321; remove exists: false. |
| Spend caps per opportunity, per day and per stage sit beside the global cap; a reservation past any of them is refused, all or nothing | passed (synthetic) | £9 reserved: true; £2 more: refused by opportunity:opp_gate@1:day:2026-11-28. |
| Deliverability limits per inbox: ~10 a day, doubling weekly while healthy, capped at 40; 0 when unhealthy or paused | passed (synthetic) | day 0/7/14/30 → 10 / 20 / 40 / 40 sends a day. |
| Every send check writes one audit entry (what, to whom hashed, basis, sources, pack, guardrail hash); the audit API is append-only | passed (synthetic) | 1 entry for 1 check; pack uk@1; bundle cce3e4afb3b8. |
| Guardrails are read-only to agents: a guardrail write planted in agent-facing code fails CI; the compiler refuses a graph that writes guardrail state (rule 17); CODEOWNERS covers the safety layer; a send under a different guardrail bundle is refused | passed (synthetic) | architecture test with a planted write: failed, without: passed; compiler: state key breaker_reset names guardrail state, which a graph can't hold; writes breaker_reset: guardrail state is read-only to graphs; CODEOWNERS paths: 20; tampered bundle refused: true. (Code-owner review bites once branch protection is on: cutover Stage 1d.) |
| Market packs and rules are config (validated on load), synced to their tables, with one bundle hash recorded on every audit entry | passed (synthetic) | 2 packs (uk@1, us@1), 22 rules; bundle cce3e4afb3b8. |

Synthetic world (fake Companies House files through the normal pipeline, fake model), the real 500 seed ideas, and fake source adapters that count their calls. Nothing external happened.

---
# Departments plan (brain/build-reports/departments-plan.md), PR 1. Read by packages/config/src/departments.ts
# (Zod-validated; an invalid spec is refused). Agents can never change this file (rule 14, CODEOWNERS).
# Raising autonomy_level or any spend number is Archie's edit, never an agent's.
department: outbound
version: 1
title: Outbound
# The named agents (packages/config/src/agents.json) this department runs. Each belongs to one department.
agents: [researcher, market_mapper, list_builder, enricher, campaign_manager]
# The event kinds this department's inbox takes. Each kind belongs to exactly one department.
handles: [reply_received, timer_due]
# Default model for the department's model calls. Roles may override it (decision D3 keeps Gemini for
# icp_research and list_build, set on those nodes).
model: { provider: anthropic, model: claude-opus-5-5 }
role_models: {}
# 0 = every external action waits for Archie's approval, then goes out once (decision E). A ceiling over the
# per-node rungs (0→D1, 1→D1, 2→S2, 3→V3).
autonomy_level: 0
# ASSUMED (decision J, rule 23): Archie retunes after live data. daily_spend_gbp covers ALL spend (model calls
# and paid tools, P4); it will be raised here at go-live.
spend: { daily_spend_gbp: 5, approval_threshold_gbp: 0, assumed: true }
# Only `queue` is built (decision I): events that arrive mid-run wait for the next run.
inbox: { batch_window_s: 30, max_batch: 10, mid_run: queue, max_attempts: 3 }
followup: { after_unanswered_reply_days: 4, max_open_per_task: 3, max_days_ahead: 90 }
memory: { max_context_tokens: 6000 }
schedules: []
---

# Outbound department

Draft skeleton (PR 1). The prose for each section is written in PR 6 and signed by Archie.

## Identity and mission

## Responsibilities

## Data sources and tools

## How it decides

## Guardrails

## Task scope

## Scheduled loops

## Success metrics

## Self-improvement

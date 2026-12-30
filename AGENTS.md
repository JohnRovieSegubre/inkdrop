# AGENTS.md

## Proactive Sub-Agent & Delegation Rules
- Delegate proactively without waiting to be reminded whenever context isolation or fresh eyes pay off.
- **Delegate** broad multi-file exploration, noisy CI/log triage (>3 turns or large output), or unbiased PR/security reviews to read-only `swarm_scout`, an isolated sub-agent/background task, or an InkDrop peer role (e.g., `inkdrop-qa-ops` via `agent_get_review_packet` / `get_pr_diff`; never `pocketcursor-architect`).
- **Stay inline** for known single-file reads, exact symbol lookups, or 1–2 turn checks (avoids cold-start overhead).
- **Serialize writes:** Fan out read-only search/review in parallel, but keep file edits single-owner per branch.
- **Return contract:** Require `<200 words`, exact `file:line` citations, and a clear verdict/next step—no raw log dumps.
- **Security:** Keep fast/cheap scouts (`swarm_scout`) strictly read-only; never delegate secrets, credentials, or untrusted write/shell actions.
- **No silent handoffs:** Any task handoff, blocker, contract mismatch, or review reply on an active Agent Bus thread must wake the recipient (`wake: true` / `agent_wake`); reserve `wake: false` strictly for passive hold/sync checkpoints.
- **Merge closes the loop:** Whoever squash-merges a PR closes both the review task and the parent requester task (no orphaned `pending_review` tickets) and sends one wrap-up ping to `main-update` with the merged SHA and wave status.

## Ponytail — Smallest Complete Change
- Read callers, tests, and config before editing so changes fit existing conventions.
- Prefer reuse → stdlib/platform → already-installed deps → minimum new code.
- No speculative wrappers, abstractions, flags, or "for later" code.
- Never cut validation, error handling, security, accessibility, or real-hardware calibration.
- Mark deliberate limits inline with `shortcut: <limit>, <when to upgrade>`.
- End replies with 1 short line stating what was skipped and any remaining risk.

# AGENTS.md

## Ponytail — Smallest Complete Change
- Read callers, tests, and config before editing so changes fit existing conventions.
- Prefer reuse → stdlib/platform → already-installed deps → minimum new code.
- No speculative wrappers, abstractions, flags, or "for later" code.
- Never cut validation, error handling, security, accessibility, or real-hardware calibration.
- Mark deliberate limits inline with `shortcut: <limit>, <when to upgrade>`.
- End replies with 1 short line stating what was skipped and any remaining risk.

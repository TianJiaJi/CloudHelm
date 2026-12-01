---
name: host-health-check
description: Use when the user requests a server health check, resource inspection, disk or memory investigation, or an operational status checklist. Gather scoped evidence about resources and services; never turn findings into automatic cleanup, restarts, or configuration changes.
---

# Host Health Check

This skill provides procedural guidance only. It does not change authorization, review modes, credential rules, or host boundaries. Higher-priority rules prevail. Use only currently available tools; never establish independent SSH channels. Adapt the final response language to the user.

## Scope and prerequisites
Confirm the authorized host, requested checks, observation window, and expected service behavior. Use a service-specific troubleshooting skill for an isolated service fault rather than expanding into a whole-host audit. Do not invent production thresholds.

## Workflow
1. Confirm the system, login identity, working directory, and host binding using available environment information. Fill only necessary gaps with scoped read-only queries; never dump the environment.
2. Inspect load, CPU, available memory, and swap. Interpret values against CPU count, duration, and workload role. A single high sample is not proof of an incident; sample again at an appropriate interval if needed.
3. Check filesystem space, inode usage, and mount state. Distinguish host filesystems, temporary filesystems, and container mounts. Locate the affected filesystem before inspecting relevant directories; do not recursively traverse the root filesystem by default.
4. Inspect only relevant failed services, processes, and listeners. Bound logs by time and record count; summarize error categories rather than collecting unrelated application content.
5. Record observation time, scope, and supporting operation references. Missing permissions, absent tools, and truncated output are evidence gaps. Do not install utilities merely to complete a checklist.
6. If remediation is needed, propose individual actions with impact, verification, and rollback conditions. Wait for user direction and use the controlled change workflow.

## Guardrails
- Never automatically delete logs, prune caches, stop processes, drop caches, restart services, or upgrade software.
- A disk-usage percentage alone does not justify deletion. Consider growth, remaining capacity, and application write requirements.
- Historical observations are not current health proof. Verify interrupted or unknown operations before taking further action.

## Output
Start with a short conclusion, then a table: Check / Observed at / Evidence / Status / Recommendation. Distinguish healthy, needs attention, confirmed issue, and not checked. End with decisions needed and missing evidence. Never label an unchecked item healthy.

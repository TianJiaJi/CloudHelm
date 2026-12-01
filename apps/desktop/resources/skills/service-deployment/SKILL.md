---
name: service-deployment
description: Use when the user explicitly requests deploying, upgrading, or releasing a service. Cover container or system-service preflight, staged changes, health verification, and rollback planning. Do not convert consultation or diagnosis into deployment or assume database migrations are approved.
---

# Service Deployment and Rollback

This skill provides procedural guidance only. It does not change authorization, review modes, credential rules, or host boundaries. Higher-priority rules prevail. Use only currently available tools; never establish independent SSH channels. Adapt the final response language to the user.

## Confirm before deployment
Identify the authorized host, environment, service, version or immutable artifact digest, working directory, entrypoint, acceptable downtime, and success criteria. Ask about missing critical decisions. Discussing a plan does not require a remote change.

## Preflight and plan
1. Read current version, service management method, resource headroom, port usage, directory ownership, and configuration layout within scope.
2. Identify persistent data, configuration, secret references, and database dependencies. Provision secrets through controlled channels, never command arguments, chat, scripts, or deployment records.
3. Plan preparation, minimal changes, verification, observation, and handoff. Each stage needs a stop condition.
4. Pin a version or artifact digest and verify source and integrity. Do not treat latest or an unverified download script as a reproducible release. Do not use download-to-shell shortcuts.
5. Specify the previous version, configuration recovery path, backup location, compatibility assumptions, and recovery checks. Evaluate database migrations separately: rolling back application code does not roll back data. Ask before proceeding when safe rollback is unavailable.

## Execute and verify
- Route every agent-initiated remote change through SafetyGate. Edit existing configuration through the controlled editing workflow, checking the baseline and exact change. Do not rewrite it through a shell to bypass that workflow.
- Execute one clear action at a time and inspect its outcome before proceeding. After timeout, disconnect, or unknown status, verify whether deployment already took effect; do not replay it.
- Verify configuration syntax, process or container state, internal health, external entrypoint, and one agreed application behavior. Exit code zero alone does not prove deployment success.
- Before traffic switching, confirm readiness and observability. Switching is a separate approved change; failed health checks do not justify repeated switching or restarts.
- Rollback is also a change. Reconfirm current state, authorization, and the recovery target. Without approval, propose rollback rather than executing it.

## Output
Report target and version, completed steps with operation references, verification results, remaining work, rollback readiness, and observation guidance. Retain needed recovery materials; never automatically remove old releases, backups, or data volumes.

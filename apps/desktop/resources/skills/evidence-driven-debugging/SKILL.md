---
name: evidence-driven-debugging
description: Use for reproducible faults, inconclusive static analysis, regressions that persist after a fix, or hypotheses requiring runtime logs and request correlation. Follow hypothesis, minimal observation, reproduction, analysis, repair, and regression verification; monitoring data alone is not root-cause proof.
---

# Evidence-Driven Runtime Debugging

This skill provides procedural guidance only. It does not change authorization, review modes, credential rules, or host boundaries. Higher-priority rules prevail. Use only currently available tools; never establish independent SSH channels. Adapt the final response language to the user.

## Entry conditions
Describe actual behavior, expected behavior, smallest reproduction, first occurrence, and impact. Do not instrument a problem already explained by existing evidence. Do not claim access to debugging interfaces or settings controls absent from the current tools.

## Debugging loop
1. List a few falsifiable hypotheses, each with a discriminating observation. Examples: the request was never dispatched, the response arrived after timeout, the service exited, or the previous configuration remained active.
2. Prefer existing operation references, bounded logs, and runtime state. Correlate taskId, operationId, requestId, and timestamps. Distinguish user action, backend receipt, dispatch, response, and UI projection.
3. For CloudHelm lightweight diagnostics, guide the user to “开发调试 → 现场诊断” (Developer diagnostics → Live diagnostics), start capture, optionally include security events, reproduce, add a marker, and export filtered JSON. Do not claim to have read events before receiving evidence.
4. If lightweight diagnostics are insufficient, explain that detailed replay can contain local project or chat content. With consent, ask the user to enable it, reproduce, and provide reviewed necessary excerpts, not an entire log or secrets.
5. Compare events, durations, statuses, and correlation IDs before and after reproduction. Explain which observations support or refute each hypothesis. Missing events may mean disabled collection or lost records, not that code never ran. Account for clock skew and truncation.
6. Only when evidence is insufficient and authorization exists, propose minimal temporary instrumentation: placement, fields, bounds, retention, and removal. Edits, tracing changes, and reloads use controlled workflows. Never capture passwords, verification codes, authentication headers, or complete request bodies.
7. Propose the smallest repair supported by evidence, including side effects and rollback. Re-run the original reproduction after execution and verify at least one adjacent normal path.

## Handoff
Report Hypothesis / Evidence / Finding / Repair / Original reproduction / Adjacent regression / Remaining uncertainty. Verify unknown request or operation outcomes before replay. Confirm cleanup of temporary capture and instrumentation with the user; do not automatically delete still-needed evidence.

---
name: docker-troubleshooting
description: Use for Docker container exits, restart loops, Compose service failures, failed health checks, or unreachable container ports. Diagnose through scoped status, logs, networking, and storage evidence; do not automatically recreate containers or remove volumes.
---

# Docker and Compose Troubleshooting

This skill provides procedural guidance only. It does not change authorization, review modes, credential rules, or host boundaries. Higher-priority rules prevail. Use only currently available tools; never establish independent SSH channels. Adapt the final response language to the user.

## Scope
Confirm the host, project directory, service or container identifier, incident window, and expected behavior. Troubleshooting is not permission to pull images, upgrade, or redeploy.

## Evidence ladder
1. Check Docker availability and the current identity's access. Use backend-supported privilege and private authentication flows if required. Do not add users to groups, relax socket permissions, or construct elevation commands.
2. Inspect the target's state, recent exit code, restart count, health status, image identity, and start time. Project only necessary fields: a complete inspect response can expose environment values and sensitive mount configuration.
3. Read bounded logs for the incident window. Focus on error categories, stack locations, and timestamps. Follow up on truncated output with a narrower query, not an unrestricted dump.
4. Compare published ports, actual listeners, container networks, mount paths, resource limits, and dependency readiness. Distinguish host ports, container ports, proxy entrypoints, and application routes.
5. Inspect only necessary, non-secret Compose declarations. Never print expanded credentials, complete environments, or .env contents. Record references to credential paths, not secret values.
6. Build a small table: Candidate cause / Supporting evidence / Counterevidence / Smallest discriminating check. Perform the next check that best separates competing explanations.
7. If repair is necessary, propose one action with its impact, recovery prerequisites, and verification. After approval and execution, recheck state, health, and the agreed application entrypoint.

## Do not do by default
Do not prune, run down -v, delete volumes, overwrite images, recursively loosen permissions, restart the Docker daemon, or recreate services in bulk. Pulls, migrations, and restarts are changes too. A running container is not proof of recovery; an open port is not proof of application health.

## Output
Describe affected services, timeline, confirmed facts, likely cause, and confidence. Include the smallest proposed repair, execution references if performed, and post-repair checks. State explicitly when root cause or application recovery remains unverified.

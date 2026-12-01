---
name: network-https-diagnosis
description: Use for DNS failures, connection timeouts, unreachable ports, proxy errors, TLS certificate failures, or website 502/504 responses. Isolate the client-to-service path by layer and observation point; do not scan networks or disable firewalls or certificate validation.
---

# Network and HTTPS Diagnosis

This skill provides procedural guidance only. It does not change authorization, review modes, credential rules, or host boundaries. Higher-priority rules prevail. Use only currently available tools; never establish independent SSH channels. Adapt the final response language to the user.

## Establish the observation point
Confirm the target domain or redacted endpoint, protocol, port, incident time, expected response, and where failure occurs. Distinguish the user's client, local subagent, SSH host, and container. Success at one observation point does not establish reachability elsewhere.

## Layered workflow
1. DNS: compare expected records with observed addresses, record types, and cache effects. Do not change DNS without an established expected value and authorization.
2. Connectivity: check only authorized destinations and necessary ports. Distinguish timeout, refusal, routing failure, and connection success. Do not scan subnets, unrelated ports, or third-party assets.
3. TLS: inspect hostname coverage, validity period, trust chain, SNI, and host time. Keep normal certificate validation enabled; a result obtained by disabling validation is not proof of resolution.
4. HTTP: make the smallest request to a user-specified or confirmed non-mutating health endpoint, with bounded time, count, and response size. GET can have side effects: do not probe logout, reset, administrative, or mutation endpoints. Do not record authentication headers, cookies, or URLs containing secret query values.
5. Proxy: inspect the relevant entry route, upstream address, listener, container port mapping, health, and bounded logs. Distinguish 502, 504, 404, and application errors; status codes alone do not prove root cause.
6. Map each result to its observation point and time. Prefer checks that distinguish competing causes.

## Repair boundary
Configuration edits, certificate renewal or replacement, proxy reloads, DNS changes, and port exposure are changes requiring planning and approval. Never automatically disable a firewall, security group, or TLS validation. Inspect public certificate metadata, not private keys or credentials.

## Output
Use a table: Observation point / DNS / TCP / TLS / HTTP / Upstream. Mark each layer verified, failed, or untested. Provide the smallest repair proposal, verification method, and evidence gaps. Never translate “reachable from this host” into “reachable by all users.”

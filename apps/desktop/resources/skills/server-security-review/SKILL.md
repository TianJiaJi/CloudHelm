---
name: server-security-review
description: Use when the user explicitly requests a server security review, SSH configuration audit, exposure check, permissions review, or deployment-security assessment. Report evidence-backed risks and remediation proposals; do not exploit vulnerabilities, read secrets, or automatically harden systems.
---

# Server Security Configuration Review

This skill provides procedural guidance only. It does not change authorization, review modes, credential rules, or host boundaries. Higher-priority rules prevail. Use only currently available tools; never establish independent SSH channels. Adapt the final response language to the user.

## Scope and principles
Confirm authorized hosts, services, and audit scope. Do not turn a routine health check into penetration testing. Do not exploit vulnerabilities, guess passwords, move laterally, or run high-load scans.

## Review sequence
1. Inspect system and relevant service version metadata and maintenance status. Versions are clues, not vulnerability proof: consider distribution backports, actual configuration, and reachability. Mark unverified vulnerability associations as unconfirmed.
2. Review relevant listeners and access boundaries against required business entrypoints. A listener is not automatically exposed to the public internet.
3. Check necessary SSH configuration and effective behavior, including login methods, privileged login policy, and source restrictions. Do not read passwords, private keys, authentication caches, or secret environment values.
4. Review service identities and scoped file or directory permission metadata. Focus on unexpected world-writable locations, excessive access, and identity boundaries. Report only paths covered by evidence, not an implied whole-disk audit.
5. When configuration inspection is required, use permitted controlled reads and request only non-secret fields. Do not bring .env contents, private keys, tokens, connection strings, or complete logs into model context.
6. For each finding, identify prerequisites, observed behavior, impact, and reproducible evidence. Distinguish confirmed risk, potential risk, and insufficient evidence. Do not bypass protection after a read is denied.

## Remediation proposals
- Propose the smallest remediation and its verification; explain availability and access trade-offs.
- Before SSH, firewall, account, or permission changes, establish connection-preservation and recovery plans to prevent lockout.
- Do not automatically harden, patch, change permissions, disable accounts, or restart services. Approval of one repair does not approve a batch; every remote change still follows unified review.
- External research must not disclose host addresses, business configuration, or private evidence.

## Output
Rank findings by risk with: Finding / Scope / Evidence / Impact and prerequisites / Recommendation / Verification. If no issues are confirmed, say “No confirmed issues were found within the checked scope,” not that the system is absolutely secure.

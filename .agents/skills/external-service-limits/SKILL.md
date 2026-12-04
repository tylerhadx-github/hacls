---
name: external-service-limits
description: Checks a feature or diff against the published rate limits and terms of the external services the light show touches (Govee, LIFX, Tuya/Geeni, Home Assistant Cloud, Let's Encrypt, GitHub, Cloudflare Tunnel) and enforces the local-LAN-first rule. Use when a feature adds or changes calls to a non-local service, picks a transport for a device, adds polling or retries, publishes through a tunnel or Pages, or when a reviewer needs to confirm a change stays inside rate limits.
---

# External service limits and local-first check

The show must keep running on a home network and a public page without hitting a vendor's rate limit. Cloud APIs are slow, metered, and can change. Local LAN control is fast, unmetered, and keeps working when the internet or a vendor is down.

The limit values live in [`limits.md`](limits.md) in this folder. Read that file before judging any feature. This file is the procedure.

## The rule

Use a local LAN path whenever one exists. Reach for a cloud API only when the device or service has no local path, and never for per-cue, per-beat control during a show unless the budget below proves it fits.

Order of preference for controlling a device:

1. Local LAN protocol directly or through a local bridge (Govee LAN UDP, LIFX LAN UDP, localtuya, MQTT on the LAN).
2. Home Assistant entities and services on the LAN.
3. Vendor cloud API. Allowed for setup, discovery, and slow control only, with throttling and 429 handling.

The same applies beyond lights: prefer a local check over a remote lookup, a bundled asset over a CDN fetch, and a local CI or build step over a metered one.

## When to use this skill

- A feature adds or changes a call to any non-local host, or raises the call rate of an existing one.
- A feature adds polling, retries, background refresh, or a new timer.
- A device or light type is added, or its transport tier changes (`local_lan`, `cloud_iot`, `relay_switch`).
- A change touches certificates, domains, tunnels, GitHub Pages, GitHub Actions, the GitHub API, or HACS publishing.
- A review needs to confirm a diff stays inside limits (`code-reviewer` calls this skill).

## Procedure

1. **List every remote interface the change touches.** Name the host, protocol, and who initiates it. Classify each as local LAN, Home Assistant local, or cloud/remote. A call that only looks local may go through a vendor cloud (for example a bridge that falls back to the cloud API).
2. **Apply the rule.** If a local path exists for the same capability, the change must use it. If it does not, say so and keep the cloud path off the show-time hot path.
3. **Look up the limits** in `limits.md`. If the service is missing, or its row is `Needs verification` or older than 180 days, research the official source, then update `limits.md` in the same change with the source URL, the date checked, and a status. Do not guess a number and do not copy one from a forum post without marking it `Secondary source`.
4. **Compute the worst-case budget.** Count calls per second, minute, hour, day, and month for one song, one night, and one month. Show the arithmetic. Compare it with every limit tier for that service (per device, per account, per day). Use the stricter tier when two published tiers disagree.
5. **Require the mitigations.** Honor `Retry-After` and the `*-RateLimit-*` headers. Back off on 429 with jitter. Cap retries. Cache and coalesce reads. Poll only when no push or local status exists. Space commands per device (`TRANSPORT_MIN_CUE_SPACING` in `frontend/src/types/models.ts`). Use the staging endpoint while developing against Let's Encrypt. Never loop on failure without a cap.
6. **Record the result.** Put the budget and the limits row it relied on in the work record or the PR description.

## Review findings

Use the shared severities.

- **BLOCKING**: a new unthrottled cloud call in the show path; a worst-case budget that exceeds a hard limit; a local path exists and the change uses the cloud anyway; a design that depends on a service term the project would violate (for example serving audio through a free-plan tunnel); a retry loop with no cap.
- **IMPORTANT**: a cloud call with no 429 or `Retry-After` handling; a limit row that is `Needs verification` and the budget depends on it; polling that could use a push or local status; a second client binding a port another bridge already owns (for example Govee LAN UDP 4002).
- **SUGGESTION**: cache or coalesce an existing read; lengthen a poll interval; move a setup-only call behind a button.

Name the file, the limit row, the arithmetic, and the change required.

## Keeping the limits current

- Every row carries the source URL, the date checked, and a status: `Verified` (read on the official page), `Secondary source`, `Conflicting`, `Unknown`, or `Needs verification`.
- Vendors change limits without notice. Recheck a row when a feature starts to depend on it and when it is older than 180 days.
- When two official pages disagree, record both, mark the row `Conflicting`, and budget against the stricter one until it is settled.
- This file and `limits.md` must not contain API keys, tokens, passwords, hostnames, or LAN addresses.
- Repo-internal limits (the designer's Home Assistant write windows, the per-transport cue spacing) are listed so reviews see them next to the external ones. The ADRs and `models.ts` remain the source of truth for those.

## Execution host and model

Resolve workspace paths from the repository root containing `AGENTS.md`; read that file before acting. These instructions are shared by Cursor and Codex and do not select an LLM provider or model. Web research uses the host's search and fetch tools. If none is available, report the rows left unverified instead of filling them from memory.

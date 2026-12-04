# External service limits

Data for the `external-service-limits` skill. Procedure and severities are in [`SKILL.md`](SKILL.md).

Last full pass: 2026-11-30. Recheck a row when a feature starts to depend on it and when it is older than 180 days. Rows labelled **measured, not published** are project measurements from 2026-12-03 (single runs, one house), not vendor limits.

Status values: `Verified` (read on the official page), `Secondary source`, `Conflicting`, `Unknown`, `Needs verification`.

Do not add keys, tokens, passwords, hostnames, or LAN addresses to this file.

## Summary: what to prefer

| Device or need | Local path (prefer) | Cloud path (avoid on the show path) |
|---|---|---|
| LIFX bulbs | LIFX LAN UDP (about 20 msg/s per device) | HTTP API, 120 requests per 60 s per token |
| Govee strips and bulbs | Govee LAN UDP, enabled per device in the Govee Home app | Platform API, per-device and per-account limits below |
| Geeni / Tuya plugs | localtuya (local Tuya protocol) | Tuya IoT Core, 26,000 calls per month on the free trial |
| Home Assistant | Entities and services on the LAN | Home Assistant Cloud webhooks and remote URL |
| Show triggers | MQTT on the LAN | None needed |
| Public now-playing page | Page and JSON through the tunnel | Audio files through a free-plan tunnel (terms risk) |

## Lights and device control

### Govee LAN API (local)

| Item | Value |
|---|---|
| Transport | UDP. Discovery multicast to port 4001, replies on port 4002, control unicast to the device on port 4003 |
| Published rate limit | None documented |
| Measured, not published (2026-12-03) | A `light.turn_on` service call to a Govee LAN strip took a median of about 22 ms from Home Assistant; one call that lists two strips updated both within 1 ms; 32 calls in about 12 s (about 2.7 per second per strip) caused no errors. This is Home Assistant call time, not light output, and not a limit |
| Requirement | LAN control must be switched on per device in the Govee Home app |
| Constraint | Port numbers are fixed, so only one LAN API implementation can run per host IP. A second client on the same host cannot also bind 4002 |
| Caveat | Multicast is unreliable on some Wi-Fi and router setups; bridges offer direct-IP scan and broadcast options |
| Source | https://app-h5.govee.com/user-manual/wlan-guide , https://github.com/wez/govee2mqtt/blob/main/docs/LAN.md |
| Checked / status | 2026-11-30 / Verified for the protocol; the absence of a limit is Unknown, not a guarantee |
| Project note | Do not add a second Govee LAN client next to the bridge. Go through the bridge's Home Assistant entities |

### Govee Platform (cloud) API, current router endpoints

Host `openapi.api.govee.com`, path `/router/api/v1/...`. This is the endpoint family the bridge logs show for the cloud bulbs.

| Endpoint | Scope | Limit |
|---|---|---|
| `device/control` | Account | 12 per second, burst 80 (720 per minute) |
| `device/control` | Device | 2 per second, burst 6 (120 per minute) |
| `user/devices` (list) | Account | 30 per minute |
| `device/state` | Device | 30 per minute |
| `device/scenes` | Device | 30 per minute |

| Item | Value |
|---|---|
| Over the limit | HTTP 429 |
| Source | https://developer.govee.com/reference/control-you-devices |
| Checked / status | 2026-11-30 / Verified (page shown as updated about 5 months ago in search) |

### Govee Developer API, older documented limits

| Rule | Limit |
|---|---|
| All requests per account | 10,000 per day |
| List devices | 10 per minute |
| Control a device | 10 per minute per device |
| Get device state | 10 per minute per device |
| Appliances | 100 per day, 10 per minute per device |

| Item | Value |
|---|---|
| Over the limit | HTTP 429 with `Retry-After`; headers `API-RateLimit-*` (per minute) and `X-RateLimit-*` (per day) |
| Source | https://govee.readme.io/reference/rate-limiting , https://govee-public.s3.amazonaws.com/developer-docs/GoveeDeveloperAPIReference.pdf |
| Checked / status | 2026-11-30 / Conflicting with the current router endpoints above |

Budget against the stricter tier until it is settled which one applies to the key in use: 10 control calls per minute per device and 10,000 requests per day.

Project note (2026-12-02): after the wez migration (ADR-004) wez runs on a Docker bridge network with an API key and has no LAN access, so everything it controls (strip scenes and the three H6008 lamps) goes through this API. Solid colour on the strips stays on the local Govee LAN entities. No show cue has been fired through wez yet, so the real budget under a full show is untested.

Known behavior: the bridge's state polling of device groups produced 429 responses on the state endpoint (https://github.com/wez/govee2mqtt/issues/394). Reads can exhaust the budget too, not only commands.

Segment control through govee2mqtt (measured 2026-12-04, not a published limit):

| Item | Value |
|---|---|
| Path | Govee Platform API segment control via govee2mqtt (per-segment light entities) |
| Cost | 2 cloud calls per segment |
| Observed | 2026-12-04: a real round trip takes about 1 s, although Home Assistant returns from the service call in 11 to 25 ms (the HA call does not wait for the cloud) |
| Show path | Not allowed. Per-segment entities are excluded from the show path (`piano_keys` skips them), and the `cloud_iot` budget above (10 per minute per device, 12 per second per account) cannot carry per-note cues |
| Status | Measured by hand once; the limits above are the official ones. Source for the limits: https://developer.govee.com/reference/control-you-devices |

### Govee cloud MQTT (IoT) channel

| Item | Value |
|---|---|
| Used by | The bridge, for some state updates |
| Published limit | None found |
| Status | Unknown (undocumented) |
| Project note | Treat as best effort. Do not design a feature that depends on it |

### LIFX LAN protocol (local)

| Item | Value |
|---|---|
| Transport | UDP, port 56700 |
| Published guidance | Maximum recommended transmit rate to a device: 20 messages per second |
| Warning | Excessive message rates may cause unexpected device behavior |
| Source | https://github.com/LIFX/lifx-protocol-docs , https://lan.developer.lifx.com/docs/communicating-with-device |
| Measured, not published (2026-12-03) | A `light.turn_on` service call to a LIFX lamp blocked about 360 ms in Home Assistant (`lifx.effect_pulse` was not tested), and a script awaits every service call, so a lamp call in the same script delays everything after it. One script with strips plus a lamp took 9.9 s for 4 s of steps; `parallel:` did not help (10.2 s); two separate scripts started together kept the strips on time. Call time only, not light output |
| Checked / status | 2026-11-30 / Verified |

### LIFX HTTP API (cloud)

| Item | Value |
|---|---|
| Limit | 120 requests per 60-second window, per access token. May change |
| Over the limit | HTTP 429. Headers `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` |
| Enforcement | LIFX may disable access for apps that keep exceeding the limit |
| Source | https://api.developer.lifx.com/reference/rate-limits |
| Checked / status | 2026-11-30 / Verified |

### Tuya cloud (IoT Core), Geeni and Smart Life devices

| Item | Value |
|---|---|
| Free Trial Edition | About 26,000 API calls and 68,000 messages per month; 50 devices; 10 controllable devices; individual or debugging use only; no overage. The service is suspended until the allowance refreshes |
| Frequency limits (per cloud project) | Send device actions or properties: 4 per second. Get device status: 5 per second. Query properties: 50 per second |
| Source | https://developer.tuya.com/en/docs/iot/membership-service?id=K9m8k45jwvg9j , https://developer.tuya.com/en/docs/iot/frequency-control?id=Kcojz2r2dg1f6 |
| Checked / status | 2026-11-30 / Verified |
| Budget hint | 26,000 calls per month is about 870 per day. One command per second for a 3-minute song is 180 calls, so a few songs a night across a month would exhaust it |
| Project note | Cloud Tuya control is not viable for show cues. Use localtuya |

### localtuya (local Tuya protocol)

| Item | Value |
|---|---|
| Cloud quota | None; control stays on the LAN |
| Observed cost | About 90 ms for a blocking service call (see `.cursor/docs/architecture-map.md`) |
| Repo spacing | `relay_switch` tier: 0.5 s minimum between commands per plug |
| Connection limit | Tuya devices commonly accept one local connection at a time |
| Status | Needs verification for the connection limit; the cost and spacing are project measurements |

## Home Assistant and MQTT

| Item | Value | Source / status |
|---|---|---|
| Home Assistant REST and WebSocket API | No rate limit is listed on the official REST API page. Home Assistant advises the WebSocket API for anything that stays connected or follows changes, instead of repeated REST polling | https://developers.home-assistant.io/docs/api/rest/ / Verified that none is published (2026-11-30). The practical limit is the Home Assistant host and the device behind each service call |
| Config API for scripts and automations | Admin-only; UI-managed entries only | Repo ADR-007 / Verified in repo |
| Designer write windows (internal) | Ordinary 20 per 60 s and 60 per 10 min; delete 60 per minute; restore 60 writes per minute; 250 ms pacing | `docs/decisions/ADR-007-designer-writes-ha-scripts.md` and ADR-008 are the source of truth |
| Home Assistant Cloud webhooks and remote URL | No bandwidth or request-rate limit found in current docs | https://support.nabucasa.com/hc/en-us/articles/25619382358685-Triggering-an-automation-with-a-webhook-trigger / Needs verification |
| Home Assistant Cloud account link | Returned "Too Many Requests" for some integrations in 2026 because of the upstream vendor's limit on the shared client | https://community.home-assistant.io/t/oops-an-error-occured-unexpected-response-too-many-requests/972077 / Secondary source |
| Mosquitto on the LAN | Self-hosted; no vendor limit. Practical limit is the broker host | Not applicable |

## Hosting, certificates, and publishing

### Let's Encrypt

| Limit | Value |
|---|---|
| New certificates per registered domain | 50 per 7 days; refills one every 202 minutes. Global across accounts |
| New certificates per exact set of identifiers | 5 per 7 days; refills one every 34 hours |
| Failed authorizations | 5 per identifier per account per hour; refills one every 12 minutes |
| New orders per account | 300 per 3 hours (Secondary source: https://openpanel.com/docs/articles/domains/lets-encrypt-rate-limits-renewal-failures/ ) |
| Source | https://letsencrypt.org/docs/rate-limits/ (page last updated 2026-08-05) |
| Checked / status | 2026-11-30 / Verified except the new-orders row |

Rules: develop against the staging environment; never delete the client's stored account or certificate data to "reset" it; fix DNS and port reachability before retrying.

### Cloudflare Tunnel

| Item | Value |
|---|---|
| Public hostname routes | Traffic is proxied through Cloudflare's CDN. On Free, Pro, and Business plans the Service-Specific Terms do not allow serving video or a disproportionate share of audio or other large files unless you use an eligible paid service. Cloudflare may limit or redirect the content and will try to notify first |
| Private network routes | Not subject to that restriction (reached through the Cloudflare client, not the public internet) |
| Source | https://www.cloudflare.com/service-specific-terms-application-services/ , https://developers.cloudflare.com/cloudflare-one/faq/cloudflare-tunnels-faq/ , https://developers.cloudflare.com/fundamentals/reference/policies-compliances/delivering-videos-with-cloudflare/ |
| Checked / status | 2026-11-30 / Verified |
| Project note | The now-playing page and its JSON are fine. Streaming the song audio to the public through a free-plan public hostname is the risky part, which is one reason audio stays off by default on the public page |

### GitHub

| Item | Limit | Source / status |
|---|---|---|
| Pages: published site size | 1 GB maximum | https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits / Verified |
| Pages: bandwidth | 100 GB per month soft limit | same / Verified |
| Pages: builds | 10 per hour soft limit; does not apply to a custom Actions workflow | same / Verified |
| Pages: deployment timeout | 10 minutes | same / Verified |
| Pages: use | Not for running a business or SaaS | same / Verified |
| Source repository size | 1 GB recommended | same / Verified |
| REST API, unauthenticated | 60 per hour per IP | https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api / Verified |
| REST API, authenticated user | 5,000 per hour | same / Verified |
| REST API, `GITHUB_TOKEN` in Actions | 1,000 per hour per repository | same / Verified |
| Actions, public repositories | Free on standard runners | https://docs.github.com/en/billing/reference/product-usage-included / Verified |
| Actions, private repositories on GitHub Free | $12 of included compute per month (about 2,000 `ubuntu-latest` minutes); 500 MB storage | same, minutes figure from https://convika.com/blog/github-actions-free-minutes-private-repositories/ / Secondary source for minutes |

GitHub's docs say the search endpoints have more restrictive limits than the general REST limit. Observed 2026-12-04: about 50 `gh search repos` calls within roughly a minute from one authenticated user returned HTTP 403 "API rate limit exceeded". The exact search limit was not read from the docs: Needs verification. Pace bulk searches (for example name-collision checks) and stop on the first 403.

HACS reads GitHub's API, so a repository that fails its release or topic checks is a hosting problem, not a rate-limit problem. Do not poll the GitHub API from a user's Home Assistant without a token and a long interval.

## Repo-internal limits (reviewed with the external ones)

| Limit | Value | Source of truth |
|---|---|---|
| Minimum cue spacing, `local_lan` | 0 s | `TRANSPORT_MIN_CUE_SPACING` in `frontend/src/types/models.ts` |
| Minimum cue spacing, `cloud_iot` | 2.0 s per light (30 per minute per device) | same |
| Minimum cue spacing, `relay_switch` | 0.5 s per light | same |
| Pulses on rate-limited transports | Pulse Lock never pulses cloud (`cloud_iot`) or relay lights. A slow local lamp (LIFX) either gets one `lifx.effect_pulse` call per about 4 bars or is held to at least 1.5 s between pulses. Pulses share the locked cue budget with the base show (8.5 cues per second of song times 1 / 1.5 / 2, times 1.5 with the opt-in) | `frontend/src/services/pulseLock.ts`, `frontend/src/services/sceneChoreographer.ts` |
| Cloud calls in generated shows | Sliding cap of 10 calls per 60 s per physical cloud device (`CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE`, pooling `sceneEntityId` + `musicModeEntityId` per strip and counting 2 calls for a `cloud_iot` Govee bulb `goveeMusicMode` with a `select.*` entity, plus start/end turn-offs at `effectiveCloudEndTime`; palette-locked shows also cap at 4 cues per section); enforced across locked, non-locked, native, and legacy paths by `enforceTransportBudgets`, `enforceRelayBudget`, and `buildLocked`; the timeline warning checks the same per-device window | `frontend/src/services/transportLimiter.ts`, `frontend/src/services/sceneChoreographer.ts`, `frontend/src/services/showCallEstimate.ts` |

Check: `cloud_iot` at 2.0 s per cue is 30 commands per minute per device. That is inside the current Govee router limit (120 per minute per device) and over the older documented limit (10 per minute per device). Confirm which one applies before adding more cloud-driven cues or any cloud polling.

Strip scenes on a wez/govee2mqtt entity (`Light.sceneEntityId`, added 2026-12-02): these go through the Govee cloud (`cloud_iot` tier). The designer sends at most one scene command per strip per song section (sections of at least 8 s, at least 7 s between scene cues on a strip, enforced by `sceneChoreographer` and `transportLimiter.enforceSceneEntitySpacing`), so under 9 per minute per device, within the stricter 10 per minute per device figure. Solid colour cues stay on the local entity. Scenes are off unless the user checks them in the palette scene allowlist. Not measured against the real cloud.

## Adding a service

1. Find the official limits or terms page. Prefer the vendor's own documentation over a blog or forum.
2. Add a section with the table above: value, source URL, date, status.
3. Add a row to the summary table when it changes which path to prefer.
4. If you cannot find an official number, write `Unknown` and say what you searched.

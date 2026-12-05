# Work record

Identifier: hacls-public-own-domain-cutover  
Status: DONE  
Apps: frontend Settings, docs, optional public SPA polish  
Not in git: any personal DDNS / redirectme hostname  

## Problem

Operators with DDNS + port forward want visitor audio and the in-package public page, not free Cloudflare Tunnel audio. Docker playlist-player should be retireable after the HACLS page works.

## Acceptance criteria

- [x] Settings / Configure copy clearly steers: own_domain (or LAN) for audio; tunnel = page/JSON only, audio forced off.
- [x] Docs: cutover checklist to prove `/hacls_static/public/` then stop Docker player — **no personal hostnames** in repo.
- [x] `audioServing` + `access_mode` UX already rejects tunnel+public_ok; surface that in Settings help text if missing.
- [x] README roadmap already lists Docker retire; add short `docs/delivery` or `docs/` cutover note.

## Non-goals

Auto DNS/cert wizard; editing router; cougar deploy without approval; committing operator hostnames.

## Done notes

- `frontend/src/components/SettingsPanel.vue` — access mode + audioServing field hints; existing tunnel warning + save coerce kept.
- `docs/public-page-cutover.md` — operator checklist with `your-ddns.example` placeholders only.
- README Public page + Roadmap link to that checklist.

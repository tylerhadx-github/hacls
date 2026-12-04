# Security

## Reporting a vulnerability

Please report security problems privately through GitHub's "Report a vulnerability" button on this repository's Security tab, not in a public issue. Include what you found, how to reproduce it, and which version. Expect a first reply within a week.

## What is and is not in scope

- The Home Assistant integration (`custom_components/hacls`) and the Designer it serves.
- The Docker apps in this repo (`backend/`, `playlist-player/`) are a legacy path. They were built for a trusted home network.

## Guidance for running it

- **Never put a Home Assistant token, an MQTT password, or a tunnel token in this repository, an issue, or a screenshot.** Use environment variables or `.env` files, which are git-ignored.
- The Designer keeps a Home Assistant long-lived access token in browser storage. Use an account and token you can revoke, and revoke it if a browser profile is shared or lost.
- Do not expose the `playlist-player` container directly to the internet. Put it behind a reverse proxy you control, keep write and admin endpoints on the LAN, and read the notes in its README before opening a port.
- Song audio is your responsibility. Streaming copyrighted audio to the public can breach its licence and the terms of your hosting or tunnel provider.
- Use a staging certificate authority while you test certificate issuance to avoid rate limits.

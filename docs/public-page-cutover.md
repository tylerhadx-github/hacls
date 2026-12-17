# Public page cutover (own domain → retire Docker player)

Use this when visitors should hit the **in-package** HACLS page (`/hacls_static/public/`) on your Home Assistant host, with optional visitor audio via **own domain** (DDNS + port forward / reverse proxy). Keep personal hostnames out of git — configure them only in the HA UI.

Placeholders below use `https://your-ddns.example/` — substitute your real hostname locally; never commit it.

## Checklist

1. **Prove the in-package page on LAN**
   - In HACLS **Settings**, enable the visitor page and copy the tokenized URL.
   - From a browser on your home network, open that URL (`/hacls_static/public/?token=…`).
   - Confirm now-playing JSON: `GET /api/hacls/public/{token}/nowplaying` returns title/progress while a show is active.

2. **Set access mode to own domain**
   - In Home Assistant: **Settings → Devices & services → HACLS → Configure** (or the HACLS panel **Settings** tab).
   - Choose **Own domain**.
   - Enter **your** hostname only in the UI (e.g. `your-ddns.example`) and the public page URL you want recorded (e.g. `https://your-ddns.example/hacls_static/public/`).
   - Confirm `sensor.hacls_public_page_url` shows that URL.

3. **Set audio serving (if you want visitor audio)**
   - In panel **Settings**, set **Audio serving** to **Public OK** only if you accept hosting song audio on your own hostname.
   - Do **not** use Cloudflare Tunnel (free plan) for visitor audio — HACLS forces `audioServing` off in tunnel mode. Tunnel remains fine for page + JSON only.

4. **Point reverse proxy / port forward at Home Assistant**
   - Forward or proxy HTTPS (or HTTP) to your HA host so visitors reach the public SPA and APIs.
   - Prefer exposing only what you need (at least `/hacls_static/public/` and `/api/hacls/public/…`); full HA exposure is your risk call.
   - From outside the LAN, open the tokenized visitor URL (`https://your-ddns.example/hacls_static/public/?token=…`) and confirm now-playing (and audio if `public_ok`).

5. **Stop Docker `playlist-player`**
   - After the in-package page works for visitors (and audio, if required), stop and remove the legacy Docker `playlist-player` stack so only one public page serves the show.

## Related

- README [Public page](../README.md#public-page-the-url-visitors-open)
- Roadmap item: retire Docker `playlist-player` after a live confirm

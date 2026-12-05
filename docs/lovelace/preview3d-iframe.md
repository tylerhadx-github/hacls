# Lovelace: 3D house preview (iframe)

HACLS ships a chromeless 3D house view at:

`/hacls_static/designer/index.html?view=preview3d`

Use a standard Lovelace **Webpage** card (no custom card required):

```yaml
type: iframe
url: /hacls_static/designer/index.html?view=preview3d
aspect_ratio: 100%
```

Or with an absolute URL on your Home Assistant host:

```yaml
type: iframe
url: https://YOUR_HA_HOST/hacls_static/designer/index.html?view=preview3d
aspect_ratio: 56%
```

Notes:

- The preview uses your Home Assistant session when opened from Lovelace on the same origin.
- Prefer the **Live House** tab in the HACLS sidebar for day-to-day monitoring.
- A thin custom Lovelace card that wraps this iframe may ship later; this snippet is enough for 0.6.0.

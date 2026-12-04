"""Constants for the HACLS integration."""

DOMAIN = "hacls"

# URL under which the packaged Designer build is served by Home Assistant.
STATIC_URL_PATH = "/hacls_static/designer"
PANEL_URL_PATH = "hacls"
PANEL_TITLE = "HACLS"
PANEL_ICON = "mdi:lightbulb-group"

# Config entry fields for MQTT and the public now-playing page.
CONF_ACCESS_MODE = "access_mode"
CONF_DOMAIN = "domain"
CONF_PLAYER_URL = "player_url"
CONF_MQTT_TOPIC = "mqtt_play_topic"
DEFAULT_MQTT_PLAY_TOPIC = "christmas/lights/play"

# How the public page is reached.
ACCESS_LAN = "lan"  # same network as Home Assistant, no public address
ACCESS_OWN_DOMAIN = "own_domain"  # your domain through a reverse proxy (for example Caddy)
ACCESS_TUNNEL = "cloudflare_tunnel"  # a Cloudflare Tunnel public hostname
ACCESS_MODES = (ACCESS_LAN, ACCESS_OWN_DOMAIN, ACCESS_TUNNEL)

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

# Now-playing (MQTT play topic → in-memory state).
MAPPINGS_FILENAME = "song-mappings.json"
DEFAULT_LIGHT_STARTUP_OFFSET = 2.0
DEFAULT_SONG_DURATION_SECONDS = 180.0
RESTART_DEBOUNCE_SECONDS = 3.0
IDLE_SONG_TITLE = "No song playing"
DATA_NOWPLAYING = "nowplaying"
DATA_MQTT_UNSUB = "mqtt_unsub"
MAX_MQTT_PAYLOAD_CHARS = 256

"""Constants for the HACLS integration."""

DOMAIN = "hacls"

# URL under which the packaged Designer build is served by Home Assistant.
STATIC_URL_PATH = "/hacls_static/designer"
STATIC_PUBLIC_URL_PATH = "/hacls_static/public"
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

# Installation settings (config/hacls/settings.json) and config-flow form keys.
CONF_HOUSE_PACK_ID = "house_pack_id"
CONF_AUDIO_SERVING = "audio_serving"
CONF_SETUP_COMPLETE = "setupComplete"
CONF_SHOW_WINDOW = "showWindow"
CONF_GAP_SECONDS = "gapSeconds"
CONF_LIGHT_STARTUP_OFFSET = "lightStartupOffsetSeconds"
CONF_SCHEDULE_ENABLED = "schedule_enabled"
CONF_SCHEDULE_END = "schedule_end"
CONF_VISITOR_PAGE_ENABLED = "visitorPageEnabled"
CONF_VISITOR_TOKEN = "visitorToken"
VISITOR_PAGE_PATH = "/hacls_static/public/"

AUDIO_SERVING_OFF = "off"
AUDIO_SERVING_LAN_ONLY = "lan_only"
AUDIO_SERVING_PUBLIC_OK = "public_ok"
AUDIO_SERVING_MODES = (
    AUDIO_SERVING_OFF,
    AUDIO_SERVING_LAN_ONLY,
    AUDIO_SERVING_PUBLIC_OK,
)

DEFAULT_HOUSE_PACK_ID = "split_level_2car"
DEFAULT_AUDIO_SERVING = AUDIO_SERVING_OFF
DEFAULT_SCHEDULE_END = "22:00:00"
DEFAULT_GAP_SECONDS = 5
DEFAULT_GUARD_LEAD_MINUTES = 15

# Storage under config/hacls/
HACLS_CONFIG_DIR = "hacls"
MAPPINGS_FILENAME = "song-mappings.json"
SETTINGS_FILENAME = "settings.json"
SCHEDULE_FILENAME = "schedule.json"
LIBRARY_DIR = "library"
LIBRARY_INDEX_FILENAME = "index.json"
LIBRARY_SHOWS_DIR = "shows"
LIBRARY_AUDIO_DIR = "audio"
PLAYLIST_LOOP_BACKUP_DIR = "backups/playlist-loop"

# HA-owned playlist loop (0.6.5 / ADR-010).
LOOP_MODE_MQTT_PUBLISHER = "mqtt_publisher"
LOOP_MODE_HA_AUTOMATION = "ha_automation"
LOOP_MODES = (LOOP_MODE_MQTT_PUBLISHER, LOOP_MODE_HA_AUTOMATION)
DEFAULT_PLAYLIST_LOOP_ALIAS = "Christmas Playlist Loop"
DEFAULT_PLAYLIST_LOOP_CONFIG_ID = "hacls_playlist_loop"
MAX_PLAYLIST_LOOP_BACKUPS = 10
MAX_PLAYLIST_SONGS = 100
MAX_HA_LOOP_APPLY_BYTES = 100 * 1024

# Size limits (soft guidance enforced with clear errors).
MAX_AUDIO_BYTES = 10 * 1024 * 1024
MAX_SHOW_BYTES = 25 * 1024 * 1024
LIBRARY_WARN_BYTES = 500 * 1024 * 1024
AUDIO_EXTENSIONS = (".mp3", ".wav", ".m4a", ".flac")

# Now-playing (MQTT play topic → in-memory state).
DEFAULT_LIGHT_STARTUP_OFFSET = 2.0
DEFAULT_SONG_DURATION_SECONDS = 180.0
RESTART_DEBOUNCE_SECONDS = 3.0
IDLE_SONG_TITLE = "No song playing"
DATA_NOWPLAYING = "nowplaying"
DATA_MQTT_UNSUB = "mqtt_unsub"
DATA_SCHEDULE = "schedule"
DATA_ANALYZE_LOCK = "analyze_lock"
MAX_MQTT_PAYLOAD_CHARS = 256

# Schedule sensor states.
SCHEDULE_STATE_IDLE = "idle"
SCHEDULE_STATE_WAITING = "waiting"
SCHEDULE_STATE_PLAYING = "playing"
SCHEDULE_STATE_STOPPED = "stopped"

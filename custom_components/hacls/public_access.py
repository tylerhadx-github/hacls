"""Client IP policy for public audio serving."""

from __future__ import annotations

import ipaddress
import logging
from typing import Any

from aiohttp import web

from .const import (
    ACCESS_TUNNEL,
    AUDIO_SERVING_LAN_ONLY,
    AUDIO_SERVING_OFF,
    AUDIO_SERVING_PUBLIC_OK,
)

_LOGGER = logging.getLogger(__name__)


def client_ip(request: web.Request) -> str | None:
    """Best-effort client IP.

    Prefer ``request.remote`` — Home Assistant sets this from the peer, and from
    ``X-Forwarded-For`` when ``http.use_x_forwarded_for`` / trusted proxies are
    configured. Falling back to the raw TCP peer alone fails open behind
    cloudflared/nginx (peer is almost always 127.0.0.1).
    """
    if request.remote:
        return str(request.remote)
    peername = request.transport.get_extra_info("peername") if request.transport else None
    if isinstance(peername, (list, tuple)) and peername:
        host = peername[0]
        return str(host) if host is not None else None
    return None


def is_loopback(host: str | None) -> bool:
    """True for loopback addresses (not proof of a LAN client behind a proxy)."""
    if not host:
        return False
    value = host.strip().lower()
    if value in ("localhost", "::1"):
        return True
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    try:
        return bool(ipaddress.ip_address(value).is_loopback)
    except ValueError:
        return False


def is_private_or_local(host: str | None) -> bool:
    """True for RFC1918, link-local, and .local hostnames (not loopback alone)."""
    if not host:
        return False
    value = host.strip().lower()
    if value.endswith(".local"):
        return True
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    try:
        addr = ipaddress.ip_address(value)
    except ValueError:
        return False
    # Loopback is excluded: behind a tunnel/proxy the peer is loopback for every
    # visitor, so treating it as "LAN" would fail open.
    return bool(addr.is_private or addr.is_link_local)


def effective_audio_serving(audio_serving: str, access_mode: str) -> str:
    """Apply access-mode policy on top of the stored audioServing value."""
    mode = audio_serving if audio_serving else AUDIO_SERVING_OFF
    if access_mode == ACCESS_TUNNEL:
        # Free-plan tunnel hostnames must not stream song audio; LAN checks are
        # also unreliable without correct forwarded-client config.
        return AUDIO_SERVING_OFF
    if mode not in (AUDIO_SERVING_OFF, AUDIO_SERVING_LAN_ONLY, AUDIO_SERVING_PUBLIC_OK):
        return AUDIO_SERVING_OFF
    return mode


def audio_allowed(
    audio_serving: str,
    request: web.Request,
    *,
    access_mode: str = "lan",
) -> tuple[bool, str]:
    """Return (allowed, reason). reason is empty when allowed."""
    mode = effective_audio_serving(audio_serving, access_mode)
    if mode == AUDIO_SERVING_OFF:
        if access_mode == ACCESS_TUNNEL and audio_serving not in (AUDIO_SERVING_OFF, ""):
            return False, "audioServing is disabled for cloudflare_tunnel access"
        return False, "audioServing is off"
    if mode == AUDIO_SERVING_PUBLIC_OK:
        return True, ""
    if mode == AUDIO_SERVING_LAN_ONLY:
        ip = client_ip(request)
        if is_loopback(ip):
            _LOGGER.info("HACLS denied public audio: client IP %s is loopback (proxy?)", ip)
            return False, "lan_only: loopback is not treated as a LAN client"
        if is_private_or_local(ip):
            return True, ""
        _LOGGER.info("HACLS denied public audio to non-private client %s", ip)
        return False, "lan_only: client is not a private or local address"
    return False, f"unknown audioServing mode: {mode}"


def settings_audio_serving(settings: dict[str, Any]) -> str:
    value = settings.get("audioServing")
    if value in (AUDIO_SERVING_OFF, AUDIO_SERVING_LAN_ONLY, AUDIO_SERVING_PUBLIC_OK):
        return value
    return AUDIO_SERVING_OFF

"""Client IP policy for public audio serving."""

from __future__ import annotations

import ipaddress
import logging
from typing import Any

from aiohttp import web

from .const import (
    AUDIO_SERVING_LAN_ONLY,
    AUDIO_SERVING_OFF,
    AUDIO_SERVING_PUBLIC_OK,
)

_LOGGER = logging.getLogger(__name__)


def client_ip(request: web.Request) -> str | None:
    """Best-effort peer IP (direct connection; no X-Forwarded-For trust in thin v1)."""
    peername = request.transport.get_extra_info("peername") if request.transport else None
    if isinstance(peername, (list, tuple)) and peername:
        host = peername[0]
        return str(host) if host is not None else None
    return request.remote


def is_private_or_local(host: str | None) -> bool:
    """True for RFC1918, loopback, link-local, and .local hostnames."""
    if not host:
        return False
    value = host.strip().lower()
    if value.endswith(".local"):
        return True
    if value in ("localhost", "::1"):
        return True
    # Strip brackets from IPv6 literals.
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    try:
        addr = ipaddress.ip_address(value)
    except ValueError:
        return False
    return bool(
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_reserved
    )


def audio_allowed(audio_serving: str, request: web.Request) -> tuple[bool, str]:
    """Return (allowed, reason). reason is empty when allowed."""
    mode = audio_serving if audio_serving else AUDIO_SERVING_OFF
    if mode == AUDIO_SERVING_OFF:
        return False, "audioServing is off"
    if mode == AUDIO_SERVING_PUBLIC_OK:
        return True, ""
    if mode == AUDIO_SERVING_LAN_ONLY:
        ip = client_ip(request)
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

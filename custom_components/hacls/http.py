"""HTTP views for HACLS (authenticated designer + public visitor).

Authenticated routes require an HA admin session (sidebar panel credentials).
Public routes are read-only now-playing and policy-gated audio.
"""

from __future__ import annotations

import asyncio
import logging
from pathlib import Path
from typing import Any

from aiohttp import web
from homeassistant.components.http import HomeAssistantView
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import Unauthorized

from .audio_analyze import MAX_DURATION_SECONDS, MAX_FILE_BYTES
from .const import (
    ACCESS_LAN,
    ACCESS_TUNNEL,
    CONF_ACCESS_MODE,
    CONF_MQTT_TOPIC,
    DATA_ANALYZE_LOCK,
    DATA_NOWPLAYING,
    DATA_SCHEDULE,
    DOMAIN,
    MAX_AUDIO_BYTES,
)
from .library import (
    LibraryError,
    async_delete_show,
    async_get_audio_path,
    async_get_mappings,
    async_get_show,
    async_list_library,
    async_put_audio,
    async_put_mappings,
    async_put_show,
)
from .ha_playlist_loop import (
    HaPlaylistLoopConflict,
    HaPlaylistLoopError,
    async_apply,
    async_ha_loop_status,
    async_list_backups,
    async_preview,
    async_restore,
)
from .legacy_import import LegacyImportError, async_detect_legacy, async_import_legacy
from .packs import async_list_packs
from .show_assistant import AssistantError, MAX_BODY, async_suggest, provider_status
from .public_access import audio_allowed, settings_audio_serving, visitor_token_ok
from .schedule import ScheduleError, ScheduleService, validate_schedule_body
from .settings import (
    SettingsError,
    async_load_settings,
    async_save_settings,
    entry_options_from_body,
    merged_config,
    validate_and_build_settings,
)

_LOGGER = logging.getLogger(__name__)


def _assert_admin(request: web.Request) -> None:
    """Mutating designer APIs are admin-only (matches the sidebar panel gate)."""
    user = request.get("hass_user")
    if user is None or not getattr(user, "is_admin", False):
        raise Unauthorized()


def _entry_access_mode(hass: HomeAssistant) -> str:
    entries = hass.config_entries.async_entries(DOMAIN)
    if not entries:
        return ACCESS_LAN
    entry = entries[0]
    data = {**(entry.data or {}), **(entry.options or {})}
    mode = data.get(CONF_ACCESS_MODE) or ACCESS_LAN
    return mode if isinstance(mode, str) else ACCESS_LAN

# Chunk size when reading the multipart upload so we can abort past MAX_FILE_BYTES.
_UPLOAD_CHUNK = 64 * 1024

# Keep the response modest. A large installation can have thousands of states.
_MAX_ENTITIES = 5000

# Name fragments for Govee per-strip accessory switches (music auto colour, gradient, ...), which are
# settings, not fixtures. Mirrors isGoveeAccessorySwitch in the Designer.
_ACCESSORY_SWITCHES = ("music", "gradient", "diy", "scene", "effect", "segment")


def _is_accessory_switch(entity_id: str) -> bool:
    return entity_id.startswith("switch.") and any(
        word in entity_id for word in _ACCESSORY_SWITCHES
    )


def _brightness(attributes: dict[str, Any]) -> int | None:
    """Live brightness 0-255, or None for a switch or a state without one."""
    value = attributes.get("brightness")
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _rgb_color(attributes: dict[str, Any]) -> list[int] | None:
    """Live RGB from a light, or None when the entity has no color (switches, on/off-only)."""
    value = attributes.get("rgb_color")
    if not isinstance(value, (list, tuple)) or len(value) < 3:
        return None
    try:
        return [int(value[0]), int(value[1]), int(value[2])]
    except (TypeError, ValueError):
        return None


def _light_payload(state: Any) -> dict[str, Any] | None:
    entity_id = state.entity_id
    if not (entity_id.startswith("light.") or entity_id.startswith("switch.")):
        return None
    if _is_accessory_switch(entity_id):
        return None
    attributes: dict[str, Any] = state.attributes or {}
    name = attributes.get("friendly_name")
    if not isinstance(name, str) or not name:
        name = entity_id
    effect_list = attributes.get("effect_list") or []
    return {
        "entity_id": entity_id,
        "name": name,
        "type": "light" if entity_id.startswith("light.") else "switch",
        "effects": [e for e in effect_list if isinstance(e, str)],
        "state": state.state or "unknown",
        "brightness": _brightness(attributes),
        "rgb_color": _rgb_color(attributes),
        "last_changed": state.last_changed.isoformat() if state.last_changed is not None else "",
    }


def _iso(value: Any) -> str | None:
    """A string as-is, a datetime as ISO, anything else (including None) as None."""
    if isinstance(value, str):
        return value or None
    return value.isoformat() if hasattr(value, "isoformat") else None


def _script_payload(state: Any) -> dict[str, Any]:
    """Entity-level script data, the same shape the REST states view produces for script.*."""
    attributes: dict[str, Any] = state.attributes or {}
    return {
        "entity_id": state.entity_id,
        "state": state.state or "off",
        "attributes": {
            "alias": attributes.get("alias"),
            "friendly_name": attributes.get("friendly_name"),
            "last_triggered": _iso(attributes.get("last_triggered")),
            "mode": attributes.get("mode"),
        },
    }


def _read_script_config(hass: HomeAssistant, object_id: str) -> dict[str, Any] | None:
    """Read one script from the YAML file Home Assistant uses for scripts (read-only)."""
    from homeassistant.util.yaml import load_yaml

    try:
        data = load_yaml(hass.config.path("scripts.yaml"))
    except OSError:
        return None
    except Exception as err:  # malformed YAML must not crash the view
        _LOGGER.warning("HACLS could not read scripts.yaml: %s", err)
        return None
    if not isinstance(data, dict):
        return None
    entry = data.get(object_id)
    if not isinstance(entry, dict):
        return None
    result: dict[str, Any] = {}
    if isinstance(entry.get("alias"), str):
        result["alias"] = entry["alias"]
    sequence = entry.get("sequence")
    result["sequence"] = sequence if isinstance(sequence, list) else []
    if isinstance(entry.get("mode"), str):
        result["mode"] = entry["mode"]
    return result


def _hacls_entry(hass: HomeAssistant) -> ConfigEntry | None:
    entries = hass.config_entries.async_entries(DOMAIN)
    return entries[0] if entries else None


def _schedule_service(hass: HomeAssistant) -> ScheduleService | None:
    service = (hass.data.get(DOMAIN) or {}).get(DATA_SCHEDULE)
    return service if isinstance(service, ScheduleService) else None


def _analyze_lock(hass: HomeAssistant) -> asyncio.Lock:
    domain_data = hass.data.setdefault(DOMAIN, {})
    lock = domain_data.get(DATA_ANALYZE_LOCK)
    if not isinstance(lock, asyncio.Lock):
        lock = asyncio.Lock()
        domain_data[DATA_ANALYZE_LOCK] = lock
    return lock


class HaclsAiStatusView(HomeAssistantView):
    url = "/api/hacls/ai/status"
    name = "api:hacls:ai:status"
    requires_auth = True

    async def get(self, request):
        _assert_admin(request)
        try:
            return web.json_response(provider_status(request.app["hass"], request.query.get("entityId")))
        except AssistantError as err:
            return web.json_response({"error": str(err)}, status=err.status)


class HaclsAiSuggestView(HomeAssistantView):
    url = "/api/hacls/ai/suggest"
    name = "api:hacls:ai:suggest"
    requires_auth = True

    async def post(self, request):
        _assert_admin(request)
        try:
            import json
            chunks = bytearray()
            async for chunk in request.content.iter_chunked(1024):
                chunks.extend(chunk)
                if len(chunks) > MAX_BODY:
                    raise AssistantError("Suggestion request is too large.", 413)
            try:
                body = json.loads(chunks)
            except (ValueError, UnicodeDecodeError):
                raise AssistantError("Invalid suggestion JSON.") from None
            result = await async_suggest(request.app["hass"], body, self.context(request))
            return web.json_response(result)
        except AssistantError as err:
            return web.json_response({"error": str(err)}, status=err.status)


class HaclsHealthView(HomeAssistantView):
    """Report that the integration is loaded."""

    url = "/api/hacls/health"
    name = "hacls:health"

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        """Return a small health payload."""
        hass: HomeAssistant = request.app["hass"]
        return self.json(
            {
                "ok": True,
                "integration": DOMAIN,
                "entities": len(hass.states.async_all()),
            }
        )


class HaclsEntitiesView(HomeAssistantView):
    """List lights and switches with the capabilities the Designer needs."""

    url = "/api/hacls/entities"
    name = "hacls:entities"

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        """Return a JSON list of light and switch entities."""
        hass: HomeAssistant = request.app["hass"]
        result: list[dict[str, Any]] = []
        for state in hass.states.async_all():
            payload = _light_payload(state)
            if payload is not None:
                result.append(payload)
            if len(result) >= _MAX_ENTITIES:
                break
        return self.json(result)


class HaclsScriptsView(HomeAssistantView):
    """List scripts with the entity-level data the Designer needs."""

    url = "/api/hacls/scripts"
    name = "hacls:scripts"

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        """Return a JSON list of script entities."""
        hass: HomeAssistant = request.app["hass"]
        result = [
            _script_payload(state)
            for state in hass.states.async_all()
            if state.entity_id.startswith("script.")
        ]
        return self.json(result)


class HaclsScriptConfigView(HomeAssistantView):
    """Return one script's stored config, read from scripts.yaml."""

    url = "/api/hacls/scripts/{object_id}"
    name = "hacls:script_config"

    async def get(self, request: web.Request, object_id: str) -> web.Response:  # noqa: N802
        """Return `{alias, sequence, mode}` for the script, or 404 when it is not stored."""
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        config = await hass.async_add_executor_job(_read_script_config, hass, object_id)
        if config is None:
            raise web.HTTPNotFound(text=f"script '{object_id}' has no stored config")
        return self.json(config)


class HaclsConfigView(HomeAssistantView):
    """Merged settings.json + config entry options."""

    url = "/api/hacls/config"
    name = "hacls:config"
    requires_auth = True

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        settings = await async_load_settings(hass)
        entry = _hacls_entry(hass)
        return self.json(merged_config(settings, entry))

    async def put(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        try:
            body = await request.json()
        except Exception as err:
            raise web.HTTPBadRequest(text="Expected a JSON object") from err
        if not isinstance(body, dict):
            raise web.HTTPBadRequest(text="Expected a JSON object")

        entry = _hacls_entry(hass)
        if entry is None:
            raise web.HTTPServiceUnavailable(text="HACLS is not configured")

        merged_entry = {**(entry.data or {}), **(entry.options or {})}
        access_mode = body.get(CONF_ACCESS_MODE) or merged_entry.get(CONF_ACCESS_MODE) or "lan"
        if not isinstance(access_mode, str):
            access_mode = "lan"

        existing = await async_load_settings(hass)
        try:
            settings = validate_and_build_settings(
                body, access_mode=access_mode, existing=existing
            )
        except SettingsError as err:
            raise web.HTTPBadRequest(text=str(err)) from err

        await async_save_settings(hass, settings)

        # Sync light startup offset into now-playing.
        np = (hass.data.get(DOMAIN) or {}).get(DATA_NOWPLAYING)
        offset = settings.get("lightStartupOffsetSeconds")
        if np is not None and isinstance(offset, (int, float)):
            np.light_startup_offset = float(offset)

        option_updates = entry_options_from_body(body, current=merged_entry)
        if option_updates is not None:
            # Validate topic / access lightly (full cleaners live in config_flow).
            topic = option_updates.get(CONF_MQTT_TOPIC)
            if isinstance(topic, str) and ("+" in topic or "#" in topic or not topic.strip()):
                raise web.HTTPBadRequest(text="Invalid mqtt_play_topic")
            mode = option_updates.get(CONF_ACCESS_MODE)
            if mode == ACCESS_TUNNEL and settings.get("audioServing") not in (None, "off"):
                raise web.HTTPBadRequest(
                    text="audioServing must be off when access_mode is cloudflare_tunnel"
                )
            hass.config_entries.async_update_entry(entry, options=option_updates)

        schedule = _schedule_service(hass)
        if schedule is not None:
            await schedule.async_reload_settings()

        return self.json(merged_config(settings, entry))


class HaclsVisitorTokenView(HomeAssistantView):
    """Mint a new visitor-page token. Old URLs stop working."""

    url = "/api/hacls/visitor/token"
    name = "hacls:visitor_token"
    requires_auth = True

    async def post(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        from .public_access import new_visitor_token

        hass: HomeAssistant = request.app["hass"]
        settings = await async_load_settings(hass)
        settings["visitorPageEnabled"] = True
        settings["visitorToken"] = new_visitor_token()
        await async_save_settings(hass, settings)
        entry = _hacls_entry(hass)
        return self.json(merged_config(settings, entry))


class HaclsNowPlayingView(HomeAssistantView):
    """Live now-playing state from the MQTT play topic (authenticated)."""

    url = "/api/hacls/nowplaying"
    name = "hacls:nowplaying"
    requires_auth = True

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        """Return Docker-compatible camelCase now-playing JSON, including currentPosition."""
        hass: HomeAssistant = request.app["hass"]
        from .nowplaying import NowPlayingService

        service = (hass.data.get(DOMAIN) or {}).get(DATA_NOWPLAYING)
        if not isinstance(service, NowPlayingService):
            raise web.HTTPServiceUnavailable(text="HACLS now-playing is not ready")
        return self.json(service.build_state(include_position=True))


async def _require_visitor_token(hass: HomeAssistant, token: str) -> dict[str, Any]:
    """Load settings and reject missing/disabled/mismatched visitor tokens."""
    settings = await async_load_settings(hass)
    if not visitor_token_ok(settings, token):
        raise web.HTTPNotFound(text="Visitor page is not available")
    return settings


class HaclsPublicNowPlayingView(HomeAssistantView):
    """Public camelCase now-playing, gated by the visitor-page token."""

    url = "/api/hacls/public/{token}/nowplaying"
    name = "hacls:public_nowplaying"
    requires_auth = False

    async def get(self, request: web.Request, token: str) -> web.Response:  # noqa: N802
        hass: HomeAssistant = request.app["hass"]
        from .nowplaying import NowPlayingService
        from .public_access import effective_audio_serving

        settings = await _require_visitor_token(hass, token)
        service = (hass.data.get(DOMAIN) or {}).get(DATA_NOWPLAYING)
        if not isinstance(service, NowPlayingService):
            raise web.HTTPServiceUnavailable(text="HACLS now-playing is not ready")
        payload = service.build_state(include_position=True)
        payload["audioServing"] = effective_audio_serving(
            settings_audio_serving(settings),
            _entry_access_mode(hass),
        )
        return self.json(payload)


async def _read_upload_part(part: Any, *, budget: int) -> bytes:
    """Read one multipart part, aborting once the byte budget is exceeded."""
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await part.read_chunk(_UPLOAD_CHUNK)
        if not chunk:
            break
        total += len(chunk)
        if total > budget:
            raise web.HTTPRequestEntityTooLarge(
                text=f"File size exceeds maximum of {budget // (1024 * 1024)}MB"
            )
        chunks.append(chunk)
    return b"".join(chunks)


class HaclsAnalyzeView(HomeAssistantView):
    """Multipart song analysis → Designer AudioAnalysisResult (authenticated)."""

    url = "/api/hacls/analyze"
    name = "hacls:analyze"
    requires_auth = True

    async def post(self, request: web.Request) -> web.Response:  # noqa: N802
        """Accept multipart field `file` and return camelCase analysis JSON."""
        _assert_admin(request)
        from .audio_analyze import AnalyzeError, analyze_audio_bytes

        hass: HomeAssistant = request.app["hass"]
        lock = _analyze_lock(hass)
        # Synchronous busy flag so concurrent requests get 429 instead of queuing.
        domain_data = hass.data.setdefault(DOMAIN, {})
        if lock.locked() or domain_data.get("_analyze_busy"):
            raise web.HTTPTooManyRequests(text="Song analysis is already running. Try again shortly.")
        domain_data["_analyze_busy"] = True
        try:
            async with lock:
                try:
                    reader = await request.multipart()
                except Exception as err:
                    raise web.HTTPBadRequest(
                        text="Expected a multipart upload with field 'file'."
                    ) from err

                data: bytes | None = None
                filename = "upload.bin"
                while True:
                    part = await reader.next()
                    if part is None:
                        break
                    if part.name != "file":
                        await _read_upload_part(part, budget=MAX_FILE_BYTES)
                        continue
                    filename = Path(part.filename or filename).name or filename
                    data = await _read_upload_part(part, budget=MAX_FILE_BYTES)
                    break

                if data is None:
                    raise web.HTTPBadRequest(text="Missing multipart field 'file'.")

                try:
                    result = await asyncio.wait_for(
                        hass.async_add_executor_job(analyze_audio_bytes, data, filename),
                        timeout=float(MAX_DURATION_SECONDS),
                    )
                except TimeoutError as err:
                    raise web.HTTPRequestTimeout(text="Song analysis timed out.") from err
                except AnalyzeError as err:
                    raise web.HTTPBadRequest(text=str(err)) from err
                except Exception as err:  # noqa: BLE001 — surface unexpected failures cleanly
                    _LOGGER.exception("HACLS analyze failed for %s", filename)
                    raise web.HTTPInternalServerError(text="Song analysis failed.") from err

                return self.json(result)
        finally:
            domain_data["_analyze_busy"] = False


class HaclsLibraryView(HomeAssistantView):
    """List library index."""

    url = "/api/hacls/library"
    name = "hacls:library"
    requires_auth = True

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        hass: HomeAssistant = request.app["hass"]
        return self.json(await async_list_library(hass))


class HaclsLibraryShowView(HomeAssistantView):
    """GET/PUT/DELETE one SavedShow."""

    url = "/api/hacls/library/shows/{show_id}"
    name = "hacls:library_show"
    requires_auth = True

    async def get(self, request: web.Request, show_id: str) -> web.Response:  # noqa: N802
        hass: HomeAssistant = request.app["hass"]
        try:
            show = await async_get_show(hass, show_id)
        except LibraryError as err:
            raise web.HTTPBadRequest(text=str(err)) from err
        if show is None:
            raise web.HTTPNotFound(text=f"Show '{show_id}' not found")
        return self.json(show)

    async def put(self, request: web.Request, show_id: str) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        try:
            body = await request.json()
        except Exception as err:
            raise web.HTTPBadRequest(text="Expected a JSON SavedShow object") from err
        try:
            row = await async_put_show(hass, show_id, body)
        except LibraryError as err:
            raise web.HTTPBadRequest(text=str(err)) from err
        # Reload mappings after optional upsert.
        np = (hass.data.get(DOMAIN) or {}).get(DATA_NOWPLAYING)
        if np is not None:
            await np.async_load_mappings()
        return self.json(row)

    async def delete(self, request: web.Request, show_id: str) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        delete_audio = request.query.get("deleteAudio") in ("1", "true", "yes")
        try:
            existed = await async_delete_show(hass, show_id, delete_audio=delete_audio)
        except LibraryError as err:
            raise web.HTTPBadRequest(text=str(err)) from err
        if not existed:
            raise web.HTTPNotFound(text=f"Show '{show_id}' not found")
        return self.json({"ok": True, "deleted": show_id, "deleteAudio": delete_audio})


class HaclsLibraryAudioView(HomeAssistantView):
    """Authenticated audio upload/download for designer preview."""

    url = "/api/hacls/library/audio/{filename}"
    name = "hacls:library_audio"
    requires_auth = True

    async def get(self, request: web.Request, filename: str) -> web.StreamResponse:  # noqa: N802
        hass: HomeAssistant = request.app["hass"]
        try:
            path = await async_get_audio_path(hass, filename)
        except LibraryError as err:
            raise web.HTTPBadRequest(text=str(err)) from err
        if path is None:
            raise web.HTTPNotFound(text=f"Audio '{filename}' not found")
        return web.FileResponse(path)

    async def put(self, request: web.Request, filename: str) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        content_type = (request.content_type or "").lower()
        data: bytes | None = None
        upload_name = filename

        if "multipart/" in content_type:
            try:
                reader = await request.multipart()
            except Exception as err:
                raise web.HTTPBadRequest(text="Invalid multipart body") from err
            while True:
                part = await reader.next()
                if part is None:
                    break
                if part.name not in ("file", "audio", None):
                    await _read_upload_part(part, budget=MAX_AUDIO_BYTES)
                    continue
                if part.filename:
                    upload_name = Path(part.filename).name or upload_name
                data = await _read_upload_part(part, budget=MAX_AUDIO_BYTES)
                break
        else:
            # Raw body
            chunks: list[bytes] = []
            total = 0
            while True:
                chunk = await request.content.read(_UPLOAD_CHUNK)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_AUDIO_BYTES:
                    raise web.HTTPRequestEntityTooLarge(
                        text=f"Audio exceeds maximum of {MAX_AUDIO_BYTES // (1024 * 1024)}MB"
                    )
                chunks.append(chunk)
            data = b"".join(chunks)

        if not data:
            raise web.HTTPBadRequest(text="Empty audio body")

        # Prefer path filename when valid; multipart may supply a better name.
        name = filename if filename and filename != "{filename}" else upload_name
        if not name or name == "{filename}":
            name = upload_name
        try:
            saved = await async_put_audio(hass, name, data)
        except LibraryError as err:
            if "exceeds maximum" in str(err):
                raise web.HTTPRequestEntityTooLarge(text=str(err)) from err
            raise web.HTTPBadRequest(text=str(err)) from err
        return self.json({"ok": True, "filename": saved, "bytes": len(data)})


class HaclsPublicAudioView(HomeAssistantView):
    """Public audio stream gated by visitor token and audioServing policy."""

    url = "/api/hacls/public/{token}/audio/{filename}"
    name = "hacls:public_audio"
    requires_auth = False

    async def get(self, request: web.Request, token: str, filename: str) -> web.StreamResponse:  # noqa: N802
        hass: HomeAssistant = request.app["hass"]
        settings = await _require_visitor_token(hass, token)
        mode = settings_audio_serving(settings)
        access_mode = _entry_access_mode(hass)
        allowed, reason = audio_allowed(mode, request, access_mode=access_mode)
        if not allowed:
            raise web.HTTPForbidden(text=reason)

        try:
            path = await async_get_audio_path(hass, filename)
        except LibraryError as err:
            raise web.HTTPBadRequest(text=str(err)) from err
        if path is None:
            raise web.HTTPNotFound(text=f"Audio '{filename}' not found")
        # aiohttp FileResponse supports Range / Accept-Ranges.
        return web.FileResponse(path)


class HaclsMappingsView(HomeAssistantView):
    """Read/write song-mappings.json."""

    url = "/api/hacls/mappings"
    name = "hacls:mappings"
    requires_auth = True

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        hass: HomeAssistant = request.app["hass"]
        return self.json(await async_get_mappings(hass))

    async def put(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        try:
            body = await request.json()
        except Exception as err:
            raise web.HTTPBadRequest(text="Expected a JSON array") from err
        try:
            rows = await async_put_mappings(hass, body)
        except LibraryError as err:
            raise web.HTTPBadRequest(text=str(err)) from err
        np = (hass.data.get(DOMAIN) or {}).get(DATA_NOWPLAYING)
        if np is not None:
            await np.async_load_mappings()
        return self.json(rows)


class HaclsScheduleView(HomeAssistantView):
    """GET/PUT schedule.json."""

    url = "/api/hacls/schedule"
    name = "hacls:schedule"
    requires_auth = True

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        hass: HomeAssistant = request.app["hass"]
        service = _schedule_service(hass)
        if service is None:
            raise web.HTTPServiceUnavailable(text="HACLS schedule is not ready")
        data = service.get_schedule()
        snap = service.snapshot()
        settings = await async_load_settings(hass)
        loop_info = await async_ha_loop_status(hass, data, settings)
        return self.json(
            {
                **data,
                "loopMode": data.get("loopMode") or "mqtt_publisher",
                "haLoop": loop_info,
                "status": {
                    "state": snap.state,
                    "window_active": snap.window_active,
                    "current_show_id": snap.current_show_id,
                    "next_show_id": snap.next_show_id,
                    "playlist_index": snap.playlist_index,
                    "ends_at": snap.ends_at,
                },
            }
        )

    async def put(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        service = _schedule_service(hass)
        if service is None:
            raise web.HTTPServiceUnavailable(text="HACLS schedule is not ready")
        try:
            body = await request.json()
        except Exception as err:
            raise web.HTTPBadRequest(text="Expected a JSON object") from err
        try:
            normalized = validate_schedule_body(body)
        except ScheduleError as err:
            raise web.HTTPBadRequest(text=str(err)) from err
        # Pass through non-persisted mode-switch confirm flag.
        if isinstance(body, dict) and body.get("confirmLoopMode"):
            normalized = {**normalized, "confirmLoopMode": True}
        try:
            saved = await service.async_save_schedule(normalized)
        except ScheduleError as err:
            # Mode-switch / dual-fire preconditions → 409.
            raise web.HTTPConflict(text=str(err)) from err
        settings = await async_load_settings(hass)
        return self.json(
            {
                **saved,
                "loopMode": saved.get("loopMode") or "mqtt_publisher",
                "haLoop": await async_ha_loop_status(hass, saved, settings),
            }
        )


class HaclsScheduleStartView(HomeAssistantView):
    """POST start schedule loop."""

    url = "/api/hacls/schedule/start"
    name = "hacls:schedule_start"
    requires_auth = True

    async def post(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        service = _schedule_service(hass)
        if service is None:
            raise web.HTTPServiceUnavailable(text="HACLS schedule is not ready")
        force = False
        if request.can_read_body:
            try:
                body = await request.json()
                if isinstance(body, dict):
                    force = bool(body.get("force"))
            except Exception:  # noqa: BLE001
                force = request.query.get("force") in ("1", "true", "yes")
        else:
            force = request.query.get("force") in ("1", "true", "yes")
        try:
            result = await service.async_start(force=force)
        except ScheduleError as err:
            raise web.HTTPConflict(text=str(err)) from err
        return self.json(result)


class HaclsScheduleStopView(HomeAssistantView):
    """POST stop schedule loop."""

    url = "/api/hacls/schedule/stop"
    name = "hacls:schedule_stop"
    requires_auth = True

    async def post(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        service = _schedule_service(hass)
        if service is None:
            raise web.HTTPServiceUnavailable(text="HACLS schedule is not ready")
        return self.json(await service.async_stop())


class HaclsSchedulePlayView(HomeAssistantView):
    """POST play one library show via MQTT (does not enable the nightly loop)."""

    url = "/api/hacls/schedule/play"
    name = "hacls:schedule_play"
    requires_auth = True

    async def post(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        service = _schedule_service(hass)
        if service is None:
            raise web.HTTPServiceUnavailable(text="HACLS schedule is not ready")
        try:
            body = await request.json()
        except Exception as err:
            raise web.HTTPBadRequest(text="Expected a JSON object with showId") from err
        if not isinstance(body, dict):
            raise web.HTTPBadRequest(text="Expected a JSON object with showId")
        show_id = body.get("showId") or body.get("show_id")
        if not isinstance(show_id, str):
            raise web.HTTPBadRequest(text="showId is required")
        try:
            return self.json(await service.async_play_once(show_id))
        except ScheduleError as err:
            raise web.HTTPBadRequest(text=str(err)) from err


class HaclsHaLoopPreviewView(HomeAssistantView):
    """GET preview of generated HA playlist-loop automation (no writes)."""

    url = "/api/hacls/schedule/ha-loop/preview"
    name = "hacls:schedule_ha_loop_preview"
    requires_auth = True

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        try:
            result = await async_preview(hass, _hacls_entry(hass))
        except HaPlaylistLoopConflict as err:
            raise web.HTTPConflict(text=str(err)) from err
        except HaPlaylistLoopError as err:
            raise web.HTTPBadRequest(text=str(err)) from err
        return self.json(result)


class HaclsHaLoopApplyView(HomeAssistantView):
    """POST apply generated HA playlist-loop automation."""

    url = "/api/hacls/schedule/ha-loop/apply"
    name = "hacls:schedule_ha_loop_apply"
    requires_auth = True

    async def post(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        try:
            body = await request.json()
        except Exception as err:
            raise web.HTTPBadRequest(text="Expected a JSON object") from err
        if not isinstance(body, dict):
            raise web.HTTPBadRequest(text="Expected a JSON object")
        try:
            result = await async_apply(hass, _hacls_entry(hass), body)
        except HaPlaylistLoopConflict as err:
            raise web.HTTPConflict(text=str(err)) from err
        except HaPlaylistLoopError as err:
            raise web.HTTPBadRequest(text=str(err)) from err
        except ScheduleError as err:
            raise web.HTTPConflict(text=str(err)) from err
        return self.json(result)


class HaclsHaLoopBackupsView(HomeAssistantView):
    """GET list of playlist-loop backups (metadata only)."""

    url = "/api/hacls/schedule/ha-loop/backups"
    name = "hacls:schedule_ha_loop_backups"
    requires_auth = True

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        try:
            result = await async_list_backups(hass)
        except HaPlaylistLoopError as err:
            raise web.HTTPBadRequest(text=str(err)) from err
        return self.json(result)


class HaclsHaLoopRestoreView(HomeAssistantView):
    """POST restore playlist-loop automation from a backup."""

    url = "/api/hacls/schedule/ha-loop/restore"
    name = "hacls:schedule_ha_loop_restore"
    requires_auth = True

    async def post(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        try:
            body = await request.json()
        except Exception as err:
            raise web.HTTPBadRequest(text="Expected a JSON object") from err
        if not isinstance(body, dict):
            raise web.HTTPBadRequest(text="Expected a JSON object")
        try:
            result = await async_restore(hass, _hacls_entry(hass), body)
        except HaPlaylistLoopConflict as err:
            raise web.HTTPConflict(text=str(err)) from err
        except HaPlaylistLoopError as err:
            raise web.HTTPBadRequest(text=str(err)) from err
        return self.json(result)


class HaclsPacksView(HomeAssistantView):
    """List bundled house packs."""

    url = "/api/hacls/packs"
    name = "hacls:packs"
    requires_auth = True

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        hass: HomeAssistant = request.app["hass"]
        return self.json({"packs": await async_list_packs(hass)})


class HaclsLegacyDetectView(HomeAssistantView):
    """Read-only scan for a legacy HA Christmas playlist setup."""

    url = "/api/hacls/legacy/detect"
    name = "hacls:legacy_detect"
    requires_auth = True

    async def get(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        return self.json(await async_detect_legacy(hass))


class HaclsLegacyImportView(HomeAssistantView):
    """Import detected legacy songs into HACLS library/schedule storage."""

    url = "/api/hacls/legacy/import"
    name = "hacls:legacy_import"
    requires_auth = True

    async def post(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        hass: HomeAssistant = request.app["hass"]
        body: Any = {}
        if request.can_read_body:
            try:
                parsed = await request.json()
            except Exception as err:
                raise web.HTTPBadRequest(text="Expected a JSON object") from err
            if parsed is None:
                body = {}
            elif not isinstance(parsed, dict):
                raise web.HTTPBadRequest(text="Expected a JSON object")
            else:
                body = parsed
        try:
            result = await async_import_legacy(hass, body)
        except LegacyImportError as err:
            raise web.HTTPBadRequest(text=str(err)) from err
        except Exception as err:  # noqa: BLE001 — unexpected I/O → 500
            _LOGGER.exception("HACLS legacy import failed")
            raise web.HTTPInternalServerError(text="Legacy import failed") from err
        return self.json(result)


async def _read_lyrics_multipart_file(request: web.Request) -> tuple[bytes, str]:
    """Read multipart field ``file`` for Whisper upload; discard other parts."""
    try:
        reader = await request.multipart()
    except Exception as err:
        raise web.HTTPBadRequest(
            text="Expected a multipart upload with field 'file'."
        ) from err

    filename = "upload.bin"
    while True:
        part = await reader.next()
        if part is None:
            break
        if part.name != "file":
            await _read_upload_part(part, budget=MAX_AUDIO_BYTES)
            continue
        filename = Path(part.filename or filename).name or filename
        return await _read_upload_part(part, budget=MAX_AUDIO_BYTES), filename

    raise web.HTTPBadRequest(text="Missing multipart field 'file'.")


class HaclsLyricsFetchView(HomeAssistantView):
    """POST /api/hacls/lyrics/fetch — LRCLIB lookup / auto (no Whisper upload)."""

    url = "/api/hacls/lyrics/fetch"
    name = "hacls:lyrics_fetch"
    requires_auth = True

    async def post(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        from .lyrics_resolve import LyricsResolveError, async_fetch

        hass: HomeAssistant = request.app["hass"]
        try:
            body = await request.json()
        except Exception as err:
            raise web.HTTPBadRequest(text="Expected a JSON object") from err
        if not isinstance(body, dict):
            raise web.HTTPBadRequest(text="Expected a JSON object")
        try:
            return self.json(await async_fetch(hass, body))
        except LyricsResolveError as err:
            raise web.HTTPBadRequest(text=str(err)) from err
        except Exception as err:  # noqa: BLE001
            _LOGGER.exception("HACLS lyrics fetch failed")
            raise web.HTTPInternalServerError(text="Lyrics fetch failed") from err


class HaclsLyricsWhisperView(HomeAssistantView):
    """POST /api/hacls/lyrics/whisper — upload audio, start optional Whisper job."""

    url = "/api/hacls/lyrics/whisper"
    name = "hacls:lyrics_whisper"
    requires_auth = True

    async def post(self, request: web.Request) -> web.Response:  # noqa: N802
        _assert_admin(request)
        from .lyrics_resolve import LyricsResolveError, async_start_whisper_job

        hass: HomeAssistant = request.app["hass"]
        data, filename = await _read_lyrics_multipart_file(request)
        try:
            return self.json(await async_start_whisper_job(hass, data, filename))
        except LyricsResolveError as err:
            raise web.HTTPBadRequest(text=str(err)) from err
        except Exception as err:  # noqa: BLE001
            _LOGGER.exception("HACLS Whisper start failed")
            raise web.HTTPInternalServerError(text="Whisper job failed to start") from err


class HaclsLyricsJobView(HomeAssistantView):
    """GET /api/hacls/lyrics/jobs/{job_id} — Whisper job status / words."""

    url = "/api/hacls/lyrics/jobs/{job_id}"
    name = "hacls:lyrics_job"
    requires_auth = True

    async def get(self, request: web.Request, job_id: str) -> web.Response:  # noqa: N802
        _assert_admin(request)
        from .lyrics_resolve import get_job

        job = get_job(request.app["hass"], job_id)
        if job is None:
            raise web.HTTPNotFound(text="Lyrics job not found")
        return self.json(job)


def async_register_views(hass: HomeAssistant) -> None:
    """Register all HACLS views. Called once per Home Assistant run."""
    for view in (
        HaclsHealthView,
        HaclsAiStatusView,
        HaclsAiSuggestView,
        HaclsEntitiesView,
        HaclsScriptsView,
        HaclsScriptConfigView,
        HaclsConfigView,
        HaclsVisitorTokenView,
        HaclsNowPlayingView,
        HaclsPublicNowPlayingView,
        HaclsAnalyzeView,
        HaclsLibraryView,
        HaclsLibraryShowView,
        HaclsLibraryAudioView,
        HaclsPublicAudioView,
        HaclsMappingsView,
        HaclsScheduleView,
        HaclsScheduleStartView,
        HaclsScheduleStopView,
        HaclsSchedulePlayView,
        HaclsHaLoopPreviewView,
        HaclsHaLoopApplyView,
        HaclsHaLoopBackupsView,
        HaclsHaLoopRestoreView,
        HaclsPacksView,
        HaclsLegacyDetectView,
        HaclsLegacyImportView,
        HaclsLyricsFetchView,
        HaclsLyricsWhisperView,
        HaclsLyricsJobView,
    ):
        hass.http.register_view(view)

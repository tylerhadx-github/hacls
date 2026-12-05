"""Bundled house pack discovery under www/packs/."""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

from homeassistant.core import HomeAssistant

from .const import DEFAULT_HOUSE_PACK_ID

_LOGGER = logging.getLogger(__name__)

_PACKS_DIR = Path(__file__).parent / "www" / "packs"


def packs_dir() -> Path:
    return _PACKS_DIR


def scan_packs_sync(directory: Path | None = None) -> list[dict[str, Any]]:
    """Return pack summaries from www/packs/*/pack.json."""
    root = directory or _PACKS_DIR
    if not root.is_dir():
        return [
            {
                "id": DEFAULT_HOUSE_PACK_ID,
                "name": "Midwest ranch, 2-car garage",
                "version": 1,
                "meshProfile": "ranch_2car",
                "fallback": True,
            }
        ]

    results: list[dict[str, Any]] = []
    for child in sorted(root.iterdir()):
        if not child.is_dir():
            continue
        pack_file = child / "pack.json"
        if not pack_file.is_file():
            continue
        try:
            raw = json.loads(pack_file.read_text(encoding="utf-8"))
        except (OSError, ValueError) as err:
            _LOGGER.warning("HACLS could not read pack %s: %s", pack_file, err)
            continue
        if not isinstance(raw, dict):
            continue
        pack_id = raw.get("id") or child.name
        if not isinstance(pack_id, str) or not pack_id.strip():
            continue
        name = raw.get("name") if isinstance(raw.get("name"), str) else pack_id
        summary: dict[str, Any] = {
            "id": pack_id.strip(),
            "name": name,
            "version": raw.get("version", 1),
        }
        if isinstance(raw.get("meshProfile"), str):
            summary["meshProfile"] = raw["meshProfile"]
        if isinstance(raw.get("garageSideDefault"), str):
            summary["garageSideDefault"] = raw["garageSideDefault"]
        results.append(summary)

    if not results:
        return [
            {
                "id": DEFAULT_HOUSE_PACK_ID,
                "name": "Midwest ranch, 2-car garage",
                "version": 1,
                "meshProfile": "ranch_2car",
                "fallback": True,
            }
        ]
    return results


async def async_list_packs(hass: HomeAssistant) -> list[dict[str, Any]]:
    return await hass.async_add_executor_job(scan_packs_sync)

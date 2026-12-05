# Work record

Identifier: hacls-more-house-packs  
Status: DONE  
Apps: frontend (houseModel3d, housePackService, packs www)  
Branch: feat/0.6.3-legacy-import (ship with or right after 0.6.3)  

## Problem

Operators need more than three house styles to choose from in Settings / Live House.

## Acceptance criteria

- [x] At least **two** new mesh profiles beyond split_level / ranch / two_story_box (e.g. `cape_cod`, `craftsman`).
- [x] Bundled `www/packs/<id>/pack.json` for each new style; listed by `GET /api/hacls/packs` and Settings picker.
- [x] `BUNDLED_HOUSE_PACKS` / `MeshProfileId` updated; `buildHouse` dispatches new profiles.
- [x] Existing saved light `position3d` overrides do not crash when switching packs (missing anchors fall back gracefully as today).
- [x] `HACLS_BUILD=1 yarn build` succeeds; packs copied into integration www if build does that.

## Delivered

- Pack ids: `cape_cod_1car` (`cape_cod`), `craftsman_bungalow` (`craftsman`)
- Packs live under `custom_components/hacls/www/packs/` (discovered by `packs.py`; designer build does not copy packs)
- playlist-player `houseModel3d.ts`: header divergence note only (legacy split-level; HACLS panel owns packs)

## Non-goals

User GLTF marketplace; parametric sliders; community pack CI.

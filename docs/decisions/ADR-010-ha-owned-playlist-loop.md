# ADR-010: HA-owned playlist loop (visible automations)

Status: **Accepted** (2026-12-04)  
Supersedes (directionally): thin 0.6.0 in-integration MQTT schedule as the *long-term* playlist owner  
Related: `docs/delivery/hacls-0.6.0-scope.md` (interim schedule), legacy import 0.6.3

## Context

Operators already run a working nightly show as **Home Assistant** artifacts: per-song automations, `Christmas Playlist Loop`, `input_number` playlist index, sunset on / end-time off. Advanced users expect to open those in the HA UI and edit them.

HACLS 0.6 shipped an **internal** loop (`schedule.json` + Python MQTT publish + `switch.hacls_schedule`). That path does not create a normal, editable HA automation. Legacy import copies playlist metadata into HACLS storage without rewriting HA YAML — correct for safety, incomplete as the end product.

## Decision

**The long-term owner of the nightly playlist loop is Home Assistant**, not an opaque in-process scheduler.

1. HACLS Schedule UI **creates and updates** visible HA automations (and related helpers) that advanced users can edit in Settings → Automations.
2. HACLS remains the **generator / manager**: playlist order, show window, gap, mappings — written into HA with backup/preview where writes are dangerous.
3. The 0.6 `switch.hacls_schedule` MQTT publisher is an **interim** control surface. It must not remain the only way to run the night once the HA-owned loop ships. Dual publish (HA loop + HACLS publisher both on) stays forbidden.
4. Legacy import stays read-mostly toward HA; the new write path is explicit, confirmed, and reversible.

## Consequences

- Feature contracts frozen in `docs/delivery/hacls-ha-owned-playlist-loop.md` (**ARCHITECTURE REVIEWED**, verdict **APPROVE**, version **0.6.5**).
- Writes use HA Automation Config API (UI store), not raw YAML/`.storage` file edits; adopt Christmas Playlist Loop by alias/id when writable.
- `schedule.loopMode`: `mqtt_publisher` (interim) vs `ha_automation` (HA owns the night). In HA mode, `switch.hacls_schedule` enables/disables the HA automation; MQTT publisher must not run.
- Script export for per-song light cues can remain script-based; the **loop** is the automation layer.
- Hand-edits: backup + pre-image SHA; overwrite of drifted configs requires explicit force confirm (no silent clobber).

## Non-goals (this ADR)

- Immediate deletion of `schedule.py` MQTT publisher
- Rewriting every Designer show into a new runtime
- Direct `hass.services` cue firing for all lights (separate exploration)

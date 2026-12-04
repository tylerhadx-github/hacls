---
name: led-light-shows
description: Plan, design, wire, power, and sequence synchronized LED light shows for holiday displays, architectural lighting, and stage productions. Use when selecting addressable pixels vs. AC/DMX fixtures, calculating power budgets and injection points, configuring controllers (Falcon, Kulp, WLED), sequencing in xLights or Vixen, or troubleshooting signal and voltage issues.
---

# LED Light Show Design & Sequencing Skill

Use this guide to plan, build, and program synchronized LED light shows.

## 1. Core Principles of Effective Shows
* **Intentional Timing:** Align sharp flashes, chases, and color changes with musical transients (snares, bass drops, vocal accents) rather than continuous random blinking.
* **Dynamic Contrast:** Alternate between low-energy ambient sections and high-energy peaks so major musical hits stand out.
* **Negative Space ("Less is More"):** Leave zones dark or steady at any given moment so moving effects remain readable and avoid viewer eye fatigue.
* **Restrained Color Palettes:** Limit each song or scene to 2–3 complementary or harmonious colors instead of cycling every color simultaneously.
* **Brightness Management:** Cap overall controller brightness (typically 20%–40% for dense pixel props) to prevent color washout, reduce power draw, and avoid blowing out cameras.
* **Visual Depth:** Layer foreground props (arches, mini-trees), midground elements (roofline, windows), and background focal points (mega-trees, matrices) to build 3D depth.

## 2. Hardware & Protocol Selection
* **Addressable Pixels (WS2811, WS2812B, SK6812):**
  * *Best for:* Custom chasing patterns, individual bulb control, matrices, mega-trees, and detailed holiday displays.
  * *Voltage:* 5V (lower heat, requires frequent power injection) vs. 12V (longer runs before voltage drop, slightly higher power consumption).
* **DMX512 Fixtures (Wash Lights, Moving Heads, Floods):**
  * *Best for:* Stage lighting, architectural washes, and wide-area color fills.
* **Controllers:**
  * *Dedicated Show Controllers:* Falcon (F16V4/F48), Kulp Lights (K16A-B, K32A-B) running Falcon Player (FPP).
  * *Wi-Fi / DIY Controllers:* ESP32 boards running WLED (ideal for smaller props or indoor architectural runs).

## 3. Power & Wiring Checklist
1. **Calculate Current Draw:** Estimate ~0.06A (60mA) per pixel at 100% full white (R+G+B). Multiply total pixels by 0.06A to find peak amperage, and size power supplies with at least 20% headroom.
2. **Plan Power Injection:**
   * *5V Pixels:* Inject power every 50–100 pixels.
   * *12V Pixels:* Inject power every 100–200 pixels (depending on brightness percentage).
3. **Protect Circuits:** Fuse every power injection line and controller output (typically 5A–10A blade fuses) using appropriate wire gauge (18 AWG for pigtails/short runs, 14–16 AWG for longer power injection trunks).
4. **Manage Data Signal:** Keep data wire runs from the controller to the first pixel under 15–20 feet, or use differential receivers / null pixels / F-Amps to prevent flickering.
5. **Ground Reference:** Always tie V- (ground) together across multiple power supplies serving the same data line; never tie V+ (positive) together between separate power supplies.

## 4. Sequencing Workflow (xLights / Vixen)
1. **Layout & Model Mapping:** Import a photo of the house or stage, place 2D/3D prop models accurately, and assign controller ports and universe/channel ranges.
2. **Audio Prep & Timing Tracks:** Load a clean audio file (MP3/WAV) and generate beat, bar, and note-onset timing tracks using Vamp plugins.
3. **Layering Effects:**
   * *Base Layer:* Slow gradients, gentle twinkles, or solid washes to establish mood.
   * *Accent Layer:* High-contrast bars, shockwaves, or staccato flashes triggered on snare hits and chorus drops.
4. **Audio Broadcast (Outdoor Displays):** Pair the show player (FPP) with a low-power FM transmitter on a clear local frequency so viewers can listen in their vehicles.
5. **Field Testing:** View the sequence at night from the actual audience perspective (street, sidewalk, or seating area) to verify sightlines, brightness balance, and timing synchronization.

## 5. Quick Troubleshooting
* **Flickering or Wrong Colors Downstream:** Weak data signal or missing common ground between power supplies. Add a data booster/null pixel or verify V- continuity.
* **Pinkish Tint on Full White:** Voltage drop along the pixel string (red LEDs require less voltage than blue/green). Lower brightness or add a power injection point.
* **Random Resets / Lockups:** Undersized power supply or loose terminal connection causing brownouts during peak white flashes.

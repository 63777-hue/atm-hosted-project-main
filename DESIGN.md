# ATM Terminal — Design System (Option A: Architectural Graphite)

## Visual World
Industrial precision self-service kiosk: matte anodized dark graphite chassis, recessed obsidian display bezel, flat-lit deep-navy terminal screen, crisp tabular numerals, glowing cyan active-FDK keys, emerald hardware readiness LEDs, and a tactile 4-column ISO EPP keypad.

## Color Tokens
- **Chassis surfaces:** `#2b313a` -> `#1d2229` -> `#14181e`, border `#3d4652`
- **Marquee / Console well:** `#12161c` / `#151920`, border `#2c3440`
- **Terminal screen:** `#0d1b2a` -> `#09131e`, border `#1e2d3d`
- **Primary screen ink:** `#f8fafc` (> 14:1 contrast)
- **Secondary screen ink:** `#9cb7d4` (tinted from display hue, > 7:1 contrast)
- **Active FDK / Accent:** `#0284c7` / `#38bdf8`
- **Hardware Ready LED (Card / Cash / Receipt):** `#10b981`
- **Hardware Active / Focus:** `#f59e0b`
- **Destructive / Backspace:** `#dc2626`
- **High-Contrast (AAA) override:** `#000000` screen, `#ffffff` ink & 2px borders, `#ffe600` highlights

## Layout & Ergonomics
- **Desktop (`1280×800`):** Zero vertical scroll across all screens, including Transaction Receipt.
- **Deterministic 4-Row FDK Grid:** Four evenly-spaced physical bezel keys per rail (L0–L3, R0–R3) that never overlap or swap vertical order.
- **Mobile (`≤ 700px`):** Side FDK rails collapse to give full width to `≥ 48px`-tall touch buttons; all utility controls meet `≥ 44×44px`.
- **Typography:** System geometric sans with `font-variant-numeric: tabular-nums` on all currency values, keypad digits, and timestamps; monospace reserved strictly for reference IDs and print receipts.

// Quick-choice amount / range buttons of the deploy panel (settings.amountPresets / rangePresets).
// One parser for both editors (deploy panel ⚙️ Preset and ⚙️ Settings) so they accept the same input.

export const MAX_PRESETS = 4;

/** "0.5 1 2" / "0,5 1 2 sol" -> [0.5, 1, 2] (1..4 positive numbers, kept in typed order, deduped). */
export function parseAmountPresets(t) {
  const parts = String(t).toLowerCase().replace(/sol/g, " ").replace(/(\d),(\d)/g, "$1.$2").trim().split(/[\s,;]+/).filter(Boolean);
  const nums = parts.map((x) => Number(x));
  if (!nums.length || nums.length > MAX_PRESETS || nums.some((n) => !Number.isFinite(n) || n <= 0 || n >= 100_000)) return null;
  return [...new Set(nums)];
}

/**
 * "-30% -50% -70%" / "30 50 70" / "-30%+5" / legacy "30/5" -> [{down:30,up:0}, ...]
 * 1..4 entries, 0 < down < 100, 0 <= up < 1000; identical down+up pairs are deduped.
 */
export function parseRangePresets(t) {
  const parts = String(t).replace(/(\d),(\d)/g, "$1.$2").trim().split(/[\s;]+/).filter(Boolean);
  if (!parts.length || parts.length > MAX_PRESETS) return null;
  const out = [];
  for (const p of parts) {
    const m = p.match(/^-?(\d+(?:\.\d+)?)%?(?:[+/](\d+(?:\.\d+)?)%?)?$/);
    if (!m) return null;
    const down = Number(m[1]), up = Number(m[2] ?? 0);
    if (!(down > 0 && down < 100) || !(up >= 0 && up < 1000)) return null;
    if (!out.some((x) => x.down === down && x.up === up)) out.push({ down, up });
  }
  return out;
}

/** "-30%" or "-30% +5%": the same label in the panel buttons, the preset screen and Settings. */
export const rangePresetLabel = (r) => `-${r.down}%${r.up ? ` +${r.up}%` : ""}`;

/** True when the panel's current range is exactly this preset (down AND up). */
export const isRangePreset = (range, preset) =>
  range?.type === "pct" && range.pct === preset.down && (range.up ?? 0) === (preset.up ?? 0);

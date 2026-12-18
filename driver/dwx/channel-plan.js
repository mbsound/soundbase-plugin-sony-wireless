// Band / group / channel <-> frequency.
//
// A receiver reports and accepts its tuning as band, group and channel
// numbers. Which frequency those mean depends on the receiver family and its
// destination (regional variant). Group 0 holds every channel of a band; the
// other groups are preset subsets.

import { readFileSync } from 'node:fs';

const PLANS = JSON.parse(readFileSync(new URL('../data/channel-plans.json', import.meta.url), 'utf8'));

/** Model code -> channel-plan family. */
const FAMILY = Object.freeze({ 1: 0, 3: 0, 4: 1, 6: 2, 7: 3 });

export const familyOf = (modelCode) => FAMILY[modelCode] ?? null;

/** The plan for a receiver, or null when its model or destination is not in the tables. */
export function planFor(modelCode, destination) {
  const family = familyOf(modelCode);
  if (family == null) return null;
  return PLANS[`${family}:${destination}`] ?? null;
}

export function bandOf(plan, bandCode) {
  return plan?.bands?.[String(bandCode)] ?? null;
}

/** MHz for a band/group/channel, or null. */
export function frequencyOf(plan, bandCode, group, channel) {
  const g = bandOf(plan, bandCode)?.groups?.[String(group)];
  const hit = g?.ch.find((c) => c[0] === channel);
  return hit ? hit[1] / 1000 : null;
}

/** The group name ("00", "01", ...) for display, or null. */
export function groupName(plan, bandCode, group) {
  return bandOf(plan, bandCode)?.groups?.[String(group)]?.name ?? null;
}

/** Frequency range of a band (group 0), in MHz. */
export function bandRange(plan, bandCode) {
  const all = bandOf(plan, bandCode)?.groups?.['0']?.ch;
  if (!all?.length) return null;
  let min = Infinity;
  let max = -Infinity;
  for (const [, khz] of all) {
    min = Math.min(min, khz);
    max = Math.max(max, khz);
  }
  return { min: min / 1000, max: max / 1000 };
}

/**
 * The channel nearest to `mhz` in group 0 of a band: { group: 0, channel, mhz },
 * or null when the band has no channels.
 */
export function nearestChannel(plan, bandCode, mhz) {
  const all = bandOf(plan, bandCode)?.groups?.['0']?.ch;
  if (!all?.length) return null;
  const want = Math.round(mhz * 1000);
  let best = all[0];
  for (const c of all) if (Math.abs(c[1] - want) < Math.abs(best[1] - want)) best = c;
  return { group: 0, channel: best[0], mhz: best[1] / 1000 };
}

/** Every band of a plan: [{ code, name, block }]. */
export function bandsOf(plan) {
  return Object.entries(plan?.bands ?? {}).map(([code, b]) => ({ code: Number(code), name: b.name, block: b.block }));
}

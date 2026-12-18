// Every setting a receiver offers, in one table: how it is shown, which state
// key carries its current value, how that value is read from a status reply,
// and how a new value is written.
//
// The table is built per receiver when it opens, from its model, its channel
// plan and its first status reply, so settings a model does not have are left
// out and option lists match what the unit accepts.

import { readFileSync } from 'node:fs';
import { OP } from './frame.js';
import { LABELS, RF_POWER_MODES } from './status.js';
import { NAME_BYTES, rfPowerSteps, transmitterLimits } from './receiver.js';
import { bandsOf, bandOf, bandRange, nearestChannel, frequencyOf, groupName } from './channel-plan.js';

const TRANSMITTERS = JSON.parse(readFileSync(new URL('../data/transmitters.json', import.meta.url), 'utf8'));
const REGION_CODE = Object.freeze({ japan: 1, 'north-america': 2, europe: 3, china: 4 });
const R03D = 7;

/**
 * What each receiver model has, by model code (1 DWR-R01D, 3 DWR-R02D, 4 DWR-R02DN,
 * 6 DWR-P01DN, 7 DWR-R03D). `band` is 'unit' (one band for the receiver) or 'channel'.
 */
export const TRAITS = Object.freeze({
  1: { band: 'unit', antennas: 2, bandBlock: false, channelLabel: false, codecMode: false, analogOutput: true, unbalancedAtt: false, groundLift: false, antennaPower: true, wordSync: true, qlSensitivity: true, r03dOnly: false },
  3: { band: 'unit', antennas: 2, bandBlock: false, channelLabel: false, codecMode: false, analogOutput: true, unbalancedAtt: true, groundLift: true, antennaPower: true, wordSync: true, qlSensitivity: true, r03dOnly: false },
  4: { band: 'channel', antennas: 2, bandBlock: true, channelLabel: false, codecMode: true, analogOutput: true, unbalancedAtt: false, groundLift: true, antennaPower: true, wordSync: true, qlSensitivity: true, r03dOnly: false },
  6: { band: 'channel', antennas: 2, bandBlock: false, channelLabel: false, codecMode: true, analogOutput: false, unbalancedAtt: false, groundLift: false, antennaPower: false, wordSync: false, qlSensitivity: false, r03dOnly: false },
  7: { band: 'channel', antennas: 4, bandBlock: true, channelLabel: true, codecMode: true, analogOutput: false, unbalancedAtt: false, groundLift: true, antennaPower: true, wordSync: true, qlSensitivity: true, r03dOnly: true },
});
const NO_TRAITS = Object.freeze({ band: 'unit', antennas: 2, bandBlock: false, channelLabel: false, codecMode: false, analogOutput: false, unbalancedAtt: false, groundLift: false, antennaPower: false, wordSync: false, qlSensitivity: false, r03dOnly: false });
export const traitsOf = (modelCode) => TRAITS[modelCode] ?? NO_TRAITS;

/** A refused or malformed write; `status` is the HTTP status the adapter answers with. */
export class SettingError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const bad = (msg) => new SettingError(400, 'bad_request', msg);
const refuse = (msg) => new SettingError(409, 'refused', msg);

export const GROUPS = Object.freeze([
  { id: 'rf', label: 'RF', collapsed: true },
  { id: 'antennas', label: 'Antennas', collapsed: true },
  { id: 'receiver', label: 'Receiver', collapsed: true },
  { id: 'outputs', label: 'Outputs', collapsed: true },
  { id: 'network', label: 'Network', collapsed: true },
  { id: 'transmitter', label: 'Transmitter', collapsed: true },
]);

const fmtMhz = (mhz) => mhz.toFixed(3);
export const powerLabel = (word) => `${RF_POWER_MODES[word >> 12] ?? '?'} (${word & 0x0fff} mW)`;
const powerWord = (meta) => {
  const code = Number(Object.entries(RF_POWER_MODES).find(([, m]) => m === meta.rfPowerMode)?.[0] ?? 0);
  return (code << 12) | meta.rfPowerMw;
};

/** The current preset of a channel, as "GG-CC" (group name, channel number). */
export function presetOf(plan, rx) {
  if (!rx) return '';
  return `${groupName(plan, rx.bandCode, rx.group) ?? String(rx.group).padStart(2, '0')}-${rx.channel}`;
}

export function bandLabel(plan, code) {
  const b = bandOf(plan, code);
  if (!b) return `Band ${code}`;
  const r = bandRange(plan, code);
  return r ? `${b.name} (${fmtMhz(r.min)}–${fmtMhz(r.max)} MHz)` : b.name;
}

/** RF power choices for a receiver: from its linked transmitters' tables, else every table of its region. */
export function rfPowerOptions(status, plan) {
  const words = new Set();
  for (const c of status?.channels ?? []) {
    if (!c.meta?.transmitterType) continue;
    for (const s of rfPowerSteps(c.meta.transmitter, powerWord(c.meta))) words.add(s.value);
  }
  if (!words.size) {
    const region = REGION_CODE[plan?.region];
    for (const t of TRANSMITTERS) if (!region || t.regions.includes(region)) t.rfPower.forEach((w) => words.add(w));
  }
  return [...words].sort((a, b) => (a >> 12) - (b >> 12) || (a & 0xfff) - (b & 0xfff)).map(powerLabel);
}

/** Group names available in a plan, in plan order ("00" first). */
function groupNames(plan) {
  const names = [];
  for (const b of Object.values(plan?.bands ?? {})) {
    for (const g of Object.values(b.groups)) if (!names.includes(g.name)) names.push(g.name);
  }
  return names;
}

function groupIndexByName(plan, bandCode, name) {
  const groups = bandOf(plan, bandCode)?.groups ?? {};
  const hit = Object.entries(groups).find(([, g]) => g.name === name);
  return hit ? Number(hit[0]) : null;
}

function channelsOf(plan, bandCode, group) {
  return bandOf(plan, bandCode)?.groups?.[String(group)]?.ch ?? [];
}

/**
 * Where to tune for a frequency: the current group of the current band if it
 * holds that frequency, else the nearest channel of group 00 in whichever band
 * contains it.
 */
export function tuneTarget(plan, rx, mhz, allowed = null) {
  if (!plan) throw refuse("this receiver's channel plan is not known, so a frequency cannot be set");
  const want = Math.round(mhz * 1000);
  if (rx && (!allowed || allowed.includes(rx.bandCode))) {
    const inGroup = channelsOf(plan, rx.bandCode, rx.group).find((c) => c[1] === want);
    if (inGroup) return { band: rx.bandCode, group: rx.group, number: inGroup[0] };
  }
  // the nearest channel of group 00 among the bands the receiver may use now (clamped, not refused)
  let best = null;
  for (const b of bandsOf(plan)) {
    if (allowed && !allowed.includes(b.code)) continue;
    const hit = nearestChannel(plan, b.code, mhz);
    if (hit && (!best || Math.abs(hit.mhz - mhz) < Math.abs(best.mhz - mhz))) best = { band: b.code, ...hit };
  }
  if (!best) throw refuse('no band of this receiver can be tuned');
  return { band: best.band, group: best.group, number: best.channel };
}

/** Band codes of one band block, in plan order. */
export function bandsInBlock(plan, blockCode) {
  return Object.entries(plan?.bands ?? {}).filter(([, b]) => b.blockCode === blockCode).map(([c]) => Number(c));
}

/**
 * The bands a channel may use right now: those of the unit's band block where
 * the plan knows it, else every band of the plan.
 */
export function allowedBands(plan, common) {
  const inBlock = bandsInBlock(plan, common?.bandBlock);
  return inBlock.length ? inBlock : bandsOf(plan).map((b) => b.code);
}

/** Why the band cannot be changed now, or null. */
export function bandLocked(common, modelCode) {
  if (common?.bandBlock === 3 || common?.bandBlock === 0xff) return 'the receiver has no band block set';
  if (modelCode === R03D && (common?.autoFreqChange === 'Client' || common?.autoFreqChange === 'Host')) return 'the band is locked while Auto Frequency Change is on';
  return null;
}

/**
 * The settings table for one receiver.
 * Each entry: { id, scope, label, group?, access, value, key, read(status, chIndex) -> value, write?(ctx, value, ch) }
 * where ctx = { unit, plan, status } and write resolves to the status read back.
 */
export function buildSettings({ identity, plan, status }) {
  const list = [];
  const common = status?.common ?? {};
  const isR03D = identity?.modelCode === R03D;
  // models with a band per channel; the others tune one band for the whole unit
  const traits = traitsOf(identity?.modelCode);
  const perChannelBand = traits.band === 'channel';
  const add = (s) => list.push({ access: 'readWrite', ...s });
  const dev = (id, label, group, value, key, read, write, extra = {}) => add({ id, scope: 'device', label, group, value, key, read: (st) => read(st.common ?? {}), write, ...extra });
  const chan = (id, label, group, value, key, read, write, extra = {}) =>
    add({ id, scope: 'channel', label, group, value, key, read: (st, i) => read(st.channels[i], st), write, ...extra });
  const enumOf = (options) => ({ type: 'enum', options: options.filter((o) => o != null) });
  const pick = (options, value, what) => {
    const i = typeof value === 'string' ? options.indexOf(value) : -1;
    if (i < 0) throw bad(`${what} must be one of: ${options.filter((o) => o != null).join(', ')}`);
    return i;
  };
  // a number, or text that is one; not null, '' or a boolean (Number() reads those as 0 or 1)
  const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  const byteSetting = (op, labels, what) => async ({ unit }, value, ch = 0) => unit.setByte(op, pick(labels, value, what), ch);
  const meta = (ctx, ch) => {
    const m = ctx.status?.channels?.[ch - 1]?.meta;
    if (!m?.transmitterType) throw refuse(`no transmitter is linked to channel ${ch}`);
    return m;
  };

  // --- unit -----------------------------------------------------------------
  dev('deviceName', 'Receiver Name', undefined, { type: 'string', maxLength: NAME_BYTES }, 'deviceName', (k) => k.receiverName ?? '', async ({ unit }, v) => {
    if (typeof v !== 'string') throw bad('the receiver name is text');
    return unit.setReceiverName(v);
  });

  const blocks = [...new Map(Object.values(plan?.bands ?? {}).map((b) => [b.blockCode, b.block])).entries()];
  if (traits.bandBlock && blocks.length > 1) {
    const names = blocks.map(([, n]) => n);
    dev('bandBlock', 'Band Block', 'rf', enumOf(names), 'x.sony-dwx.bandBlock', (k) => blocks.find(([c]) => c === k.bandBlock)?.[1] ?? '', async ({ unit }, v) =>
      unit.setByte(OP.bandBlock, blocks[pick(names, v, 'the band block')][0]),
    );
  }

  if (plan && !perChannelBand) {
    const codes = bandsOf(plan).map((b) => b.code);
    const labels = codes.map((c) => bandLabel(plan, c));
    dev('band', 'Band', 'rf', enumOf(labels), 'x.sony-dwx.unitBand', (k) => (k.bandCode == null ? '' : bandLabel(plan, k.bandCode)), async ({ unit, status: st }, v) => {
      const why = bandLocked(st?.common, identity?.modelCode);
      if (why) throw refuse(`the band cannot be changed: ${why}`);
      return unit.setByte(OP.bandSelect, codes[pick(labels, v, 'the band')]);
    });
  }

  if (traits.r03dOnly) dev('diversity', 'Diversity', 'antennas', enumOf(LABELS.diversity), 'x.sony-dwx.diversity', (k) => k.diversity ?? '', byteSetting(OP.diversity, LABELS.diversity, 'diversity'));

  // rows go two by two: with Diversity, Diversity | Antenna Power then the attenuations;
  // without it, Antenna Power after them, so A | B share a row
  const antennaPower = () => dev('antennaPower', 'Antenna Power', 'antennas', enumOf(LABELS.antennaPower), 'x.sony-dwx.antennaPower', (k) => k.antennaPower ?? '', byteSetting(OP.antennaPower, LABELS.antennaPower, 'antenna power'));
  if (traits.antennaPower && traits.r03dOnly) antennaPower();

  // Antenna attenuation: the DWR-R03D takes dB on four antennas, the others a 0/5/10 dB code on two
  const attOptions = isR03D ? ['0 dB', '3 dB', '6 dB', '9 dB', '12 dB'] : [...LABELS.antennaAtt];
  const attRaw = (label) => (isR03D ? Number.parseInt(label, 10) : LABELS.antennaAtt.indexOf(label));
  const attLabel = (raw) => (isR03D ? (raw <= 12 && raw % 3 === 0 ? `${raw} dB` : '') : LABELS.antennaAtt[raw] ?? '');
  const antennas = ['A', 'B', 'C', 'D'].slice(0, traits.antennas);
  antennas.forEach((name, i) => {
    const extra = i >= 2 && traits.r03dOnly ? { visibleWhen: { property: 'diversity', in: ['4 Antennas'] } } : {};
    dev(`antennaAtt${name}`, `Antenna ${name} Attenuation`, 'antennas', enumOf(attOptions), `x.sony-dwx.antennaAtt${name}`, (k) => attLabel(k.antennaAtt?.[i]), async ({ unit, status: st }, v) => {
      pick(attOptions, v, `antenna ${name} attenuation`);
      const now = [...(st?.common?.antennaAtt ?? [0, 0, 0, 0])].map((r) => (r === 0xff ? 0 : r));
      now[i] = attRaw(v);
      return isR03D ? unit.write(OP.antennaAttV2, now.slice(0, 4)) : unit.write(OP.antennaAtt, now.slice(0, 2));
    }, extra);
  });
  if (traits.antennaPower && !traits.r03dOnly) antennaPower();

  if (traits.qlSensitivity) dev('qlSensitivity', 'QL Sensitivity', 'receiver', enumOf(LABELS.qlSensitivity), 'x.sony-dwx.qlSensitivity', (k) => k.qlSensitivity ?? '', byteSetting(OP.qlSensitivity, LABELS.qlSensitivity, 'QL sensitivity'));
  if (traits.wordSync) dev('wordSync', 'Word Sync', 'receiver', enumOf(LABELS.wordSync), 'x.sony-dwx.wordSync', (k) => k.wordSync ?? '', byteSetting(OP.wordSync, LABELS.wordSync, 'word sync'));
  dev('delayAdjust', 'Delay Adjust', 'receiver', { type: 'boolean' }, 'x.sony-dwx.delayAdjust', (k) => k.delayAdjust === true, async ({ unit }, v) => {
    if (typeof v !== 'boolean') throw bad('delay adjust takes true or false');
    return unit.setByte(OP.delayAdjust, v ? 1 : 0);
  });
  if (traits.r03dOnly) dev('settingLock', 'Setting Lock', 'receiver', enumOf(LABELS.settingLock), 'x.sony-dwx.settingLock', (k) => k.settingLock ?? '', byteSetting(OP.settingLock, LABELS.settingLock, 'the setting lock'));

  if (traits.r03dOnly) dev('monitoringMode', 'Monitoring Mode', 'outputs', enumOf(LABELS.monitoringMode), 'x.sony-dwx.monitoringMode', (k) => k.monitoringMode ?? '', byteSetting(OP.monitoringMode, LABELS.monitoringMode, 'the monitoring mode'));
  if (traits.r03dOnly) dev('suboutSelect', 'Sub Out', 'outputs', enumOf(LABELS.suboutSelect), 'x.sony-dwx.suboutSelect', (k) => k.suboutSelect ?? '', byteSetting(OP.suboutSelect, LABELS.suboutSelect, 'the sub out'));
  if (traits.r03dOnly) dev('outputSwap', 'Output Swap', 'outputs', enumOf(LABELS.onOff), 'x.sony-dwx.outputSwap', (k) => k.outputSwap ?? '', byteSetting(OP.outputSwap, LABELS.onOff, 'output swap'));

  // set on the receiver itself; shown for reference
  const ro = (id, label, key, read) => add({ id, scope: 'device', label, group: 'network', access: 'readOnly', value: { type: 'string' }, key, read: (st) => read(st.common ?? {}) });
  ro('ipAddress', 'IP Address', 'x.sony-dwx.ipAddress', (k) => k.ipAddress ?? '');
  ro('ipMode', 'IP Mode', 'x.sony-dwx.ipMode', (k) => k.ipMode ?? '');
  if (traits.r03dOnly) ro('networkMode', 'Network Mode', 'x.sony-dwx.networkMode', (k) => k.networkMode ?? '');

  // --- channel --------------------------------------------------------------
  const ranges = bandsOf(plan).map((b) => bandRange(plan, b.code)).filter(Boolean);
  const fMin = ranges.length ? Math.min(...ranges.map((r) => r.min)) : 470;
  const fMax = ranges.length ? Math.max(...ranges.map((r) => r.max)) : 714;
  chan('frequency', 'Frequency', undefined, { type: 'number', min: fMin, max: fMax, step: 0.125, unit: 'MHz' }, 'frequency', (c) => (c.rx ? frequencyOf(plan, c.rx.bandCode, c.rx.group, c.rx.channel) ?? 0 : 0), async ({ unit, status: st }, v, ch) => {
    const n = num(v);
    if (!Number.isFinite(n)) throw bad('the frequency is a number in MHz');
    const rx = st?.channels?.[ch - 1]?.rx;
    let allowed = perChannelBand ? allowedBands(plan, st?.common) : st?.common?.bandCode != null ? [st.common.bandCode] : null;
    // while the band is locked a frequency stays in the band the channel is on
    if (perChannelBand && rx && bandLocked(st?.common, identity?.modelCode)) allowed = [rx.bandCode];
    return unit.setGroupChannel(ch, tuneTarget(plan, rx, n, allowed));
  });
  // Frequency first, then the label, so Preset sits under Frequency in the two-column panel
  if (traits.channelLabel) {
    chan('channelName', 'Channel Label', undefined, { type: 'string', maxLength: NAME_BYTES }, 'channelName', (c) => c.rx?.label ?? '', async ({ unit }, v, ch) => {
      if (typeof v !== 'string') throw bad('the channel label is text');
      return unit.setChannelLabel(ch, v);
    });
  } else {
    // no receiver channel label on this model: a channel is named by its transmitter
    chan('channelName', 'Transmitter Name', undefined, { type: 'string', maxLength: NAME_BYTES }, 'channelName', (c) => ((c.meta?.transmitterType ?? 0) !== 0 ? c.meta.txName : c.rm.txName), async (ctx, v, ch) => {
      meta(ctx, ch);
      if (typeof v !== 'string') throw bad('the transmitter name is text');
      return ctx.unit.setTxName(ch, v);
    });
  }

  add({ id: 'preset', scope: 'channel', label: 'Preset', access: 'readOnly', value: { type: 'string' }, key: 'x.sony-dwx.groupChannel', read: (st, i) => presetOf(plan, st.channels[i].rx) });

  // Band, beside Preset. Per channel on the DWR-R02DN, P01DN and R03D, limited to the bands of the
  // unit's band block (one Band row per block, shown while that block is selected); on the
  // DWR-R01D and R02D one band for the whole unit, on the Device tab.
  if (plan && perChannelBand) {
    const blockList = [...new Map(Object.values(plan.bands).map((b) => [b.blockCode, b.block])).entries()];
    for (const [blockCode, blockName] of blockList) {
      const codes = bandsInBlock(plan, blockCode);
      const labels = codes.map((c) => bandLabel(plan, c));
      const extra = blockList.length > 1 ? { visibleWhen: { property: 'bandBlock', in: [blockName] } } : {};
      chan(blockList.length > 1 ? `band${blockCode}` : 'band', 'Band', undefined, enumOf(labels), 'x.sony-dwx.band', (c) => (c.rx ? bandLabel(plan, c.rx.bandCode) : ''), async ({ unit, status: st }, v, ch) => {
        const code = codes[pick(labels, v, 'the band')];
        const why = bandLocked(st?.common, identity?.modelCode);
        if (why) throw refuse(`the band cannot be changed: ${why}`);
        if (st?.common && st.common.bandBlock !== blockCode) throw refuse(`${bandOf(plan, code)?.name ?? code} is not in the selected band block`);
        return unit.setByte(OP.bandSelect, code, ch);
      }, extra);
    }
  }

  if (plan) {

    const names = groupNames(plan);
    chan('group', 'Group', 'rf', enumOf(names), 'x.sony-dwx.group', (c) => (c.rx ? groupName(plan, c.rx.bandCode, c.rx.group) ?? '' : ''), async ({ unit, status: st }, v, ch) => {
      pick(names, v, 'the group');
      const rx = st?.channels?.[ch - 1]?.rx;
      if (!rx) throw refuse('the channel is not reporting its tuning');
      const g = groupIndexByName(plan, rx.bandCode, v);
      if (g == null) throw refuse(`group ${v} does not exist in band ${bandOf(plan, rx.bandCode)?.name ?? rx.bandCode}`);
      const here = frequencyOf(plan, rx.bandCode, rx.group, rx.channel) ?? 0;
      const list = channelsOf(plan, rx.bandCode, g);
      if (!list.length) throw refuse(`group ${v} has no channels in band ${bandOf(plan, rx.bandCode)?.name ?? rx.bandCode}`);
      const best = list.reduce((a, c) => (Math.abs(c[1] / 1000 - here) < Math.abs(a[1] / 1000 - here) ? c : a), list[0]);
      return unit.setGroupChannel(ch, { band: rx.bandCode, group: g, number: best[0] });
    });

    let maxCh = 0;
    for (const b of Object.values(plan.bands)) for (const g of Object.values(b.groups)) for (const c of g.ch) maxCh = Math.max(maxCh, c[0]);
    chan('presetChannel', 'Channel', 'rf', { type: 'number', min: 0, max: maxCh, step: 1 }, 'x.sony-dwx.presetChannel', (c) => c.rx?.channel ?? 0, async ({ unit, status: st }, v, ch) => {
      const n = Math.round(num(v));
      if (!Number.isFinite(n)) throw bad('the channel is a number');
      const rx = st?.channels?.[ch - 1]?.rx;
      if (!rx) throw refuse('the channel is not reporting its tuning');
      const list = channelsOf(plan, rx.bandCode, rx.group);
      if (!list.length) throw refuse('the current group has no channels');
      const best = list.reduce((a, c) => (Math.abs(c[0] - n) < Math.abs(a[0] - n) ? c : a), list[0]);
      return unit.setGroupChannel(ch, { band: rx.bandCode, group: rx.group, number: best[0] });
    });
  }

  if (traits.codecMode) chan('codecMode', 'Codec Mode', 'receiver', enumOf(LABELS.codecMode), 'x.sony-dwx.codecMode', (c) => c.rx?.codecMode ?? '', byteSetting(OP.codecMode, LABELS.codecMode, 'the codec mode'));
  chan('rfRemote', 'Cross Remote', 'receiver', { type: 'boolean' }, 'x.sony-dwx.rfRemote', (c) => c.rm.rfRemote === 'On' || c.rm.rfRemote === 'Pairing', async ({ unit }, v, ch) => {
    if (typeof v !== 'boolean') throw bad('Cross Remote takes true or false');
    return unit.setByte(OP.rfRemote, v ? 1 : 0, ch);
  });

  if (traits.analogOutput) chan('outputLevel', 'Analog Output', 'outputs', enumOf(LABELS.outputLevel), 'x.sony-dwx.outputLevel', (c) => c.rx?.outputLevel ?? '', byteSetting(OP.outputLevel, LABELS.outputLevel, 'the analog output'));
  if (traits.unbalancedAtt) chan('unbalancedAtt', 'Unbalanced Output Attenuation', 'outputs', enumOf(LABELS.unbalancedAtt), 'x.sony-dwx.unbalancedAtt', (c) => c.rx?.unbalancedAtt ?? '', byteSetting(OP.unbalancedAtt, LABELS.unbalancedAtt, 'the unbalanced output attenuation'));
  if (traits.groundLift) chan('groundLift', 'Ground Lift', 'outputs', enumOf(LABELS.groundLift), 'x.sony-dwx.groundLift', (c) => c.rx?.groundLift ?? '', byteSetting(OP.groundLift, LABELS.groundLift, 'ground lift'));

  // --- the linked transmitter -----------------------------------------------
  const linked = (c) => (c.meta?.transmitterType ?? 0) !== 0;
  if (traits.channelLabel) chan('txName', 'Transmitter Name', 'transmitter', { type: 'string', maxLength: NAME_BYTES }, 'x.sony-dwx.txName', (c) => (linked(c) ? c.meta.txName : c.rm.txName), async (ctx, v, ch) => {
    meta(ctx, ch);
    if (typeof v !== 'string') throw bad('the transmitter name is text');
    return ctx.unit.setTxName(ch, v);
  });
  const powers = rfPowerOptions(status, plan);
  chan('txPower', 'RF Power', 'transmitter', enumOf(powers), 'x.sony-dwx.txPowerMode', (c) => (linked(c) && c.meta.rfPowerMode ? `${c.meta.rfPowerMode} (${c.meta.rfPowerMw} mW)` : ''), async (ctx, v, ch) => {
    const m = meta(ctx, ch);
    const mode = String(v ?? '').split(' ')[0];
    if (!['Low', 'Mid', 'High', 'Mid+'].includes(mode)) throw bad(`RF power must be one of: ${powers.join(', ')}`);
    const step = rfPowerSteps(m.transmitter, powerWord(m)).find((s) => s.label.startsWith(`${mode} `));
    if (!step) throw refuse(`the ${m.transmitter ?? 'transmitter'} has no ${mode} power setting`);
    return ctx.unit.setTxRfPower(ch, step.value);
  });
  const inputs = LABELS.inputLevel.filter((x) => x != null);
  chan('txInput', 'Input Level', 'transmitter', enumOf(inputs), 'x.sony-dwx.txInput', (c) => (linked(c) ? c.meta.inputLevel ?? '' : ''), async (ctx, v, ch) => {
    meta(ctx, ch);
    return ctx.unit.setByte(OP.txMicLine, pick(LABELS.inputLevel, v, 'the input level'), ch);
  });
  chan('txAtt', 'Input Attenuation', 'transmitter', { type: 'number', min: 0, max: 48, step: 3, unit: 'dB' }, 'x.sony-dwx.txAtt', (c) => (linked(c) ? c.meta.att : 0), async (ctx, v, ch) => {
    const m = meta(ctx, ch);
    const n = num(v);
    if (!Number.isFinite(n)) throw bad('the attenuation is a number in dB');
    const lim = transmitterLimits(m.transmitter)?.att ?? { min: 0, max: 48, step: 3 };
    return ctx.unit.setByte(OP.txAtt, Math.min(lim.max, Math.max(lim.min, Math.round(n / lim.step) * lim.step)), ch);
  });
  chan('txPhantom', 'Phantom Power', 'transmitter', { type: 'boolean' }, 'x.sony-dwx.txPhantom', (c) => linked(c) && c.meta.phantom === 'On', async (ctx, v, ch) => {
    const m = meta(ctx, ch);
    if (typeof v !== 'boolean') throw bad('phantom power takes true or false');
    if (!transmitterLimits(m.transmitter)?.phantom) throw refuse(`the ${m.transmitter ?? 'transmitter'} has no phantom power`);
    return ctx.unit.setByte(OP.txPhantom, v ? 2 : 1, ch);
  });
  chan('txSleep', 'Transmitter Sleep', 'transmitter', { type: 'boolean' }, 'x.sony-dwx.txSleep', (c) => linked(c) && c.meta.powerSave === 'Sleep', async (ctx, v, ch) => {
    meta(ctx, ch);
    if (typeof v !== 'boolean') throw bad('sleep takes true or false');
    return ctx.unit.setByte(OP.txPowerSave, v ? 3 : 1, ch);
  });

  return list;
}

/** The property descriptors the host shows, from a settings table. */
export function toProperties(settings) {
  return settings.map((s) => {
    const p = { id: s.id, scope: s.scope, access: s.access, label: s.label, value: s.value, stateBinding: { key: s.key } };
    if (s.group) p.group = s.group;
    if (s.visibleWhen) p.visibleWhen = s.visibleWhen;
    return p;
  });
}

/** Every setting's current value, reported on its state key. */
export function reportSettings(onState, settings, status, channels) {
  const seen = new Set();
  for (const s of settings) {
    if (seen.has(s.key)) continue;
    seen.add(s.key);
    if (s.scope === 'device') {
      if (status.common) onState(s.key, s.read(status));
    } else {
      onState(s.key, { channels: Object.fromEntries(Array.from({ length: channels }, (_, i) => [i + 1, s.read(status, i)])) });
    }
  }
}

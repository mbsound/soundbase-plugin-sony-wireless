// The receiver's status reply (read 0x10), turned into plain objects.
//
// The reply is one common block for the unit, then three blocks per channel:
// receiver (rx), Cross Remote link (rm) and transmitter metadata (meta).
//
//   V4: [commonLen, rxLen, rmLen, metaLen] header, then the blocks at those sizes
//   V3: 400 bytes, common 134, then per channel rx 63, rm 26, meta 44
//   V2: 280 bytes, common 52,  then per channel rx 44, rm 26, meta 44
//
// Field offsets below are for the current (V4) blocks. Older rx and common
// blocks are first rearranged into the V4 layout (normalizeRx, normalizeCommon);
// fields an older block does not carry come out as "not reported" (0xFF, or an
// empty label), and `missing` lists them.

import { decodeText } from './frame.js';

export const CHANNELS = 2;

export const V4_SIZES = Object.freeze({ common: 0x86, rx: 0x40, rm: 0x1a, meta: 0x2c });
const V3 = Object.freeze({ total: 400, common: 0x86, rx: 0x3f, rm: 0x1a, meta: 0x2c });
const V2 = Object.freeze({ total: 280, common: 0x34, rx: 0x2c, rm: 0x1a, meta: 0x2c });

// Value lists, indexed by the raw byte. A raw value outside the list reads as null.
export const LABELS = Object.freeze({
  wordSync: ['Auto', 'Internal', 'External'],
  antennaAtt: ['0 dB', '5 dB', '10 dB'],
  antennaPower: ['Off', '9 V', '12 V'],
  qlSensitivity: ['High', 'Mid', 'Low'],
  diversity: ['2 Antennas', '4 Antennas'],
  monitoringMode: ['1/2', '1+2', 'IP Solo', 'IP Mix'],
  suboutSelect: ['AES/EBU', 'Analog'],
  onOff: ['Off', 'On'],
  settingLock: ['Unlocked', 'Locked'],
  networkMode: ['Switched', 'Redundant', 'Separate'],
  ipMode: ['Auto', 'Manual'],
  autoFreqChange: ['Off', 'Client', 'Host'],
  autoFreqChangeStatus: ['Off', 'Searching', 'Detected', 'Host'],
  outputLevel: ['Mic', 'Line'],
  unbalancedAtt: ['0 dB', '3 dB', '6 dB', '9 dB', '12 dB', '15 dB', '18 dB', '21 dB'],
  groundLift: ['Ground', 'Lift'],
  codecMode: ['Mode 1 – Backwards Compatibility', 'Mode 2 – Low Latency', 'Mode 3 – Interference-Hardened', 'Mode 4 – High Definition'],
  // 1-based lists: index 0 is unused
  scanMode: [null, 'Clear Scan', 'Active Scan', 'Spectrum Scan', 'Stopped'],
  diversityBranch: [null, 'A', 'B', 'C', 'D'],
  encryption: [null, 'Off', 'Password', 'Secure Key', 'AES-256'],
  inputLevel: [null, 'Mic', 'Line +4 dBu', 'Line −20 dBu', 'AES3'],
  phantom: [null, 'Off', 'On'],
  powerSave: [null, 'Active', null, 'Sleep'],
  samplingRate: [null, '48 kHz', '96 kHz', '32 kHz', '44.1 kHz'],
  rfRemote: ['Off', 'On', 'Pairing'],
  linkMode: ['Searching', 'ST', 'NT'],
  batteryDisplay: ['Icon', 'Percent', 'Remaining Time'],
  transmitter: [
    null, 'DWT-B01', 'DWT-P01', 'DWT-B01', 'DWT-P01', 'DWM-01', 'DWM-02', 'DWT-B01N', 'DWM-02N',
    'DWM-03N', 'DWT-P01N', 'DWT-B03R', 'DWT-B30', 'DWT-P30', 'DWM-30',
  ],
});

export const RF_POWER_MODES = Object.freeze({ 1: 'Low', 2: 'Mid', 4: 'High', 8: 'Mid+' });

export const label = (list, raw) => LABELS[list][raw] ?? null;

/** RSSI arrives in dBµV (emf); SoundBase meters take dBm. */
export const rssiToDbm = (raw) => raw - 113;

/** Audio level arrives as dB below full scale (0 = full scale). */
export const afToDb = (raw) => -Math.abs((raw << 24) >> 24) || 0;

/**
 * Link quality (QL) as 0..100: below 4540 the link is unusable, 4540..5039
 * climbs through the scale, 5040 and above is full.
 */
export function qlPercent(ql) {
  // height of a 14-step bar
  let empty;
  if (ql >= 5040) empty = 0;
  else if (ql === 5039) empty = 2;
  else if (ql >= 4940) empty = Math.trunc(14 - ((ql - 4940) * (2 / 49) + 6));
  else if (ql >= 4540) empty = Math.trunc(14 - ((ql - 4540) / 133 + 3));
  else empty = 14;
  return Math.round(((14 - empty) / 14) * 100);
}

/** Battery steps: 0 = full .. 20 = empty; anything above 20 means no reading. */
export const batteryPercent = (raw) => {
  const step = raw & 0x1f;
  return step <= 20 ? (20 - step) * 5 : null;
};

const ipv4 = (b, at) => (b[at] === 0xff && b[at + 3] === 0xff ? null : `${b[at]}.${b[at + 1]}.${b[at + 2]}.${b[at + 3]}`);
const text = (b, at, width) => decodeText(b.subarray(at, at + width));
const u16 = (b, at) => b.readUInt16BE(at);

export function parseCommon(b) {
  return {
    alert: b[0x00],
    error: b[0x01],
    wordSync: label('wordSync', b[0x02] & 0x0f),
    antennaPower: label('antennaPower', b[0x05]),
    bandCode: b[0x06],
    receiverName: text(b, 0x08, 16),
    maskedAlert: b[0x2c],
    bandBlock: b[0x2d],
    powerSwitch: b[0x2e],
    qlSensitivity: label('qlSensitivity', b[0x2f]),
    delayAdjust: b[0x07] === 0xff ? null : b[0x07] === 1,
    wordSyncLocked: (b[0x02] & 0xf0) === 0x10,
    antennaAtt: [b[0x50], b[0x51], b[0x52], b[0x53]],
    diversity: label('diversity', b[0x54]),
    monitoringMode: label('monitoringMode', b[0x55]),
    suboutSelect: label('suboutSelect', b[0x56]),
    outputSwap: label('onOff', b[0x57]),
    settingLock: label('settingLock', b[0x58]),
    networkMode: label('networkMode', b[0x59]),
    ipMode: label('ipMode', b[0x5a]),
    ipAddress: ipv4(b, 0x5b),
    autoFreqChange: label('autoFreqChange', b[0x75]),
  };
}

/** The receiver-channel alert byte. */
export function rxAlerts(byte) {
  return {
    afPeak: (byte & 0x01) !== 0,
    batteryLow: (byte & 0x02) !== 0,
    rfLow: (byte & 0x04) !== 0,
    qlLow: (byte & 0x08) !== 0,
    encryptionMismatch: (byte & 0x10) !== 0,
    rfOver: (byte & 0x20) !== 0,
    codecMismatch: (byte & 0x40) !== 0,
  };
}

export function parseRx(b) {
  return {
    alerts: rxAlerts(b[0x00]),
    alert: b[0x00],
    error: b[0x01],
    scanMode: label('scanMode', b[0x02]),
    diversityBranch: label('diversityBranch', b[0x03]),
    rssiSelected: b[0x04],
    rssi: [b[0x05], b[0x06], b[0x07], b[0x08]],
    ql: u16(b, 0x09),
    afLevel: b[0x0b],
    group: b[0x0c],
    channel: u16(b, 0x0d),
    encryption: label('encryption', b[0x0f]),
    outputLevel: label('outputLevel', b[0x18]),
    afPeak: b[0x19],
    rmuAddress: ipv4(b, 0x24),
    unbalancedAtt: label('unbalancedAtt', b[0x28]),
    groundLift: label('groundLift', b[0x29]),
    maskedAlert: b[0x2a],
    codecMode: label('codecMode', b[0x2b]),
    bandCode: b[0x2c],
    afOutput: b[0x2d],
    mainOutLevel: b[0x2e],
    autoFreqChangeStatus: label('autoFreqChangeStatus', b[0x2f]),
    label: text(b, 0x30, 16),
  };
}

export function parseRm(b) {
  return {
    linkMode: label('linkMode', b[0x00] >> 4),
    lqi: b[0x01],
    rfRemote: label('rfRemote', b[0x02]),
    version: b[0x03],
    txName: text(b, 0x05, 16),
    batteryPercent: batteryPercent(b[0x15]),
    batteryVolts: `${b[0x16]}.${b[0x17]}`,
    txVersion: b[0x18],
    rmuVersion: b[0x19],
  };
}

export function parseMeta(b) {
  const power = u16(b, 0x28);
  return {
    inputLevel: label('inputLevel', b[0x00] >> 4),
    batteryPercent: batteryPercent(b[0x01]),
    batteryVolts: `${b[0x02]}.${b[0x03]}`,
    lowCutHz: b[0x04] * 4,
    timeHours: b[0x05],
    timeMinutes: b[0x06],
    att: b[0x07],
    batteryType: (b[0x08] >> 3) & 0x07,
    transmitterType: b[0x09],
    transmitter: label('transmitter', b[0x09]),
    batteryAlarmMinutes: b[0x0a],
    encryption: label('encryption', b[0x0b] & 0x0f),
    phantom: label('phantom', b[0x0b] >> 4),
    samplingRate: label('samplingRate', b[0x0c]),
    delaySamples: u16(b, 0x0d),
    batteryDisplay: label('batteryDisplay', b[0x0f] >> 6),
    txName: text(b, 0x10, 16),
    firmware: text(b, 0x20, 4),
    codecVersion: text(b, 0x24, 4),
    rfPowerMode: RF_POWER_MODES[power >> 12] ?? null,
    rfPowerMw: power & 0x0fff,
    powerSave: label('powerSave', b[0x2a]),
  };
}

/** Parse a whole status payload. Throws on a size it does not recognise. */
export function parseStatus(payload) {
  const p = Buffer.from(payload);
  if (p.length >= 4) {
    const [common, rx, rm, meta] = p;
    if (common === V4_SIZES.common && rx === V4_SIZES.rx && p.length === 4 + common + CHANNELS * (rx + rm + meta)) {
      return walk(p.subarray(4), { common, rx, rm, meta }, 4);
    }
  }
  if (p.length === V3.total) return walk(p, V3, 3);
  if (p.length === V2.total) return walk(p, V2, 2);
  throw new RangeError(`a ${p.length}-byte status reply is not a format this plugin reads`);
}

// [from, to, length] runs copying a V2 rx block (44 bytes) into the V4 layout.
const V2_RX_RUNS = Object.freeze([
  [0x00, 0x00, 7], // alerts, error, scan mode, diversity branch, RSSI selection, RSSI A and B
  [0x07, 0x09, 7], // QL, AF level, group, channel, encryption
  [0x0e, 0x10, 8], // password
  [0x16, 0x18, 8], // output level, AF peak, RSSI holds for diversity, A and B
  [0x1e, 0x24, 4], // RMU address
  [0x22, 0x28, 6], // unbalanced attenuation, ground lift, masked alert, codec mode, band, AF output
]);

/** Any rx block, as a V4 rx block. Fields the source lacks are 0xFF (label: empty). */
export function normalizeRx(block) {
  const b = Buffer.from(block);
  if (b.length >= V4_SIZES.rx) return b.subarray(0, V4_SIZES.rx);
  const out = Buffer.alloc(V4_SIZES.rx, 0xff);
  out.fill(0x20, 0x30); // the channel label: older blocks have none
  if (b.length === V3.rx) {
    b.copy(out, 0, 0, 0x30);
    return out;
  }
  if (b.length === V2.rx) {
    for (const [from, to, n] of V2_RX_RUNS) b.copy(out, to, from, from + n);
    return out;
  }
  throw new RangeError(`a ${b.length}-byte receiver block is not a format this plugin reads`);
}

/** Any common block, as a V4 common block. */
export function normalizeCommon(block) {
  const b = Buffer.from(block);
  if (b.length >= V4_SIZES.common) return b.subarray(0, V4_SIZES.common);
  if (b.length !== V2.common) throw new RangeError(`a ${b.length}-byte common block is not a format this plugin reads`);
  const out = Buffer.alloc(V4_SIZES.common, 0xff);
  b.copy(out, 0, 0, V2.common);
  out.fill(0xff, 0x30, 0x34); // no Dante ID
  out[0x50] = b[0x03]; // antenna attenuation A and B
  out[0x51] = b[0x04];
  return out;
}

/** What an older format does not report, for the card to say so. */
export function missingFields(version) {
  if (version >= 4) return [];
  const out = ['channel label'];
  if (version <= 2) out.push('antennas C and D', 'main output level', 'auto frequency change', 'network settings', 'Dante');
  return out;
}

function walk(p, sizes, version) {
  let at = 0;
  const take = (n) => {
    const out = p.subarray(at, at + n);
    at += n;
    return out;
  };
  const commonBlock = normalizeCommon(take(sizes.common));
  const channels = [];
  for (let i = 0; i < CHANNELS; i += 1) {
    const rx = take(sizes.rx);
    const rm = take(sizes.rm);
    const meta = take(sizes.meta);
    channels.push({ rx: parseRx(normalizeRx(rx)), rm: parseRm(rm), meta: parseMeta(meta) });
  }
  return { version, missing: missingFields(version), common: parseCommon(commonBlock), channels };
}

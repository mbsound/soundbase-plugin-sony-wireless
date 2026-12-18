// DWX control frames.
//
// Every message, on UDP and on TCP, has the same layout:
//
//   0  device class      (1 receiver, 2 remote-control unit, 6 portable base, 8 charger)
//   1  sequence number   (8 bits, the sender's own counter)
//   2  channel           (0 = the whole unit, 1 or 2 = a receiver channel)
//   3  kind              (0 read, 1 write; replies carry 'A' accept or 'N' refuse)
//   4  opcode
//   5  payload length    (16 bits, big-endian)
//   7  payload
//   .. checksum          (16 bits, big-endian: 0x10000 minus the byte sum of everything before it)

export const HEADER_BYTES = 7;
export const TRAILER_BYTES = 2;
export const OVERHEAD = HEADER_BYTES + TRAILER_BYTES;

export const TCP_PORT = 51000;
export const UDP_PORTS = Object.freeze({ receiver: 51010, rmu: 51011, base: 51012, charger: 51013 });

export const CLASS = Object.freeze({ receiver: 1, rmu: 2, base: 6, charger: 8 });
export const KIND = Object.freeze({ read: 0, write: 1, accept: 0x41, refuse: 0x4e });

/** A read request carries this single byte as its payload. */
export const READ_FILLER = 0xff;

export const OP = Object.freeze({
  model: 0x01,
  version: 0x02,
  destination: 0x07,
  delay: 0x08,
  find: 0x0a,
  connect: 0x0b,
  preConnect: 0x0c,
  status: 0x10,

  bandSelect: 0x12,
  antennaAtt: 0x13,
  antennaPower: 0x14,
  wordSync: 0x15,
  receiverName: 0x16,
  delayAdjust: 0x17,
  alertFunctions: 0x19,
  bandBlock: 0x1b,
  qlSensitivity: 0x1e,
  danteId: 0x1f,
  groupChannel: 0x20,
  encryption: 0x21,
  password: 0x22,
  secureKey: 0x23,
  outputLevel: 0x24,
  scan: 0x25,
  secureKeyStatus: 0x26,
  unbalancedAtt: 0x28,
  groundLift: 0x29,
  codecMode: 0x2a,
  afOutput: 0x2b,
  mainOutLevel: 0x2c,
  channelLabel: 0x2d,
  rfRemote: 0x30,
  pairingList: 0x31,
  txInformation: 0x32,
  pairingSelect: 0x33,
  pairingComplete: 0x34,
  antennaAttV2: 0x40,
  diversity: 0x41,
  monitoringMode: 0x42,
  suboutSelect: 0x43,
  outputSwap: 0x44,
  settingLock: 0x45,

  txPowerSave: 0x51,
  txRfPower: 0x52,
  txInputLevel: 0x53,
  txLowCut: 0x54,
  txPhantom: 0x55,
  txAtt: 0x57,
  sendGroupChannelToTx: 0x58,
  groupChannelToTxStatus: 0x59,
  sendRfFreqToRemote: 0x5a,
  txName: 0x5b,
  txMicLine: 0x5c,
  txBatteryTimeReset: 0x5d,
  txToneGenerator: 0x5e,
  txPowerSwitchLock: 0x5f,
  sendCodecModeToTx: 0x60,
  codecModeToTxStatus: 0x61,
  searchTx: 0x62,
  txBatteryDisplay: 0x63,
  txLock: 0x64,
  searchTxStatus: 0x65,
});

/** 0x10000 minus the sum of the bytes, kept to 16 bits. */
export function checksum(buf, end = buf.length) {
  let sum = 0;
  for (let i = 0; i < end; i += 1) sum += buf[i];
  return (0x10000 - sum) & 0xffff;
}

/** Build one frame. `payload` is a Buffer, an array of bytes, or omitted for a read (one 0xFF byte). */
export function encode({ cls = CLASS.receiver, seq = 0, channel = 0, kind = KIND.read, op, payload } = {}) {
  if (!Number.isInteger(op) || op < 0 || op > 0xff) throw new RangeError(`opcode ${op} is not a byte`);
  const body = payload == null ? Buffer.from([READ_FILLER]) : Buffer.from(payload);
  const buf = Buffer.alloc(OVERHEAD + body.length);
  buf[0] = cls & 0xff;
  buf[1] = seq & 0xff;
  buf[2] = channel & 0xff;
  buf[3] = kind & 0xff;
  buf[4] = op;
  buf.writeUInt16BE(body.length, 5);
  body.copy(buf, HEADER_BYTES);
  buf.writeUInt16BE(checksum(buf, buf.length - TRAILER_BYTES), buf.length - TRAILER_BYTES);
  return buf;
}

/** Parse one complete frame; throws on a bad length or checksum. */
export function decode(buf) {
  if (buf.length < OVERHEAD) throw new FrameError(`a ${buf.length}-byte message is shorter than a frame`);
  const length = buf.readUInt16BE(5);
  if (buf.length !== OVERHEAD + length) throw new FrameError(`a frame announcing ${length} payload bytes arrived as ${buf.length} bytes`);
  const want = checksum(buf, buf.length - TRAILER_BYTES);
  const got = buf.readUInt16BE(buf.length - TRAILER_BYTES);
  if (want !== got) throw new FrameError(`checksum ${hex16(got)} does not match ${hex16(want)}`);
  return {
    cls: buf[0],
    seq: buf[1],
    channel: buf[2],
    kind: buf[3],
    op: buf[4],
    payload: buf.subarray(HEADER_BYTES, HEADER_BYTES + length),
  };
}

export const isReply = (frame) => frame.kind === KIND.accept || frame.kind === KIND.refuse;

/** Splits a TCP byte stream into whole frames. */
export class FrameReader {
  constructor() {
    this.pending = Buffer.alloc(0);
  }

  /** Feed bytes; returns the complete frames now available (as raw Buffers). */
  push(chunk) {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : Buffer.from(chunk);
    const frames = [];
    while (this.pending.length >= HEADER_BYTES) {
      const total = OVERHEAD + this.pending.readUInt16BE(5);
      if (this.pending.length < total) break;
      frames.push(this.pending.subarray(0, total));
      this.pending = this.pending.subarray(total);
    }
    return frames;
  }

  reset() {
    this.pending = Buffer.alloc(0);
  }
}

export class FrameError extends Error {}

const hex16 = (n) => `0x${n.toString(16).padStart(4, '0')}`;

/** Text fields are fixed-width ASCII, padded with spaces. */
export function encodeText(text, width) {
  const out = Buffer.alloc(width, 0x20);
  const clean = String(text ?? '').replace(/[^\x20-\x7e]/g, '?');
  out.write(clean.slice(0, width), 'latin1');
  return out;
}

export function decodeText(buf) {
  return buf.toString('latin1').replace(/\0.*$/s, '').replace(/\s+$/, '');
}

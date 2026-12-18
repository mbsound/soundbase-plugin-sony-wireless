// A simulated DWX receiver: answers find and connection requests on UDP and
// reads and writes on TCP, holding a plausible state that the status reply is
// built from. Used by the tests and by the plugin's "Simulate a receiver"
// setting.

import dgram from 'node:dgram';
import net from 'node:net';
import { FrameReader, KIND, OP, decode, encode, encodeText, decodeText } from '../dwx/frame.js';
import { V4_SIZES, CHANNELS } from '../dwx/status.js';

// The V2 receiver block, as [V2 offset, V4 offset, length] runs.
const V2_RX_RUNS = [[0x00, 0x00, 7], [0x07, 0x09, 7], [0x0e, 0x10, 8], [0x16, 0x18, 8], [0x1e, 0x24, 4], [0x22, 0x28, 6]];

const NAME = 16;

function defaultChannel(i) {
  return {
    label: `CH${i + 1}`,
    band: 25,
    group: 0,
    number: 40 + i * 12,
    codecMode: 0,
    outputLevel: 1,
    unbalancedAtt: 0,
    groundLift: 0,
    encryption: 1,
    rfRemote: 1,
    rssi: [52, 48, 0, 0],
    afLevel: 20,
    afPeak: 12,
    ql: 5000,
    tx: {
      present: true,
      type: 12, // DWT-B30
      name: `TX ${i + 1}`,
      power: 0x200a,
      att: 9,
      lowCut: 0x0c,
      phantom: 0,
      inputLevel: 1,
      battery: 4,
      volts: [1, 42],
      powerSave: 1,
      firmware: '1.20',
      codec: '1.00',
    },
  };
}

export class FakeDwr {
  constructor({ modelCode = 7, destination = 145, firmware = '2.10', name = 'DWR SIM', format = 4, band = 25, bandBlock = 29 } = {}) {
    this.format = format;
    this.modelCode = modelCode;
    this.destination = destination;
    this.firmware = firmware;
    this.name = name;
    this.address = [127, 0, 0, 1];
    this.wordSync = 0;
    this.antennaPower = 0;
    this.settingLock = 0;
    this.antennaAtt = [0, 0, 0, 0];
    this.diversity = 0;
    this.qlSensitivity = 1;
    this.delayAdjust = 0;
    this.monitoringMode = 0;
    this.suboutSelect = 0;
    this.outputSwap = 0;
    this.bandBlock = bandBlock;
    this.channels = Array.from({ length: CHANNELS }, (_, i) => ({ ...defaultChannel(i), band }));
    this.udp = null;
    this.tcp = null;
    this.sockets = new Set();
    this.udpPort = 0;
    this.tcpPort = 0;
    this.connected = false;
    this.silent = false;
    this.refuse = new Set();
    this.writes = [];
    this.animateTimer = null;
  }

  async start(host = '127.0.0.1') {
    this.udp = dgram.createSocket('udp4');
    this.udp.on('message', (msg, rinfo) => this.onUdp(msg, rinfo));
    await new Promise((resolve) => this.udp.bind(0, host, resolve));
    this.udpPort = this.udp.address().port;
    this.tcp = net.createServer((socket) => this.onTcp(socket));
    await new Promise((resolve) => this.tcp.listen(0, host, resolve));
    this.tcpPort = this.tcp.address().port;
    return this;
  }

  async stop() {
    clearInterval(this.animateTimer);
    for (const s of this.sockets) s.destroy();
    await new Promise((resolve) => (this.tcp ? this.tcp.close(() => resolve()) : resolve()));
    await new Promise((resolve) => (this.udp ? this.udp.close(() => resolve()) : resolve()));
  }

  /** Drop every TCP session, as a power cycle would. */
  dropSessions() {
    for (const s of this.sockets) s.destroy();
    this.connected = false;
  }

  /** Move the meters about so a card looks alive. */
  animate(ms = 200) {
    clearInterval(this.animateTimer);
    this.animateTimer = setInterval(() => {
      for (const c of this.channels) {
        c.rssi = c.rssi.map((v, i) => (i < 2 ? clamp(v + jitter(3), 25, 75) : 0));
        c.afLevel = clamp(c.afLevel + jitter(4), 3, 50);
        c.afPeak = Math.max(0, c.afLevel - 8);
        c.ql = clamp(c.ql + jitter(20), 4900, 5060);
      }
    }, ms);
    this.animateTimer.unref?.();
  }

  reply(frame, payload, kind = KIND.accept) {
    return encode({ cls: frame.cls, seq: frame.seq, channel: frame.channel, kind, op: frame.op, payload });
  }

  onUdp(msg, rinfo) {
    if (this.silent) return;
    let f;
    try {
      f = decode(msg);
    } catch {
      return;
    }
    let out = null;
    if (f.op === OP.find) out = this.reply(f, this.address);
    else if (f.op === OP.preConnect) out = this.reply(f, [0x00]);
    else if (f.op === OP.connect) {
      this.connected = true;
      out = this.reply(f, [0, 0, 0, 0]);
    }
    if (out) this.udp.send(out, rinfo.port, rinfo.address);
  }

  onTcp(socket) {
    this.sockets.add(socket);
    const reader = new FrameReader();
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      for (const raw of reader.push(chunk)) {
        let f;
        try {
          f = decode(raw);
        } catch {
          continue;
        }
        if (this.silent) continue;
        if (this.refuse.has(f.op)) {
          socket.write(this.reply(f, [0x00], KIND.refuse));
          continue;
        }
        const payload = f.kind === KIND.write ? this.applyWrite(f) : this.read(f);
        socket.write(payload ? this.reply(f, payload) : this.reply(f, [0x00], KIND.refuse));
      }
    });
  }

  read(f) {
    switch (f.op) {
      case OP.model:
        return [this.modelCode];
      case OP.destination:
        return [this.destination];
      case OP.version:
        return encodeText(this.firmware, 8);
      case OP.status:
        return this.statusPayload();
      default:
        return null;
    }
  }

  applyWrite(f) {
    const p = f.payload;
    const c = this.channels[f.channel - 1];
    const tx = c?.tx;
    this.writes.push({ op: f.op, channel: f.channel, payload: [...p] });
    switch (f.op) {
      case OP.receiverName:
        this.name = decodeText(p);
        break;
      case OP.wordSync:
        this.wordSync = p[0];
        break;
      case OP.antennaPower:
        this.antennaPower = p[0];
        break;
      case OP.settingLock:
        this.settingLock = p[0];
        break;
      case OP.antennaAtt:
        [this.antennaAtt[0], this.antennaAtt[1]] = p;
        break;
      case OP.antennaAttV2:
        this.antennaAtt = [...p.subarray(0, 4)];
        break;
      case OP.diversity:
        this.diversity = p[0];
        break;
      case OP.qlSensitivity:
        this.qlSensitivity = p[0];
        break;
      case OP.delayAdjust:
        this.delayAdjust = p[0];
        break;
      case OP.monitoringMode:
        this.monitoringMode = p[0];
        break;
      case OP.suboutSelect:
        this.suboutSelect = p[0];
        break;
      case OP.outputSwap:
        this.outputSwap = p[0];
        break;
      case OP.bandBlock:
        this.bandBlock = p[0];
        break;
      case OP.bandSelect:
        if (!c) return null;
        c.band = p[0];
        c.group = 0;
        c.number = 0;
        break;
      case OP.channelLabel:
        if (!c) return null;
        c.label = decodeText(p);
        break;
      case OP.groupChannel:
        if (!c) return null;
        [c.band, c.group] = [p[0], p[1]];
        c.number = (p[2] << 8) | p[3];
        break;
      case OP.codecMode:
        if (!c) return null;
        c.codecMode = p[0];
        break;
      case OP.outputLevel:
        if (!c) return null;
        c.outputLevel = p[0];
        break;
      case OP.unbalancedAtt:
        if (!c) return null;
        c.unbalancedAtt = p[0];
        break;
      case OP.groundLift:
        if (!c) return null;
        c.groundLift = p[0];
        break;
      case OP.rfRemote:
        if (!c) return null;
        c.rfRemote = p[0];
        break;
      case OP.txName:
        if (!tx) return null;
        tx.name = decodeText(p);
        break;
      case OP.txRfPower:
        if (!tx) return null;
        tx.power = (p[0] << 8) | p[1];
        break;
      case OP.txAtt:
        if (!tx) return null;
        tx.att = p[0];
        break;
      case OP.txPhantom:
        if (!tx) return null;
        tx.phantom = p[0];
        break;
      case OP.txPowerSave:
        if (!tx) return null;
        tx.powerSave = p[0];
        break;
      case OP.txMicLine:
        if (!tx) return null;
        tx.inputLevel = p[0];
        break;
      case OP.txToneGenerator:
        if (!tx) return null;
        break;
      default:
        return null;
    }
    return p;
  }

  statusPayload() {
    if (this.format === 3) return Buffer.concat([this.commonBlock(), ...this.channels.flatMap((c) => [this.rxBlock(c).subarray(0, 0x3f), this.rmBlock(c), this.metaBlock(c)])]);
    if (this.format === 2) {
      const common = this.commonBlock();
      const old = Buffer.from(common.subarray(0, 0x34));
      [old[0x03], old[0x04]] = [common[0x50], common[0x51]];
      const rxV2 = (c) => {
        const v4 = this.rxBlock(c);
        const out = Buffer.alloc(0x2c);
        for (const [from, to, n] of V2_RX_RUNS) v4.copy(out, from, to, to + n);
        return out;
      };
      return Buffer.concat([old, ...this.channels.flatMap((c) => [rxV2(c), this.rmBlock(c), this.metaBlock(c)])]);
    }
    const { common, rx, rm, meta } = V4_SIZES;
    const head = Buffer.from([common, rx, rm, meta]);
    const blocks = [head, this.commonBlock()];
    for (const c of this.channels) blocks.push(this.rxBlock(c), this.rmBlock(c), this.metaBlock(c));
    return Buffer.concat(blocks);
  }

  commonBlock() {
    const b = Buffer.alloc(V4_SIZES.common);
    b[0x02] = this.wordSync;
    b[0x05] = this.antennaPower;
    b[0x06] = this.channels[0].band;
    encodeText(this.name, NAME).copy(b, 0x08);
    b[0x07] = this.delayAdjust;
    b[0x2d] = this.bandBlock;
    b[0x2f] = this.qlSensitivity;
    Buffer.from(this.antennaAtt).copy(b, 0x50);
    b[0x54] = this.diversity;
    b[0x55] = this.monitoringMode;
    b[0x56] = this.suboutSelect;
    b[0x57] = this.outputSwap;
    b[0x58] = this.settingLock;
    b[0x5a] = 1;
    Buffer.from(this.address).copy(b, 0x5b);
    return b;
  }

  rxBlock(c) {
    const b = Buffer.alloc(V4_SIZES.rx);
    b[0x02] = 4;
    b[0x03] = c.rssi[0] >= c.rssi[1] ? 1 : 2;
    Buffer.from(c.rssi).copy(b, 0x05);
    b.writeUInt16BE(c.ql, 0x09);
    b[0x0b] = c.afLevel;
    b[0x0c] = c.group;
    b.writeUInt16BE(c.number, 0x0d);
    b[0x0f] = c.encryption;
    b[0x18] = c.outputLevel;
    b[0x19] = c.afPeak;
    b[0x28] = c.unbalancedAtt;
    b[0x29] = c.groundLift;
    b[0x2b] = c.codecMode;
    b[0x2c] = c.band;
    encodeText(c.label, NAME).copy(b, 0x30);
    return b;
  }

  rmBlock(c) {
    const b = Buffer.alloc(V4_SIZES.rm);
    b[0x00] = (c.tx.present ? 1 : 0) << 4;
    b[0x01] = c.tx.present ? 90 : 0;
    b[0x02] = c.rfRemote;
    encodeText(c.tx.present ? c.tx.name : '', NAME).copy(b, 0x05);
    b[0x15] = c.tx.present ? c.tx.battery : 0x1f;
    return b;
  }

  metaBlock(c) {
    const b = Buffer.alloc(V4_SIZES.meta);
    const t = c.tx;
    if (!t.present) return b;
    b[0x00] = t.inputLevel << 4;
    b[0x01] = t.battery;
    [b[0x02], b[0x03]] = t.volts;
    b[0x04] = t.lowCut;
    b[0x07] = t.att;
    b[0x09] = t.type;
    b[0x0b] = (t.phantom << 4) | c.encryption;
    b[0x0c] = 1;
    encodeText(t.name, NAME).copy(b, 0x10);
    encodeText(t.firmware, 4).copy(b, 0x20);
    encodeText(t.codec, 4).copy(b, 0x24);
    b.writeUInt16BE(t.power, 0x28);
    b[0x2a] = t.powerSave;
    return b;
  }
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const jitter = (n) => Math.round((Math.random() * 2 - 1) * n);

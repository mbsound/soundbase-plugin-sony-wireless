// A connected DWX receiver: identity, a status poll loop, and writes that are
// each followed by a fresh status read.
//
// Events:
//   'status' (status)  every parsed status reply (see status.js)
//   'lost'   (Error)   the session is gone; this object is finished

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { DwxClient, DwxError } from './client.js';
import { OP, decodeText, encodeText } from './frame.js';
import { parseStatus, CHANNELS, RF_POWER_MODES } from './status.js';
import { planFor } from './channel-plan.js';

export const MODELS = Object.freeze({
  1: { id: 'dwr-r01d', name: 'DWR-R01D' },
  3: { id: 'dwr-r02d', name: 'DWR-R02D' },
  4: { id: 'dwr-r02dn', name: 'DWR-R02DN' },
  6: { id: 'dwr-p01dn', name: 'DWR-P01DN' },
  7: { id: 'dwr-r03d', name: 'DWR-R03D' },
});

export const NAME_BYTES = 16;
const DEFAULT_POLL_MS = 100;
/** This many status reads in a row without a usable reply and the session counts as lost. */
const MAX_FAILED_POLLS = 3;

const TRANSMITTERS = JSON.parse(readFileSync(new URL('../data/transmitters.json', import.meta.url), 'utf8'));

/**
 * The RF power steps a transmitter offers: [{ label, value }], where value is
 * the 16-bit word the write carries ((mode << 12) | mW). The table is chosen
 * as the one for this transmitter type that contains its current setting.
 */
export function rfPowerSteps(transmitter, currentWord) {
  const tables = TRANSMITTERS.filter((t) => t.type === transmitter);
  const table = tables.find((t) => t.rfPower.includes(currentWord)) ?? tables[0];
  return (table?.rfPower ?? []).map((w) => ({ label: `${RF_POWER_MODES[w >> 12] ?? '?'} (${w & 0x0fff} mW)`, value: w }));
}

export function transmitterLimits(transmitter) {
  const t = TRANSMITTERS.find((x) => x.type === transmitter);
  return t ? { att: t.att, phantom: t.phantom > 0 } : null;
}

export class DwrReceiver extends EventEmitter {
  constructor({ host, pollMs = DEFAULT_POLL_MS, client = {} } = {}) {
    super();
    this.host = host;
    this.pollMs = pollMs;
    this.clientOptions = client;
    this.client = null;
    this.identity = null;
    this.plan = null;
    this.status = null;
    this.timer = null;
    this.closed = false;
    this.opened = false;
    this.failedPolls = 0;
  }

  get channelCount() {
    return CHANNELS;
  }

  /** Connect, identify, read status once, then start polling. */
  async open() {
    try {
      this.client = new DwxClient({ host: this.host, ...this.clientOptions });
      this.client.on('lost', (err) => this.lose(err));
      await this.client.connect();
      const modelCode = (await this.client.read(OP.model))[0];
      const model = MODELS[modelCode];
      if (!model) throw new DwxError(`${this.host} reports model code ${modelCode}, which is not a receiver this plugin drives`);
      const destination = (await this.client.read(OP.destination))[0];
      const version = decodeText((await this.client.read(OP.version).catch(() => Buffer.alloc(0))).subarray(0, 4));
      this.identity = { modelCode, model: model.name, modelId: model.id, destination, firmware: version };
      this.plan = planFor(modelCode, destination);
      await this.poll();
      if (this.closed) throw new DwxError(`the connection to ${this.host} closed`);
      this.opened = true;
      this.schedule();
      return this.identity;
    } catch (err) {
      this.close();
      throw err;
    }
  }

  schedule() {
    if (this.closed) return;
    this.timer = setTimeout(async () => {
      try {
        await this.poll();
        this.failedPolls = 0;
      } catch (err) {
        if (this.closed) return;
        this.failedPolls += 1;
        // a unit that stops answering (or answers something unreadable) keeps its TCP
        // connection open, so nothing else would notice
        if (this.failedPolls >= MAX_FAILED_POLLS) {
          this.lose(err);
          return;
        }
      }
      this.schedule();
    }, this.pollMs);
    this.timer.unref?.();
  }

  async poll() {
    const payload = await this.client.read(OP.status);
    this.status = parseStatus(payload);
    this.emit('status', this.status);
    return this.status;
  }

  /** Write, then read status back so the caller sees what the unit now holds. */
  async write(op, payload, channel = 0) {
    if (this.closed) throw new DwxError('the receiver is offline');
    await this.client.write(op, payload, channel);
    return this.poll();
  }

  // --- unit -----------------------------------------------------------------

  setReceiverName(name) {
    return this.write(OP.receiverName, encodeText(name, NAME_BYTES));
  }

  setByte(op, value, channel = 0) {
    return this.write(op, [value & 0xff], channel);
  }

  // --- channel --------------------------------------------------------------

  setChannelLabel(channel, label) {
    return this.write(OP.channelLabel, encodeText(label, NAME_BYTES), channel);
  }

  setGroupChannel(channel, { band, group, number }) {
    return this.write(OP.groupChannel, [band & 0xff, group & 0xff, (number >> 8) & 0xff, number & 0xff], channel);
  }

  // --- transmitter, through the receiver's Cross Remote link -----------------

  setTxName(channel, name) {
    return this.write(OP.txName, encodeText(name, NAME_BYTES), channel);
  }

  setTxRfPower(channel, word) {
    return this.write(OP.txRfPower, [(word >> 8) & 0xff, word & 0xff], channel);
  }

  lose(err) {
    if (this.closed) return;
    const wasOpen = this.opened;
    this.close();
    // while opening, open() itself reports the failure
    if (wasOpen) this.emit('lost', err);
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.client?.close();
  }
}

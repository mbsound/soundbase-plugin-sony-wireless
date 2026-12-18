// The Sony DWX plugin on the SoundBase contract.
//
// Receivers answer a broadcast find request, so the device picker lists every
// receiver on the local networks by itself; one can also be added by IP
// address. Each receiver gets one control session that polls its status
// continuously; every status reply is turned into state here. A lost session
// is retried for as long as the device stays added, with the card showing it
// offline meanwhile.

import { HttpError } from '@soundbase/plugin-shell';
import { DwrReceiver, MODELS } from './driver/dwx/receiver.js';
import { DwxClient, DwxError } from './driver/dwx/client.js';
import { OP } from './driver/dwx/frame.js';
import { findUnits } from './driver/dwx/discovery.js';
import { LABELS, afToDb, rssiToDbm, qlPercent, CHANNELS } from './driver/dwx/status.js';
import { buildSettings, toProperties, reportSettings, bandLabel, SettingError, GROUPS } from './driver/dwx/settings.js';
import { FakeDwr } from './driver/fake/fake-dwr.js';
import { planFor } from './driver/dwx/channel-plan.js';

export const PLUGIN_ID = 'sony-dwx';
export const NET_ID_PREFIX = 'net:';
export const SIM_DEVICE_ID = 'sim:dwr-r03d';
/** One simulated receiver per model, each in a region that sells it: [model code, destination code]. */
export const SIMULATED = Object.freeze([
  [7, 145], // DWR-R03D, North America
  [4, 30], // DWR-R02DN, North America
  [3, 23], // DWR-R02D, North America U30
  [1, 29], // DWR-R01D, North America U14
  [6, 110], // DWR-P01DN, Japan WH (the only plans for this model are Japanese)
]);
const simId = (modelCode) => `sim:${MODELS[modelCode].id}`;
export const X = (key) => `x.${PLUGIN_ID}.${key}`;
export const productId = (modelId) => `plugin:${PLUGIN_ID}/${modelId}`;
export const PRODUCTS = Object.values(MODELS).map((m) => productId(m.id));

const FIND_TTL_MS = 5000;
const PROBE_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 1500;
const RECONNECT_STEPS_MS = [1000, 2000, 5000, 10_000, 20_000, 30_000];
const OFFLINE_WARNING_AFTER_MS = 5000;

// ---------------------------------------------------------------------------
// Addressing
// ---------------------------------------------------------------------------

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
export const isIpv4 = (s) => IPV4.test(String(s ?? '').trim());
export const netId = (host) => `${NET_ID_PREFIX}${host}`;

/** Where to reach a device: its config, else its `net:` id, else the simulator. */
export function resolveAddress(device) {
  if (typeof device?.id === 'string' && device.id.startsWith('sim:')) {
    const fake = simulators.get(device.id);
    if (!fake) throw new Error('the simulated receiver is not running; turn on "Simulate receivers" in the plugin settings');
    return { host: '127.0.0.1', client: { udpPort: fake.udpPort, tcpPort: fake.tcpPort } };
  }
  const cfg = device?.config ?? {};
  if (typeof cfg.host === 'string' && cfg.host.trim()) {
    const host = cfg.host.trim();
    if (!isIpv4(host)) throw new Error(`"${host}" is not an IPv4 address`);
    // Ports are fixed on real units; overriding them is for test rigs.
    const client = {};
    if (Number.isInteger(cfg.tcpPort)) client.tcpPort = cfg.tcpPort;
    if (Number.isInteger(cfg.udpPort)) client.udpPort = cfg.udpPort;
    return { host, client };
  }
  const id = typeof device?.id === 'string' ? device.id : '';
  if (id.startsWith(NET_ID_PREFIX) && isIpv4(id.slice(NET_ID_PREFIX.length))) return { host: id.slice(NET_ID_PREFIX.length), client: {} };
  throw new Error('a DWX receiver needs an IP address (the "IP address" field)');
}

// ---------------------------------------------------------------------------
// Simulator
// ---------------------------------------------------------------------------

const simulators = new Map(); // device id -> FakeDwr

/** A simulated receiver of one model, tuned inside its own channel plan. */
async function startSimulator(modelCode, destination) {
  const plan = planFor(modelCode, destination);
  const [bandCode, band] = Object.entries(plan.bands)[0];
  const fake = new FakeDwr({ modelCode, destination, band: Number(bandCode), bandBlock: band.blockCode });
  const channels = band.groups['0'].ch;
  fake.channels.forEach((c, i) => {
    c.number = channels[Math.min(10 + i * 12, channels.length - 1)][0];
  });
  await fake.start('127.0.0.1');
  fake.animate();
  return fake;
}

async function ensureSimulators() {
  for (const [modelCode, destination] of SIMULATED) {
    const id = simId(modelCode);
    if (!simulators.has(id)) simulators.set(id, await startSimulator(modelCode, destination));
  }
  return simulators;
}

async function stopSimulators() {
  const all = [...simulators.values()];
  simulators.clear();
  await Promise.all(all.map((f) => f.stop()));
}

export const getSimulator = (id = SIM_DEVICE_ID) => simulators.get(id) ?? null;

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

let lastFind = { at: 0, hosts: [], pending: null };
const probes = new Map(); // host -> { at, result, pending }
// Receivers with an open session, host -> model code. Discovery lists these as they
// are, without opening a second session to ask what they are.
const sessions = new Map();

/** Ask one receiver which model it is. Resolves { modelCode } or null; never throws. */
export async function probe(host, client = {}) {
  const c = new DwxClient({ host, timeoutMs: PROBE_TIMEOUT_MS, connectTimeoutMs: PROBE_TIMEOUT_MS, handshakeTries: 1, ...client });
  try {
    await c.connect();
    const modelCode = (await c.read(OP.model))[0];
    return MODELS[modelCode] ? { modelCode } : null;
  } catch {
    return null;
  } finally {
    c.close();
  }
}

function probeCached(host) {
  const now = Date.now();
  let entry = probes.get(host);
  if (!entry || (!entry.pending && now - entry.at > PROBE_TTL_MS)) {
    entry = { at: now, result: entry?.result ?? null, pending: null };
    entry.pending = probe(host).then((result) => {
      entry.result = result;
      entry.at = Date.now();
      entry.pending = null;
    });
    probes.set(host, entry);
  }
  return entry.result;
}

function findCached() {
  const now = Date.now();
  if (!lastFind.pending && now - lastFind.at > FIND_TTL_MS) {
    lastFind.pending = findUnits().then((units) => {
      lastFind = { at: Date.now(), hosts: units.map((u) => u.host), pending: null };
    });
  }
  return lastFind.hosts;
}

export function resetDiscovery() {
  probes.clear();
  lastFind = { at: 0, hosts: [], pending: null };
}

export async function discoverDevices(pluginConfig = {}) {
  const found = [];
  if (pluginConfig.simulate === true) {
    await ensureSimulators();
    for (const [i, [modelCode]] of SIMULATED.entries()) {
      const id = simId(modelCode);
      const model = MODELS[modelCode];
      // the host refuses two devices at one address, so each simulator shows its own;
      // the plugin reaches them by id, and they all listen on 127.0.0.1
      found.push({ id, name: `${model.name} (simulated)`, product: productId(model.id), transport: { kind: 'simulated', host: `127.0.10.${i + 1}`, port: simulators.get(id).tcpPort } });
    }
  } else if (simulators.size) {
    await stopSimulators();
  }
  const hosts = new Set(pluginConfig.broadcast === false ? [] : findCached());
  for (const h of String(pluginConfig.addresses ?? '').split(/[,\s]+/)) if (isIpv4(h)) hosts.add(h);
  for (const host of hosts) {
    const unit = sessions.has(host) ? { modelCode: sessions.get(host) } : probeCached(host);
    const model = unit && MODELS[unit.modelCode];
    if (!model) continue;
    found.push({
      id: netId(host),
      name: `${model.name} ${host}`,
      product: productId(model.id),
      transport: { kind: 'tcp', host, port: 51000 },
      config: { host },
    });
  }
  return found;
}

export async function shutdownDiscovery() {
  resetDiscovery();
  await stopSimulators();
}

// ---------------------------------------------------------------------------
// Settings shown for a receiver
// ---------------------------------------------------------------------------

// Settings live in driver/dwx/settings.js, one table per receiver.

// ---------------------------------------------------------------------------
// State reporting
// ---------------------------------------------------------------------------

const perChannel = (list, fn) => ({ channels: Object.fromEntries(list.map((item, i) => [i + 1, fn(item, i)])) });
const hasTx = (c) => (c.meta?.transmitterType ?? 0) !== 0;
const planOf = (settings) => settings?.plan ?? null;

export function reportStatus(onState, status, settings) {
  const chans = status.channels;
  const now = Date.now();
  onState('meters', {
    timestamp: now,
    channels: Object.fromEntries(
      chans.map((c, i) => {
        const rx = c.rx;
        if (!rx) return [i + 1, { txOn: hasTx(c) }];
        const m = { rf1: rssiToDbm(rx.rssi[0]), rf2: rssiToDbm(rx.rssi[1]), txOn: hasTx(c) };
        if (status.common?.diversity === '4 Antennas') Object.assign(m, { rf3: rssiToDbm(rx.rssi[2]), rf4: rssiToDbm(rx.rssi[3]) });
        const lqi = hasTx(c) ? qlPercent(rx.ql) : 0;
        Object.assign(m, { lqi, qual: Math.round(lqi / 20) });
        if (hasTx(c)) Object.assign(m, { af: afToDb(rx.afLevel), afPeakLevel: afToDb(rx.afPeak), afPeak: rx.alerts.afPeak, div1: rx.diversityBranch === 'A', div2: rx.diversityBranch === 'B' });
        return [i + 1, m];
      }),
    ),
  });
  onState('battery', { timestamp: now, channels: Object.fromEntries(chans.map((c, i) => [i + 1, hasTx(c) && c.meta.batteryPercent != null ? { percent: c.meta.batteryPercent } : {}])) });

  // the host card's standard keys: transmitter power (255 = none, which also hides the battery)
  // and interference on the RF meters
  onState('transmitterInfo', perChannel(chans, (c) => ({ powerLevel: hasTx(c) && c.meta.rfPowerMw ? c.meta.rfPowerMw : 255 })));
  onState('channelStatus', perChannel(chans, (c) => ({ rfIntDet: c.rx?.alerts.rfOver ? 'CRITICAL' : 'NONE' })));

  const rxOf = (fn, blank = '') => perChannel(chans, (c) => (c.rx ? fn(c.rx, c) : blank));
  onState(X('encryption'), rxOf((rx) => rx.encryption ?? ''));
  onState(X('ql'), rxOf((rx) => rx.ql, 0));
  onState(X('alerts'), rxOf((rx) => alertText(rx.alerts)));
  // shown on every model's card; on models where a channel is named by its transmitter this is also the channel name
  onState(X('txName'), perChannel(chans, (c) => (hasTx(c) ? c.meta.txName : c.rm.txName)));
  if (!settings?.some((s) => s.key === X('band'))) {
    // one band for the whole receiver: each channel shows it
    onState(X('band'), rxOf((rx) => bandLabel(planOf(settings), rx.bandCode)));
  }
  onState(X('txType'), perChannel(chans, (c) => (hasTx(c) ? c.meta.transmitter ?? '' : '')));
  onState(X('txPower'), perChannel(chans, (c) => (hasTx(c) && c.meta.rfPowerMode ? `${c.meta.rfPowerMode} (${c.meta.rfPowerMw} mW)` : '')));
  onState('txPower', perChannel(chans, (c) => (hasTx(c) ? c.meta.rfPowerMw : 0)));
  onState(X('batteryVolts'), perChannel(chans, (c) => (hasTx(c) ? c.meta.batteryVolts : '')));
  onState(X('txFirmware'), perChannel(chans, (c) => (hasTx(c) ? c.meta.firmware : '')));
  if (settings) reportSettings(onState, settings, status, chans.length);
}

function alertText(a) {
  const out = [];
  if (a.rfLow) out.push('RF Low');
  if (a.rfOver) out.push('RF Over');
  if (a.qlLow) out.push('Quality Low');
  if (a.afPeak) out.push('Audio Peak');
  if (a.batteryLow) out.push('Battery Low');
  if (a.encryptionMismatch) out.push('Encryption Mismatch');
  if (a.codecMismatch) out.push('Codec Mismatch');
  return out.join(', ');
}

// ---------------------------------------------------------------------------
// The monitoring adapter
// ---------------------------------------------------------------------------

export function createMonitoringAdapter(device, pluginConfig = {}) {
  let unit = null;
  let closed = false;
  let reconnectTimer = null;
  let attempt = 0;
  let offlineSince = null;
  let warningTimer = null;
  let identity = null;
  let settings = [];
  let sessionHost = null;
  let writes = Promise.resolve(); // one change at a time, each working from the status the last one left

  const adapter = {
    onState: null,
    onWarnings: null,
    onFatal: null,

    async open() {
      closed = false;
      try {
        await connect();
      } catch (err) {
        // the host does not close an adapter whose open failed
        closed = true;
        clearTimeout(reconnectTimer);
        clearTimeout(warningTimer);
        throw err;
      }
      return {
        channelCount: CHANNELS,
        properties: toProperties(settings),
        propertyGroups: GROUPS,
        identity: { model: identity.model, firmware: identity.firmware },
      };
    },

    async close() {
      closed = true;
      clearTimeout(reconnectTimer);
      clearTimeout(warningTimer);
      unit?.close();
      unit = null;
      forgetSession();
    },

    setProperty(command) {
      const run = () => applyProperty(command);
      const result = writes.then(run, run);
      writes = result.catch(() => {});
      return result;
    },
  };

  async function applyProperty(command) {
    const { propertyId, channelIndex, value } = command ?? {};
    if (!unit || unit.closed) throw new HttpError(503, 'device_unavailable', 'the receiver is offline; the change was not sent');
    const setting = settings.find((s) => s.id === propertyId);
    if (!setting) throw new HttpError(400, 'bad_request', `unknown property ${propertyId}`);
    if (!setting.write) throw new HttpError(400, 'bad_request', `${setting.label} is read-only; it is set on the receiver itself`);
    let ch = 0;
    if (setting.scope === 'channel') {
      ch = Number(channelIndex);
      if (!Number.isInteger(ch) || ch < 1 || ch > CHANNELS) throw new HttpError(400, 'bad_request', `channel ${channelIndex} does not exist on this receiver`);
    }
    try {
      const status = await setting.write({ unit, plan: unit.plan, status: unit.status }, value, ch);
      reportStatus(emit, status, settings);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (err instanceof SettingError) throw new HttpError(err.status, err.code, err.message);
      if (err instanceof DwxError && !err.refused) throw new HttpError(503, 'device_unavailable', err.message);
      throw new HttpError(409, 'refused', err.message);
    }
  }

  function forgetSession() {
    if (sessionHost && sessions.get(sessionHost) != null) sessions.delete(sessionHost);
    sessionHost = null;
  }

  function emit(key, value) {
    if (!closed) adapter.onState?.(key, value);
  }

  function warn(list) {
    if (!closed) adapter.onWarnings?.(list);
  }

  async function connect() {
    // a simulated receiver added earlier is opened before the picker next runs discovery
    if (pluginConfig?.simulate === true && String(device?.id).startsWith('sim:')) await ensureSimulators();
    const addr = resolveAddress(device);
    const r = new DwrReceiver({ host: addr.host, client: addr.client });
    // only the current session speaks for the device
    r.on('status', (s) => {
      if (unit === r) reportStatus(emit, s, settings);
    });
    r.on('lost', (err) => {
      if (unit === r) onLost(err);
    });
    const id = await r.open();
    if (closed) {
      r.close();
      return;
    }
    identity = id;
    unit = r;
    if (!String(device?.id).startsWith('sim:')) {
      sessionHost = addr.host;
      sessions.set(sessionHost, identity.modelCode);
    }
    attempt = 0;
    offlineSince = null;
    clearTimeout(warningTimer);
    emit('connection', { connected: true });
    const enc = r.status?.channels?.[0]?.rx?.encryption;
    emit('deviceProperties', { model: identity.model, firmwareVersion: identity.firmware, encryptionMode: enc == null ? null : enc === 'Off' ? 'OFF' : 'ON' });
    emit(X('model'), identity.model);
    emit(X('firmware'), identity.firmware);
    emit(X('region'), r.plan ? `${r.plan.region} (${r.plan.destination})` : `destination ${identity.destination}`);
    settings = buildSettings({ identity, plan: r.plan, status: r.status });
    settings.plan = r.plan;
    if (r.status) reportStatus(emit, r.status, settings);
    const warnings = [];
    if (!r.plan) warnings.push({ id: 'plan', severity: 'warning', message: `No channel plan matches this ${identity.model} (destination code ${identity.destination}); frequencies cannot be shown or set.` });
    warn(warnings);
  }

  function onLost(err) {
    if (closed) return;
    unit = null;
    forgetSession();
    emit('connection', { connected: false });
    offlineSince ??= Date.now();
    clearTimeout(warningTimer);
    warningTimer = setTimeout(() => {
      warn([{ id: 'offline', severity: 'critical', message: `Lost the connection to the receiver at ${safeHost()} (${err.message}). Retrying.` }]);
    }, OFFLINE_WARNING_AFTER_MS);
    scheduleReconnect();
  }

  function safeHost() {
    try {
      return resolveAddress(device).host;
    } catch {
      return 'its address';
    }
  }

  function scheduleReconnect() {
    if (closed) return;
    const wait = RECONNECT_STEPS_MS[Math.min(attempt, RECONNECT_STEPS_MS.length - 1)];
    attempt += 1;
    reconnectTimer = setTimeout(async () => {
      if (closed) return;
      try {
        await connect();
      } catch (err) {
        if (closed) return;
        if (Date.now() - (offlineSince ?? Date.now()) >= OFFLINE_WARNING_AFTER_MS) {
          warn([{ id: 'offline', severity: 'critical', message: `The receiver at ${safeHost()} is not answering (${err.message}). Retrying.` }]);
        }
        scheduleReconnect();
      }
    }, wait);
    reconnectTimer.unref?.();
  }

  return adapter;
}


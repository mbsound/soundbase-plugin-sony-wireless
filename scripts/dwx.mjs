#!/usr/bin/env node
// Talk to DWX receivers from the command line, without SoundBase.
//
//   npm run dwx -- find             list receivers that answer a broadcast
//   npm run dwx -- status <ip>      identify one receiver and print its status

import { findUnits } from '../driver/dwx/discovery.js';
import { DwrReceiver } from '../driver/dwx/receiver.js';
import { frequencyOf } from '../driver/dwx/channel-plan.js';
import { rssiToDbm, afToDb } from '../driver/dwx/status.js';

const [cmd, host] = process.argv.slice(2);

if (cmd === 'find') {
  const units = await findUnits({ waitMs: 1500 });
  if (!units.length) console.log('no receivers answered');
  for (const u of units) console.log(`${u.host}  class ${u.cls}`);
} else if (cmd === 'status' && host) {
  const r = new DwrReceiver({ host });
  try {
    const id = await r.open();
    console.log(`${id.model} at ${host}, firmware ${id.firmware}, destination ${id.destination}${r.plan ? ` (${r.plan.region}, ${r.plan.destination})` : ' (no channel plan)'}`);
    const s = r.status;
    console.log(`status format V${s.version}${s.missing.length ? ` (not reported: ${s.missing.join(', ')})` : ''}`);
    if (s.common) console.log(`name "${s.common.receiverName}", word sync ${s.common.wordSync}, diversity ${s.common.diversity}`);
    s.channels.forEach((c, i) => {
      const rx = c.rx;
      const mhz = rx ? frequencyOf(r.plan, rx.bandCode, rx.group, rx.channel) : null;
      console.log(`ch ${i + 1}: ${rx ? `"${rx.label}" band ${rx.bandCode} gp ${rx.group} ch ${rx.channel} = ${mhz ?? '?'} MHz, RF ${rx.rssi.map(rssiToDbm).join('/')} dBm, AF ${afToDb(rx.afLevel)} dB` : 'receiver block not read'}`);
      if (c.meta.transmitterType) console.log(`      tx ${c.meta.transmitter} "${c.meta.txName}", ${c.meta.rfPowerMode} ${c.meta.rfPowerMw} mW, battery ${c.meta.batteryPercent ?? '?'} %`);
    });
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    r.close();
  }
} else {
  console.log('usage: npm run dwx -- find | status <ip>');
}

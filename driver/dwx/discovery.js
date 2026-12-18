// Finding units on the local network.
//
// A find request (read 0x0A) is broadcast to the class port on every IPv4
// interface; each unit answers with its own address as a 4-byte payload.

import dgram from 'node:dgram';
import os from 'node:os';
import { CLASS, KIND, OP, UDP_PORTS, decode, encode, isReply } from './frame.js';

/** Directed broadcast addresses of the machine's IPv4 interfaces, plus the limited broadcast. */
export function broadcastAddresses(interfaces = os.networkInterfaces()) {
  const out = new Set();
  for (const list of Object.values(interfaces)) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      out.add(ip.map((o, i) => (o & mask[i]) | (~mask[i] & 0xff)).join('.'));
    }
  }
  out.add('255.255.255.255');
  return [...out];
}

/**
 * Broadcast one find request and collect answers for `waitMs`.
 * Resolves to [{ host, cls }], one per unit; never rejects.
 */
export function findUnits({ cls = CLASS.receiver, port = UDP_PORTS.receiver, targets = broadcastAddresses(), waitMs = 1000 } = {}) {
  return new Promise((resolve) => {
    const found = new Map();
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try {
        sock.close();
      } catch {
        // already closed
      }
      resolve([...found.values()]);
    };
    sock.on('error', finish);
    sock.on('message', (msg, rinfo) => {
      let frame;
      try {
        frame = decode(msg);
      } catch {
        return;
      }
      if (frame.op !== OP.find || !isReply(frame)) return;
      const host = frame.payload.length >= 4 ? [...frame.payload.subarray(0, 4)].join('.') : rinfo.address;
      found.set(host, { host, cls: frame.cls });
    });
    sock.bind(0, () => {
      sock.setBroadcast(true);
      const msg = encode({ cls, kind: KIND.write, op: OP.find, payload: [0xff] });
      for (const target of targets) sock.send(msg, port, target, () => {});
      setTimeout(finish, waitMs).unref?.();
    });
  });
}

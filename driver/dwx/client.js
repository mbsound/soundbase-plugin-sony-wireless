// One control session with a DWX unit.
//
// A session opens with two UDP messages to the unit's class port (a
// pre-connection read and a connection write, each answered 'A'), then a TCP
// connection on 51000 that carries every read and write. One request is in
// flight at a time; the unit answers each with the same opcode.
//
// Events: 'lost' (Error) once the TCP connection is gone.

import { EventEmitter } from 'node:events';
import dgram from 'node:dgram';
import net from 'node:net';
import { CLASS, KIND, OP, TCP_PORT, UDP_PORTS, FrameReader, FrameError, decode, encode, isReply } from './frame.js';

const DEFAULTS = Object.freeze({
  timeoutMs: 2500,
  connectTimeoutMs: 2500,
  handshakeTries: 3,
  handshakeRetryMs: 200,
});

export class DwxError extends Error {
  constructor(message, { refused = false, payload = null } = {}) {
    super(message);
    this.refused = refused;
    this.payload = payload;
  }
}

export class DwxClient extends EventEmitter {
  constructor({ host, tcpPort = TCP_PORT, udpPort = UDP_PORTS.receiver, cls = CLASS.receiver, ...options } = {}) {
    super();
    this.host = host;
    this.tcpPort = tcpPort;
    this.udpPort = udpPort;
    this.cls = cls;
    this.options = { ...DEFAULTS, ...options };
    this.seq = 0;
    this.socket = null;
    this.reader = new FrameReader();
    this.queue = Promise.resolve();
    this.waiting = null;
    this.closed = false;
  }

  nextSeq() {
    const s = this.seq;
    this.seq = (this.seq + 1) & 0xff;
    return s;
  }

  /** Handshake over UDP, then open the TCP session. */
  async connect() {
    await this.handshake();
    await this.openTcp();
  }

  async handshake() {
    await this.udpRequest({ kind: KIND.read, op: OP.preConnect });
    await this.udpRequest({ kind: KIND.write, op: OP.connect, payload: [0xff] });
  }

  udpRequest({ kind, op, payload }) {
    const { handshakeTries, handshakeRetryMs, timeoutMs } = this.options;
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      let tries = 0;
      let timer = null;
      let lastError = null;
      let done = false;
      const finish = (err, frame) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          sock.close();
        } catch {
          // already closed
        }
        if (err) reject(err);
        else resolve(frame);
      };
      const send = () => {
        if (tries >= handshakeTries) {
          finish(lastError ?? new DwxError(`${this.host} did not answer the connection request on UDP ${this.udpPort}`));
          return;
        }
        tries += 1;
        const msg = encode({ cls: this.cls, seq: this.nextSeq(), kind, op, payload });
        sock.send(msg, this.udpPort, this.host, (err) => err && finish(err));
        timer = setTimeout(send, tries === 1 ? timeoutMs : timeoutMs + handshakeRetryMs);
      };
      sock.on('error', (err) => finish(err));
      sock.on('message', (msg) => {
        let frame;
        try {
          frame = decode(msg);
        } catch {
          return;
        }
        if (frame.op !== op || !isReply(frame)) return;
        if (frame.kind === KIND.accept) {
          finish(null, frame);
          return;
        }
        lastError = new DwxError(`${this.host} refused the connection request (opcode 0x${op.toString(16)})`, { refused: true });
        clearTimeout(timer);
        timer = setTimeout(send, handshakeRetryMs);
      });
      sock.bind(0, () => send());
    });
  }

  openTcp() {
    const { connectTimeoutMs } = this.options;
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.tcpPort });
      socket.setNoDelay(true);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new DwxError(`${this.host}:${this.tcpPort} did not accept a connection`));
      }, connectTimeoutMs);
      socket.once('connect', () => {
        clearTimeout(timer);
        if (this.closed) {
          // closed while connecting: do not hold the unit's session
          socket.destroy();
          reject(new DwxError('closed'));
          return;
        }
        this.socket = socket;
        this.reader.reset();
        socket.on('data', (chunk) => this.onData(chunk));
        socket.on('close', () => this.lose(new DwxError(`the connection to ${this.host} closed`)));
        resolve();
      });
      socket.on('error', (err) => {
        clearTimeout(timer);
        if (!this.socket) reject(err);
        else this.lose(err);
      });
    });
  }

  onData(chunk) {
    for (const raw of this.reader.push(chunk)) {
      let frame;
      try {
        frame = decode(raw);
      } catch (err) {
        if (err instanceof FrameError) continue;
        throw err;
      }
      const w = this.waiting;
      if (!w || !isReply(frame) || frame.op !== w.op) continue;
      this.waiting = null;
      clearTimeout(w.timer);
      if (frame.kind === KIND.accept) w.resolve(frame);
      else w.reject(new DwxError(`the unit refused opcode 0x${w.op.toString(16)}`, { refused: true, payload: frame.payload }));
    }
  }

  /** Send one frame and wait for its reply. Requests run one at a time. */
  request({ kind = KIND.read, op, channel = 0, payload } = {}) {
    const run = () =>
      new Promise((resolve, reject) => {
        if (this.closed || !this.socket) {
          reject(new DwxError(`not connected to ${this.host}`));
          return;
        }
        const timer = setTimeout(() => {
          if (this.waiting?.timer === timer) this.waiting = null;
          // whatever part of a reply did arrive is stale now
          this.reader.reset();
          reject(new DwxError(`${this.host} did not answer opcode 0x${op.toString(16)}`));
        }, this.options.timeoutMs);
        this.waiting = { op, resolve, reject, timer };
        this.socket.write(encode({ cls: this.cls, seq: this.nextSeq(), channel, kind, op, payload }));
      });
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  read(op, channel = 0) {
    return this.request({ kind: KIND.read, op, channel }).then((f) => f.payload);
  }

  write(op, payload, channel = 0) {
    return this.request({ kind: KIND.write, op, channel, payload }).then((f) => f.payload);
  }

  lose(err) {
    if (this.closed) return;
    this.closed = true;
    const w = this.waiting;
    this.waiting = null;
    if (w) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    this.socket?.destroy();
    this.emit('lost', err);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    const w = this.waiting;
    this.waiting = null;
    if (w) {
      clearTimeout(w.timer);
      w.reject(new DwxError('closed'));
    }
    this.socket?.destroy();
    this.socket = null;
  }
}

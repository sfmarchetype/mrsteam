'use strict';

/*
 * Local client for a Mr. Steam SteamLinx module (a Gecko in.touch2 board) on
 * UDP port 10022. No cloud, no account.
 *
 * Protocol and byte layout ported from the MIT-licensed Home Assistant
 * integration github.com/pdb0102/ha-mrsteam-local by Peter Dennis Bartok,
 * which documents every byte and how it was established on a real unit.
 *
 * Messages:
 *   discovery  <HELLO>1</HELLO>  ->  <HELLO>SPA<mac>|<name></HELLO>
 *   others     <PACKT><SRCCN>from</SRCCN><DESCN>to</DESCN><DATAS>...</DATAS></PACKT>
 *   APING              ping; the module ignores a client until it answers its ping
 *   SFILE seq          -> FILES,<config file>,<status file>
 *   STATU seq a(2) n(2)-> STATV chunks: index, next (0 = last), length, data (<= 39 bytes)
 *   STATP count (addr(2) b b)*   pushed changes; acknowledged with STATQ seq
 *   SPACK seq 0D len 46 03 03 addr(2) value   a write; answered PACKS (confirms nothing)
 */

const dgram = require('node:dgram');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const PORT = 10022;
const CHUNK_SIZE = 39;

// ------------------------------------------------------------------ layout
const L = {
  STATUS_START: 0x0100, STATUS_LENGTH: 82,
  CONFIG_START: 0x0000, CONFIG_LENGTH: 18,
  // Layout versions 2 and 3 are identical at every address used here (v3 only
  // adds shower-valve fields past 0x012D and valve types in the config block),
  // per Gecko's published MrSteam log/cfg structures 2 and 3.
  KNOWN_VERSIONS: [2, 3],
  PACK_TYPE: 0x0d,

  STEAM: 0x0100, AROMA: 0x0102, CHROMA: 0x0103,
  MINUTES: 0x0105, TARGET_TEMPERATURE: 0x0108,
  FLAGS: 0x010d, ERRORS: 0x0110, UNIT_MAX_MINUTES: 0x0113,
  ROOM_TEMPERATURE_ROUNDED: 0x0116,
  PACK_TYPE_AT: 0x011d, CORE_ID: 0x011f, CORE_REVISION: 0x0121, CORE_RELEASE: 0x0122,
  STRUCTURE_VERSIONS_AT: 0x0123,
  MINUTES_LEFT: 0x0125, OUTPUTS: 0x0127, ROOM_TEMPERATURE: 0x0128,
  UNIT_MIN_TEMPERATURE: 0x000b, UNIT_MAX_TEMPERATURE: 0x000d,

  FLAG_WATER: 1 << 4,
  OUT_DRAIN_SHUT: 1 << 0, OUT_HEATER: 1 << 2, OUT_FILL: 1 << 3,
  ROOM_PLACEHOLDER: 450, ROOM_ROUNDED_PLACEHOLDER: 500,

  MIN_MINUTES: 2,
  // Hard caps, in code only. Nothing above these is ever written.
  HARD_MAX_MINUTES: 60,
  HARD_MAX_TEMPERATURE: 880, // 120 °F, the top of Mr. Steam's own range; the unit's reported maximum also applies
};

// Temperatures are tenths of a °F above 32: raw 780 = 110 °F = 43.3 °C.
const rawToF = (raw) => raw / 10 + 32;
const fToRaw = (f) => Math.round((f - 32) * 10);
const rawToC = (raw) => raw / 18;
const cToRaw = (c) => Math.round(c * 18);

const ERROR_NAMES = {
  '272:0': 'power fail', '272:1': 'Prr2', '272:2': 'Prr1', '272:3': 'H2O2', '272:4': 'slave H2O2',
  '272:5': 'key stuck', '272:6': 'flash', '272:7': 'Prr3', '273:0': 'Prr4',
};

// ------------------------------------------------------------------- wire
const enc = (s) => Buffer.from(s, 'latin1');

function buildPacket(src, dst, data) {
  return Buffer.concat([enc('<PACKT><SRCCN>'), src, enc('</SRCCN><DESCN>'), dst, enc('</DESCN><DATAS>'), data, enc('</DATAS></PACKT>')]);
}

function parsePacket(buf) {
  const head = enc('<PACKT><SRCCN>');
  const tail = enc('</DATAS></PACKT>');
  if (!buf.subarray(0, head.length).equals(head) || !buf.subarray(buf.length - tail.length).equals(tail)) return null;
  const rest = buf.subarray(head.length, buf.length - tail.length);
  const a = rest.indexOf(enc('</SRCCN><DESCN>'));
  if (a < 0) return null;
  const b = rest.indexOf(enc('</DESCN><DATAS>'), a);
  if (b < 0) return null;
  return {
    source: rest.subarray(0, a),
    destination: rest.subarray(a + 15, b),
    data: rest.subarray(b + 15),
  };
}

function parseHello(buf) {
  const m = /^<HELLO>([\s\S]*)<\/HELLO>$/.exec(buf.toString('latin1'));
  if (!m) return null;
  const [spa, ...nameParts] = m[1].split('|');
  if (!spa.startsWith('SPA') || nameParts.length === 0) return null;
  let mac = spa.slice(3).toLowerCase().replace(/-/g, ':');
  if (/^[0-9a-f]{12}$/.test(mac)) mac = mac.match(/../g).join(':');
  return { spaId: enc(spa), mac, name: Buffer.from(nameParts.join('|'), 'latin1').toString('utf8') };
}

const byte = (v) => Buffer.from([v & 0xff]);
const word = (v) => Buffer.from([(v >> 8) & 0xff, v & 0xff]);

const build = {
  hello: () => enc('<HELLO>1</HELLO>'),
  ping: () => enc('APING'),
  files: (seq) => Buffer.concat([enc('SFILE'), byte(seq)]),
  read: (seq, start, length) => Buffer.concat([enc('STATU'), byte(seq), word(start), word(length)]),
  pushAck: (seq) => Buffer.concat([enc('STATQ'), byte(seq)]),
  write(seq, address, value, size, versions) {
    const valueBytes = size === 2 ? word(value) : byte(value);
    const body = Buffer.concat([byte(0x46), byte(versions.config), byte(versions.status), word(address), valueBytes]);
    return Buffer.concat([enc('SPACK'), byte(seq), byte(L.PACK_TYPE), byte(body.length), body]);
  },
};

// ------------------------------------------------------------- allow-list
const WRITABLE = new Map([[L.STEAM, 1], [L.AROMA, 1], [L.CHROMA, 1], [L.MINUTES, 2], [L.TARGET_TEMPERATURE, 2]]);

class WriteRefused extends Error {}

/** Throws unless the write is allowed; returns its size in bytes. */
function checkWrite(address, value, limits) {
  if (!WRITABLE.has(address)) throw new WriteRefused(`address 0x${address.toString(16)} is never written`);
  if (!Number.isInteger(value)) throw new WriteRefused(`value ${value} is not a whole number`);
  if (address === L.STEAM || address === L.AROMA || address === L.CHROMA) {
    if (value !== 0 && value !== 1) throw new WriteRefused('on/off takes only 0 or 1');
  } else if (address === L.MINUTES) {
    if (value > L.HARD_MAX_MINUTES) throw new WriteRefused(`minutes ${value} above the hard cap of 60`);
    if (limits.minutesMax == null) throw new WriteRefused('the minutes ceiling is not known');
    if (value < L.MIN_MINUTES || value > limits.minutesMax) throw new WriteRefused(`minutes ${value} outside ${L.MIN_MINUTES}..${limits.minutesMax}`);
  } else if (address === L.TARGET_TEMPERATURE) {
    if (value > L.HARD_MAX_TEMPERATURE) throw new WriteRefused(`temperature ${rawToF(value)} °F above the hard cap of 120 °F`);
    if (limits.temperatureMin == null || limits.temperatureMax == null) throw new WriteRefused('the temperature range is not known');
    if (value < limits.temperatureMin || value > limits.temperatureMax) {
      throw new WriteRefused(`temperature ${rawToF(value)} °F outside ${rawToF(limits.temperatureMin)}..${rawToF(limits.temperatureMax)} °F`);
    }
  }
  return WRITABLE.get(address);
}

const plausible = (v) => v != null && v > 0 && v < 0xffff;

// --------------------------------------------------------------- the client
class Intouch2Error extends Error {}

/** One read's chunks, assembled only from one whole chain that fits. */
class PendingRead {
  constructor(length, accept) {
    this.length = length;
    this.accept = accept;
    this.chain = [];
    this.size = 0;
    this.result = null;
    this.incomplete = false;
  }

  add(chunk) {
    if (this.result) return;
    if (chunk.index === 0) {
      this.chain = []; this.size = 0;
    } else if (!this.chain.length || chunk.index !== this.chain[this.chain.length - 1].next) {
      this.chain = []; this.size = 0;
      if (chunk.next === 0 && chunk.index * CHUNK_SIZE + chunk.data.length === this.length) this.incomplete = true;
      return;
    }
    this.chain.push(chunk);
    this.size += chunk.data.length;
    if (this.size > this.length) { this.chain = []; this.size = 0; return; }
    if (chunk.next !== 0) return;
    const data = Buffer.concat(this.chain.map((c) => c.data));
    this.chain = []; this.size = 0;
    if (data.length === this.length && this.accept(data)) this.result = data;
  }
}

/** The structure versions named by the module's files, e.g. MrSt_C02.xml + MrSt_S02.xml -> {config: 2, status: 2}. */
function layoutVersions(files) {
  const c = files.map((f) => /^MrSt_C(\d+)\.xml$/.exec(f)).find(Boolean);
  const st = files.map((f) => /^MrSt_S(\d+)\.xml$/.exec(f)).find(Boolean);
  return c && st ? { config: Number(c[1]), status: Number(st[1]) } : null;
}

function statusBlockFits(data, versions) {
  const v = L.STRUCTURE_VERSIONS_AT - L.STATUS_START;
  return data.length === L.STATUS_LENGTH
    && data[L.PACK_TYPE_AT - L.STATUS_START] === L.PACK_TYPE
    && data[v] === versions.config && data[v + 1] === versions.status;
}

const DEFAULT_TIMING = {
  helloTimeout: 1000, helloTries: 3,
  pingGate: 6000, pingGateInterval: 500,
  filesTimeout: 2000, filesTries: 6,
  readTimeout: 2000, readTries: 5,
  pingInterval: 3000, lostAfter: 15000, resyncInterval: 300000,
  reconnectDelays: [5000, 10000, 20000, 40000, 60000],
  writeConfirm: 2000, writeTries: 3,
  offInterval: 1000, offWindow: 8000,
};

class Intouch2Client extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.host
   * @param {number} [o.port]
   * @param {{debug:Function, info:Function, warn:Function}} [o.log]
   * @param {object} [o.timing]
   */
  constructor({ host, port = PORT, log, timing } = {}) {
    super();
    this.host = host;
    this.port = port;
    this.log = log || { debug() {}, info() {}, warn() {} };
    this.t = { ...DEFAULT_TIMING, ...(timing || {}) };

    this.socket = null;
    this.clientId = null;
    this.spaId = null;
    this.module = null; // {mac, name, files}
    this.connected = false;
    this.closed = false;

    this.memory = new Map();
    this.told = new Map();     // address -> message number it was last told at
    this.pushed = new Map();   // address -> message number of the last push
    this.msgNo = 0;
    this.seq = 0;
    this.pingAnswers = 0;
    this.lastPingAnswer = 0;
    this.read = null;
    this.readLock = Promise.resolve();
    this.commandLock = Promise.resolve();
    this.waiters = new Set();
    this.hello = null;
    this.files = null;
    this.roomLive = false;
    this.roomAtRest = undefined;
    this.statusKnown = false;
    this.configKnown = false;
  }

  // ------------------------------------------------------------ plumbing
  async open() {
    if (this.socket) return;
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(this.host)) {
      const { address } = await require('node:dns').promises.lookup(this.host, { family: 4 });
      this.address = address;
    } else {
      this.address = this.host;
    }
    this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: false });
    this.socket.on('message', (msg, rinfo) => {
      if (rinfo.address !== this.address) return;
      this.received(msg);
    });
    this.socket.on('error', (err) => this.log.debug(`UDP error: ${err.message}`));
    await new Promise((resolve) => this.socket.bind(0, resolve));
  }

  sendRaw(buf) {
    if (!this.socket) throw new Intouch2Error('no socket');
    this.socket.send(buf, this.port, this.address);
  }

  send(data) {
    if (!this.spaId) throw new Intouch2Error('no module');
    this.sendRaw(buildPacket(this.clientId, this.spaId, data));
  }

  nextSeq() { this.seq = (this.seq % 255) + 1; return this.seq; }

  notify() { for (const w of [...this.waiters]) w(); }

  /** Resolve true when cond() holds, false after ms. */
  waitFor(cond, ms) {
    if (cond()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const check = () => { if (cond()) done(true); };
      const timer = setTimeout(() => done(false), Math.max(0, ms));
      const done = (v) => { clearTimeout(timer); this.waiters.delete(check); resolve(v); };
      this.waiters.add(check);
    });
  }

  received(buf) {
    if (this.closed) return;
    try { this.handle(buf); } finally { this.notify(); }
  }

  handle(buf) {
    if (buf.subarray(0, 7).toString('latin1') === '<HELLO>') {
      const h = parseHello(buf);
      if (h && !this.hello) this.hello = h;
      return;
    }
    const p = parsePacket(buf);
    if (!p || !this.spaId || !p.source.equals(this.spaId) || !p.destination.equals(this.clientId)) return;
    const verb = p.data.subarray(0, 5).toString('latin1');
    const d = p.data;
    switch (verb) {
      case 'APING':
        this.pingAnswers++;
        this.lastPingAnswer = Date.now();
        break;
      case 'FILES':
        this.files = d.subarray(5).toString('latin1').split(',').filter(Boolean);
        break;
      case 'STATV': {
        if (d.length < 8) return;
        const chunk = { index: d[5], next: d[6], data: d.subarray(8) };
        if (chunk.data.length !== d[7]) return;
        if (this.read) this.read.add(chunk);
        break;
      }
      case 'STATP': {
        if (d.length < 6) return;
        const count = d[5];
        const entries = d.subarray(6);
        if (entries.length !== 4 * count) return;
        try { this.send(build.pushAck(this.nextSeq())); } catch { /* ignore */ }
        this.msgNo++;
        let changed = false;
        for (let i = 0; i < entries.length; i += 4) {
          const address = entries.readUInt16BE(i);
          changed = this.apply(address, entries.subarray(i + 2, i + 4), this.msgNo, true) || changed;
        }
        this.followRoom();
        if (changed) this.emit('change');
        break;
      }
      default:
        break; // PACKS and anything else: nothing to do
    }
  }

  apply(start, data, number, pushed) {
    let changed = false;
    for (let i = 0; i < data.length; i++) {
      const address = start + i;
      if (!pushed && (this.pushed.get(address) ?? -1) > number) continue;
      if (this.memory.get(address) !== data[i]) { changed = true; this.memory.set(address, data[i]); }
      this.told.set(address, number);
      if (pushed) this.pushed.set(address, number);
    }
    return changed;
  }

  byte(a) { return this.memory.get(a) ?? 0; }
  word(a) { return ((this.memory.get(a) ?? 0) << 8) | (this.memory.get(a + 1) ?? 0); }

  followRoom() {
    const st = this.status();
    if (!(this.connected && st.steamOn)) {
      this.roomLive = false;
      this.roomAtRest = this.roomWord();
    } else if (this.roomWord() !== this.roomAtRest) {
      this.roomLive = true;
    }
  }

  roomWord() {
    for (const a of [L.ROOM_TEMPERATURE, L.ROOM_TEMPERATURE_ROUNDED]) {
      if (!this.memory.has(a) || !this.memory.has(a + 1)) return null;
    }
    const r = this.word(L.ROOM_TEMPERATURE);
    if (r === L.ROOM_PLACEHOLDER && this.word(L.ROOM_TEMPERATURE_ROUNDED) === L.ROOM_ROUNDED_PLACEHOLDER) return null;
    return r;
  }

  // ------------------------------------------------------------- status
  get versions() {
    return this.module ? layoutVersions(this.module.files) : null;
  }

  get writable() {
    const v = this.versions;
    return !!v && v.config === v.status && L.KNOWN_VERSIONS.includes(v.config);
  }

  status() {
    const errors = this.word(L.ERRORS);
    const outputs = this.byte(L.OUTPUTS);
    const steam = this.byte(L.STEAM);
    const errorNames = [];
    for (const [addr, b] of [[L.ERRORS, errors >> 8], [L.ERRORS + 1, errors & 0xff]]) {
      for (let bit = 0; bit < 8; bit++) if (b & (1 << bit)) errorNames.push(ERROR_NAMES[`${addr}:${bit}`] || `0x${addr.toString(16)} bit ${bit}`);
    }
    const steamOn = steam !== 0;
    let phase = 'off';
    if (steamOn) phase = outputs & L.OUT_FILL ? 'filling' : outputs & L.OUT_HEATER ? 'heating' : 'at temperature';
    else if (outputs & L.OUT_DRAIN_SHUT) phase = 'drain pending';
    const room = this.roomWord();
    return {
      known: this.statusKnown,
      steamOn,
      minutes: this.word(L.MINUTES),
      targetRaw: this.word(L.TARGET_TEMPERATURE),
      minutesLeft: this.word(L.MINUTES_LEFT),
      water: Boolean(this.byte(L.FLAGS) & L.FLAG_WATER),
      heating: Boolean(outputs & L.OUT_HEATER),
      phase,
      problem: errors !== 0,
      errorNames,
      roomRaw: this.roomLive && room != null ? room : null,
      unitMaxMinutes: this.word(L.UNIT_MAX_MINUTES),
      unitMinTemperature: this.configKnown ? this.word(L.UNIT_MIN_TEMPERATURE) : null,
      unitMaxTemperature: this.configKnown ? this.word(L.UNIT_MAX_TEMPERATURE) : null,
      firmware: this.statusKnown ? `MrSteam ${this.word(L.CORE_ID)} v${this.byte(L.CORE_REVISION)}.${this.byte(L.CORE_RELEASE)}` : null,
    };
  }

  /** Ranges in force, from the unit's own limits, the caller's ceilings and the hard caps. */
  limits({ minutesCeiling, temperatureCeilingRaw }) {
    const st = this.status();
    const unitMax = plausible(st.unitMaxMinutes) ? st.unitMaxMinutes : null;
    const minutesMax = unitMax == null ? null : Math.min(unitMax, minutesCeiling, L.HARD_MAX_MINUTES);
    const tMin = plausible(st.unitMinTemperature) ? st.unitMinTemperature : null;
    const tMaxUnit = plausible(st.unitMaxTemperature) ? st.unitMaxTemperature : null;
    const temperatureMax = tMaxUnit == null ? null : Math.min(tMaxUnit, temperatureCeilingRaw, L.HARD_MAX_TEMPERATURE);
    return { minutesMax, temperatureMin: tMin, temperatureMax };
  }

  // ------------------------------------------------------------- session
  async connect() {
    this.setConnected(false);
    await this.open();
    this.clientId = enc('IOS' + crypto.randomUUID());
    this.hello = null;
    this.files = null;

    for (let i = 0; i < this.t.helloTries && !this.hello; i++) {
      this.sendRaw(build.hello());
      await this.waitFor(() => this.hello, this.t.helloTimeout);
    }
    if (!this.hello) throw new Intouch2Error(`no answer from a SteamLinx module at ${this.host}`);
    this.spaId = this.hello.spaId;

    const before = this.pingAnswers;
    const deadline = Date.now() + this.t.pingGate;
    while (this.pingAnswers === before) {
      if (Date.now() >= deadline) throw new Intouch2Error(`${this.host} answers no ping`);
      this.send(build.ping());
      await this.waitFor(() => this.pingAnswers > before, this.t.pingGateInterval);
    }

    for (let i = 0; i < this.t.filesTries && !this.files; i++) {
      if (i) this.send(build.ping()); // stay in the module's list of live clients
      this.send(build.files(this.nextSeq()));
      await this.waitFor(() => this.files, this.t.filesTimeout);
    }
    if (!this.files) throw new Intouch2Error(`${this.host} names no structure files`);
    if (!this.files.some((f) => f.startsWith('MrSt_'))) throw new Intouch2Error(`${this.host} is not a Mr. Steam module (files ${this.files.join(', ')})`);
    this.module = { mac: this.hello.mac, name: this.hello.name, files: this.files };
    if (!this.writable) {
      this.log.warn(`Module reports structure files ${this.files.join(', ')}; this plugin knows MrSteam layout versions ${L.KNOWN_VERSIONS.join(' and ')}. Read-only: it will not start or stop steam.`);
    }

    await this.readBlock(L.STATUS_START, L.STATUS_LENGTH);
    this.statusKnown = true;
    await this.readBlock(L.CONFIG_START, L.CONFIG_LENGTH);
    this.configKnown = true;
    this.lastPingAnswer = Date.now();
    this.setConnected(true);
    return this.module;
  }

  setConnected(v) {
    if (this.connected === v) return;
    this.connected = v;
    this.followRoom();
    this.emit(v ? 'connected' : 'disconnected');
    this.emit('change');
    this.notify();
  }

  /** Stay connected until close(): keep alive, resync, reconnect with back-off. */
  async run() {
    let failures = 0;
    while (!this.closed) {
      if (!this.connected) {
        try {
          await this.connect();
          failures = 0;
          continue;
        } catch (err) {
          if (this.closed) return;
          this.emit('connectError', err);
          const delay = this.t.reconnectDelays[Math.min(failures, this.t.reconnectDelays.length - 1)];
          failures++;
          await new Promise((r) => { this.sleepTimer = setTimeout(r, delay); });
          continue;
        }
      }
      await this.keepAlive();
    }
  }

  async keepAlive() {
    let nextPing = Date.now();
    let nextResync = Date.now() + this.t.resyncInterval;
    while (this.connected && !this.closed) {
      const now = Date.now();
      if (now - this.lastPingAnswer >= this.t.lostAfter) {
        this.log.info(`SteamLinx module at ${this.host} stopped answering`);
        this.setConnected(false);
        return;
      }
      if (now >= nextPing) {
        try { this.send(build.ping()); } catch { /* socket gone */ }
        nextPing = now + this.t.pingInterval;
      }
      if (now >= nextResync) {
        nextResync = now + this.t.resyncInterval;
        this.readBlock(L.STATUS_START, L.STATUS_LENGTH).catch((e) => this.log.debug(`Resync failed: ${e.message}`));
      }
      await new Promise((r) => { this.sleepTimer = setTimeout(r, Math.max(50, Math.min(nextPing, nextResync) - Date.now())); });
    }
  }

  close() {
    this.closed = true;
    clearTimeout(this.sleepTimer);
    this.connected = false;
    if (this.socket) { try { this.socket.close(); } catch { /* ignore */ } this.socket = null; }
    this.notify();
  }

  /** Serialise fn behind lock (a property name holding a promise). */
  locked(lockName, fn) {
    const run = this[lockName].then(fn, fn);
    this[lockName] = run.catch(() => {});
    return run;
  }

  // ------------------------------------------------------------------ reads
  readBlock(start, length, tries = this.t.readTries) {
    return this.locked('readLock', async () => {
      const accept = start === L.STATUS_START && length === L.STATUS_LENGTH && this.writable ? (d) => statusBlockFits(d, this.versions) : () => true;
      let asked = null;
      let secondLook = true;
      while (tries > 0 && !this.closed) {
        const pending = new PendingRead(length, accept);
        this.read = pending;
        this.msgNo++;
        if (asked == null) asked = this.msgNo;
        this.send(build.read(this.nextSeq(), start, length));
        await this.waitFor(() => pending.result || pending.incomplete, this.t.readTimeout);
        this.read = null;
        const result = pending.result;
        if (result) {
          // A read that would flip on/off against what we were told is believed
          // only when the next read agrees: answers carry no sequence number
          // and can be stale or meant for another client.
          if (secondLook && this.doubtedBytes(start, result, asked)) {
            secondLook = false;
            continue;
          }
          const changed = this.apply(start, result, asked, false);
          this.followRoom();
          if (changed) this.emit('change');
          this.notify();
          return result;
        }
        tries--;
      }
      throw new Intouch2Error(`no complete answer reading 0x${start.toString(16)} x ${length}`);
    });
  }

  doubtedBytes(start, data, asked) {
    if (start !== L.STATUS_START) return null;
    const diffs = [];
    for (let i = 0; i < data.length; i++) {
      const a = start + i;
      if (!this.memory.has(a) || (this.pushed.get(a) ?? -1) > asked) continue;
      if (a === L.STEAM && this.memory.get(a) !== data[i]) diffs.push(`${a}=${data[i]}`);
    }
    return diffs.length ? diffs.join(',') : null;
  }

  // ----------------------------------------------------------------- writes
  sendWrite(address, value, size) {
    this.send(build.write(this.nextSeq(), address, value, size, this.versions));
  }

  /** The value at address, told after message number mark. */
  seen(address, size, value, mark) {
    const toldAt = Math.max(...Array.from({ length: size }, (_, i) => this.told.get(address + i) ?? -1));
    const current = size === 2 ? this.word(address) : this.byte(address);
    return toldAt > mark && current === value;
  }

  async confirm(address, size, value, mark, stop) {
    const ok = () => this.seen(address, size, value, mark) || (stop && stop());
    if (await this.waitFor(ok, this.t.writeConfirm)) return this.seen(address, size, value, mark);
    try { await this.readBlock(L.STATUS_START, L.STATUS_LENGTH, 1); } catch { /* counted as not seen */ }
    return this.seen(address, size, value, mark);
  }

  async writeValue(address, value, limits, { whileOnMark } = {}) {
    const size = checkWrite(address, value, limits);
    for (let attempt = 0; attempt < this.t.writeTries; attempt++) {
      if (whileOnMark != null && this.offSince(whileOnMark)) throw new Intouch2Error('steam was turned off elsewhere');
      const mark = this.msgNo;
      this.msgNo++;
      this.sendWrite(address, value, size);
      if (await this.confirm(address, size, value, mark, () => whileOnMark != null && this.offSince(whileOnMark))) return;
    }
    throw new Intouch2Error(`the unit did not accept 0x${address.toString(16)} = ${value}`);
  }

  offSince(mark) {
    return (this.pushed.get(L.STEAM) ?? -1) > mark && this.byte(L.STEAM) === 0;
  }

  /**
   * Start steam: on (sent once), then minutes, then temperature, each confirmed.
   * If anything fails after on went out, off is sent until the unit shows it.
   */
  startSession(minutes, temperatureRaw, ceilings) {
    if (!this.connected) return Promise.reject(new Intouch2Error('the SteamLinx module is not connected'));
    if (!this.writable) return Promise.reject(new Intouch2Error('unknown module layout; read-only'));
    const limits = this.limits(ceilings);
    checkWrite(L.MINUTES, minutes, limits);
    checkWrite(L.TARGET_TEMPERATURE, temperatureRaw, limits);
    return this.locked('commandLock', async () => {
      const st = this.status();
      if (st.problem) throw new Intouch2Error(`the unit reports a problem (${st.errorNames.join(', ')})`);
      if (st.steamOn) return false;
      const onMark = this.msgNo;
      this.msgNo++;
      checkWrite(L.STEAM, 1, limits);
      this.sendWrite(L.STEAM, 1, 1);
      try {
        if (!(await this.confirm(L.STEAM, 1, 1, onMark))) {
          throw new Intouch2Error('the unit did not turn on (with a TempoFlex, remote starts are refused for 30 minutes after an untouched warm-up)');
        }
        await this.writeValue(L.MINUTES, minutes, limits, { whileOnMark: onMark });
        await this.writeValue(L.TARGET_TEMPERATURE, temperatureRaw, limits, { whileOnMark: onMark });
      } catch (err) {
        if (!this.offSince(onMark)) {
          try { await this.offUntilShown(); } catch (e) { this.log.warn(`Could not confirm off after a failed start: ${e.message}; the unit's own timer will end it`); }
        }
        throw err;
      }
      return true;
    });
  }

  /** Change minutes or temperature of the running session. */
  adjustSession(address, value, ceilings) {
    const limits = this.limits(ceilings);
    checkWrite(address, value, limits);
    return this.locked('commandLock', async () => {
      if (!this.status().steamOn) throw new Intouch2Error('steam is not running');
      await this.writeValue(address, value, limits, { whileOnMark: this.msgNo });
    });
  }

  stopSession() {
    return this.locked('commandLock', () => this.offUntilShown());
  }

  /** Send off every offInterval until the unit shows off, at most offWindow. Off is always safe. */
  async offUntilShown() {
    const mark = this.msgNo;
    this.msgNo++;
    const deadline = Date.now() + this.t.offWindow;
    let sends = 0;
    while (Date.now() < deadline && !this.closed) {
      try { this.send(build.ping()); this.sendWrite(L.STEAM, 0, 1); sends++; } catch (e) { throw new Intouch2Error(`could not send off: ${e.message}`); }
      if (await this.waitFor(() => this.seen(L.STEAM, 1, 0, mark), this.t.offInterval / 2)) return;
      this.readBlock(L.STATUS_START, L.STATUS_LENGTH, 1).catch(() => {});
      if (await this.waitFor(() => this.seen(L.STEAM, 1, 0, mark), this.t.offInterval / 2)) return;
    }
    if (this.seen(L.STEAM, 1, 0, mark)) return;
    throw new Intouch2Error(`off was sent ${sends} times and the unit did not show it`);
  }
}

/** Broadcast HELLO and collect answering modules for `ms`. */
async function discover(ms = 3000, broadcast = '255.255.255.255', port = PORT) {
  const sock = dgram.createSocket('udp4');
  const found = new Map();
  sock.on('message', (msg, rinfo) => {
    const h = parseHello(msg);
    if (h) found.set(h.mac, { host: rinfo.address, mac: h.mac, name: h.name });
  });
  await new Promise((r) => sock.bind(0, r));
  sock.setBroadcast(true);
  const hello = build.hello();
  sock.send(hello, port, broadcast);
  setTimeout(() => sock.send(hello, port, broadcast), ms / 3);
  await new Promise((r) => setTimeout(r, ms));
  sock.close();
  return [...found.values()];
}

module.exports = {
  Intouch2Client, Intouch2Error, WriteRefused, discover, checkWrite,
  layout: L, rawToF, fToRaw, rawToC, cToRaw,
  _wire: { build, buildPacket, parsePacket, parseHello, PendingRead, statusBlockFits, layoutVersions, CHUNK_SIZE },
};

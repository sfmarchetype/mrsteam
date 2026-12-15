'use strict';

// A stand-in SteamLinx module on loopback, built from the documented protocol.
// Used by the tests; run directly to try the plugin without a real unit:
//   node test/fake-module.js [port]

const dgram = require('node:dgram');
const { _wire, layout: L } = require('../lib/intouch2');

const { buildPacket, parsePacket } = _wire;
const enc = (s) => Buffer.from(s, 'latin1');

class FakeModule {
  constructor({ port = 0, mac = '00005e005301', name = 'Test Steamer', dropFirstChunkEvery = 0, version = 3 } = {}) {
    this.version = version;
    this.port = port;
    this.mac = mac;
    this.name = name;
    this.spaId = enc('SPA' + mac);
    this.mem = Buffer.alloc(0x200);
    this.clients = new Map(); // id -> {address, port, pinged}
    this.writes = [];
    this.reads = 0;
    this.dropFirstChunkEvery = dropFirstChunkEvery;
    this.refuseStarts = false;
    // config block
    this.mem.writeUInt16BE(700, L.UNIT_MIN_TEMPERATURE); // 102 °F
    this.mem.writeUInt16BE(880, L.UNIT_MAX_TEMPERATURE); // 120 °F
    // status block
    this.mem.writeUInt16BE(20, L.MINUTES);
    this.mem.writeUInt16BE(780, L.TARGET_TEMPERATURE);
    this.mem[L.FLAGS] = L.FLAG_WATER;
    this.mem.writeUInt16BE(60, L.UNIT_MAX_MINUTES);
    this.mem.writeUInt16BE(500, L.ROOM_TEMPERATURE_ROUNDED);
    this.mem[L.PACK_TYPE_AT] = L.PACK_TYPE;
    this.mem.writeUInt16BE(90, L.CORE_ID);
    this.mem[L.CORE_REVISION] = 11;
    this.mem[L.STRUCTURE_VERSIONS_AT] = version;
    this.mem[L.STRUCTURE_VERSIONS_AT + 1] = version;
    this.mem.writeUInt16BE(450, L.ROOM_TEMPERATURE);
  }

  start() {
    this.sock = dgram.createSocket('udp4');
    this.sock.on('message', (m, r) => this.onMessage(m, r));
    this.timer = setInterval(() => this.tick(), 1000);
    return new Promise((res) => this.sock.bind(this.port, '127.0.0.1', () => { this.port = this.sock.address().port; res(this); }));
  }

  stop() { clearInterval(this.timer); this.sock.close(); }

  sendTo(client, data) {
    this.sock.send(buildPacket(this.spaId, enc(client.id), data), client.port, client.address);
  }

  onMessage(msg, r) {
    if (msg.toString('latin1') === '<HELLO>1</HELLO>') {
      this.sock.send(enc(`<HELLO>SPA${this.mac}|${this.name}</HELLO>`), r.port, r.address);
      return;
    }
    const p = parsePacket(msg);
    if (!p || !p.destination.equals(this.spaId)) return;
    const id = p.source.toString('latin1');
    let c = this.clients.get(id);
    if (!c) { c = { id, address: r.address, port: r.port, pinged: false }; this.clients.set(id, c); }
    const verb = p.data.subarray(0, 5).toString('latin1');
    const d = p.data;
    if (verb === 'APING') { c.pinged = true; this.sendTo(c, Buffer.concat([enc('APING'), Buffer.from([0])])); return; }
    if (!c.pinged) return; // the module ignores a client until it has answered its ping
    if (verb === 'SFILE') this.sendTo(c, enc(`FILES,MrSt_C0${this.version}.xml,MrSt_S0${this.version}.xml`));
    else if (verb === 'STATU') {
      this.reads++;
      const start = d.readUInt16BE(6);
      const len = d.readUInt16BE(8);
      const data = this.mem.subarray(start, start + len);
      const n = Math.ceil(len / 39);
      for (let i = 0; i < n; i++) {
        if (this.dropFirstChunkEvery && i === 0 && this.reads % this.dropFirstChunkEvery === 0) continue;
        const part = data.subarray(i * 39, i * 39 + 39);
        const next = i === n - 1 ? 0 : i + 1;
        this.sendTo(c, Buffer.concat([enc('STATV'), Buffer.from([i, next, part.length]), part]));
      }
    } else if (verb === 'SPACK') {
      const body = d.subarray(8);
      if (body[1] !== this.version || body[2] !== this.version) return; // wrong versions quoted: ignored
      const address = body.readUInt16BE(3);
      const value = body.subarray(5);
      this.writes.push({ address, value: value.length === 2 ? value.readUInt16BE(0) : value[0] });
      this.sendTo(c, enc('PACKS'));
      if (address === L.STEAM && value[0] === 1 && this.refuseStarts) return;
      this.set(address, value);
      if (address === L.STEAM) this.onSteam(value[0]);
      if (address === L.MINUTES && this.mem[L.STEAM]) this.set(L.MINUTES_LEFT, Buffer.from(value));
    }
  }

  /** Change memory and push to every client that pings. */
  set(address, bytes) {
    const changed = [];
    for (let i = 0; i < bytes.length; i++) {
      if (this.mem[address + i] !== bytes[i]) { this.mem[address + i] = bytes[i]; changed.push(address + i); }
    }
    if (!changed.length) return;
    const starts = [...new Set(changed.map((a) => a - (a % 2 === 1 && changed.includes(a - 1) ? 1 : 0)))];
    const entries = starts.map((a) => Buffer.concat([Buffer.from([a >> 8, a & 0xff]), this.mem.subarray(a, a + 2)]));
    const push = Buffer.concat([enc('STATP'), Buffer.from([entries.length]), ...entries]);
    for (const c of this.clients.values()) if (c.pinged) this.sendTo(c, push);
  }

  onSteam(on) {
    if (on) {
      this.left = this.mem.readUInt16BE(L.MINUTES);
      this.set(L.MINUTES_LEFT, Buffer.from([0, this.left]));
      this.set(L.OUTPUTS, Buffer.from([L.OUT_FILL | L.OUT_DRAIN_SHUT]));
    } else {
      this.set(L.MINUTES_LEFT, Buffer.from([0, 0]));
      this.set(L.MINUTES, Buffer.from([0, 20]));
      this.set(L.TARGET_TEMPERATURE, Buffer.from([780 >> 8, 780 & 0xff]));
      this.set(L.OUTPUTS, Buffer.from([L.OUT_DRAIN_SHUT]));
    }
  }

  /** Wall control: someone presses a button, giving a room reading. */
  pressButton(roomRaw = 523) {
    this.set(L.ROOM_TEMPERATURE, Buffer.from([roomRaw >> 8, roomRaw & 0xff]));
    const rounded = Math.round((roomRaw + 50) / 10) * 10;
    this.set(L.ROOM_TEMPERATURE_ROUNDED, Buffer.from([rounded >> 8, rounded & 0xff]));
  }

  wallOff() { this.set(L.STEAM, Buffer.from([0])); this.onSteam(0); }

  tick() {
    if (this.mem[L.STEAM] && this.mem[L.OUTPUTS] & L.OUT_FILL) this.set(L.OUTPUTS, Buffer.from([L.OUT_HEATER | L.OUT_DRAIN_SHUT]));
  }
}

module.exports = { FakeModule };

if (require.main === module) {
  new FakeModule({ port: Number(process.argv[2]) || 10022 }).start().then((m) => console.log(`Fake SteamLinx module on 127.0.0.1:${m.port}`));
}

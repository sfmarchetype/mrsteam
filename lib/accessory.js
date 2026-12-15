'use strict';

const { parseShadow } = require('./decode');
const { MrSteamAuthError } = require('./api');

// After a command, don't read for a while: a read connects as thingName and
// briefly kicks the wall unit offline, which can interrupt it applying the command.
const POST_COMMAND_SETTLE_MS = 15000;

class SteamAccessory {
  /**
   * @param {import('./platform').MrSteamPlatform} platform
   * @param {import('homebridge').PlatformAccessory} accessory
   */
  constructor(platform, accessory) {
    this.platform = platform;
    this.accessory = accessory;
    this.log = platform.log;
    this.client = platform.client;
    this.config = platform.options;
    this.device = accessory.context.device;
    this.hap = platform.api.hap;

    this.state = null;
    this.holdUntil = 0;
    this.failures = 0;
    this.pollTimer = null;
    this.settleTimer = null;

    const { Service, Characteristic } = this.hap;

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'Mr. Steam')
      .setCharacteristic(Characteristic.Model, this.config.modelNumber)
      .setCharacteristic(Characteristic.SerialNumber, String(this.device.deviceId || this.device.thingName));

    this.setupMainService();
    this.setupTemperatureSensors();
  }

  get name() {
    return this.accessory.displayName;
  }

  // ------------------------------------------------------------ services
  setupMainService() {
    const { Service, Characteristic } = this.hap;
    const wantValve = this.config.accessoryType !== 'switch';
    const keep = wantValve ? Service.Valve : Service.Switch;
    const drop = wantValve ? Service.Switch : Service.Valve;

    const stale = this.accessory.getServiceById(drop, 'steam');
    if (stale) this.accessory.removeService(stale);

    this.main = this.accessory.getServiceById(keep, 'steam');
    if (!this.main) {
      this.main = this.accessory.addService(keep, 'Steam', 'steam');
      this.setName(this.main, 'Steam');
    }

    if (wantValve) {
      this.main.setCharacteristic(Characteristic.ValveType, Characteristic.ValveType.SHOWER_HEAD);
      this.main.getCharacteristic(Characteristic.Active)
        .onGet(() => (this.state?.steaming ? 1 : 0))
        .onSet((v) => this.setSteam(v === 1 || v === true));
      this.main.getCharacteristic(Characteristic.InUse)
        .onGet(() => (this.state?.steaming ? 1 : 0));
      this.main.getCharacteristic(Characteristic.RemainingDuration)
        .setProps({ maxValue: 7200 })
        .onGet(() => this.remainingSeconds());
    } else {
      this.main.getCharacteristic(Characteristic.On)
        .onGet(() => Boolean(this.state?.steaming))
        .onSet((v) => this.setSteam(Boolean(v)));
    }
    this.main.setPrimaryService?.(true);
  }

  setupTemperatureSensors() {
    const { Service, Characteristic } = this.hap;
    const sensors = [
      { subtype: 'room', label: 'Steam Room', enabled: this.config.roomTemperatureSensor, key: 'roomTempC' },
      { subtype: 'head', label: 'Steam Head', enabled: this.config.steamHeadSensor, key: 'steamHeadTempC' },
    ];
    this.tempServices = {};
    for (const s of sensors) {
      let svc = this.accessory.getServiceById(Service.TemperatureSensor, s.subtype);
      if (!s.enabled) {
        if (svc) this.accessory.removeService(svc);
        continue;
      }
      if (!svc) {
        svc = this.accessory.addService(Service.TemperatureSensor, s.label, s.subtype);
        this.setName(svc, s.label);
      }
      svc.getCharacteristic(Characteristic.CurrentTemperature)
        .setProps({ minValue: -20, maxValue: 120 })
        .onGet(() => this.clampTemp(this.state?.[s.key]));
      this.tempServices[s.key] = svc;
    }
  }

  /** Create/remove one switch per program stored on the generator. */
  syncProgramSwitches() {
    const { Service, Characteristic } = this.hap;
    const programs = this.config.programSwitches ? (this.state?.programs || []) : [];
    const wanted = new Map(programs.map((p) => [`program-${p.id ?? p.program_name}`, p]));

    for (const svc of [...this.accessory.services]) {
      if (svc.UUID === Service.Switch.UUID && svc.subtype?.startsWith('program-') && !wanted.has(svc.subtype)) {
        this.accessory.removeService(svc);
      }
    }
    this.programServices = new Map();
    for (const [subtype, program] of wanted) {
      const label = this.programLabel(program.program_name);
      let svc = this.accessory.getServiceById(Service.Switch, subtype);
      if (!svc) {
        svc = this.accessory.addService(Service.Switch, label, subtype);
        this.setName(svc, label);
        this.log.info(`[${this.name}] Added program switch "${label}"`);
      }
      svc.getCharacteristic(Characteristic.On)
        .onGet(() => this.programIsRunning(subtype))
        .onSet((v) => this.setProgram(subtype, Boolean(v)));
      this.programServices.set(subtype, svc);
    }
  }

  programLabel(name) {
    if (name === 'default') return 'Steam Default';
    // App-made programs are often named like "25@45" (minutes @ temperature).
    const m = /^(\d+)@(\d+)$/.exec(name);
    if (m) return `Steam ${m[1]} min ${m[2]} degrees`;
    return `Steam ${name}`;
  }

  /** Name a newly created service (ConfiguredName keeps names sensible in iOS 16+). */
  setName(svc, name) {
    const { Characteristic } = this.hap;
    svc.setCharacteristic(Characteristic.Name, name);
    if (Characteristic.ConfiguredName) {
      if (!svc.testCharacteristic(Characteristic.ConfiguredName)) svc.addCharacteristic(Characteristic.ConfiguredName);
      svc.setCharacteristic(Characteristic.ConfiguredName, name);
    }
  }

  // --------------------------------------------------------- state helpers
  remainingSeconds() {
    if (!this.state?.steaming) return 0;
    const m = this.state.remainingMinutes;
    return m ? Math.min(7200, Math.max(0, m * 60)) : 0;
  }

  clampTemp(c) {
    if (c === null || c === undefined || Number.isNaN(c)) return 0;
    return Math.min(120, Math.max(-20, c));
  }

  programIsRunning(subtype) {
    if (!this.state?.steaming || !this.state.desiredProgram) return false;
    const p = this.state.desiredProgram;
    return `program-${p.id ?? p.program_name}` === subtype;
  }

  pickProgram() {
    const st = this.state;
    if (!st) return null;
    const preferred = this.config.defaultProgram;
    if (preferred) {
      const match = st.programs.find((p) => p.program_name === preferred);
      if (match) return match;
      this.log.warn(`[${this.name}] Program "${preferred}" not found on the generator; available: ${st.programs.map((p) => p.program_name).join(', ') || 'none'}`);
    }
    return st.desiredProgram || st.programs[0] || null;
  }

  pushState() {
    const { Characteristic } = this.hap;
    const st = this.state;
    if (!st) return;
    if (this.main.UUID === this.hap.Service.Valve.UUID) {
      this.main.updateCharacteristic(Characteristic.Active, st.steaming ? 1 : 0);
      this.main.updateCharacteristic(Characteristic.InUse, st.steaming ? 1 : 0);
      this.main.updateCharacteristic(Characteristic.RemainingDuration, this.remainingSeconds());
    } else {
      this.main.updateCharacteristic(Characteristic.On, st.steaming);
    }
    for (const [key, svc] of Object.entries(this.tempServices)) {
      if (st[key] !== null && st[key] !== undefined) {
        svc.updateCharacteristic(Characteristic.CurrentTemperature, this.clampTemp(st[key]));
      }
    }
    for (const [subtype, svc] of this.programServices || []) {
      svc.updateCharacteristic(Characteristic.On, this.programIsRunning(subtype));
    }
  }

  // ------------------------------------------------------------- polling
  start() {
    this.refresh();
    this.pollTimer = setInterval(() => this.refresh(), this.config.pollInterval * 1000);
  }

  stop() {
    clearInterval(this.pollTimer);
    clearTimeout(this.settleTimer);
  }

  async refresh() {
    if (Date.now() < this.holdUntil) return;
    try {
      const doc = await this.client.getShadow(this.device.thingName);
      const prevPrograms = JSON.stringify((this.state?.programs || []).map((p) => p.program_name));
      this.state = parseShadow(doc);
      if (this.failures >= 3) this.log.info(`[${this.name}] Connection to Mr. Steam restored`);
      this.failures = 0;
      if (this.state.firmware) {
        this.accessory.getService(this.hap.Service.AccessoryInformation)
          .updateCharacteristic(this.hap.Characteristic.FirmwareRevision, this.state.firmware);
      }
      if (JSON.stringify(this.state.programs.map((p) => p.program_name)) !== prevPrograms || !this.programServices) {
        this.syncProgramSwitches();
      }
      this.pushState();
      this.log.debug(`[${this.name}] steaming=${this.state.steaming} remaining=${this.state.remainingMinutes}m room=${this.state.roomTempC}C program=${this.state.currentProgramName}`);
    } catch (err) {
      this.failures++;
      const msg = `[${this.name}] Status update failed: ${err.message || err}`;
      if (err instanceof MrSteamAuthError) this.log.error(msg);
      else if (this.failures === 3) this.log.warn(`${msg} (3 failures in a row; will keep trying)`);
      else this.log.debug(msg);
    }
  }

  scheduleSettledRefresh() {
    this.holdUntil = Date.now() + POST_COMMAND_SETTLE_MS;
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.holdUntil = 0;
      this.refresh();
    }, POST_COMMAND_SETTLE_MS + 500);
  }

  // ------------------------------------------------------------ commands
  commsError(err) {
    this.log.error(`[${this.name}] ${err.message || err}`);
    return new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  async setSteam(on, program) {
    if (!this.state) await this.refresh();
    try {
      if (on) {
        const prog = program || this.pickProgram();
        if (!prog) {
          throw new Error('No steam programs found on the generator yet. Open the Mr. Steam app once, or wait for the first status update.');
        }
        this.log.info(`[${this.name}] Starting steam (program "${prog.program_name}")`);
        await this.client.updateDesired(this.device.thingName, { steamStatus: true, program: prog });
        if (this.state) this.state.desiredProgram = prog;
      } else {
        this.log.info(`[${this.name}] Stopping steam`);
        await this.client.updateDesired(this.device.thingName, { steamStatus: false });
      }
    } catch (err) {
      throw this.commsError(err);
    }
    if (this.state) {
      this.state.steaming = on;
      if (on && !this.state.remainingMinutes) this.state.remainingMinutes = this.state.sessionMinutes;
    }
    // Let HomeKit finish this write before we push related characteristics.
    setImmediate(() => this.pushState());
    this.scheduleSettledRefresh();
  }

  async setProgram(subtype, on) {
    const program = (this.state?.programs || []).find((p) => `program-${p.id ?? p.program_name}` === subtype);
    if (on) {
      if (!program) throw this.commsError(new Error('That program is no longer on the generator'));
      return this.setSteam(true, program);
    }
    // Turning a program switch off only stops steam if that program is the one running.
    if (this.programIsRunning(subtype)) return this.setSteam(false);
    setImmediate(() => this.pushState());
  }
}

module.exports = { SteamAccessory };

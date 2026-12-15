'use strict';

const { layout: L, rawToC, rawToF, fToRaw } = require('./intouch2');

const cToF = (c) => c * 9 / 5 + 32;
const round1 = (v) => Math.round(v * 10) / 10;
// 0.1 °C steps so every whole °F maps exactly in the Home app (0.5 °C steps made Home stop short of the top)
const half = (v) => Math.round(v * 10) / 10;
const maxCFor = (f) => Math.ceil((f - 32) * 5 / 9 * 10) / 10;
// The Home app trims a few °F off the top of a thermostat's range when it converts to °F,
// so the dial gets headroom; every value is still capped at the configured maximum below.
const DIAL_HEADROOM_C = 3;

class SteamAccessory {
  /**
   * @param {import('./platform').MrSteamPlatform} platform
   * @param {import('homebridge').PlatformAccessory} accessory
   * @param {import('./intouch2').Intouch2Client} client
   */
  constructor(platform, accessory, client) {
    this.platform = platform;
    this.accessory = accessory;
    this.client = client;
    this.log = platform.log;
    this.o = platform.options;
    this.hap = platform.api.hap;
    const { Service, Characteristic } = this.hap;
    const ctx = accessory.context;

    // The next session's settings, kept across restarts (the unit resets its own at every off).
    ctx.nextMinutes = this.clampMinutes(ctx.nextMinutes ?? this.o.defaultMinutes);
    ctx.nextTempF = this.clampTempF(ctx.nextTempF ?? this.o.defaultTemperatureF);
    ctx.displayUnits ??= Characteristic.TemperatureDisplayUnits.FAHRENHEIT;

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'Mr. Steam')
      .setCharacteristic(Characteristic.Model, 'SteamLinx')
      .setCharacteristic(Characteristic.SerialNumber, ctx.mac || 'unknown');

    // ----- Steam: a shower valve (on/off, session length, time left)
    this.valve = accessory.getServiceById(Service.Valve, 'steam');
    if (!this.valve) {
      this.valve = accessory.addService(Service.Valve, 'Steam', 'steam');
      this.nameService(this.valve, 'Steam');
    }
    this.valve.setCharacteristic(Characteristic.ValveType, Characteristic.ValveType.SHOWER_HEAD);
    this.valve.setPrimaryService(true);
    this.valve.getCharacteristic(Characteristic.Active)
      .onGet(() => (this.st().steamOn ? 1 : 0))
      .onSet((v) => this.setSteam(v === 1));
    this.valve.getCharacteristic(Characteristic.InUse)
      .onGet(() => (this.st().steamOn ? 1 : 0));
    this.valve.getCharacteristic(Characteristic.RemainingDuration)
      .setProps({ maxValue: 3600 })
      .onGet(() => this.remainingSeconds());
    this.valve.getCharacteristic(Characteristic.SetDuration)
      .setProps({ minValue: 0, maxValue: 3600 }) // shows wall-started sessions too; Home's own picker is clamped below
      .onGet(() => this.sessionMinutes() * 60)
      .onSet((v) => this.setMinutes(Math.round(v / 60)));
    if (!this.valve.testCharacteristic(Characteristic.StatusFault)) this.valve.addCharacteristic(Characteristic.StatusFault);
    this.valve.getCharacteristic(Characteristic.StatusFault)
      .onGet(() => (this.client.connected && this.client.status().problem ? 1 : 0));

    // ----- Temperature: a thermostat (target temp, room temp, heat = steam on)
    let thermo = accessory.getServiceById(Service.Thermostat, 'temperature');
    if (!this.o.thermostat) {
      if (thermo) accessory.removeService(thermo);
      thermo = null;
    } else {
      if (!thermo) {
        thermo = accessory.addService(Service.Thermostat, 'Steam Temperature', 'temperature');
        this.nameService(thermo, 'Steam Temperature');
      }
      const S = Characteristic.TargetHeatingCoolingState;
      thermo.getCharacteristic(S)
        .setProps({ validValues: [S.OFF, S.HEAT] })
        .onGet(() => (this.st().steamOn ? S.HEAT : S.OFF))
        .onSet((v) => this.setSteam(v === S.HEAT));
      thermo.getCharacteristic(Characteristic.CurrentHeatingCoolingState)
        .onGet(() => (this.st().steamOn && this.st().heating ? 1 : 0));
      const tt = thermo.getCharacteristic(Characteristic.TargetTemperature);
      tt.value = half((ctx.nextTempF - 32) * 5 / 9); // set before narrowing the range
      tt.setProps({ minValue: this.minTempC(), maxValue: Math.round((maxCFor(this.o.maxTemperatureF) + DIAL_HEADROOM_C) * 10) / 10, minStep: 0.1 })
        .onGet(() => this.targetC())
        .onSet((v) => this.setTargetF(Math.round(cToF(v))));
      thermo.getCharacteristic(Characteristic.CurrentTemperature)
        .setProps({ minValue: 0, maxValue: 70 })
        .onGet(() => this.currentC());
      thermo.getCharacteristic(Characteristic.TemperatureDisplayUnits)
        .onGet(() => ctx.displayUnits)
        .onSet((v) => { ctx.displayUnits = v; });
    }
    this.thermo = thermo;

    client.on('change', () => this.push());
    const onConnected = () => {
      const st = client.status();
      accessory.getService(Service.AccessoryInformation)
        .updateCharacteristic(Characteristic.FirmwareRevision, (st.firmware || '').replace(/^.* v/, ''))
        .updateCharacteristic(Characteristic.Model, st.firmware ? st.firmware.replace(/ v.*$/, '') : 'SteamLinx');
      if (this.thermo) {
        this.thermo.getCharacteristic(Characteristic.TargetTemperature).setProps({ minValue: this.minTempC() });
      }
      this.log.info(`Connected to SteamLinx module "${client.module.name}" (${st.firmware})`);
    };
    client.on('connected', onConnected);
    if (client.connected) onConnected();
    client.on('disconnected', () => this.log.warn(`Lost the SteamLinx module; reconnecting`));
  }

  get name() { return this.accessory.displayName; }

  nameService(svc, name) {
    const { Characteristic } = this.hap;
    svc.setCharacteristic(Characteristic.Name, name);
    if (!svc.testCharacteristic(Characteristic.ConfiguredName)) svc.addCharacteristic(Characteristic.ConfiguredName);
    svc.setCharacteristic(Characteristic.ConfiguredName, name);
  }

  // ---------------------------------------------------------------- state
  /** Current status, or "No Response" in Home while the module is unreachable. */
  st() {
    if (!this.client.connected) {
      throw new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return this.client.status();
  }

  get ceilings() {
    return { minutesCeiling: this.o.maxMinutes, temperatureCeilingRaw: fToRaw(this.o.maxTemperatureF) };
  }

  clampMinutes(m) { return Math.min(this.o.maxMinutes, Math.max(L.MIN_MINUTES, Math.round(m))); }

  clampTempF(f) {
    const unitMin = this.client.connected && this.client.status().unitMinTemperature;
    const min = unitMin ? Math.ceil(rawToF(unitMin)) : 70;
    return Math.min(this.o.maxTemperatureF, Math.max(min, Math.round(f)));
  }

  minTempC() {
    const unitMin = this.client.connected ? this.client.status().unitMinTemperature : null;
    const f = unitMin ? Math.ceil(rawToF(unitMin)) : 70;
    return Math.max(10, Math.floor((f - 32) * 5 / 9));
  }

  sessionMinutes() {
    const st = this.st();
    return st.steamOn ? Math.min(st.minutes, 3600 / 60) : this.accessory.context.nextMinutes;
  }

  remainingSeconds() {
    const st = this.st();
    return st.steamOn ? Math.min(3600, st.minutesLeft * 60) : 0;
  }

  targetC() {
    const st = this.st();
    const raw = st.steamOn ? st.targetRaw : fToRaw(this.accessory.context.nextTempF);
    // A wall-started session can be outside Home's range; show the nearest value Home accepts.
    const maxC = maxCFor(this.o.maxTemperatureF);
    return Math.min(maxC, Math.max(this.minTempC(), half(rawToC(raw))));
  }

  currentC() {
    const st = this.st();
    if (st.roomRaw != null) this.lastRoomC = round1(rawToC(st.roomRaw));
    return this.lastRoomC ?? this.targetC();
  }

  push() {
    if (!this.client.connected) return;
    const { Characteristic } = this.hap;
    const st = this.client.status();
    this.valve.updateCharacteristic(Characteristic.Active, st.steamOn ? 1 : 0);
    this.valve.updateCharacteristic(Characteristic.InUse, st.steamOn ? 1 : 0);
    this.valve.updateCharacteristic(Characteristic.RemainingDuration, this.remainingSeconds());
    this.valve.updateCharacteristic(Characteristic.SetDuration, this.sessionMinutes() * 60);
    this.valve.updateCharacteristic(Characteristic.StatusFault, st.problem ? 1 : 0);
    if (this.thermo) {
      this.thermo.updateCharacteristic(Characteristic.TargetHeatingCoolingState, st.steamOn ? 1 : 0);
      this.thermo.updateCharacteristic(Characteristic.CurrentHeatingCoolingState, st.steamOn && st.heating ? 1 : 0);
      this.thermo.updateCharacteristic(Characteristic.TargetTemperature, this.targetC());
      this.thermo.updateCharacteristic(Characteristic.CurrentTemperature, this.currentC());
    }
    const key = `${st.steamOn}|${st.phase}|${st.problem}`;
    if (key !== this.lastKey) {
      this.lastKey = key;
      this.log.debug(`steam=${st.steamOn} phase=${st.phase} left=${st.minutesLeft}m target=${rawToF(st.targetRaw)}°F`);
      if (st.problem) this.log.warn(`Unit reports: ${st.errorNames.join(', ')}`);
    }
  }

  // -------------------------------------------------------------- commands
  fail(err) {
    this.log.error(`${err.message || err}`);
    setTimeout(() => this.push(), 100);
    return new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  async setSteam(on) {
    const st = this.st();
    if (on === st.steamOn) return;
    const ctx = this.accessory.context;
    try {
      if (on) {
        const minutes = this.clampMinutes(ctx.nextMinutes);
        const tempF = this.clampTempF(ctx.nextTempF);
        this.log.info(`Starting steam: ${minutes} min at ${tempF}°F`);
        await this.client.startSession(minutes, fToRaw(tempF), this.ceilings);
      } else {
        this.log.info(`Stopping steam`);
        await this.client.stopSession();
      }
    } catch (err) {
      throw this.fail(err);
    }
    setTimeout(() => this.push(), 50);
  }

  async setMinutes(minutes) {
    const m = this.clampMinutes(minutes || this.o.defaultMinutes);
    this.accessory.context.nextMinutes = m;
    if (this.client.connected && this.client.status().steamOn) {
      try {
        this.log.info(`Setting the running session to ${m} min`);
        await this.client.adjustSession(L.MINUTES, m, this.ceilings);
      } catch (err) {
        throw this.fail(err);
      }
    }
    setTimeout(() => this.push(), 50);
  }

  async setTargetF(f) {
    const tempF = this.clampTempF(f);
    if (tempF !== f) this.log.info(`${f}°F is outside the allowed range; using ${tempF}°F`);
    this.accessory.context.nextTempF = tempF;
    if (this.client.connected && this.client.status().steamOn) {
      try {
        this.log.info(`Setting the running session to ${tempF}°F`);
        await this.client.adjustSession(L.TARGET_TEMPERATURE, fToRaw(tempF), this.ceilings);
      } catch (err) {
        throw this.fail(err);
      }
    }
    setTimeout(() => this.push(), 50);
  }
}

module.exports = { SteamAccessory };

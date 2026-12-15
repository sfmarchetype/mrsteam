'use strict';

const { MrSteamClient, MrSteamAuthError } = require('./api');
const { SteamAccessory } = require('./accessory');

const PLUGIN_NAME = 'homebridge-mrsteam';
const PLATFORM_NAME = 'MrSteam';
const MIN_POLL = 20;
const DISCOVERY_RETRY_MS = 5 * 60 * 1000;

class MrSteamPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cached = new Map();   // uuid -> PlatformAccessory
    this.handlers = new Map(); // uuid -> SteamAccessory

    const pollInterval = Number(this.config.pollInterval) || 60;
    this.options = {
      modelNumber: this.config.modelNumber || 'SU-70',
      pollInterval: Math.max(MIN_POLL, pollInterval),
      accessoryType: this.config.accessoryType === 'switch' ? 'switch' : 'shower',
      roomTemperatureSensor: this.config.roomTemperatureSensor !== false,
      steamHeadSensor: this.config.steamHeadSensor === true,
      programSwitches: this.config.programSwitches === true,
      defaultProgram: (this.config.defaultProgram || '').trim() || null,
    };
    if (pollInterval < MIN_POLL) {
      this.log.warn(`pollInterval raised to ${MIN_POLL}s: each status read briefly takes the wall control off the cloud.`);
    }

    if (!this.config.email || !this.config.password) {
      this.log.error('Mr. Steam email and password are not set; the plugin will not start. Add them in the plugin settings.');
      return;
    }

    this.client = new MrSteamClient({
      email: this.config.email.trim(),
      password: this.config.password,
      modelNumber: this.options.modelNumber,
      log: this.log,
    });

    api.on('didFinishLaunching', () => this.discover());
    api.on('shutdown', () => {
      clearTimeout(this.discoveryTimer);
      for (const h of this.handlers.values()) h.stop();
    });
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  async discover() {
    let devices;
    try {
      devices = await this.client.getDevices();
    } catch (err) {
      const auth = err instanceof MrSteamAuthError;
      this.log[auth ? 'error' : 'warn'](`Could not list Mr. Steam devices: ${err.message || err}`);
      // Keep previously known generators working while we retry.
      for (const acc of this.cached.values()) this.attach(acc);
      if (!auth) this.discoveryTimer = setTimeout(() => this.discover(), DISCOVERY_RETRY_MS);
      return;
    }

    if (devices.length === 0) {
      this.log.warn(`No generators found on this Mr. Steam account for model "${this.options.modelNumber}". If you have one, set the Model Number to match your unit (e.g. SU-70).`);
      for (const acc of this.cached.values()) this.attach(acc);
      return;
    }

    const seen = new Set();
    for (const device of devices) {
      const uuid = this.api.hap.uuid.generate(`mrsteam:${device.thingName}`);
      seen.add(uuid);
      let acc = this.cached.get(uuid);
      if (!acc) {
        acc = new this.api.platformAccessory(device.name, uuid);
        acc.context.device = device;
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
        this.cached.set(uuid, acc);
        this.log.info(`Added Mr. Steam generator "${device.name}"`);
      } else {
        acc.context.device = device;
        this.api.updatePlatformAccessories([acc]);
      }
      if (!device.connected) {
        this.log.warn(`"${device.name}" is reported offline by Mr. Steam's cloud; it will update when it reconnects.`);
      }
      this.attach(acc);
    }

    for (const [uuid, acc] of this.cached) {
      if (!seen.has(uuid)) {
        this.log.info(`Removing "${acc.displayName}", which is no longer on the Mr. Steam account`);
        this.handlers.get(uuid)?.stop();
        this.handlers.delete(uuid);
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
        this.cached.delete(uuid);
      }
    }
  }

  attach(acc) {
    if (this.handlers.has(acc.UUID) || !acc.context.device) return;
    const handler = new SteamAccessory(this, acc);
    this.handlers.set(acc.UUID, handler);
    handler.start();
  }
}

module.exports = { MrSteamPlatform, PLUGIN_NAME, PLATFORM_NAME };

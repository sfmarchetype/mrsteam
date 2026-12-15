'use strict';

const { Intouch2Client, discover, layout: L } = require('./intouch2');
const { SteamAccessory } = require('./accessory');

const PLUGIN_NAME = 'homebridge-mrsteam';
const PLATFORM_NAME = 'MrSteam';
const DISCOVERY_RETRY_MS = 60 * 1000;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

class MrSteamPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cached = [];
    this.handler = null;

    const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : d);
    const maxMinutes = clamp(Math.round(num(this.config.maxMinutes, 15)), L.MIN_MINUTES, L.HARD_MAX_MINUTES);
    const maxTemperatureF = clamp(Math.round(num(this.config.maxTemperatureF, 110)), 80, 115);
    this.options = {
      host: (this.config.host || '').trim() || null,
      port: num(this.config.port, 10022),
      maxMinutes,
      maxTemperatureF,
      defaultMinutes: clamp(Math.round(num(this.config.defaultMinutes, maxMinutes)), L.MIN_MINUTES, maxMinutes),
      defaultTemperatureF: clamp(Math.round(num(this.config.defaultTemperatureF, Math.min(110, maxTemperatureF))), 80, maxTemperatureF),
      thermostat: this.config.thermostat !== false,
    };

    api.on('didFinishLaunching', () => this.start());
    api.on('shutdown', () => {
      clearTimeout(this.retryTimer);
      this.client?.close();
    });
  }

  configureAccessory(accessory) {
    this.cached.push(accessory);
  }

  async start() {
    let host = this.options.host;
    if (!host) {
      this.log.info('No host set; looking for a SteamLinx module on the network…');
      let found = [];
      try { found = await discover(4000); } catch (err) { this.log.debug(`Discovery failed: ${err.message}`); }
      if (found.length === 0) {
        const lastHost = this.cached[0]?.context.host;
        if (lastHost) {
          this.log.warn(`No module answered discovery; trying its last address ${lastHost}`);
          host = lastHost;
        } else {
          this.log.warn('No SteamLinx module answered. Enter its IP address in the plugin settings (Host). Retrying in a minute.');
          this.retryTimer = setTimeout(() => this.start(), DISCOVERY_RETRY_MS);
          return;
        }
      } else {
        host = found[0].host;
        this.log.info(`Found SteamLinx module "${found[0].name}" at ${host}${found.length > 1 ? ` (and ${found.length - 1} more; set Host to choose)` : ''}`);
      }
    }

    this.client = new Intouch2Client({ host, port: this.options.port, log: this.log });
    this.client.on('connectError', (err) => {
      if (!this.loggedConnectError) this.log.warn(`Can't reach the SteamLinx module at ${host}: ${err.message}. Will keep trying.`);
      this.loggedConnectError = true;
    });
    this.client.once('connected', () => this.setupAccessory(host));
    this.client.on('connected', () => { this.loggedConnectError = false; });

    // With a cached accessory, attach right away so Home shows "No Response" rather than nothing.
    if (this.cached.length) this.attach(this.cached[0]);
    this.client.run();
  }

  setupAccessory(host) {
    const { mac, name } = this.client.module;
    const uuid = this.api.hap.uuid.generate(`steamlinx:${mac}`);
    for (const acc of this.cached.filter((a) => a.UUID !== uuid)) {
      this.log.info(`Removing old accessory "${acc.displayName}"`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
    }
    this.cached = this.cached.filter((a) => a.UUID === uuid);
    let acc = this.cached[0];
    if (!acc) {
      const label = this.config.name && this.config.name !== 'Mr. Steam' ? this.config.name : (name && name !== 'My Steamer' ? name : 'Steam Shower');
      acc = new this.api.platformAccessory(label, uuid);
      acc.context.mac = mac;
      acc.context.host = host;
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
      this.cached = [acc];
      this.log.info(`Added "${label}" to Home`);
      if (this.handler) this.handler = null;
    } else {
      acc.context.mac = mac;
      acc.context.host = host;
      this.api.updatePlatformAccessories([acc]);
    }
    this.attach(acc);
    this.handler?.push();
  }

  attach(acc) {
    if (this.handler?.accessory === acc) return;
    this.handler = new SteamAccessory(this, acc, this.client);
  }
}

module.exports = { MrSteamPlatform, PLUGIN_NAME, PLATFORM_NAME };

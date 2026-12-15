'use strict';

const { MrSteamPlatform, PLATFORM_NAME } = require('./lib/platform');

module.exports = (api) => {
  api.registerPlatform(PLATFORM_NAME, MrSteamPlatform);
};

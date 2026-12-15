'use strict';

// Decoders for the reported shadow (state.reported.devices.*). Encodings were
// confirmed against a live wall unit by the Home Assistant integration author.

function hexInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = parseInt(String(val), 16);
  return Number.isFinite(n) ? n : null;
}

function decInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = parseInt(String(val), 10);
  return Number.isFinite(n) ? n : null;
}

/** Turn a raw shadow document into a flat, typed state object. */
function parseShadow(doc) {
  const state = (doc && doc.state) || {};
  const r = (state.reported && state.reported.devices) || {};
  const desired = (state.desired && state.desired.steam) || {};

  const roomRaw = hexInt(r.deviceRoomTemp);
  const steamRaw = decInt(r.deviceSteamTemp);

  const programs = Array.isArray(r.deviceProgramList)
    ? r.deviceProgramList.filter((p) => p && typeof p === 'object' && p.program_name)
    : [];

  const desiredProgram = desired.appProgram && typeof desired.appProgram === 'object' && desired.appProgram.program_name
    ? desired.appProgram
    : null;

  return {
    steaming: (hexInt(r.deviceSteamStatus) || 0) > 0, // "0001" on, "0000" off
    remainingMinutes: hexInt(r.deviceSteamRemainTime),
    sessionMinutes: hexInt(r.deviceSteamTime),
    // Room temp is hex, encoded as (degF - 32) * 10, so degC = raw / 18.
    roomTempC: roomRaw === null ? null : Math.round((roomRaw / 18) * 10) / 10,
    // Steam-head temp is decimal tenths of a degree C.
    steamHeadTempC: steamRaw === null ? null : Math.round(steamRaw) / 10,
    water: r.deviceSteamH20 === undefined ? null : Boolean(r.deviceSteamH20),
    firmware: r.deviceHubVersion ? String(r.deviceHubVersion) : null,
    programs,
    desiredProgram,
    currentProgramName: desiredProgram ? desiredProgram.program_name : (programs[0] ? programs[0].program_name : null),
  };
}

module.exports = { parseShadow, hexInt, decInt };

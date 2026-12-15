#!/usr/bin/env node
'use strict';

// Check a SteamLinx module outside Homebridge.
//   node bin/steamlinx-test.js                 find modules on the network, show status
//   node bin/steamlinx-test.js 10.10.0.50      use this address
//   add --start (10 min, 105 °F) or --stop to send a command

const { Intouch2Client, discover, rawToF, fToRaw } = require('../lib/intouch2');

(async () => {
  const args = process.argv.slice(2);
  let host = args.find((a) => !a.startsWith('--'));
  if (!host) {
    console.log('Looking for SteamLinx modules…');
    const found = await discover(4000);
    if (!found.length) {
      console.log('None answered. Find the module in your router (often named "intouch2…") and pass its IP address.');
      process.exit(1);
    }
    for (const m of found) console.log(`  found "${m.name}" at ${m.host} (MAC ${m.mac})`);
    host = found[0].host;
  }

  const client = new Intouch2Client({ host, log: { debug() {}, info: console.log, warn: console.warn } });
  let module;
  for (let attempt = 1; ; attempt++) {
    try { module = await client.connect(); break; } catch (err) {
      if (attempt >= 3) throw err;
      console.log(`  (${err.message}; trying again)`);
    }
  }
  const st = client.status();
  console.log(`\nConnected to "${module.name}" at ${host}`);
  console.log(`  firmware:     ${st.firmware}  (files ${module.files.join(', ')})`);
  console.log(`  steam:        ${st.steamOn ? 'ON' : 'off'}  (${st.phase})`);
  console.log(`  minutes:      ${st.minutes} set, ${st.minutesLeft} left (unit max ${st.unitMaxMinutes})`);
  console.log(`  target:       ${rawToF(st.targetRaw)} °F (unit range ${st.unitMinTemperature != null ? rawToF(st.unitMinTemperature) : '?'}–${st.unitMaxTemperature != null ? rawToF(st.unitMaxTemperature) : '?'} °F)`);
  console.log(`  water:        ${st.water ? 'yes' : 'no'}`);
  console.log(`  problems:     ${st.problem ? st.errorNames.join(', ') : 'none'}`);
  console.log(`  writable:     ${client.writable ? 'yes' : 'no (unknown layout, read-only)'}`);

  // keep pinging while a command runs
  const ping = setInterval(() => { try { client.send(Buffer.from('APING')); } catch { /* */ } }, 3000);
  if (args.includes('--start')) {
    console.log('\nStarting: 10 min at 105 °F…');
    await client.startSession(10, fToRaw(105), { minutesCeiling: 15, temperatureCeilingRaw: fToRaw(110) });
    console.log('  started.');
  } else if (args.includes('--stop')) {
    console.log('\nStopping…');
    await client.stopSession();
    console.log('  stopped.');
  }
  clearInterval(ping);
  client.close();
})().catch((err) => {
  console.error(`\nError: ${err.message || err}`);
  process.exit(1);
});

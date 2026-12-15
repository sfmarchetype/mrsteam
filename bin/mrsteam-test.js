#!/usr/bin/env node
'use strict';

// Quick check outside Homebridge: signs in, lists generators, reads status.
//   MRSTEAM_EMAIL=you@example.com mrsteam-test          (prompts for password)
//   mrsteam-test --start | --stop                        (also sends a command)

const readline = require('node:readline');
const { MrSteamClient } = require('../lib/api');
const { parseShadow } = require('../lib/decode');

function ask(question, hidden) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (s) => { if (s.includes(question)) rl.output.write(s); };
    }
    rl.question(question, (answer) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(answer.trim()); });
  });
}

(async () => {
  const args = process.argv.slice(2);
  const email = process.env.MRSTEAM_EMAIL || await ask('Mr. Steam email: ');
  const password = process.env.MRSTEAM_PASSWORD || await ask('Mr. Steam password: ', true);
  const modelNumber = process.env.MRSTEAM_MODEL || 'SU-70';
  const client = new MrSteamClient({ email, password, modelNumber, log: { debug: (m) => process.env.DEBUG && console.log('debug:', m) } });

  console.log('Signing in…');
  await client.authenticate();
  console.log('Signed in. Finding generators…');
  const devices = await client.getDevices();
  if (!devices.length) {
    console.log(`No generators found for model ${modelNumber}. Try MRSTEAM_MODEL=<your model>.`);
    return;
  }
  for (const d of devices) {
    console.log(`\n• ${d.name}  (thing ${d.thingName}, ${d.connected ? 'online' : 'OFFLINE'})`);
    const st = parseShadow(await client.getShadow(d.thingName));
    console.log(`  steaming:        ${st.steaming}`);
    console.log(`  remaining:       ${st.remainingMinutes ?? '?'} min of ${st.sessionMinutes ?? '?'}`);
    console.log(`  room temp:       ${st.roomTempC ?? '?'} °C`);
    console.log(`  steam head temp: ${st.steamHeadTempC ?? '?'} °C`);
    console.log(`  programs:        ${st.programs.map((p) => p.program_name).join(', ') || '(none)'}`);
    console.log(`  current program: ${st.currentProgramName ?? '?'}`);
    console.log(`  firmware:        ${st.firmware ?? '?'}`);

    if (args.includes('--start')) {
      const prog = st.desiredProgram || st.programs[0];
      if (!prog) { console.log('  No program to start with.'); continue; }
      await client.updateDesired(d.thingName, { steamStatus: true, program: prog });
      console.log(`  → start sent (program ${prog.program_name})`);
    } else if (args.includes('--stop')) {
      await client.updateDesired(d.thingName, { steamStatus: false });
      console.log('  → stop sent');
    }
  }
})().catch((err) => {
  console.error(`\nError: ${err.message || err}`);
  process.exit(1);
});

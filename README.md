# homebridge-mrsteam

Unofficial Homebridge plugin for **Mr. Steam steam showers with a SteamLinx module** (the ones the SteamLinx app controls). It talks to the module directly on your home network, so it needs no cloud and no Mr. Steam account, and it responds in about a second.

> **Safety.** A steam generator is a powerful appliance. Only start it remotely or from an automation when you know the room is empty and the door is closed. Mr. Steam's manual advises keeping sessions to 10–15 minutes until you know how your body reacts.

Not affiliated with Mr. Steam or Gecko Alliance. The SteamLinx protocol and byte layout were worked out by Peter Dennis Bartok for his MIT-licensed [Home Assistant integration](https://github.com/pdb0102/ha-mrsteam-local); this plugin is a Homebridge port of that work.

## What you get in Home

| In Home | What it does |
|---|---|
| **Steam** (shower tile) | Start and stop steam. Shows the time left, and its settings let you pick the session length. |
| **Steam Temperature** (thermostat tile) | Set the steam temperature. Switching it to Heat also starts steam. It shows the room temperature once the wall control reports it (see below). |

Siri examples: "Turn on the steam", "Set the steam temperature to 108 degrees".

## Install

In the Homebridge UI, open **Terminal** (top-right menu) and run:
```
npm install --prefix /var/lib/homebridge https://github.com/sfmarchetype/mrsteam/archive/refs/heads/main.tar.gz
```
Then open **Plugins → Mr. Steam (SteamLinx, local) → Settings**, check the defaults, save, and restart Homebridge. Run the same command again later to update.

Turning on **child bridge** in the plugin's Bridge Settings is recommended. Then add that bridge in the Home app with its own QR code from the Homebridge status page.

### Finding the module

Leave **IP address** blank and the plugin looks for the module on the network. If that doesn't find it (for example, because the module is on a separate IoT network), look in your router for a device named `intouch2…`, give it a fixed IP address, and enter that address in the settings. Homebridge must be able to reach it on **UDP port 10022**.

To check from the Homebridge terminal:
```
cd /var/lib/homebridge/node_modules/homebridge-mrsteam
node bin/steamlinx-test.js            # finds the module and shows its status
node bin/steamlinx-test.js 10.10.0.50 # or use a specific address
```

## Settings

| Setting | Default | Notes |
|---|---|---|
| IP address | blank | Blank means find it automatically. |
| Session length | 15 min | Used for starts from Home; you can change it per session in Home. |
| Steam temperature | 110 °F | The unit's own factory setting. |
| Longest session Home may set | 15 min | Never more than 60. |
| Highest temperature Home may set | 110 °F | Up to 120 °F, and never above your unit's own maximum. |
| Temperature control | on | Shows the thermostat tile. |

Sessions started at the wall control or in the SteamLinx app are shown as they are, and Home can stop them.

## Good to know

- **TempoFlex wall controls:** Mr. Steam's own rule is that a remote start only warms the room for 10 minutes, then stops unless someone presses a button on the control. After an untouched warm-up, the unit refuses remote starts for 30 minutes. The plugin reports that refusal in the log.
- **Room temperature:** the sensor is in the wall control, and the unit only reports it while steam is running and after someone has pressed a button on the control during that session. Until then the thermostat shows the target temperature.
- **Safety rules in the code:** only on/off, session length and temperature are ever written; there are hard caps of 60 minutes and 120 °F (and the unit's own limits); a start that can't be completed is turned off again; and "off" is resent until the unit confirms it.
- **Security:** anything on your network can already control a SteamLinx module without a password. This plugin doesn't change that. Keeping it on a separate IoT network is a good idea.
- Supports MrSteam layout versions 2 and 3 (e.g. firmware "MrSteam 90 v8.0" and "v11.0"), which are identical at every address this plugin uses. Other versions go read-only.
- Tested against a simulated module and inside Homebridge 2.5. The protocol itself was verified on a real unit (firmware "MrSteam 90 v11.0") by the Home Assistant integration's author.

## License

MIT. Includes the SteamLinx protocol and layout from ha-mrsteam-local © 2026 Peter Dennis Bartok (MIT).

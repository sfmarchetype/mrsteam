# homebridge-mrsteam

Unofficial Homebridge plugin for **Mr. Steam iSteamX** steam generators. Your steam shower shows up in Apple Home, so you can control it with Siri, scenes and automations instead of the Mr. Steam app.

> **Safety.** A steam generator is a powerful appliance. Only start it remotely or from an automation when you know the room is empty and the door is closed.

Not affiliated with Mr. Steam / Feel Good Inc. The cloud protocol was worked out by Darren Challis for his MIT-licensed [Home Assistant integration](https://github.com/pedantique/mrsteam-homeassistant); this plugin is a Homebridge port of that work.

## What you get in Home

| In Home | What it does |
|---|---|
| **Steam** (shower tile, or a switch if you prefer) | Start/stop steam. As a shower tile it shows the time remaining. |
| **Steam Room** temperature | Steam room air temperature, the same reading the wall control shows. |
| **Steam Head** temperature *(optional)* | Steam outlet temperature, about 100 °C while steaming. |
| **Program switches** *(optional)* | One switch per program saved in the Mr. Steam app ("Steam Default", "Steam 25 min 45 degrees", …). Turning one on starts steam with that program. |

Siri: "Hey Siri, turn on the steam."

## Install

Needs Homebridge 1.8+ or 2.x and Node 18+.

1. In the Homebridge UI open **Terminal** (top-right menu) and run:
   ```
   npm install --prefix /var/lib/homebridge https://github.com/sfmarchetype/mrsteam/archive/refs/heads/main.tar.gz
   ```
   Run the same command again later to update.
2. Go to **Plugins → Mr. Steam (iSteamX) → Settings**, enter the email and password you use in the Mr. Steam app, then save and restart Homebridge.

### Check your login first (optional)

From that same terminal:
```
cd /var/lib/homebridge/node_modules/homebridge-mrsteam
MRSTEAM_EMAIL=you@example.com node bin/mrsteam-test.js
```
It asks for your password, then lists your generator, its status, and the saved programs. Add `--start` or `--stop` to send a command.

## Settings

| Setting | Default | Notes |
|---|---|---|
| Show steam in Home as | Shower | "Shower" shows a countdown; "Switch" is simpler. |
| Program to start with | blank | A program name from the app (`default`, `25@45`…). Blank uses whichever was last selected. |
| Program switches | off | One switch per saved program. |
| Steam room temperature | on | |
| Steam head temperature | off | |
| Model number | SU-70 | Change it only if no generator is found. |
| Status check interval | 60 s | Minimum 20 s. See below. |

## How it works, and the one caveat

There is no local control on these units, so the plugin signs in to Mr. Steam's cloud just as the app does (AWS Cognito, then AWS IoT device shadows). Your password goes only to Mr. Steam's login service and is kept in your Homebridge config.

Each status check connects briefly as the generator itself, which knocks the **wall control off the cloud for about 2 seconds**. Steaming and local control are unaffected. That's why the interval defaults to 60 s. Commands use a separate connection and don't disturb the wall control. After a command, Home updates right away and the plugin confirms the real state about 15 seconds later.

## Rough edges

- Tested against a simulated cloud and inside Homebridge 2.5, not yet against a real unit.
- Temperature decoding comes from the Home Assistant integration, where it was checked against a live wall control.
- If Mr. Steam changes its cloud, the plugin may stop working until it's updated.

## License

MIT. Includes protocol details from mrsteam-homeassistant © 2026 Darren Challis (MIT).

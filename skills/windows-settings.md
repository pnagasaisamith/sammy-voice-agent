---
name: windows-settings
sites: []
apps: [settings, systemsettings.exe]
triggers: [settings, wifi, wi-fi, bluetooth, brightness, night light, volume, sound, audio device, battery, display, dark mode, notifications, focus, do not disturb, airplane mode, power, storage, startup apps, default app]
---
How it works: Windows Settings has pages for network, Bluetooth, display (brightness, night light, scale), sound (output device, volume), power and battery, storage, apps (default apps, startup). Each page can be opened directly with an ms-settings address.
Steps that work: change a machine setting = system_control with the matching typed action; open a page = system_control open settings page; read the result back to confirm. If no typed action exists, open the page and use computer_read_window then computer_click.
Traps: do not toggle several settings when one was asked. Turning wifi or Bluetooth off can cut Sammy's own connection or the phone link: say so first when it matters. Closing apps or changing power plans needs the user's confirmation.

# 0.3.2

- AI agents can take a queued plate out (DELETE /api/v1/queue/<id>).

# 0.3.1

- Timeline: every queued plate, zoom, drag to move, pictures in taller rows, plates longer than the day in light yellow.

# 0.3.0

- OPF 0.3.0: matches the OPF 0.3.0 desktop app (farm printers in Prepare, Home tab, one update button).

# 0.2.15

- Klipper printers through Moonraker, including the Snapmaker U1, Voron and Creality K1.

# 0.2.14

- Printer cameras live from the Farm cards (Bambu Lab), stopping by themselves after 10 minutes. The page shows only Farm and Timeline.

# 0.2.12

- Copying a PC's farm here sends the files one at a time: every printer, the
  full queue and all past prints with their files, with no size limit.

# 0.2.10

- OPF PCs find this server on the network by themselves: Settings → Shared
  farm lists it as Home Assistant with a Connect button.

# 0.2.6

- Start without setup: on the first start OPF makes the farm access code and
  puts it in the app's Configuration tab.
- Follow Home Assistant's own timezone; the separate timezone setting is gone.
- Search for printers works from the server, which now runs on the host network.
- Connected PCs download the farm's printers, queues and history only when they
  change, instead of every 2 seconds.
- The demo can no longer replace a shared farm.

# 0.2.5

- Open Farm and Timeline inside Home Assistant, including through its remote
  address, using Home Assistant's existing login.
- Receive persistent notifications and alerts on selected Companion App phones
  for finished, stopped, failed or paused prints and sustained offline printers.
- Publish each printer's status, progress, minutes remaining and queue count
  as Home Assistant sensors for dashboards and automations.
- Improve the farm layout on phones.

# 0.2.4

- Run a shared OPF farm on Home Assistant, with persistent printers, queues,
  uploaded plates and history.
- Connect OPF PCs using the server address and access code.
- Copy an existing PC farm into an empty server.
- Start automatically at boot and support the Supervisor watchdog.

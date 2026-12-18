# OPF for Home Assistant

Run the farm on your always-on Home Assistant machine. OPF on each PC connects
to the same printers, queues and timeline, while Prepare and Preview stay on
the PC. Your PCs can then be switched off.

Open **OPF** in Home Assistant's sidebar to view Farm and Timeline from your
usual remote Home Assistant address or phone app. Get print alerts through
Home Assistant and selected phones, and add printer sensors to your dashboards.

[![Add OPF to Home Assistant](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2FArtis-98%2Fopf-home-assistant)

Requires Home Assistant OS or another installation with Supervisor and the
app/add-on store. Install **OPF Server** from this repository, then follow
[the setup instructions](opf_server/DOCS.md).

This is a server app (formerly called an add-on), installed through the app
store. It runs the OPF service itself. DIAL is a HACS integration and runs
inside Home Assistant; OPF needs its own Node service.

Source and issues: [Artis-98/opf](https://github.com/Artis-98/opf).
AGPL-3.0-or-later. This small repository is published from `home-assistant/`
in the main OPF repository.

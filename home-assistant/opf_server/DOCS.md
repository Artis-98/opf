# Install the server

1. In Home Assistant, open **Settings → Apps → App store** (called **Add-ons**
   on older versions), then the menu **⋮ → Repositories**. Add
   `https://github.com/Artis-98/opf-home-assistant`.
2. Install **OPF Server**. The first installation builds a small container;
   allow a few minutes.
3. Start it and enable **Start on boot**, **Watchdog** and **Show in sidebar**.
   Open **Web UI** or **OPF** in the sidebar. Home Assistant signs you in.
4. On the first start OPF makes the farm access code your PCs connect with and
   puts it in the app's **Configuration** tab as `access_code`. To use your own,
   enter one of at least 16 characters there and restart the app.

Working hours and Timeline follow the timezone set in Home Assistant
(**Settings → System → General**).

The server stores its printers, files, queues and history in the app's `/data`
folder. Include OPF Server in Home Assistant backups. The PCs do not have to
stay on. Home Assistant and the printers must remain on the same reachable
network. Keep port 7878 on your trusted local network.

## Check the farm from anywhere

Open your usual remote Home Assistant address or the Home Assistant phone
app, sign in, and choose **OPF** in its sidebar. **Farm** shows your printers,
progress and queues; **Timeline** shows the next 48 hours. The timeline scrolls
sideways on phones. Home Assistant's authenticated ingress carries the page,
API and live updates. No separate OPF port forwarding or farm code is needed
for this view. Only expose your normal Home Assistant remote access.
Timeline uses the server's schedule and displays the workshop timezone, even
when your phone is in another timezone.

The LAN address and access code are still used by desktop OPF PCs. A direct
LAN browser connection asks for that code. The ingress port accepts only
Supervisor's gateway; its headers cannot grant access from another machine.

## Notifications and dashboard sensors

Persistent Home Assistant notifications are on by default. To receive phone
alerts, install/register the Home Assistant Companion App on your phone, then
set **notify_services** in OPF Server's configuration, for example:

```yaml
notify_services:
  - mobile_app_your_phone
persistent_notifications: true
publish_sensors: true
```

Find the exact name in **Developer tools → Actions**, under `notify.mobile_app_…`.
The `notify.` prefix is optional. Only listed phones receive alerts. Save and
restart OPF Server after changing these options.

OPF reports finished, stopped, failed and paused prints. It waits 60 seconds
before alerting about a printer going offline, so brief disconnects stay quiet.
Printers already offline when the server starts are not announced. Undelivered
alerts retry while the server is running; they are not stored across restarts.

With **publish_sensors** enabled, search **Developer tools → States** for `opf_`
or a printer's name. Every printer has status, progress (%), remaining minutes
and queue-count sensors, which can be added to dashboard cards and used in
automations. These are service-published state entities, without a separate
HACS integration/device registry entry. They return when OPF Server starts.
Printer access codes and API credentials are excluded from sensor attributes.

The app requires Home Assistant Core API access to publish sensors and call
notification actions. It uses Supervisor's app token internally; you do not
need to paste a Home Assistant password or long-lived token into OPF.

## Connect your OPF PCs

Install the OPF **0.2.4 farm update or newer** on each PC through its normal
update button. The slicer's About window may still say 0.2.3; the farm version
in the top bar identifies this update.

On each PC open **Farm → Settings → Shared farm → Connect to an existing
farm**. Enter `http://HOME_ASSISTANT_IP:7878` and the access code above, then
**Save connection and restart OPF**. Use the IP address, not `homeassistant.local`.
Reserve that IP in your router so it does not change.

Both Farm and Timeline now come from this one server. Prepare, Preview and
the native slicer still run locally. Send to farm and Edit use the same
shared queue. Restarting a PC restores its saved connection automatically.
If the server is unreachable, OPF shows that it is offline and retains the
last schedule; it does not start controlling a separate local farm.

### Keep the farm you already have

Start on the PC with your existing printers and queue. While connecting to
the empty server, tick **Copy this PC's printers, queues and files to the
empty server**. It refuses to overwrite a server that already has printers or
work. The local farm is retained as a backup. Transfers are limited to 256 MB
of sliced files and projects; missing files must be resolved first.

Connect all other PCs without copying. Use a single host for the real printers.
Returning a PC to local mode restores its saved local farm, so do that only
after stopping the server if both copies contain the same printers.

Print completion and bed-clear checks still require an operator. The app runs
on Home Assistant's host network, so **Search for printers** finds printers on
the same network as Home Assistant. Desktop profile paths are cleared during
transfer because those files live on the PC; slicing remains on the PC.

## Host on a Windows PC instead

On the main PC choose **Use the farm on this computer** and tick **Share this
farm on the local network**, then save. After OPF restarts, this section shows
its address and access code. Enter them on the other PCs. If Windows asks,
allow OPF on private networks.

The checkbox is saved across starts. Closing the window keeps the existing
tray service running. Quitting OPF or switching that PC off stops sharing;
use the Home Assistant server if the main PC must be switched off.

## Updates

PCs receive farm updates through OPF. Update the server through Home
Assistant's app store. Its `/data` stays in place. Before transferring a farm
or updating the server, keep a Home Assistant backup.

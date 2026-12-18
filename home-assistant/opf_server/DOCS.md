# Install the server

1. In Home Assistant, open **Settings → Apps → App store** (called **Add-ons**
   on older versions), then the menu **⋮ → Repositories**. Add
   `https://github.com/Artis-98/opf-home-assistant`.
2. Install **OPF Server**. The first installation builds a small container;
   allow a few minutes.
3. In its **Configuration**, set `access_code` to a private code of at least
   16 characters and `timezone` to your local timezone, for example
   `Europe/Riga`. The timezone determines the working-hours schedule.
4. Start it and enable **Start on boot** and **Watchdog**. Open **Web UI**,
   enter the same code, and check that the farm opens.

The server stores its printers, files, queues and history in the app's `/data`
folder. Include OPF Server in Home Assistant backups. The PCs do not have to
stay on. Home Assistant and the printers must remain on the same reachable
network. Keep port 7878 on your trusted local network.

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

Print completion and bed-clear checks still require an operator. On the
server, manually add printer IP addresses if network discovery cannot see
through the container network. Desktop profile paths are cleared during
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

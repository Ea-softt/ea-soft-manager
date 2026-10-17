# Network equipment restart

Network monitor has an equipment list and restart controls. **Restart MikroTik
only** sends the RouterOS API `/system/reboot` command to the selected town's
router. It does not reset configuration. The API user needs the RouterOS
`reboot` policy. All equipment operations require manager authentication and a
confirmation. Customers disconnect while equipment reboots.

**Restart MikroTik, switches & backend** remains unavailable until supported
managed switches and a PM2 backend restart callback are configured. It reboots
the configured switches in list order, then the selected town's MikroTik, then
the shared backend. Put downstream switches first so an upstream reboot does
not remove management access to downstream devices. Do not include the router
as a switch. Reboot acceptance does not prove equipment has finished booting.

Set `NETWORK_RESTART_SWITCHES_FILE` to a private JSON file on the server for
the default town. Other towns can set it in their `router` configuration in
towns.json; they never inherit the default town's switch list. The initial
supported switch adapter is RouterOS API:

```json
[
  { "name": "Managed MikroTik switch", "type": "routeros",
    "host": "192.168.10.199", "port": 8728,
    "user": "switch-admin", "password": "CONFIGURE_ON_SERVER" }
]
```

This example applies only to a switch running RouterOS. A switch with only a
web login requires an adapter for its exact brand/model; do not configure it
as RouterOS without verifying its operating system and API access. Unmanaged
switches need remote power control. Credentials remain on the server and are
never returned to the manager. Keep the switch configuration file private.

Jobs persist their intent and results in the town's manager data. No reboot
is automatically retried after an error or backend restart. A disconnect can
make a reboot result unconfirmed; inspect the equipment before retrying.
Duplicate requests are blocked for two minutes. Completely offline equipment
cannot be restarted through its management connection.

Deploy system-restart.js, server.js and towns.js and rebuild the frontend. The
standard PowerShell backend updater includes system-restart.js. This feature
has been tested with simulated devices; tests do not reboot live equipment.

# Sony DWX Digital Wireless for SoundBase

A [SoundBase](https://soundbase.app) plugin for Sony DWX digital wireless
receivers: **DWR-R03D, DWR-R02D, DWR-R02DN, DWR-R01D and DWR-P01DN**.

What it does:

- **Finds receivers by itself** on every local network, and accepts any receiver
  added by IP address (for other subnets).
- **Shows each channel live**: RF level per antenna, audio level and peak,
  diversity branch, frequency, group and channel, channel label, alerts, and the
  linked transmitter's name, type, battery, RF power and input settings.
- **Changes settings**: receiver name, channel label, frequency (snapped to the
  nearest channel of the receiver's own channel plan), codec mode, outputs,
  word sync, antenna power, setting lock, Cross Remote, and the linked
  transmitter's name, RF power, input attenuation, phantom power and sleep.

Each receiver keeps one control session; if it drops, the plugin shows the
receiver offline and reconnects on its own.

## Status

Built against the receivers' control protocol and tested against a simulated
receiver. **It has not yet been run against real hardware**: please report what
you see.

Known limits:

- Receivers on older firmware report an older status format. Everything they
  report is shown; they do not report a channel label, and the oldest format
  also lacks antennas C and D, the main output level and network settings.
- Each receiver appears in SoundBase as a Sony product with its own card. SoundBase
  2.29 shows a manufacturer logo only for makers it has built in, so until it uses
  plugin-supplied logos the device list shows a blank logo and the card shows a
  generic one.

## Trying it without a receiver

Turn on **Simulate Receivers** in the plugin settings: one simulated receiver of
each model (DWR-R03D, R02DN, R02D, R01D and P01DN) appears in the device picker,
with moving meters and working controls.

## Command line

```sh
npm run dwx -- find            # receivers that answer a broadcast
npm run dwx -- status <ip>     # what the plugin reads from one receiver
```

## Development

```sh
npm install
npm run doctor
npm test
npm run smoke
```

`adapter.js` holds the SoundBase side; the protocol lives in `driver/dwx/`, and
the simulated receiver in `driver/fake/`. See `CLAUDE.md` and `docs/` for the
plugin model.

## Licence

MIT. Sony, DWX and the model names are trademarks of Sony Group Corporation;
this plugin is not made or endorsed by Sony.

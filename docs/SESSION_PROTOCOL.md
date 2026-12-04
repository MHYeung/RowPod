# Session and status protocol

The pod keeps the legacy 20-byte motion frame for v15 clients and adds an
additive v16 path with 32-bit sample indexing, capability negotiation, and a
real drain barrier. The host owns CSV storage; the pod supplies capture
boundaries and diagnostics.

## Protocol versions

| Version | Motion | Session / status | Notes |
|---------|--------|------------------|-------|
| v1 | `…1001` 20 B (`uint16 seq` + 9×int16) | `…2007` 8 B / `…2008` 36 B | Preserved for older dashboards |
| v16 | `…1003` 22 B (`uint32 sample_index` + 9×int16) | `…200a` 12 B / `…200b` 56 B | Raw IMU+mag path |
| fused | `…1004` 24 B (`uint32 sample_index` + Q15 quat + accel + mag) | same v16 session/status | On-device Mahony only while this CCCD is on; otherwise identity `qw=1`. Gyro stays on the C3 |

Read-only capabilities live at `…2009` (20 B) and advertise supported formats,
rate mask, max batch frames, IMU/MAG ODRs, ATT MTU, and queue depth.

Byte 6 `mag_rate_hz` is 50, 100, or 200 on v1 pods and **0 on RowPod v2**
(no magnetometer). Hosts use `mag_rate_hz > 0` as `hasMag`. Do not add a
capability flag for this: v1 pods that are never reflashed would not set it.
Byte 7 `hw_rev` was reserved and is 0 on v1 firmware; hosts read 0 as hardware
v1. v2 firmware writes 2. Motion frames stay the same size; v2 mag fields are
zero. A v2 deep-sleep wake resets the chip, so `sample_index` starts again at 0
and capture state does not survive sleep. Hosts treat every connection as a
new clock.

## GATT characteristics (additive)

### Motion

- `9b7e1001-…` — legacy notify/read, 20-byte frames (batched by MTU)
- `9b7e1003-…` — v16 notify/read, 22-byte frames (batched by MTU)
- `9b7e1004-…` — fused notify/read, 24-byte frames (Q15 quaternion + accel + mag)
- `9b7e1005-…` — coach summary notify/read, 20 bytes, one packet per finished stroke (not batched). Layout is in the speed-coach `docs/ble_sensors.md`. Capability bit `0x40`
- `9b7e200c-…` — coach control write: zero / set side / clear. The phone app does not use it
- When more than one motion CCCD is enabled, firmware prefers fused, then v16,
  then v1, so radio load is not doubled
- Live sends one frame per notify. A capture sends only full batches: 2 frames
  at 112 Hz and 4 at ≥224 Hz, so each pod stays near 56 notifies/s (112/s at
  448 Hz). `DRAIN` flushes the last partial batch. The batch never exceeds
  `(ATT_MTU − 3) / frame_len`, and it waits for `NOTIFY_TX` between batches

### Configuration

- `…2007` / `…2008` — legacy session command / status
- `…2009` — capabilities
- `…200a` — v16 session command:
  `ver=2`, `command`, `rate_hz`, `flags`, `capture_id`, `command_id`
- `…200b` — v16 session status (56 B): requested vs applied rate, error reason,
  command id, 32-bit first/produced/sent/final sample indices, queue depth and
  high-water mark, drop counters, ATT MTU, battery, mag rate

Status flags include `has_samples`, `drain_done`, and `rate_applied`.
Notifications are used when the negotiated ATT MTU can carry the full status;
the read path remains canonical on small-MTU links.

Byte layouts (little-endian packed structs in
`components/sensor_protocol/include/sensor_protocol.h`; host decode in
`web/ble_plotter/protocol.js`):

### `…1002` meta (12 B)

| Off | Type | Field |
|-----|------|-------|
| 0 | u8 | `ver` (1) |
| 1 | u8 | applied rate wire byte (`255` → 448 Hz) |
| 2 | u16 | `accel_lsb_per_g` (2048 = ±16 g) |
| 4 | u16 | `gyro_lsb_per_dps` (16 = ±2048 °/s) |
| 6 | u16 | `mag_lsb_per_gauss` (**0 on v2**) |
| 8 | u16 | `flags` (bit0 = multi; unused, always 0) |
| 10 | u16 | reserved |

### `…2009` capabilities (20 B)

| Off | Type | Field |
|-----|------|-------|
| 0 | u8 | `ver` (2) |
| 1 | u8 | `feature_flags` (see below) |
| 2 | u8 | `rate_mask` |
| 3 | u8 | `max_batch_frames` (**8** = on-pod retry buffer, not the live notify size) |
| 4 | u8 | `max_rate_hz` wire (`255` = 448) |
| 5 | u8 | applied IMU rate wire |
| 6 | u8 | `mag_rate_hz` (0 = no mag) |
| 7 | u8 | `hw_rev` (0 on v1 firmware → host treats as hardware 1; v2 writes **2**) |
| 8 | u16 | `att_mtu` |
| 10 | u16 | `queue_depth_max` (**256**) |
| 12 | u16 | `firmware_proto` (**3** when fused frames exist) |
| 14 | u16 | reserved |
| 16 | u32 | reserved |

`feature_flags` on current firmware: `0x01` v1 frame, `0x02` v16, `0x04` drain
barrier, `0x08` applied rate, `0x10` 32-bit seq, `0x20` fused, `0x40` coach
summary. `web/ble_plotter/protocol.js` decodes through `0x20` and has no
`…1005` UUID; a speed-coach host must test bit `0x40` itself.

`rate_mask`: bit0 = 56, bit1 = 112, bit2 = 224, bit3 = 448.

### `…200a` session command (12 B)

| Off | Type | Field |
|-----|------|-------|
| 0 | u8 | `ver` (**2**; 1 is the 8-byte `…2007` command) |
| 1 | u8 | `command` (1–6) |
| 2 | u8 | `rate_hz` wire (0 = leave rate alone) |
| 3 | u8 | `flags` bits 0–3 = host max frames/notify; **0** = firmware batch |
| 4 | u32 | `capture_id` (PREPARE must be non-zero) |
| 8 | u16 | `command_id` (echoed in status) |
| 10 | u16 | reserved |

### `…200b` session status (56 B)

| Off | Type | Field |
|-----|------|-------|
| 0 | u8 | `ver` (2) |
| 1 | u8 | `state` (0–6) |
| 2 | u8 | requested rate wire |
| 3 | u8 | applied rate wire |
| 4 | u8 | `flags` |
| 5 | u8 | `error_reason` (0–6) |
| 6 | u16 | `last_command_id` |
| 8 | u32 | `capture_id` |
| 12 | u16 | `rate_epoch` |
| 14 | u16 | `att_mtu` |
| 16 | u32 | `first_sample` (0 until recording has accepted a sample) |
| 20 | u32 | `last_produced` |
| 24 | u32 | `last_sent` |
| 28 | u32 | `final_sample` (0 until `drain_done`) |
| 32 | u16 | `queue_depth` |
| 34 | u16 | `queue_high_water` |
| 36 | u32 | `sensor_dropped` (this capture, vs PREPARE baseline) |
| 40 | u32 | `transport_dropped` |
| 44 | u32 | `notify_failures` |
| 48 | u32 | `uptime_ms` |
| 52 | u16 | `battery_mv` |
| 54 | u8 | `battery_pct` |
| 55 | u8 | `mag_rate_hz` |

`flags`: `0x01` connected, `0x02` subscribed, `0x04` streaming, `0x08`
battery valid, `0x10` has samples, `0x20` drain done, `0x40` rate applied.

A **successful** command notifies `…200b` when ATT MTU ≥ 59 (56-byte payload +
3-byte ATT header). A **rejected** write returns an ATT error and updates
`error_reason` but does **not** notify. Read `…200b` after a failed write to
see why. Current firmware never writes `state = 6` (`error`); it keeps the
previous state and sets `error_reason`.

## Capture lifecycle

The dashboard executes this sequence for every connected pod:

1. **Preflight**: read capabilities / status MTU and warn before high-rate starts.
2. `PREPARE`: assign one non-zero `capture_id`, choose the sensor-native rate,
   reset per-capture counter baselines, clear the transport queue, enter
   `prepared`. `flags` bits 0–3 cap frames per notify (0 = firmware batch).
3. **Probe** (host only): frames keep flowing while `prepared`. The lab waits
   500 ms and requires a packet of exactly `batch × frame_len` from every pod.
   On failure it sends `ABORT` and prepares again at 112 Hz with `flags = 1`.
   Pod-side ATT MTU alone does not prove the browser receives large packets.
4. `START`: enter `recording`; the first accepted sample becomes `first_sample`.
   From here to `FINALIZE` the host sends no periodic sync, battery, or status
   reads; it syncs once before `PREPARE` and once after `FINALIZE`.
5. `BIAS_START` and `MOTION`: browser phases are recorded in the CSV while the
   pod remains in `recording`.
6. `STOP`: enter `stop_requested` while the two-second end-stillness interval
   continues to accept capture samples.
7. `DRAIN`: stop accepting new transport frames, flush the notification/retry
   queue, freeze `final_sample = last_sent`, and set `drain_done`.
8. `FINALIZE`: allowed only when `drain_done` is set and the queue is empty.
   Preserve the final status snapshot, stop CSV capture, and restore the 56 Hz
   live-monitor rate on the host.

If a lifecycle command fails, the host sends `ABORT` best effort and does not
claim that the capture finalized successfully.

### Command / state / error numbers

Same values in `sensor_protocol.h` and `web/ble_plotter/protocol.js`.

| `command` | Name | Next `state` | Rejected unless |
|-----------|------|--------------|-----------------|
| 1 | PREPARE | prepared | not already in a capture; `capture_id ≠ 0`; rate (if non-zero) is 56/112/224/448 |
| 2 | START | recording | state is prepared, same `capture_id`; if `rate_hz ≠ 0` it matches the requested rate |
| 3 | STOP | stop_requested | state is recording, same `capture_id` |
| 4 | DRAIN | draining | state is stop_requested, same `capture_id` |
| 5 | FINALIZE | finalized | state is draining, same `capture_id`, and `drain_done` with an empty queue |
| 6 | ABORT | idle | always accepted; clears `capture_id` |

| `state` | Name |
|---------|------|
| 0 | idle |
| 1 | prepared |
| 2 | recording |
| 3 | stop_requested |
| 4 | draining |
| 5 | finalized |
| 6 | error (defined; current firmware does not enter this state) |

| `error_reason` | Name | Typical cause |
|----------------|------|----------------|
| 0 | none | last command succeeded |
| 1 | bad_version | `…200a` `ver ≠ 2`, `…2007` `ver ≠ 1`, or unknown command |
| 2 | bad_state | command out of order, or `capture_id` / rate mismatch |
| 3 | bad_capture_id | PREPARE with `capture_id = 0` |
| 4 | bad_rate | PREPARE rate not in the allow-list |
| 5 | drain_incomplete | FINALIZE before `drain_done` |
| 6 | busy | PREPARE while a capture is still active |

Mahony (`sensor_stream_set_fusion_enabled`) follows the fused CCCD, not the
session state. Subscribing `…1003` never starts the filter. Enabling fused
restarts Mahony from identity.

## Sample clock

The internal sample index is a monotonic `uint32` advanced for every DRDY slot,
including coalesced DRDY events and failed sensor reads. Legacy v1 frames carry
only the low 16 bits. The v16 dashboard reconstructs logical indices and reports
`missing_frames` separately from gap-event counts.

Requested rate writes are applied asynchronously by the I2C-owning task.
`rate_epoch` increments only after the applied IMU rate changes.

Supported sensor-native rates are 56, 112, 224, and 448 Hz. One-byte GATT
rate fields cannot store 448, so that profile is encoded as wire value `255`
(`rate_mask` bit 3). Hosts must decode `255 → 448` before computing `sample_ms`.

## CSV provenance

IMU lab motion log (`web/ble_plotter/csv_log.js`) is **`# C3-Tracker CSV v8`**.
This is not the RowPod per-stroke CSV (`docs/ROWING_SYNC.md`).

Base columns (every pod):

```
position,device_id,rate_hz,sample_index,sample_ms,arrival_ms,
capture_phase,stationary,ax_g,ay_g,az_g,gx_dps,gy_dps,gz_dps
```

`qw,qx,qy,qz` are appended only if some pod in the file streamed fused frames.
`mx_G,my_G,mz_G` are appended only if some pod has a magnetometer
(`caps.mag_rate_hz > 0`). A v2-only capture therefore has gyro and accel and
neither quaternion nor mag. `pod_id` is not a row field; it is on `# podN=`.

Drop counters moved to one `# integrity=` line per pod
(`missing_frames`, `gap_events`, `sensor_dropped`, `transport_dropped`,
`notify_failures`). Header also stamps live/log rate, `batch_frames`,
`capture_id`, ring capacity, and `# podN_caps=`. Mag-cal, when present, is
`# podN_mag_cal=` only; it does not rewrite `mx_G` rows.

`capture_phase` is a **host** label: `bias_start`, `motion`, `bias_end`,
`drain`. The pod stays in `recording` until STOP. `stationary` is
`abs(|accel| − 1) ≤ 0.08 g` (accel only). `sample_ms` is
`(sample_index − first) × 1000 / rate_hz`. `arrival_ms` is shared by every
frame in one notify.

The ring is **240 000** rows (~4.5 min at 4×224 Hz, or ~9 min at 1×448 Hz).
Overflow overwrites the oldest samples and increments `dropped`. Samples sit
in typed arrays until download.

v7 files (quaternion, no gyro) and v6 files still load in the reconstruction
tools.

## Software sync (`…2003`)

Request: 8-byte `uint64 client_ms`. Response: 20 bytes —
`client_ms`, `device_us` (`esp_timer_get_time`), then a **32-bit
`sample_index`** at offset 16. Older firmware wrote a 16-bit seq plus two pad
zeros; hosts must still accept that. RowPod fits `hostMs = a * sampleIndex + b`
from repeated exchanges instead of timestamping BLE notify arrival.

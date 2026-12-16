# Realtime rolling restart (Kubernetes)

*Operator-facing. Procedure for the Kubernetes binding; the lengths are measured on paid DigitalOcean nodes
(Xeon 8168) in the qualifying runs of the candidate line. A different node class, roster or watched share
gives a different length: measure your own.*

**Tell people first.** Nightscout is a secondary display. During a realtime rolling restart, the
followers of the slice that is restarting see no new readings and no alarms from Nightscout until their
connection is back; that can last a minute or more per slice, and the whole restart takes many minutes.
Tell them, in plain words, to rely on their CGM's or pump's own display and alarms while it runs. Uploads
are still stored and pages that load over HTTP still show current data.

## What happens

Realtime runs as one StatefulSet, `realtime-k<K>`, whose Pod ordinal is the slice (core C5(6)). A
rolling update replaces one Pod at a time, from the highest ordinal down, and moves on only when the new
Pod is ready (PodDisruptionBudget `maxUnavailable: 1`). For each slice:

1. The old Pod drains and exits. Its sockets close; clients reconnect (the stock client retries within
   5 s).
2. The new Pod starts listening. socket-edge routes the slice's tenants to it whether or not it is ready.
   Until it serves, a socket is refused with 503 `REALTIME_NOT_READY` and a jittered `Retry-After`; the
   stock web client and `socket.io-client` ignore `Retry-After` and retry on their own schedule.
3. The Pod primes only the tenants whose sockets reconnect to it. It reports ready 10 s after it began
   listening once every such tenant holds a settled first read, or at the 90 s priming bound, whichever
   comes first.

The other slices keep delivering throughout. HTTP reads and uploads are not affected. The evaluator keeps
computing; only delivery to the restarting slice's sockets waits.

## Expected length

About realtime K × the per-slice step, where a step is 65 to 90 s (measured; the 90 s priming bound caps
its priming part):

| run | tenants | realtime K | settle (first replaced Pod to last ready) | per slice | during the roll |
|---|---|---|---|---|---|
| E2 qualifying run, core `79a96ca3a`, 2026-12-14 | 3,000 | 13 | **850.7 s** | about 65 s (850.7 / 13) | frame max 48.1 s; 606 probes, 0 late; 0 of 131,795 requests failed |
| 10k day-2 run, core freeze line, 2026-12-04 | 10,000 | 42 | **2,852.5 s** | median 67.9 s, max 86.6 s | frame p99 about 8.3 s |

Both measured, n = 1 each (alignment execution log, rows "E2: `79a96ca3a` passes C5(1)…" and "Result, 10k
day-2 re-score…"). The 3k relaunch of 2026-12-10 on core `efc6b883b` settled in 871.3 s. Neither run
delivered a frame past the 120 s clinical deadline, but individual frames were tens of seconds late: an alarm
raised while its follower's slice restarts reaches that follower late.

## Procedure

1. Schedule the restart, and tell people as above.
2. Record the starting state: every realtime Pod Ready, `NightscoutRealtimePendingOldest` and
   `NightscoutRealtimeFrameLagHigh` quiet, the realtime K (`kubectl -n <ns> get statefulset -l app.kubernetes.io/component=realtime`).
3. Start it: `kubectl -n <ns> rollout restart statefulset/realtime-k<K>`.
4. Follow it: `kubectl -n <ns> rollout status statefulset/realtime-k<K> --timeout=<K × 120>s`. A slice
   step past about 120 s is worth a look: read that Pod's log for priming and refused reads.
5. Expect the realtime frame-lag and unpublished-notice alerts to fire for the slice that is restarting.
   They should clear within a few minutes of the last Pod becoming ready. If they do not, follow the alignment
   runbook's "Realtime lag" section.
6. Confirm a follower on each of a few tenants receives a new reading, then tell people it is over.

Never delete several realtime Pods at once to make it faster: all slices at once at 3k failed C5(1) at 204 s
(R6-RTREADY, measured). A change of realtime K is a different procedure ("Changing K" in
`bindings/kubernetes/README.md`).

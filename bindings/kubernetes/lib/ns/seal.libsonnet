// The device-status seal job (core contract C1(3) as amended 2026-11-30, C6(3) "device-status seal job",
// ruled 2026-12-01). Always rendered: the hourly CronJob `devicestatus-seal` runs core's
//   node scripts/seal-devicestatus.js <devicestatus namespace> <lifecycle namespace>
// with two dedicated per-deployment logins that no other workload holds (compose/multitenant/seal.js):
//   NS_DEVICESTATUS_SEAL_URI        <prefix>_seal_operator  tenant-bound; device-status serving grants and the
//                                   one lifecycle read the generation fence makes
//   NS_DEVICESTATUS_SEAL_OWNER_URI  <prefix>_seal_owner     a member of the table-owner role; the day-partition DDL
// Both come from Secret ns-config-seal (scripts/secrets.sh) by reference into this Pod only. The provision Job
// creates the two logins from ns-credentials-seal, which only it mounts.
//   - schedule: hourly at minute 17 (C7(9): not :00, not a multiple of 5; the Compose loop uses the same minute,
//     compose/multitenant/seal-loop.js MINUTE). The job splits daily work across the 24 hourly runs by tenant phase.
//   - concurrencyPolicy Forbid; backoffLimit 0, since the next hourly run is the retry and a failed Job stays
//     visible in `kubectl get jobs` (the history limits keep it).
//   - startingDeadlineSeconds 1800: a run delayed past half the period is skipped for the next hour's, which
//     finds any day left overdue.
//   - activeDeadlineSeconds 1800: a run takes seconds to minutes; a stuck run is ended before the next hourly start
//     rather than holding the Forbid slot.
//   - maintenance health: exit 1 (a failed tenant, or no partition for tomorrow, JSON `nextDayPartition` false) is a
//     failed Job and the one JSON log line. It never touches a serving role's readiness (C1(3)); there is no
//     metrics endpoint.
// Connections: one operator client plus one pool client, plus one owner client, at a time (3), outside the
// connection-budget's pools and inside its transient allowance.
{
  minute:: 17,
  startingDeadlineSeconds:: 1800,
  activeDeadlineSeconds:: 1800,
  secret:: 'ns-config-seal',
  credentials:: 'ns-credentials-seal',
  component:: 'devicestatus-seal',

  // Provision Job patch: the bootstrap step also mounts the seal credentials (read only).
  provision(job)::
    job + { spec+: { template+: { spec+: {
      initContainers: [x + (if x.name == 'bootstrap' then { volumeMounts+: [{ name: 'credentials-seal', mountPath: '/run/ns-credentials/seal', readOnly: true }] } else {})
                       for x in super.initContainers],
      // optional: a fixture restored from before the seal logins has no such Secret; bootstrap then creates no seal login.
      volumes+: [{ name: 'credentials-seal', secret: { secretName: $.credentials, defaultMode: 288, optional: true } }],
    } } } },

  render(c, raw, meta, label)::
    local template = raw.roleTemplate.spec;
    local base = [x for x in template.containers if x.name == 'api'][0];
    local ref(key) = { secretKeyRef: { name: $.secret, key: key } };
    {
      cronjob: {
        apiVersion: 'batch/v1', kind: 'CronJob', metadata: meta('devicestatus-seal', $.component),
        spec: {
          schedule: $.minute + ' * * * *',
          concurrencyPolicy: 'Forbid',
          startingDeadlineSeconds: $.startingDeadlineSeconds,
          successfulJobsHistoryLimit: 3,
          failedJobsHistoryLimit: 5,
          jobTemplate: { spec: {
            backoffLimit: 0,
            activeDeadlineSeconds: $.activeDeadlineSeconds,
            template: { metadata: { labels: label($.component) }, spec: {
              restartPolicy: 'Never', automountServiceAccountToken: false, enableServiceLinks: false,
              securityContext: template.securityContext,
              containers: [{
                name: 'devicestatus-seal', image: base.image, imagePullPolicy: 'IfNotPresent', securityContext: base.securityContext,
                command: ['node', 'scripts/seal-devicestatus.js', c.prefix + '_devicestatus', c.prefix + '_control'],
                env: [
                  { name: 'NS_DEVICESTATUS_SEAL_URI', valueFrom: ref('ns_devicestatus_seal_uri') },
                  { name: 'NS_DEVICESTATUS_SEAL_OWNER_URI', valueFrom: ref('ns_devicestatus_seal_owner_uri') },
                ],
                volumeMounts: [v for v in base.volumeMounts if v.name == 'tmp'],
              }],
              volumes: [v for v in template.volumes if v.name == 'tmp'],
            } },
          } },
        },
      },
    },
}

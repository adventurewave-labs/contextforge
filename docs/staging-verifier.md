# Verify a private Railway staging deployment

Start with the authenticated provider deployment receipt for the approved Git
candidate. Take the project, environment, service, full Git commit SHA and
deployment UUID from that receipt. The UUID identifies the provider deployment.
The health routes report its Git commit SHA in `revision`.

Use the same SSH key selection, pinned known-hosts file and service instance as
the readiness worker. Load the connection settings from the approved private
configuration. Keep authentication material in the scoped credential stores.
The key and known-hosts arguments below are local file paths.

Set `project`, `environment`, `service`, `sha` and `deployment` from the receipt.
Set `ssh_key_path`, `pinned_known_hosts`, `service_instance` and `ssh_host` from
the readiness configuration. Run this from Bash. The quoted remote script
expands `PORT` inside the authenticated container.

```bash
(
  set -euo pipefail
  uuid_pattern='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  for id in "$project" "$environment" "$service" "$deployment"; do
    [[ "$id" =~ $uuid_pattern ]] || exit 1
  done
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 1
  wrong_sha=0000000000000000000000000000000000000000
  if [[ "$wrong_sha" == "$sha" ]]; then
    wrong_sha=1111111111111111111111111111111111111111
  fi
  ssh -F /dev/null -T -o BatchMode=yes -o IdentitiesOnly=yes \
    -o IdentityAgent=none -o ConnectTimeout=8 -o StrictHostKeyChecking=yes \
    -o GlobalKnownHostsFile=/dev/null -o UpdateHostKeys=no \
    -o "UserKnownHostsFile=$pinned_known_hosts" -i "$ssh_key_path" \
    -l "$service_instance" -- "$ssh_host" \
    "sh -s -- $project $environment $service $sha $deployment $wrong_sha" <<'REMOTE'
set -eu
assert_identity() {
  test "${RAILWAY_PROJECT_ID:-}" = "$1" &&
  test "${RAILWAY_ENVIRONMENT_ID:-}" = "$2" &&
  test "${RAILWAY_SERVICE_ID:-}" = "$3" &&
  test "${RAILWAY_GIT_COMMIT_SHA:-}" = "$4" &&
  test "${RAILWAY_DEPLOYMENT_ID:-}" = "$5" ||
    { echo 'Runtime identity differs from authenticated receipt' >&2; exit 1; }
}
assert_identity "$@"
verifier=/opt/contextforge/bin/verify-staging.mjs
base_url="http://127.0.0.1:${PORT:-3000}"
positive_status=0
node "$verifier" --base-url "$base_url" --expected-sha "$4" || positive_status=$?
negative_status=0
negative=$(node "$verifier" --base-url "$base_url" --expected-sha "$6") || negative_status=$?
assert_identity "$@"
printf '%s\n' "$negative"
test "$positive_status" -eq 0
test "$negative_status" -eq 1
printf '%s\n' "$negative" | node -e '
  const fs = require("node:fs");
  const assert = require("node:assert/strict");
  const { expectedRevision, checks, ok } = JSON.parse(fs.readFileSync(0, "utf8"));
  assert.equal(expectedRevision, process.argv[1]);
  assert.equal(ok, false);
  assert.deepEqual(checks.map(c => [c.name, c.status, c.reason ?? null]), [
    ["/health", "fail", "Revision mismatch"],
    ["/api/health", "fail", "Revision mismatch"],
    ["verify-good", "pass", null],
    ["verify-bad", "pass", null],
  ]);
  assert.equal(checks[0].observedRevision, process.argv[2]);
  assert.equal(checks[1].observedRevision, process.argv[2]);
' "$6" "$4"
REMOTE
)
```

Record the UTC proof window, provider deployment UUID, target identifiers,
receipt SHA and both JSON reports together in the private pilot record. Require
the authenticated receipt and before/after runtime identity to agree for the
same deployment and time window. Hold acceptance when that binding is missing
or mismatched, either proof fails, or the pinned instance is unreachable.

Use the scheduled readiness receipt as the timing record. The shipped verifier
produces a separate proof of both health routes and both synthetic verification
outcomes on the same deployment.

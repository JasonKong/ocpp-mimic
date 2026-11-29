#!/usr/bin/env bash
# Adds idTokens and charging stations to the CitrineOS test stack's
# database. CitrineOS answers Authorize from its Authorizations and only sends
# tokens it knows in a local list; on security profiles 1 to 3 it takes only
# stations it knows, and stores a station's password only once the station
# exists. It has no REST endpoint to create either (its operator UI uses
# GraphQL), so they go in with SQL. Test data only.
#
# Usage: tools/citrineos/register.sh [--station ID ...] TOKEN[:STATUS[:GROUP]] ...
#   TOKEN is an ISO14443 idToken; STATUS defaults to Accepted; GROUP is the
#   idToken (type Central) of its group, created when missing. --station ID
#   adds a charging station named ID (repeat it for more).
set -euo pipefail
cd "$(dirname "$0")"

sql=''
upsert() { # token type status group
  local group_id='NULL'
  if [ -n "$4" ]; then
    group_id="(SELECT id FROM \"Authorizations\" WHERE \"tenantId\" = 1 AND \"idToken\" = '$4' AND \"idTokenType\" = 'Central')"
  fi
  sql+="INSERT INTO \"Authorizations\" (\"idToken\", \"idTokenType\", status, \"tenantId\", \"groupAuthorizationId\", \"createdAt\", \"updatedAt\")
VALUES ('$1', '$2', '$3', 1, $group_id, now(), now())
ON CONFLICT (\"tenantId\", \"idToken\", \"idTokenType\") DO UPDATE
SET status = EXCLUDED.status, \"groupAuthorizationId\" = EXCLUDED.\"groupAuthorizationId\", \"updatedAt\" = now();
"
}
plain() {
  if [[ ! "$1" =~ ^[A-Za-z0-9_-]*$ ]]; then
    echo "not a plain token or station id: $1" >&2
    exit 2
  fi
}
tokens=()
while [ $# -gt 0 ]; do
  if [ "$1" = '--station' ]; then
    [ $# -ge 2 ] || { echo "--station needs an id" >&2; exit 2; }
    plain "$2"
    sql+="INSERT INTO \"ChargingStations\" (\"ocppConnectionName\", \"tenantId\", protocol, \"isOnline\", \"createdAt\", \"updatedAt\")
VALUES ('$2', 1, 'ocpp2.0.1', false, now(), now())
ON CONFLICT (\"ocppConnectionName\", \"tenantId\") DO NOTHING;
"
    shift 2
  else
    tokens+=("$1")
    shift
  fi
done
for spec in ${tokens[@]+"${tokens[@]}"}; do
  IFS=: read -r token status group <<<"$spec"
  status=${status:-Accepted}
  group=${group:-}
  for value in "$token" "$status" "$group"; do plain "$value"; done
  [ -n "$group" ] && upsert "$group" Central Accepted ''
  upsert "$token" ISO14443 "$status" "$group"
done
[ -z "$sql" ] && { echo "usage: $0 [--station ID ...] TOKEN[:STATUS[:GROUP]] ..." >&2; exit 2; }
docker compose -f docker-compose.yml exec -T ocpp-db psql -q -v ON_ERROR_STOP=1 -U citrine -d citrine -c "$sql"

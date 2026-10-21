#!/bin/sh
# One-shot n8n bootstrap (runs before n8n starts, against the same database):
#   1. imports the shared-secret credential (Header Auth) from INTERNAL_API_SECRET,
#   2. imports every workflow in /init/workflows (same ids each time, so re-runs update them),
#   3. publishes the workflows whose JSON says "active": true.
set -eu

# Skip when nothing changed: `docker compose up` re-runs this container, and importing while n8n
# is running briefly deactivates the workflows. Changes are applied with `make n8n-reload`.
MARKER=/home/node/.n8n/invoicepilot-workflows.sha256
HASH=$( (cat /init/workflows/*.json; printf '%s' "$INTERNAL_API_SECRET") | sha256sum | cut -d' ' -f1)
if [ -f "$MARKER" ] && [ "$(cat "$MARKER")" = "$HASH" ] && [ "${FORCE_IMPORT:-}" != "1" ]; then
  echo "n8n-init: workflows unchanged, nothing to import"
  exit 0
fi

node -e '
  const fs = require("fs");
  const secret = process.env.INTERNAL_API_SECRET;
  if (!secret) { console.error("INTERNAL_API_SECRET is not set"); process.exit(1); }
  fs.writeFileSync("/tmp/credentials.json", JSON.stringify([{
    id: "ipInternalSecret",
    name: "InvoicePilot internal secret",
    type: "httpHeaderAuth",
    data: { name: "x-internal-secret", value: secret },
  }]));
'
n8n import:credentials --input=/tmp/credentials.json
rm -f /tmp/credentials.json

n8n import:workflow --separate --input=/init/workflows

for id in $(node -e '
  const fs = require("fs");
  for (const f of fs.readdirSync("/init/workflows").filter((f) => f.endsWith(".json")).sort()) {
    const w = JSON.parse(fs.readFileSync("/init/workflows/" + f, "utf8"));
    if (w.active) console.log(w.id);
  }
'); do
  n8n publish:workflow --id="$id"
done
echo "$HASH" > "$MARKER"
echo "n8n-init: workflows imported and published"

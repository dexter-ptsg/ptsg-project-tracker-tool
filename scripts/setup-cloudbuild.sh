#!/usr/bin/env bash
# One-time setup for the Cloud Build trigger → Cloud Run pipeline (cloudbuild.yaml). Safe to re-run.
#
#   bash scripts/setup-cloudbuild.sh
#
# The build pushes to the existing cloud-run-source-deploy registry and runs as the project's default
# compute service account (which already has Artifact Registry write, Cloud Run admin and log access).
# This script adds only what the running app needs:
#   1. Secret Manager secret with DATABASE_URL (read from .env, rewritten to the Cloud SQL socket, never printed)
#   2. secretAccessor on that secret for the runtime service account
#   3. cloudsql.client on the project for the runtime service account
# Set UPDATE_SECRET=1 to push a changed .env value as a new secret version.
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT="${PROJECT:-ptsg-dexter-asis-sandbox}"
SECRET="${SECRET:-tracker-database-url}"
CLOUDSQL_INSTANCE="${CLOUDSQL_INSTANCE:-ptsg-dexter-asis-sandbox:europe-west2:ptsg-dexter-sandbox-dev}"
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')"
RUNTIME_SA="${RUNTIME_SA:-${PROJECT_NUMBER}-compute@developer.gserviceaccount.com}"
echo "Project: $PROJECT  Cloud SQL: ${CLOUDSQL_INSTANCE:-none}  Runtime SA: $RUNTIME_SA"

# DATABASE_URL for Cloud Run: unix-socket form when using the Cloud SQL connector.
db_url() {
  CLOUDSQL_INSTANCE="$CLOUDSQL_INSTANCE" node -e '
    process.loadEnvFile(".env");
    const u = new URL(process.env.DATABASE_URL);
    const inst = process.env.CLOUDSQL_INSTANCE;
    if (!inst) { process.stdout.write(u.toString()); process.exit(0); }
    const db = u.pathname.replace(/^\//, "") || "postgres";
    process.stdout.write(`postgres://${u.username}:${u.password}@/${db}?host=/cloudsql/${inst}`);'
}
if ! gcloud secrets describe "$SECRET" --project "$PROJECT" >/dev/null 2>&1; then
  db_url | gcloud secrets create "$SECRET" --project "$PROJECT" --replication-policy automatic --data-file=-
elif [ "${UPDATE_SECRET:-0}" = "1" ]; then
  db_url | gcloud secrets versions add "$SECRET" --project "$PROJECT" --data-file=-
else
  echo "Secret $SECRET already exists (UPDATE_SECRET=1 to replace its value)."
fi

gcloud secrets add-iam-policy-binding "$SECRET" --project "$PROJECT" \
  --member "serviceAccount:$RUNTIME_SA" --role roles/secretmanager.secretAccessor --condition=None >/dev/null
if [ -n "$CLOUDSQL_INSTANCE" ]; then
  gcloud projects add-iam-policy-binding "$PROJECT" \
    --member "serviceAccount:$RUNTIME_SA" --role roles/cloudsql.client --condition=None >/dev/null
fi
echo "Done. Push to main (or re-run the ptsg-project-tracker-tool trigger) to deploy."

#!/usr/bin/env bash
# One-time setup for the Cloud Build trigger → Cloud Run pipeline (cloudbuild.yaml). Safe to re-run.
#
#   CONNECTION=<2nd-gen connection> CLOUDSQL_INSTANCE=<proj:europe-west2:inst> bash scripts/setup-cloudbuild.sh
#
# Creates: runtime + deployer service accounts, Artifact Registry repo, the DATABASE_URL secret
# (read from .env, never printed), IAM bindings, and the push-to-main trigger.
# CONNECTION is the Cloud Build GitHub connection in REGION (create it once in the console:
# Cloud Build → Repositories → 2nd gen → Create host connection → link this repo). Without it,
# everything except the trigger is set up and the command to create it is printed.
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT="${PROJECT:-$(gcloud config get-value project 2>/dev/null)}"
REGION="${REGION:-europe-west2}"
SERVICE="${SERVICE:-ptsg-project-tracker}"
AR_REPO="${AR_REPO:-tracker}"
SECRET="${SECRET:-tracker-database-url}"
CLOUDSQL_INSTANCE="${CLOUDSQL_INSTANCE:-}"
CONNECTION="${CONNECTION:-}"
REPO_NAME="${REPO_NAME:-ptsg-project-tracker-tool}"
TRIGGER="${TRIGGER:-ptsg-project-tracker-main}"
RUNTIME_SA="tracker-runtime@${PROJECT}.iam.gserviceaccount.com"
DEPLOYER_SA="tracker-deployer@${PROJECT}.iam.gserviceaccount.com"

[ -n "$PROJECT" ] || { echo "No GCP project. Run: gcloud config set project <id>"; exit 1; }
echo "Project: $PROJECT  Region: $REGION  Cloud SQL: ${CLOUDSQL_INSTANCE:-none}  Connection: ${CONNECTION:-not set}"

gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  secretmanager.googleapis.com iam.googleapis.com ${CLOUDSQL_INSTANCE:+sqladmin.googleapis.com} --project "$PROJECT"

for sa in tracker-runtime:"Tracker (Cloud Run runtime)" tracker-deployer:"Tracker (Cloud Build deploy)"; do
  id="${sa%%:*}"
  gcloud iam service-accounts describe "${id}@${PROJECT}.iam.gserviceaccount.com" --project "$PROJECT" >/dev/null 2>&1 ||
    gcloud iam service-accounts create "$id" --project "$PROJECT" --display-name "${sa#*:}"
done

gcloud artifacts repositories describe "$AR_REPO" --location "$REGION" --project "$PROJECT" >/dev/null 2>&1 ||
  gcloud artifacts repositories create "$AR_REPO" --repository-format docker --location "$REGION" --project "$PROJECT" \
    --description "Project tracker images"

# DATABASE_URL for Cloud Run: socket form when using the Cloud SQL connector. Never printed.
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
fi

bind() { gcloud "$@" --condition=None >/dev/null; }
# Runtime: read the secret (+ connect to Cloud SQL).
bind secrets add-iam-policy-binding "$SECRET" --project "$PROJECT" --member "serviceAccount:$RUNTIME_SA" --role roles/secretmanager.secretAccessor
[ -n "$CLOUDSQL_INSTANCE" ] && bind projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$RUNTIME_SA" --role roles/cloudsql.client
# Deployer (the trigger's identity): push images, deploy the service, run it as the runtime SA, write logs.
bind artifacts repositories add-iam-policy-binding "$AR_REPO" --location "$REGION" --project "$PROJECT" --member "serviceAccount:$DEPLOYER_SA" --role roles/artifactregistry.writer
bind projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$DEPLOYER_SA" --role roles/run.admin
bind projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$DEPLOYER_SA" --role roles/logging.logWriter
bind iam service-accounts add-iam-policy-binding "$RUNTIME_SA" --project "$PROJECT" --member "serviceAccount:$DEPLOYER_SA" --role roles/iam.serviceAccountUser

TRIGGER_CMD=(gcloud builds triggers create github --project "$PROJECT" --region "$REGION" --name "$TRIGGER"
  --repository "projects/$PROJECT/locations/$REGION/connections/${CONNECTION:-<CONNECTION>}/repositories/$REPO_NAME"
  --branch-pattern '^main$' --build-config cloudbuild.yaml
  --service-account "projects/$PROJECT/serviceAccounts/$DEPLOYER_SA"
  --substitutions "_CLOUDSQL_INSTANCE=${CLOUDSQL_INSTANCE}")

if [ -z "$CONNECTION" ]; then
  echo
  echo "Done, except the trigger. Connect GitHub (Cloud Build → Repositories → 2nd gen, region $REGION), then run:"
  printf '  %q' "${TRIGGER_CMD[@]}"
  echo
elif gcloud builds triggers describe "$TRIGGER" --region "$REGION" --project "$PROJECT" >/dev/null 2>&1; then
  echo "Trigger $TRIGGER already exists."
else
  "${TRIGGER_CMD[@]}"
  echo "Trigger created. Push to main (or: gcloud builds triggers run $TRIGGER --region $REGION --branch main) to deploy."
fi

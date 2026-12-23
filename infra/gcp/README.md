# n8n Werk Cloud Host on GCP (`loop-515720`)

Terraform configuration for deploying `apps/server` on **Cloud Run** + **Cloud SQL (Postgres 17)** + **GCS** + **Secret Manager** + **Artifact Registry** in `europe-west1`, owned directly inside this repository.

## Prerequisites

1. GCP project `loop-515720` (`804240560056`) with billing enabled and `constraints/iam.allowedPolicyMemberDomains` set to allow `allUsers` on Cloud Run.
2. `gcloud` authenticated (`gcloud auth login` and `gcloud auth application-default login`).
3. Create the Terraform state bucket once (outside Terraform):
   ```bash
   gcloud storage buckets create gs://loop-515720-tfstate \
     --project=loop-515720 \
     --location=europe-west1 \
     --uniform-bucket-level-access \
     --public-access-prevention
   gcloud storage buckets update gs://loop-515720-tfstate --versioning
   ```
4. Create a **Google OAuth 2.0 Web Application** client in **APIs & Services → Credentials** in `loop-515720`:
   - Consent screen app name: `n8n Werk` (Internal to `n8n.io`)
   - Authorized redirect URIs: `https://n8n-loop-804240560056.europe-west1.run.app/auth/google/callback` (and `https://n8n-werk.app/auth/google/callback` once custom domain DNS is mapped)

## First-time bootstrap (two-phase apply)

```bash
cd infra/gcp
cp terraform.tfvars.example terraform.tfvars

# Phase 1: create APIs, Artifact Registry, Cloud SQL, GCS, and Secret Manager shells
terraform init
terraform apply -var="deploy_server=false"

# Add Google OAuth credentials to Secret Manager out-of-band (never in tfvars or git)
printf '%s' "<your-google-client-id>" | gcloud secrets versions add n8n-loop-google-client-id --project=loop-515720 --data-file=-
printf '%s' "<your-google-client-secret>" | gcloud secrets versions add n8n-loop-google-client-secret --project=loop-515720 --data-file=-
# Add MCP OAuth client credentials (Google, Slack, GitHub) for the stateless token-exchange proxy
gcloud secrets versions add n8n-loop-mcp-oauth-clients --project=loop-515720 --data-file=/path/to/n8n-sign-in.json

# Build and push the first server image (linux/amd64)
cd ../..
gcloud auth configure-docker europe-west1-docker.pkg.dev --quiet
IMAGE="europe-west1-docker.pkg.dev/loop-515720/n8n-loop/server:$(git rev-parse --short HEAD)"
docker buildx build --platform linux/amd64 -f apps/server/Dockerfile -t "$IMAGE" --push .

# Phase 2: create the Cloud Run service (min_instances = 1, max_instances = 1)
cd infra/gcp
terraform apply -var="deploy_server=true" -var="container_image=$IMAGE"
```

## Ongoing releases

After Phase 2, [Release](../../docs/releases.md#cloud-run) deploys Cloud Run images from tested commits on `main`. Nightly and on-demand desktop releases leave Cloud Run unchanged. The `release-cloud` environment gates production access. Use the repository root to preview or dispatch a cloud-only deployment.

```bash
pnpm release:cloud --dry-run
pnpm release:cloud
```

The job records the previous serving revision and digest, deploys by image digest and checks traffic, health, OAuth metadata and API compatibility. Check database compatibility before restoring a previous revision. For a combined desktop and cloud release, follow [the preparation and promotion steps](../../docs/releases.md#prepare-a-reviewed-release).

`google_cloud_run_v2_service.server` ignores `image` and `annotations` drift so subsequent Terraform applies never roll back a deployed release.

### MCP OAuth client ID metadata document (CIMD)

Release the cloud server first with `pnpm release:cloud --target=cloud-run`. Before releasing clients, check the public client ID without cookies or redirects:

```bash
curl -i https://n8n-loop-804240560056.europe-west1.run.app/oauth/mcp/client-metadata.json
```

Expect `200`, `Content-Type: application/json`, and a `client_id` identical to that URL. A `200` with HTML is the web app fallback, not the document. The server serves the document directly; no bucket upload, client secret or proxy configuration is needed.

The document lists `http://127.0.0.1:33418/oauth/callback` and the Cloud Run `/oauth/mcp/callback`. Only the loopback port can vary (RFC 8252 §7.3). Other cloud origins keep dynamic registration. Keep the client ID stable across releases so existing grants still work.

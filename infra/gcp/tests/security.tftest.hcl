mock_provider "google" {}
mock_provider "random" {}

run "bootstrap_creates_foundations_without_cloud_run" {
  command = plan

  variables {
    project_id      = "loop-515720"
    project_number  = "804240560056"
    deploy_server   = false
    container_image = ""
  }

  assert {
    condition     = length(google_cloud_run_v2_service.server) == 0
    error_message = "Cloud Run service must not be created during Phase 1 bootstrap (deploy_server = false)."
  }

  assert {
    condition     = length(google_cloud_run_v2_service_iam_member.public) == 0
    error_message = "Public Cloud Run IAM binding must not be created when deploy_server = false."
  }

  assert {
    condition     = google_storage_bucket.blobs.uniform_bucket_level_access == true
    error_message = "Blobs bucket must enforce uniform bucket-level access."
  }

  assert {
    condition     = google_storage_bucket.blobs.public_access_prevention == "enforced"
    error_message = "Blobs bucket must enforce public access prevention."
  }

  assert {
    condition     = google_storage_bucket.blobs.force_destroy == false
    error_message = "Blobs bucket must never enable force_destroy."
  }

  assert {
    condition     = google_sql_database_instance.postgres.deletion_protection == true
    error_message = "Cloud SQL instance must enable deletion_protection by default."
  }

  assert {
    condition     = output.public_url == "https://n8n-loop-804240560056.europe-west1.run.app"
    error_message = "Default public_url must derive the deterministic Cloud Run v2 URL."
  }

  assert {
    condition     = output.google_oauth_redirect_uri == "https://n8n-loop-804240560056.europe-west1.run.app/auth/google/callback"
    error_message = "OAuth redirect URI must append /auth/google/callback to public_url."
  }
}

run "deploy_server_enforces_security_and_scaling_defaults" {
  command = plan

  variables {
    project_id      = "loop-515720"
    project_number  = "804240560056"
    deploy_server   = true
    container_image = "europe-west1-docker.pkg.dev/loop-515720/n8n-loop/server@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
  }

  assert {
    condition     = length(google_cloud_run_v2_service.server) == 1
    error_message = "Cloud Run service must be created when deploy_server = true."
  }

  assert {
    condition     = google_cloud_run_v2_service.server[0].deletion_protection == true
    error_message = "Cloud Run service must enable deletion_protection by default."
  }

  assert {
    condition     = google_cloud_run_v2_service.server[0].template[0].scaling[0].min_instance_count == 1
    error_message = "Cloud Run min_instances must default to 1."
  }

  assert {
    condition     = google_cloud_run_v2_service.server[0].template[0].scaling[0].max_instance_count == 1
    error_message = "Cloud Run max_instances must default to 1 until Stage 5b multi-instance lands."
  }

  assert {
    condition     = google_cloud_run_v2_service.server[0].template[0].timeout == "3600s"
    error_message = "Cloud Run request timeout must be 3600s for long-lived SSE streams."
  }

  assert {
    condition     = google_cloud_run_v2_service.server[0].template[0].containers[0].resources[0].cpu_idle == false
    error_message = "Cloud Run must keep CPU allocated (cpu_idle = false) for background timers and SSE."
  }

  assert {
    condition = alltrue([
      for e in google_cloud_run_v2_service.server[0].template[0].containers[0].env :
      e.name != "GOOGLE_CLIENT_ID" && e.name != "GOOGLE_CLIENT_SECRET" ? true : length(e.value_source) == 1
    ])
    error_message = "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be injected from Secret Manager, not plaintext env vars."
  }
}

run "deploy_server_requires_container_image" {
  command = plan

  variables {
    project_id      = "loop-515720"
    project_number  = "804240560056"
    deploy_server   = true
    container_image = ""
  }

  expect_failures = [
    var.container_image,
  ]
}

run "min_instances_cannot_exceed_max_instances" {
  command = plan

  variables {
    project_id    = "loop-515720"
    deploy_server = false
    min_instances = 2
    max_instances = 1
  }

  expect_failures = [
    var.min_instances,
  ]
}

run "custom_public_url_trims_trailing_slash" {
  command = plan

  variables {
    project_id    = "loop-515720"
    deploy_server = false
    public_url    = "https://n8n-werk.app/"
  }

  assert {
    condition     = output.public_url == "https://n8n-werk.app"
    error_message = "Custom public_url must trim trailing slashes."
  }

  assert {
    condition     = output.google_oauth_redirect_uri == "https://n8n-werk.app/auth/google/callback"
    error_message = "OAuth redirect URI must use the custom public_url."
  }
}

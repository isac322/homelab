import {
  to = github_repository_ruleset.homelab_default
  id = "homelab:13946627"
}

resource "github_repository_ruleset" "homelab_default" {
  name        = "master"
  repository  = "homelab"
  target      = "branch"
  enforcement = "active"

  bypass_actors {
    actor_id    = 5
    actor_type  = "RepositoryRole"
    bypass_mode = "always"
  }

  conditions {
    ref_name {
      include = ["~DEFAULT_BRANCH"]
      exclude = []
    }
  }

  rules {
    deletion         = true
    non_fast_forward = true

    # Provider 6.13 does not track require_extra_approval_for_unattributed_changes.
    pull_request {
      allowed_merge_methods             = ["squash"]
      dismiss_stale_reviews_on_push     = true
      require_code_owner_review         = false
      require_last_push_approval        = true
      required_approving_review_count   = 1
      required_review_thread_resolution = false
    }
  }
}

import {
  to = github_actions_secret.homelab_chart_github_token
  id = "homelab:CHART_GITHUB_TOKEN"
}

resource "github_actions_secret" "homelab_chart_github_token" {
  repository      = "homelab"
  secret_name     = "CHART_GITHUB_TOKEN"
  plaintext_value = "managed-outside-terraform"

  lifecycle {
    ignore_changes  = [plaintext_value, remote_updated_at]
    prevent_destroy = true
  }
}

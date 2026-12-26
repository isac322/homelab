resource "github_repository" "sorime" {
  name        = "sorime"
  description = "Live voice dictation for KDE Plasma (Wayland) that works alongside your input method"
  visibility  = "public"

  has_issues      = true
  has_projects    = false
  has_wiki        = false
  has_discussions = false
  is_template     = false

  allow_squash_merge          = true
  allow_merge_commit          = false
  allow_rebase_merge          = false
  allow_auto_merge            = true
  allow_update_branch         = true
  delete_branch_on_merge      = true
  squash_merge_commit_title   = "PR_TITLE"
  squash_merge_commit_message = "COMMIT_MESSAGES"
  topics = [
    "dictation",
    "gemini",
    "input-method",
    "kde",
    "korean",
    "kwin",
    "rust",
    "speech-to-text",
    "wayland",
  ]
  web_commit_signoff_required = false

  security_and_analysis {
    secret_scanning {
      status = "enabled"
    }
    secret_scanning_push_protection {
      status = "enabled"
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "github_repository_vulnerability_alerts" "sorime" {
  repository = github_repository.sorime.name
  enabled    = true
}

resource "github_repository_dependabot_security_updates" "sorime" {
  repository = github_repository.sorime.name
  enabled    = true
}

resource "github_actions_repository_permissions" "sorime" {
  repository           = github_repository.sorime.name
  enabled              = true
  allowed_actions      = "all"
  sha_pinning_required = false
}

resource "github_repository_ruleset" "sorime_default" {
  name        = "issue-agent review"
  repository  = github_repository.sorime.name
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

    pull_request {
      allowed_merge_methods             = ["squash"]
      dismiss_stale_reviews_on_push     = true
      require_code_owner_review         = false
      require_last_push_approval        = true
      required_approving_review_count   = 1
      required_review_thread_resolution = false
    }

    required_status_checks {
      strict_required_status_checks_policy = true
      do_not_enforce_on_create             = false

      # Issue-agent review App (haechibot, app id 5118831).
      required_check {
        context        = "issue-agent/review"
        integration_id = 5118831
      }
      required_check {
        context        = "check"
        integration_id = 15368
      }
      required_check {
        context        = "e2e"
        integration_id = 15368
      }
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

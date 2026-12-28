resource "github_repository" "subsync_studio" {
  name        = "subsync-studio"
  description = "Desktop subtitle synchronization and MKV preview for Linux and KDE Plasma, built with Rust and GPUI."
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
    "gpui",
    "kde",
    "mkv",
    "rust",
    "subtitles",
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

resource "github_repository_vulnerability_alerts" "subsync_studio" {
  repository = github_repository.subsync_studio.name
  enabled    = true
}

resource "github_repository_dependabot_security_updates" "subsync_studio" {
  repository = github_repository.subsync_studio.name
  enabled    = true
}

resource "github_actions_repository_permissions" "subsync_studio" {
  repository           = github_repository.subsync_studio.name
  enabled              = true
  allowed_actions      = "all"
  sha_pinning_required = false
}

# Holds the AUR deployment key. Only main and release tags may use it.
resource "github_repository_environment" "subsync_studio_aur" {
  repository          = github_repository.subsync_studio.name
  environment         = "aur"
  can_admins_bypass   = true
  prevent_self_review = false
  wait_timer          = 0

  deployment_branch_policy {
    protected_branches     = false
    custom_branch_policies = true
  }
}

resource "github_repository_environment_deployment_policy" "subsync_studio_aur_main" {
  repository     = github_repository.subsync_studio.name
  environment    = github_repository_environment.subsync_studio_aur.environment
  branch_pattern = "main"
}

resource "github_repository_environment_deployment_policy" "subsync_studio_aur_tags" {
  repository  = github_repository.subsync_studio.name
  environment = github_repository_environment.subsync_studio_aur.environment
  tag_pattern = "v*"
}

resource "github_repository_ruleset" "subsync_studio_default" {
  name        = "issue-agent review"
  repository  = github_repository.subsync_studio.name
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
        context        = "test"
        integration_id = 15368
      }
      required_check {
        context        = "package"
        integration_id = 15368
      }
      required_check {
        context        = "nix"
        integration_id = 15368
      }
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

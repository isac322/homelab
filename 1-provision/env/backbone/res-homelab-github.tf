import {
  to = github_repository.homelab
  id = "homelab"
}

resource "github_repository" "homelab" {
  name                      = "homelab"
  description               = "Reproducible GitOps based k8s homelab"
  visibility                = "public"
  has_issues                = true
  has_wiki                  = true
  allow_merge_commit        = false
  allow_rebase_merge        = false
  allow_auto_merge          = true
  allow_update_branch       = true
  squash_merge_commit_title = "PR_TITLE"
  delete_branch_on_merge    = true
  topics                    = ["helm", "kubernetes", "terraform"]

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

locals {
  homelab_master_environments = toset(["terraform-apply", "release-charts"])
  homelab_environment_secrets = {
    terraform-plan  = "TF_API_TOKEN"
    terraform-apply = "TF_API_TOKEN"
    release-charts  = "CHART_GITHUB_TOKEN"
  }
}

import {
  for_each = local.homelab_environment_secrets
  to       = github_repository_environment.homelab[each.key]
  id       = "homelab:${each.key}"
}

resource "github_repository_environment" "homelab" {
  for_each = local.homelab_environment_secrets

  repository  = github_repository.homelab.name
  environment = each.key

  # Keep approval available to the repository owner when they open a PR.
  dynamic "reviewers" {
    for_each = each.key == "terraform-plan" ? [4602209] : []
    content {
      users = [reviewers.value] # isac322
    }
  }

  dynamic "deployment_branch_policy" {
    for_each = contains(local.homelab_master_environments, each.key) ? [1] : []
    content {
      protected_branches     = false
      custom_branch_policies = true
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

import {
  for_each = {
    terraform-apply = 69209384
    release-charts  = 69209389
  }
  to = github_repository_environment_deployment_policy.homelab_master[each.key]
  id = "homelab:${each.key}:${each.value}"
}

resource "github_repository_environment_deployment_policy" "homelab_master" {
  for_each = local.homelab_master_environments

  repository     = github_repository.homelab.name
  environment    = github_repository_environment.homelab[each.key].environment
  branch_pattern = "master"
}

# The first apply still uses repository secrets. Adopt the environment copies
# on a later apply, once the operator has seeded them with gh secret set --env.
data "github_actions_environment_secrets" "homelab" {
  for_each = local.homelab_environment_secrets

  name        = "homelab"
  environment = each.key
}

locals {
  homelab_seeded_secrets = {
    for environment, name in local.homelab_environment_secrets : environment => name
    if contains(data.github_actions_environment_secrets.homelab[environment].secrets[*].name, name)
  }
}

import {
  for_each = local.homelab_seeded_secrets
  to       = github_actions_environment_secret.homelab[each.key]
  id       = "homelab:${each.key}:${each.value}"
}

resource "github_actions_environment_secret" "homelab" {
  for_each = local.homelab_seeded_secrets

  repository  = github_repository.homelab.name
  environment = github_repository_environment.homelab[each.key].environment
  secret_name = each.value
  value       = "managed-outside-terraform"

  lifecycle {
    ignore_changes  = [value, remote_updated_at]
    prevent_destroy = true
  }
}

removed {
  from = github_actions_secret.homelab_chart_github_token

  # Keep the old copy until the operator verifies the environment-backed jobs.
  lifecycle {
    destroy = false
  }
}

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

resource "tfe_organization" "this" {
  allow_force_delete_workspaces = true
  collaborator_auth_policy      = "two_factor_mandatory"
  name                          = var.tfe_organization
  email                         = var.tfe_email
}

resource "tfe_workspace" "backbone" {
  name                = "homelab-backbone"
  description         = "backbone cluster of homelab"
  organization        = tfe_organization.this.name
  speculative_enabled = false
  terraform_version   = "1.17.2"
  project_id          = tfe_project.homelab.id
}

resource "tfe_workspace" "vultr" {
  name                = "homelab-vultr"
  description         = "vultr cluster of homelab"
  organization        = tfe_organization.this.name
  speculative_enabled = false
  project_id          = tfe_project.homelab.id
}

resource "tfe_project" "homelab" {
  name         = "homelab"
  organization = tfe_organization.this.name
}

################### variable set ###################

resource "tfe_variable_set" "aws" {
  name         = "aws-oidc"
  description  = "OIDC connection to AWS"
  organization = tfe_organization.this.name
}
resource "tfe_workspace_variable_set" "aws-to-backbone" {
  variable_set_id = tfe_variable_set.aws.id
  workspace_id    = tfe_workspace.backbone.id
}
resource "tfe_variable" "aws_env_enable" {
  key             = "TFC_AWS_PROVIDER_AUTH"
  value           = "true"
  category        = "env"
  variable_set_id = tfe_variable_set.aws.id
}
resource "tfe_variable" "aws_plan_role_arn" {
  key             = "TFC_AWS_PLAN_ROLE_ARN"
  value           = aws_iam_role.terraform-cloud-planner.arn
  category        = "env"
  variable_set_id = tfe_variable_set.aws.id

  depends_on = [aws_iam_role_policy.terraform-cloud-planner]
}
resource "tfe_variable" "aws_role_arn" {
  key             = "TFC_AWS_APPLY_ROLE_ARN"
  value           = aws_iam_role.terraform-cloud-deployer.arn
  category        = "env"
  sensitive       = true
  variable_set_id = tfe_variable_set.aws.id

  # The sensitive legacy entry must be replaced when its key changes.
  # Keep the fallback until the apply-specific entry is available.
  lifecycle {
    create_before_destroy = true
  }
}

##

resource "tfe_variable_set" "cloudflare" {
  name         = "cloudflare-token"
  description  = "Managing Cloudflare tokens"
  organization = tfe_organization.this.name
}
resource "tfe_workspace_variable_set" "cf_to_backbone" {
  variable_set_id = tfe_variable_set.cloudflare.id
  workspace_id    = tfe_workspace.backbone.id
}
resource "tfe_variable" "cf_token_generator" {
  key             = "cloudflare_token_for_token_issuing"
  value_wo        = cloudflare_api_token.homelab_api_token_create.value
  category        = "terraform"
  sensitive       = true
  variable_set_id = tfe_variable_set.cloudflare.id
}
data "cloudflare_zone" "main" {
  filter = {
    name = var.cloudflare_main_domain
  }
}
resource "tfe_variable" "cf_main_zone_id" {
  key             = "cloudflare_main_zone_id"
  value           = data.cloudflare_zone.main.id
  category        = "terraform"
  sensitive       = true
  variable_set_id = tfe_variable_set.cloudflare.id
}
resource "tfe_variable" "cf_account_id" {
  key             = "cloudflare_account_id"
  value           = data.cloudflare_zone.main.account.id
  category        = "terraform"
  variable_set_id = tfe_variable_set.cloudflare.id
}

# Workspace variables override the non-priority shared set during migration.
# Keep the existing input key so Vultr plans also work before bootstrap applies.
resource "tfe_variable" "vultr_cf_dns_token" {
  key          = "cloudflare_token_for_token_issuing"
  value_wo     = cloudflare_api_token.vultr_dns.value
  category     = "terraform"
  sensitive    = true
  workspace_id = tfe_workspace.vultr.id
}
resource "tfe_variable" "vultr_cf_main_zone_id" {
  key          = "cloudflare_main_zone_id"
  value        = data.cloudflare_zone.main.id
  category     = "terraform"
  sensitive    = true
  workspace_id = tfe_workspace.vultr.id
}

resource "tfe_variable" "model_gateway_cf_token" {
  key          = "cloudflare_model_gateway_api_token"
  value_wo     = cloudflare_api_token.model_gateway.value
  category     = "terraform"
  sensitive    = true
  workspace_id = tfe_workspace.backbone.id
}

##

resource "tfe_variable_set" "vultr" {
  name         = "vultr-token"
  description  = "Managing Vultr resources"
  organization = tfe_organization.this.name
}
resource "tfe_workspace_variable_set" "vultr_pat_to_vultr" {
  variable_set_id = tfe_variable_set.vultr.id
  workspace_id    = tfe_workspace.vultr.id
}
resource "tfe_variable" "vultr_pat" {
  key             = "vultr_pat"
  value_wo        = var.vultr_personal_access_token
  category        = "terraform"
  sensitive       = true
  variable_set_id = tfe_variable_set.vultr.id
}

##

resource "tfe_variable" "postmark_account_token" {
  key          = "postmark_account_token"
  value_wo     = var.postmark_account_token
  category     = "terraform"
  sensitive    = true
  workspace_id = tfe_workspace.backbone.id
}

##

moved {
  from = tfe_variable.hindsight_openai_embeddings_api_key
  to   = tfe_variable.openai_api_key
}

resource "tfe_variable" "openai_api_key" {
  key          = "openai_api_key"
  value_wo     = var.openai_api_key
  category     = "terraform"
  sensitive    = true
  workspace_id = tfe_workspace.backbone.id

  lifecycle {
    create_before_destroy = true
  }
}

resource "tfe_variable" "hermes_model_api" {
  key          = "hermes_model_api"
  value_wo     = jsonencode(var.hermes_model_api)
  category     = "terraform"
  hcl          = true
  sensitive    = true
  workspace_id = tfe_workspace.backbone.id

  lifecycle {
    create_before_destroy = true
  }
}

resource "tfe_variable" "grafana_telegram_bot_token" {
  key          = "grafana_telegram_bot_token"
  value_wo     = var.grafana_telegram_bot_token
  category     = "terraform"
  sensitive    = true
  workspace_id = tfe_workspace.backbone.id
}

resource "tfe_variable" "grafana_telegram_chat_id" {
  key          = "grafana_telegram_chat_id"
  value        = var.grafana_telegram_chat_id
  category     = "terraform"
  workspace_id = tfe_workspace.backbone.id
}

resource "tfe_variable" "hermes_isacmes_telegram_token" {
  key          = "hermes_isacmes_telegram_token"
  value_wo     = var.hermes_isacmes_telegram_token
  category     = "terraform"
  sensitive    = true
  workspace_id = tfe_workspace.backbone.id
}

resource "tfe_variable" "hermes_isacmes_jay_telegram_token" {
  key          = "hermes_isacmes_jay_telegram_token"
  value_wo     = var.hermes_isacmes_jay_telegram_token
  category     = "terraform"
  sensitive    = true
  workspace_id = tfe_workspace.backbone.id
}

resource "tfe_variable" "hermes_yjyou_telegram_token" {
  key          = "hermes_yjyou_telegram_token"
  value_wo     = var.hermes_yjyou_telegram_token
  category     = "terraform"
  sensitive    = true
  workspace_id = tfe_workspace.backbone.id
}

resource "tfe_variable" "github_app_private_key_bulgasaribot" {
  key          = "github_app_private_key_bulgasaribot"
  value_wo     = var.github_app_private_key_bulgasaribot
  description  = "Private key of the bulgasaribot GitHub App (issue-agent)"
  category     = "terraform"
  sensitive    = true
  workspace_id = tfe_workspace.backbone.id
}

resource "tfe_variable" "github_app_private_key_haechibot" {
  key          = "github_app_private_key_haechibot"
  value_wo     = var.github_app_private_key_haechibot
  description  = "Private key of the haechibot GitHub App (issue-agent PR reviews)"
  category     = "terraform"
  sensitive    = true
  workspace_id = tfe_workspace.backbone.id
}

resource "tfe_variable" "github_personal_access_token" {
  key          = "github_personal_access_token"
  value_wo     = var.github_personal_access_token
  description  = "Fine-grained PAT for managing isac322/flareway repository settings and cloudflare-e2e Environment secrets"
  category     = "terraform"
  sensitive    = true
  workspace_id = tfe_workspace.backbone.id
}

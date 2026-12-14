# SecureString parameters use the write-only `value_wo`, so the secret is sent
# to SSM but never stored in this workspace's state.
#
# `value_wo_version` is derived from the SHA-256 of the description and the
# value, so rotating a value or editing a description triggers the write and
# only a one-way hash reaches the state. The description must be part of it:
# AWS provider 6.74 sends an empty value for any non-tag update that does not
# change `value_wo_version`, and SSM rejects it
# (hashicorp/terraform-provider-aws#50182). Keep each description in
# `local.secure_parameter_descriptions` so both arguments read the same text.
# The `+ 1` keeps the version non-zero, which the provider treats as unset.
locals {
  hermes_model_api_json = var.hermes_model_api == null ? null : jsonencode({
    apiKey               = var.hermes_model_api.api_key
    baseUrl              = var.hermes_model_api.base_url
    geminiBaseUrl        = var.hermes_model_api.gemini_base_url
    cfAccessClientId     = var.hermes_model_api.cf_access_client_id
    cfAccessClientSecret = var.hermes_model_api.cf_access_client_secret
  })

  secure_parameter_descriptions = {
    cf_api_token_for_external_dns               = "Cloudflare API token for external-dns"
    cf_api_token_for_cert_manager_dns_challenge = "Cloudflare API token for dns-challenge of cert-manager"
    cf_api_token_for_flareway                   = "Cloudflare API token for Flareway public ingress"
    postmark_smtp_token_for_immich              = "Postmark SMTP token for Immich"
    hindsight_api_key                           = "Bearer token for the self-hosted Hindsight API and its authorized clients"
    hindsight_openai_api_key                    = "OpenAI API key for Hindsight's LLM and embeddings"
    liquid_api_key                              = "Liquid AI API key for decision models"
    hermes_model_api                            = "Model API credentials for Hermes agents"
    grafana_telegram_bot_token                  = "Telegram bot token for Grafana-managed alerts"
    hermes_isacmes_telegram_token               = "Telegram bot token for the Isacmes Hermes instance"
    hermes_isacmes_jay_telegram_token           = "Telegram bot token for the Isacmes Jay Hermes instance"
    hermes_yjyou_telegram_token                 = "Telegram bot token for the Yjyou Hermes instance"
    github_app_private_key_bulgasaribot         = "Private key of the bulgasaribot GitHub App (agent-platform)"
    github_app_private_key_haechibot            = "Private key of the haechibot GitHub App (agent-platform)"
    haechibot_webhook_secret                    = "Webhook HMAC secret for the haechibot GitHub App (agent-platform)"
    bulgasaribot_webhook_secret                 = "Webhook HMAC secret for the bulgasaribot GitHub App (agent-platform)"
  }
}

resource "aws_ssm_parameter" "cf_api_token_for_external_dns" {
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/cloudflare/external-dns"
  description      = local.secure_parameter_descriptions.cf_api_token_for_external_dns
  type             = "SecureString"
  value_wo         = cloudflare_api_token.k8s_external_dns.value
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.cf_api_token_for_external_dns}\n${cloudflare_api_token.k8s_external_dns.value}"), 0, 12), 16) + 1
}

resource "aws_ssm_parameter" "cf_api_token_for_cert_manager_dns_challenge" {
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/cloudflare/cert-manager-dns-challenge"
  description      = local.secure_parameter_descriptions.cf_api_token_for_cert_manager_dns_challenge
  type             = "SecureString"
  value_wo         = cloudflare_api_token.k8s_cert_manager_dns_challenge.value
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.cf_api_token_for_cert_manager_dns_challenge}\n${cloudflare_api_token.k8s_cert_manager_dns_challenge.value}"), 0, 12), 16) + 1
}

resource "aws_ssm_parameter" "cf_api_token_for_flareway" {
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/cloudflare/flareway"
  description      = local.secure_parameter_descriptions.cf_api_token_for_flareway
  type             = "SecureString"
  value_wo         = cloudflare_api_token.k8s_flareway.value
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.cf_api_token_for_flareway}\n${cloudflare_api_token.k8s_flareway.value}"), 0, 12), 16) + 1
}

resource "aws_ssm_parameter" "postmark_smtp_token_for_immich" {
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/postmark/immich-smtp"
  description      = local.secure_parameter_descriptions.postmark_smtp_token_for_immich
  type             = "SecureString"
  value_wo         = one(postmark_server.immich.api_tokens)
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.postmark_smtp_token_for_immich}\n${one(postmark_server.immich.api_tokens)}"), 0, 12), 16) + 1
}

resource "aws_ssm_parameter" "cf_account_id" {
  name        = "/homelab/cluster/${var.k8s_cluster_name}/cloudflare/account-id"
  description = "Cloudflare Account ID"
  type        = "String"
  value       = var.cloudflare_account_id
}

# --- Hindsight agent memory server ---

resource "aws_ssm_parameter" "hindsight_openai_api_key" {
  count            = var.openai_api_key == null ? 0 : 1
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/openai/hindsight-embeddings"
  description      = local.secure_parameter_descriptions.hindsight_openai_api_key
  type             = "SecureString"
  value_wo         = var.openai_api_key
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.hindsight_openai_api_key}\n${var.openai_api_key}"), 0, 12), 16) + 1
}

resource "aws_ssm_parameter" "liquid_api_key" {
  count            = var.liquid_api_key == null ? 0 : 1
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/liquid/api-key"
  description      = local.secure_parameter_descriptions.liquid_api_key
  type             = "SecureString"
  value_wo         = var.liquid_api_key
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.liquid_api_key}\n${var.liquid_api_key}"), 0, 12), 16) + 1
}

# --- Hermes agents ---

resource "aws_ssm_parameter" "hermes_model_api" {
  count            = var.hermes_model_api == null ? 0 : 1
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/hermes/model-api"
  description      = local.secure_parameter_descriptions.hermes_model_api
  type             = "SecureString"
  value_wo         = local.hermes_model_api_json
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.hermes_model_api}\n${local.hermes_model_api_json}"), 0, 12), 16) + 1
}

resource "aws_ssm_parameter" "grafana_telegram_bot_token" {
  count            = var.grafana_telegram_bot_token == null ? 0 : 1
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/telegram/grafana"
  description      = local.secure_parameter_descriptions.grafana_telegram_bot_token
  type             = "SecureString"
  value_wo         = var.grafana_telegram_bot_token
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.grafana_telegram_bot_token}\n${var.grafana_telegram_bot_token}"), 0, 12), 16) + 1
}

resource "aws_ssm_parameter" "grafana_telegram_chat_id" {
  count       = var.grafana_telegram_chat_id == null ? 0 : 1
  name        = "/homelab/cluster/${var.k8s_cluster_name}/chat-id/telegram/grafana-alerts"
  description = "Telegram group chat ID for Grafana-managed alerts"
  type        = "String"
  value       = var.grafana_telegram_chat_id
}

resource "aws_ssm_parameter" "hermes_isacmes_telegram_token" {
  count            = var.hermes_isacmes_telegram_token == null ? 0 : 1
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/telegram/isacmes"
  description      = local.secure_parameter_descriptions.hermes_isacmes_telegram_token
  type             = "SecureString"
  value_wo         = var.hermes_isacmes_telegram_token
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.hermes_isacmes_telegram_token}\n${var.hermes_isacmes_telegram_token}"), 0, 12), 16) + 1
}

resource "aws_ssm_parameter" "hermes_isacmes_jay_telegram_token" {
  count            = var.hermes_isacmes_jay_telegram_token == null ? 0 : 1
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/telegram/isacmes-jay"
  description      = local.secure_parameter_descriptions.hermes_isacmes_jay_telegram_token
  type             = "SecureString"
  value_wo         = var.hermes_isacmes_jay_telegram_token
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.hermes_isacmes_jay_telegram_token}\n${var.hermes_isacmes_jay_telegram_token}"), 0, 12), 16) + 1
}

resource "aws_ssm_parameter" "hermes_yjyou_telegram_token" {
  count            = var.hermes_yjyou_telegram_token == null ? 0 : 1
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/telegram/yjyou"
  description      = local.secure_parameter_descriptions.hermes_yjyou_telegram_token
  type             = "SecureString"
  value_wo         = var.hermes_yjyou_telegram_token
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.hermes_yjyou_telegram_token}\n${var.hermes_yjyou_telegram_token}"), 0, 12), 16) + 1
}

resource "aws_ssm_parameter" "github_app_private_key_bulgasaribot" {
  count            = nonsensitive(var.github_app_private_key_bulgasaribot != null) ? 1 : 0
  name             = "/homelab/cluster/${var.k8s_cluster_name}/github-app/bulgasaribot/private-key"
  description      = local.secure_parameter_descriptions.github_app_private_key_bulgasaribot
  type             = "SecureString"
  value_wo         = var.github_app_private_key_bulgasaribot
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.github_app_private_key_bulgasaribot}\n${var.github_app_private_key_bulgasaribot}"), 0, 12), 16) + 1
}

resource "aws_ssm_parameter" "github_app_private_key_haechibot" {
  count            = nonsensitive(var.github_app_private_key_haechibot != null) ? 1 : 0
  name             = "/homelab/cluster/${var.k8s_cluster_name}/github-app/haechibot/private-key"
  description      = local.secure_parameter_descriptions.github_app_private_key_haechibot
  type             = "SecureString"
  value_wo         = var.github_app_private_key_haechibot
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.github_app_private_key_haechibot}\n${var.github_app_private_key_haechibot}"), 0, 12), 16) + 1
}

resource "random_password" "haechibot_webhook_secret" {
  length  = 64
  special = false
}

resource "aws_ssm_parameter" "haechibot_webhook_secret" {
  name             = "/homelab/cluster/${var.k8s_cluster_name}/github-app/haechibot/webhook-secret"
  description      = local.secure_parameter_descriptions.haechibot_webhook_secret
  type             = "SecureString"
  value_wo         = random_password.haechibot_webhook_secret.result
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.haechibot_webhook_secret}\n${random_password.haechibot_webhook_secret.result}"), 0, 12), 16) + 1
}

resource "random_password" "bulgasaribot_webhook_secret" {
  length  = 64
  special = false
}

resource "aws_ssm_parameter" "bulgasaribot_webhook_secret" {
  name             = "/homelab/cluster/${var.k8s_cluster_name}/github-app/bulgasaribot/webhook-secret"
  description      = local.secure_parameter_descriptions.bulgasaribot_webhook_secret
  type             = "SecureString"
  value_wo         = random_password.bulgasaribot_webhook_secret.result
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.bulgasaribot_webhook_secret}\n${random_password.bulgasaribot_webhook_secret.result}"), 0, 12), 16) + 1
}

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

# --- External Secrets IAM (read policy for the web-identity role) ---

data "aws_iam_policy_document" "secret_read" {
  statement {
    effect  = "Allow"
    actions = ["ssm:GetParameter"]
    resources = concat(
      [
        aws_ssm_parameter.cf_api_token_for_cert_manager_dns_challenge.arn,
        aws_ssm_parameter.cf_api_token_for_external_dns.arn,
        aws_ssm_parameter.cf_api_token_for_flareway.arn,
        aws_ssm_parameter.postmark_smtp_token_for_immich.arn,
        aws_ssm_parameter.cf_account_id.arn,
        "${trimsuffix(aws_ssm_parameter.cf_account_id.arn, "cloudflare/account-id")}token/telegram/*",
        "arn:aws:ssm:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:parameter/homelab/cluster/${var.k8s_cluster_name}/argocd/github-oauth-client-secret",
      ],
      var.openai_api_key == null ? [] : [aws_ssm_parameter.hindsight_openai_api_key[0].arn],
      var.liquid_api_key == null ? [] : [aws_ssm_parameter.liquid_api_key[0].arn],
      [aws_ssm_parameter.hindsight_api_key.arn],
      var.hermes_model_api == null ? [] : [aws_ssm_parameter.hermes_model_api[0].arn],
      var.grafana_telegram_chat_id == null ? [] : [aws_ssm_parameter.grafana_telegram_chat_id[0].arn],
      nonsensitive(var.github_app_private_key_bulgasaribot != null) ? [aws_ssm_parameter.github_app_private_key_bulgasaribot[0].arn] : [],
      nonsensitive(var.github_app_private_key_haechibot != null) ? [aws_ssm_parameter.github_app_private_key_haechibot[0].arn] : [],
      [aws_ssm_parameter.haechibot_webhook_secret.arn],
      [aws_ssm_parameter.bulgasaribot_webhook_secret.arn],
    )
  }
}

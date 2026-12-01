# SecureString parameters use the write-only `value_wo`, so the secret is sent
# to SSM but never stored in this workspace's state. `value_wo_version` is a
# number derived from the secret's SHA-256: rotating a value changes it and
# triggers the write, and only that one-way hash reaches the state.
locals {
  hermes_model_api_json = var.hermes_model_api == null ? null : jsonencode({
    apiKey        = var.hermes_model_api.api_key
    baseUrl       = var.hermes_model_api.base_url
    geminiBaseUrl = var.hermes_model_api.gemini_base_url
  })
}

resource "aws_ssm_parameter" "cf_api_token_for_external_dns" {
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/cloudflare/external-dns"
  description      = "Cloudflare API token for external-dns"
  type             = "SecureString"
  value_wo         = cloudflare_api_token.k8s_external_dns.value
  value_wo_version = parseint(substr(sha256(cloudflare_api_token.k8s_external_dns.value), 0, 12), 16)
}

resource "aws_ssm_parameter" "cf_api_token_for_cert_manager_dns_challenge" {
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/cloudflare/cert-manager-dns-challenge"
  description      = "Cloudflare API token for dns-challenge of cert-manager"
  type             = "SecureString"
  value_wo         = cloudflare_api_token.k8s_cert_manager_dns_challenge.value
  value_wo_version = parseint(substr(sha256(cloudflare_api_token.k8s_cert_manager_dns_challenge.value), 0, 12), 16)
}

resource "aws_ssm_parameter" "cf_api_token_for_flareway" {
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/cloudflare/flareway"
  description      = "Cloudflare API token for Flareway public ingress"
  type             = "SecureString"
  value_wo         = cloudflare_api_token.k8s_flareway.value
  value_wo_version = parseint(substr(sha256(cloudflare_api_token.k8s_flareway.value), 0, 12), 16)
}

resource "aws_ssm_parameter" "postmark_smtp_token_for_immich" {
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/postmark/immich-smtp"
  description      = "Postmark SMTP token for Immich"
  type             = "SecureString"
  value_wo         = one(postmark_server.immich.api_tokens)
  value_wo_version = parseint(substr(sha256(one(postmark_server.immich.api_tokens)), 0, 12), 16)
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
  description      = "OpenAI API key for Hindsight's LLM and embeddings"
  type             = "SecureString"
  value_wo         = var.openai_api_key
  value_wo_version = parseint(substr(sha256(var.openai_api_key), 0, 12), 16)
}

# --- Hermes agents ---

resource "aws_ssm_parameter" "hermes_model_api" {
  count            = var.hermes_model_api == null ? 0 : 1
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/hermes/model-api"
  description      = "Model API credentials for Hermes agents"
  type             = "SecureString"
  value_wo         = local.hermes_model_api_json
  value_wo_version = parseint(substr(sha256(local.hermes_model_api_json), 0, 12), 16)
}

resource "aws_ssm_parameter" "grafana_telegram_bot_token" {
  count            = var.grafana_telegram_bot_token == null ? 0 : 1
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/telegram/grafana"
  description      = "Telegram bot token for Grafana-managed alerts"
  type             = "SecureString"
  value_wo         = var.grafana_telegram_bot_token
  value_wo_version = parseint(substr(sha256(var.grafana_telegram_bot_token), 0, 12), 16)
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
  description      = "Telegram bot token for the Isacmes Hermes instance"
  type             = "SecureString"
  value_wo         = var.hermes_isacmes_telegram_token
  value_wo_version = parseint(substr(sha256(var.hermes_isacmes_telegram_token), 0, 12), 16)
}

resource "aws_ssm_parameter" "hermes_isacmes_jay_telegram_token" {
  count            = var.hermes_isacmes_jay_telegram_token == null ? 0 : 1
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/telegram/isacmes-jay"
  description      = "Telegram bot token for the Isacmes Jay Hermes instance"
  type             = "SecureString"
  value_wo         = var.hermes_isacmes_jay_telegram_token
  value_wo_version = parseint(substr(sha256(var.hermes_isacmes_jay_telegram_token), 0, 12), 16)
}

resource "aws_ssm_parameter" "hermes_yjyou_telegram_token" {
  count            = var.hermes_yjyou_telegram_token == null ? 0 : 1
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/telegram/yjyou"
  description      = "Telegram bot token for the Yjyou Hermes instance"
  type             = "SecureString"
  value_wo         = var.hermes_yjyou_telegram_token
  value_wo_version = parseint(substr(sha256(var.hermes_yjyou_telegram_token), 0, 12), 16)
}

resource "aws_ssm_parameter" "github_app_private_key_bulgasaribot" {
  count            = nonsensitive(var.github_app_private_key_bulgasaribot != null) ? 1 : 0
  name             = "/homelab/cluster/${var.k8s_cluster_name}/github-app/bulgasaribot/private-key"
  description      = "Private key of the bulgasaribot GitHub App (issue-agent)"
  type             = "SecureString"
  value_wo         = var.github_app_private_key_bulgasaribot
  value_wo_version = parseint(substr(sha256(var.github_app_private_key_bulgasaribot), 0, 12), 16)
}

resource "aws_ssm_parameter" "github_app_private_key_haechibot" {
  count            = nonsensitive(var.github_app_private_key_haechibot != null) ? 1 : 0
  name             = "/homelab/cluster/${var.k8s_cluster_name}/github-app/haechibot/private-key"
  description      = "Private key of the haechibot GitHub App (issue-agent PR reviews)"
  type             = "SecureString"
  value_wo         = var.github_app_private_key_haechibot
  value_wo_version = parseint(substr(sha256(var.github_app_private_key_haechibot), 0, 12), 16)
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
      [aws_ssm_parameter.hindsight_api_key.arn],
      var.hermes_model_api == null ? [] : [aws_ssm_parameter.hermes_model_api[0].arn],
      var.grafana_telegram_chat_id == null ? [] : [aws_ssm_parameter.grafana_telegram_chat_id[0].arn],
      nonsensitive(var.github_app_private_key_bulgasaribot != null) ? [aws_ssm_parameter.github_app_private_key_bulgasaribot[0].arn] : [],
      nonsensitive(var.github_app_private_key_haechibot != null) ? [aws_ssm_parameter.github_app_private_key_haechibot[0].arn] : [],
    )
  }
}

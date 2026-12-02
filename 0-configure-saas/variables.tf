variable "cloudflare_bootstrap_api_token" {
  description = "Custom Cloudflare API token used only by the bootstrap provider. See README.md."
  type        = string
  sensitive   = true
  ephemeral   = true
}

variable "cloudflare_issuer_expires_on" {
  type        = string
  description = "RFC 3339 expiration of the Cloudflare token issuer. Set no more than 90 days ahead."
}

variable "cloudflare_issuer_allowed_ips" {
  type        = set(string)
  description = "CIDRs of any fixed HCP Terraform agent egress addresses."
  default     = []
}

variable "vultr_personal_access_token" {
  type      = string
  sensitive = true
  ephemeral = true
}

variable "postmark_account_token" {
  type      = string
  sensitive = true
  ephemeral = true
}

variable "openai_api_key" {
  type      = string
  sensitive = true
  ephemeral = true
}

variable "hermes_model_api" {
  type = object({
    api_key         = string
    base_url        = string
    gemini_base_url = string
  })
  sensitive = true
  ephemeral = true
}

variable "grafana_telegram_bot_token" {
  type      = string
  sensitive = true
  ephemeral = true
}

variable "grafana_telegram_chat_id" {
  type = string

  validation {
    condition     = can(regex("^-[0-9]+$", var.grafana_telegram_chat_id))
    error_message = "grafana_telegram_chat_id must be a negative Telegram group or supergroup chat ID."
  }
}

variable "hermes_isacmes_telegram_token" {
  type      = string
  sensitive = true
  ephemeral = true
}

variable "hermes_isacmes_jay_telegram_token" {
  type      = string
  sensitive = true
  ephemeral = true
}

variable "hermes_yjyou_telegram_token" {
  type      = string
  sensitive = true
  ephemeral = true
}

variable "github_app_private_key_bulgasaribot" {
  type        = string
  description = "Private key of the bulgasaribot GitHub App (App ID 5063990) used by the issue-agent platform."
  sensitive   = true
  ephemeral   = true
}

variable "github_app_private_key_haechibot" {
  type        = string
  description = "Private key of the haechibot GitHub App (App ID 5118831) that submits the issue-agent's pull request reviews."
  sensitive   = true
  ephemeral   = true
}

variable "github_personal_access_token" {
  type        = string
  description = <<-EOT
    Fine-grained GitHub PAT for the homelab-backbone workspace.
    Resource owner: isac322.
    Repository access: Only select repositories, isac322/flareway.
    Repository permissions: Administration, Read and write; Environments, Read and write.
    Metadata Read is granted automatically; no Contents, Actions, or Workflows Write permission is required.
  EOT
  sensitive   = true
  ephemeral   = true
}

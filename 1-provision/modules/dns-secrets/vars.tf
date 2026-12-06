variable "k8s_cluster_name" {
  type = string
}

variable "cloudflare_account_id" {
  description = "Cloudflare Account ID"
  type        = string
}

variable "cloudflare_main_zone_id" {
  description = "Cloudflare zone ID for bhyoo.com"
  type        = string
}

variable "retain_legacy_model_gateway_token" {
  description = "Retain the previous token until the SaaS bootstrap credential reaches the workspace."
  type        = bool
}

variable "openai_api_key" {
  type      = string
  sensitive = true
  default   = null
}

variable "hermes_model_api" {
  type = object({
    api_key         = string
    base_url        = string
    gemini_base_url = string
  })
  sensitive = true
  default   = null
}

variable "issue_agent_model_api" {
  type = object({
    api_key  = string
    base_url = string
  })
  sensitive = true
  default   = null
}

variable "grafana_telegram_bot_token" {
  type      = string
  sensitive = true
  default   = null
}

variable "grafana_telegram_chat_id" {
  type    = string
  default = null

  validation {
    condition = (
      var.grafana_telegram_chat_id == null
      || can(regex("^-[0-9]+$", var.grafana_telegram_chat_id))
    )
    error_message = "grafana_telegram_chat_id must be a negative Telegram group or supergroup chat ID."
  }
}

variable "hermes_isacmes_telegram_token" {
  type      = string
  sensitive = true
  default   = null
}

variable "hermes_isacmes_jay_telegram_token" {
  type      = string
  sensitive = true
  default   = null
}

variable "hermes_yjyou_telegram_token" {
  type      = string
  sensitive = true
  default   = null
}


variable "github_app_private_key_bulgasaribot" {
  type      = string
  sensitive = true
  default   = null
}

variable "github_app_private_key_haechibot" {
  type      = string
  sensitive = true
  default   = null
}

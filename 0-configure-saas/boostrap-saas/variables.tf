variable "vultr_personal_access_token" {
  type      = string
  sensitive = true
  ephemeral = true
  validation {
    condition     = length(var.vultr_personal_access_token) > 0
    error_message = "requires non-zero vultr_personal_access_token"
  }
}

variable "postmark_account_token" {
  type      = string
  sensitive = true
  ephemeral = true
  validation {
    condition     = length(var.postmark_account_token) > 0
    error_message = "requires non-zero postmark_account_token"
  }
}

###

variable "aws_admin_account_id" {
  type = number
  validation {
    condition     = var.aws_admin_account_id > 0
    error_message = "requires non-zero aws_account_id"
  }
}
variable "aws_admin_family_name" {
  type = string
  validation {
    condition     = length(var.aws_admin_family_name) > 0
    error_message = "requires non-zero aws_admin_family_name"
  }
}
variable "aws_admin_given_name" {
  type = string
  validation {
    condition     = length(var.aws_admin_given_name) > 0
    error_message = "requires non-zero aws_admin_given_name"
  }
}
variable "aws_admin_user_name" {
  type = string
  validation {
    condition     = length(var.aws_admin_user_name) > 0
    error_message = "requires non-zero aws_admin_user_name"
  }
}
variable "aws_admin_email" {
  type = string
  validation {
    condition     = length(var.aws_admin_email) > 0
    error_message = "requires non-zero aws_admin_email"
  }
}

variable "cloudflare_main_domain" {
  type = string
  validation {
    condition     = length(var.cloudflare_main_domain) > 0
    error_message = "requires non-zero cloudflare_domain"
  }
}

variable "cloudflare_issuer_expires_on" {
  description = "Expiration of the backbone token issuer as an RFC 3339 timestamp."
  type        = string

  validation {
    condition     = can(formatdate("YYYYMMDDhhmmss", var.cloudflare_issuer_expires_on))
    error_message = "Use an RFC 3339 timestamp for the Cloudflare issuer token expiration."
  }
}

variable "cloudflare_issuer_allowed_ips" {
  description = "Fixed HCP Terraform agent egress CIDRs; empty for hosted remote execution."
  type        = set(string)

  validation {
    condition     = alltrue([for cidr in var.cloudflare_issuer_allowed_ips : can(cidrhost(cidr, 0))])
    error_message = "Supply IPv4 or IPv6 CIDRs for the Cloudflare issuer token allowlist."
  }
}

variable "tfe_organization" {
  type = string
  validation {
    condition     = length(var.tfe_organization) > 0
    error_message = "requires non-zero tfe_organization"
  }
}
variable "tfe_email" {
  type = string
  validation {
    condition     = length(var.tfe_email) > 0
    error_message = "requires non-zero tfe_email"
  }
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
  type      = string
  sensitive = true
  ephemeral = true
}

variable "github_app_private_key_haechibot" {
  type      = string
  sensitive = true
  ephemeral = true
}

variable "github_personal_access_token" {
  type        = string
  description = <<-EOT
    Fine-grained GitHub PAT supplied to the homelab-backbone HCP Terraform workspace.
    It must select isac322/flareway and isac322/krema and grant Administration,
    Environments, and Pages read/write.
  EOT
  sensitive   = true
  ephemeral   = true
}

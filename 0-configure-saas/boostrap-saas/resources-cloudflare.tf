data "cloudflare_user" "me" {}

data "cloudflare_api_token_permission_groups_list" "user" {
  scope = "com.cloudflare.api.user"
}
data "cloudflare_api_token_permission_groups_list" "zone" {
  scope = "com.cloudflare.api.account.zone"
}

locals {
  user_permission_groups = {
    for p in data.cloudflare_api_token_permission_groups_list.user.result :
    p.name => p.id
  }
  zone_permission_groups = {
    for p in data.cloudflare_api_token_permission_groups_list.zone.result :
    p.name => p.id
  }
}

# Hosted HCP Terraform execution has no published stable egress. Set the
# allowlist only after the backbone workspace moves to agents with fixed egress.
resource "cloudflare_api_token" "homelab_api_token_create" {
  name       = "homelab_api_token_create_${formatdate("YYYYMMDDhhmmss", var.cloudflare_issuer_expires_on)}"
  expires_on = var.cloudflare_issuer_expires_on
  condition = length(var.cloudflare_issuer_allowed_ips) == 0 ? null : {
    request_ip = { in = sort(tolist(var.cloudflare_issuer_allowed_ips)) }
  }

  lifecycle {
    create_before_destroy = true

    precondition {
      condition = (
        timecmp(var.cloudflare_issuer_expires_on, plantimestamp()) > 0 &&
        timecmp(var.cloudflare_issuer_expires_on, timeadd(plantimestamp(), "2160h")) <= 0
      )
      error_message = "The issuer token expiration must be in the next 90 days."
    }
  }

  policies = [
    {
      effect = "allow"
      permission_groups = [
        { id = local.user_permission_groups["API Tokens Write"] },
      ]
      resources = jsonencode({
        "com.cloudflare.api.user.${data.cloudflare_user.me.id}" = "*"
      })
    },
    {
      effect = "allow"
      permission_groups = [
        { id = local.zone_permission_groups["Zone Read"] },
        { id = local.zone_permission_groups["DNS Write"] },
      ]
      resources = jsonencode({
        "com.cloudflare.api.account.zone.${data.cloudflare_zone.main.id}" = "*"
      })
    }
  ]
}

resource "cloudflare_api_token" "vultr_dns" {
  name = "homelab_vultr_dns"

  policies = [{
    effect = "allow"
    permission_groups = [
      { id = local.zone_permission_groups["Zone Read"] },
      { id = local.zone_permission_groups["DNS Write"] },
    ]
    resources = jsonencode({
      "com.cloudflare.api.account.zone.${data.cloudflare_zone.main.id}" = "*"
    })
  }]
}

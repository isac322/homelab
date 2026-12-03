data "cloudflare_user" "me" {}

data "cloudflare_api_token_permission_groups_list" "user" {
  scope = "com.cloudflare.api.user"
}
data "cloudflare_api_token_permission_groups_list" "zone" {
  scope = "com.cloudflare.api.account.zone"
}
data "cloudflare_api_token_permission_groups_list" "account" {
  scope = "com.cloudflare.api.account"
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
  account_permission_groups = {
    for p in data.cloudflare_api_token_permission_groups_list.account.result :
    p.name => p.id
  }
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

# Provision the deployment credential separately from the provider that uses
# it. Changing token policies otherwise makes the provider's token unknown
# during a backbone plan.
resource "cloudflare_api_token" "model_gateway" {
  name = "homelab_model_gateway_deploy"

  policies = [
    {
      effect = "allow"
      permission_groups = [
        { id = local.account_permission_groups["Workers Scripts Write"] },
        { id = local.account_permission_groups["Access: Apps and Policies Write"] },
        { id = local.account_permission_groups["Access: Service Tokens Write"] },
        { id = local.account_permission_groups["Account Settings Read"] },
      ]
      resources = jsonencode({
        "com.cloudflare.api.account.${data.cloudflare_zone.main.account.id}" = "*"
      })
    },
    {
      effect = "allow"
      permission_groups = [
        { id = local.zone_permission_groups["Zone Read"] },
        { id = local.zone_permission_groups["Workers Routes Write"] },
      ]
      resources = jsonencode({
        "com.cloudflare.api.account.zone.${data.cloudflare_zone.main.id}" = "*"
      })
    },
  ]
}

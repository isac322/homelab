data "cloudflare_api_token_permission_groups_list" "zone" {
  scope = "com.cloudflare.api.account.zone"
}

locals {
  zone_permission_groups = {
    for p in data.cloudflare_api_token_permission_groups_list.zone.result :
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

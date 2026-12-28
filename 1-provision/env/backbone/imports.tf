import {
  to = module.dns_secrets.postmark_domain.bhyoo
  id = "8036320"
}

import {
  to = module.dns_secrets.aws_ssm_parameter.hermes_isacmes_telegram_token[0]
  id = "/homelab/cluster/backbone/token/telegram/isacmes"
}

import {
  to = module.dns_secrets.aws_ssm_parameter.hermes_isacmes_jay_telegram_token[0]
  id = "/homelab/cluster/backbone/token/telegram/isacmes-jay"
}

# Written by hand while HCP Terraform was suspended (HCSEC-2026-64); adopt it.
import {
  to = module.dns_secrets.aws_ssm_parameter.liquid_api_key[0]
  id = "/homelab/cluster/backbone/token/liquid/api-key"
}

# The repository and environment predate Terraform. Remove these import blocks
# only when bootstrapping a new repository that does not exist yet.
import {
  to = github_repository.flareway
  id = "flareway"
}

import {
  to = github_repository_vulnerability_alerts.flareway
  id = "flareway"
}

import {
  to = github_repository_environment.cloudflare_e2e
  id = "flareway:cloudflare-e2e"
}

import {
  to = github_repository_environment.release
  id = "flareway:release"
}

import {
  to = github_repository_dependabot_security_updates.flareway
  id = "flareway"
}

import {
  to = github_actions_repository_permissions.flareway
  id = "flareway"
}

import {
  to = github_repository_ruleset.flareway_default
  id = "flareway:24166581"
}

# The repository, its Pages configuration, and its auto-created github-pages
# environment predate Terraform. Remove these import blocks only when
# bootstrapping a new repository that does not exist yet.
import {
  to = github_repository.krema
  id = "krema"
}

import {
  to = github_repository_vulnerability_alerts.krema
  id = "krema"
}

import {
  to = github_repository_dependabot_security_updates.krema
  id = "krema"
}

import {
  to = github_actions_repository_permissions.krema
  id = "krema"
}

import {
  to = github_repository_pages.krema
  id = "krema"
}

import {
  to = github_repository_environment.krema_github_pages
  id = "krema:github-pages"
}

import {
  to = github_repository_environment_deployment_policy.krema_github_pages_master
  id = "krema:github-pages:61197925"
}

import {
  to = github_repository_ruleset.krema_default
  id = "krema:24166583"
}

# The repository predates Terraform; its Pages site and github-pages
# environment do not exist yet and are created by Terraform.
import {
  to = github_repository.pillar_csi
  id = "pillar-csi"
}

import {
  to = github_repository_vulnerability_alerts.pillar_csi
  id = "pillar-csi"
}

import {
  to = github_repository_dependabot_security_updates.pillar_csi
  id = "pillar-csi"
}

import {
  to = github_actions_repository_permissions.pillar_csi
  id = "pillar-csi"
}

import {
  to = github_repository_ruleset.pillar_csi_default
  id = "pillar-csi:14477852"
}

# cc-lb predates Terraform. Pages and its DNS record do not exist yet;
# create them instead of importing them.
import {
  to = github_repository.cc_lb
  id = "cc-lb"
}

import {
  to = github_repository_vulnerability_alerts.cc_lb
  id = "cc-lb"
}

import {
  to = github_repository_dependabot_security_updates.cc_lb
  id = "cc-lb"
}

import {
  to = github_actions_repository_permissions.cc_lb
  id = "cc-lb"
}

import {
  to = github_repository_ruleset.cc_lb_default
  id = "cc-lb:17108968"
}

# agent-kwin (formerly kwin-mcp) predates Terraform; adopt existing repository, environments, and ruleset.
import {
  to = github_repository.kwin_mcp
  id = "agent-kwin"
}

import {
  to = github_repository_vulnerability_alerts.kwin_mcp
  id = "agent-kwin"
}

import {
  to = github_repository_dependabot_security_updates.kwin_mcp
  id = "agent-kwin"
}

import {
  to = github_actions_repository_permissions.kwin_mcp
  id = "agent-kwin"
}

import {
  to = github_repository_environment.kwin_mcp_github_pages
  id = "agent-kwin:github-pages"
}

import {
  to = github_repository_environment_deployment_policy.kwin_mcp_github_pages_gh_pages
  id = "agent-kwin:github-pages:63171081"
}

import {
  to = github_repository_environment_deployment_policy.kwin_mcp_github_pages_main
  id = "agent-kwin:github-pages:63284244"
}

import {
  to = github_repository_environment.kwin_mcp_pypi
  id = "agent-kwin:pypi"
}

import {
  to = github_repository_ruleset.kwin_mcp_default
  id = "agent-kwin:14473115"
}

# herdr-veil was created outside Terraform; adopt the existing repository.
import {
  to = github_repository.herdr_veil
  id = "herdr-veil"
}

import {
  to = github_repository_vulnerability_alerts.herdr_veil
  id = "herdr-veil"
}

import {
  to = github_repository_dependabot_security_updates.herdr_veil
  id = "herdr-veil"
}

import {
  to = github_actions_repository_permissions.herdr_veil
  id = "herdr-veil"
}

# herdr-keep was created outside Terraform; adopt the existing repository.
import {
  to = github_repository.herdr_keep
  id = "herdr-keep"
}

import {
  to = github_repository_vulnerability_alerts.herdr_keep
  id = "herdr-keep"
}

import {
  to = github_repository_dependabot_security_updates.herdr_keep
  id = "herdr-keep"
}

import {
  to = github_actions_repository_permissions.herdr_keep
  id = "herdr-keep"
}

# sorime was created outside Terraform; adopt the existing repository.
import {
  to = github_repository.sorime
  id = "sorime"
}

import {
  to = github_repository_vulnerability_alerts.sorime
  id = "sorime"
}

import {
  to = github_repository_dependabot_security_updates.sorime
  id = "sorime"
}

import {
  to = github_actions_repository_permissions.sorime
  id = "sorime"
}

# subsync-studio was created outside Terraform; adopt the existing repository and AUR environment.
import {
  to = github_repository.subsync_studio
  id = "subsync-studio"
}

import {
  to = github_repository_vulnerability_alerts.subsync_studio
  id = "subsync-studio"
}

import {
  to = github_repository_dependabot_security_updates.subsync_studio
  id = "subsync-studio"
}

import {
  to = github_actions_repository_permissions.subsync_studio
  id = "subsync-studio"
}

import {
  to = github_repository_environment.subsync_studio_aur
  id = "subsync-studio:aur"
}

import {
  to = github_repository_environment_deployment_policy.subsync_studio_aur_main
  id = "subsync-studio:aur:72735435"
}

import {
  to = github_repository_environment_deployment_policy.subsync_studio_aur_tags
  id = "subsync-studio:aur:72735438"
}

terraform {
  required_version = "~> 1.13"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.74.0"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.29.0"
    }
    github = {
      source  = "integrations/github"
      version = "~> 6.13.0"
    }
    postmark = {
      source  = "jcf/postmark"
      version = "1.2.2"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.9.1"
    }
    tls = {
      source  = "hashicorp/tls"
      version = "~> 4.4.2"
    }
  }

  cloud {
    organization = "bhyoo"

    workspaces {
      name = "homelab-backbone"
    }
  }
}

provider "cloudflare" {
  api_token = var.cloudflare_token_for_token_issuing
}
# The issuing token above is scoped to token issuance only; the flareway e2e
# bootstrap resources authenticate with the e2e token itself, which carries
# the Zero Trust permissions they need.
provider "cloudflare" {
  alias     = "flareway_e2e"
  api_token = module.dns_secrets.flareway_e2e.api_token
}
provider "cloudflare" {
  alias     = "model_gateway"
  api_token = module.dns_secrets.model_gateway_tf.api_token
}
provider "cloudflare" {
  alias     = "k8s_oidc"
  api_token = module.dns_secrets.k8s_oidc_tf.api_token
}
provider "github" {
  owner = "isac322"
  token = var.github_personal_access_token
}
provider "postmark" {
  account_token = var.postmark_account_token
}
provider "aws" {
  region = "ap-northeast-2"

  default_tags {
    tags = {
      Owner               = "bhyoo"
      Project             = "homelab"
      terraform-base-path = "homelab/1-provision/env/backbone"
    }
  }
}

module "dns_secrets" {
  source = "./dns-secrets"

  k8s_cluster_name                            = "backbone"
  cloudflare_account_id                       = var.cloudflare_account_id
  cloudflare_main_zone_id                     = var.cloudflare_main_zone_id
  aws_iam_group_name_cf_origin_ca_cert_issuer = var.aws_iam_group_name_cf_origin_ca_cert_issuer
  openai_api_key                              = var.openai_api_key
  hermes_model_api                            = var.hermes_model_api
  grafana_telegram_bot_token                  = var.grafana_telegram_bot_token
  grafana_telegram_chat_id                    = var.grafana_telegram_chat_id
  hermes_isacmes_telegram_token               = var.hermes_isacmes_telegram_token
  hermes_isacmes_jay_telegram_token           = var.hermes_isacmes_jay_telegram_token
  hermes_yjyou_telegram_token                 = var.hermes_yjyou_telegram_token
  github_app_private_key_bulgasaribot         = var.github_app_private_key_bulgasaribot
  github_app_private_key_haechibot            = var.github_app_private_key_haechibot

  providers = {
    aws        = aws
    cloudflare = cloudflare
    postmark   = postmark
    random     = random
    tls        = tls
  }
}

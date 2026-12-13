terraform {
  required_version = ">= 1.11.0, < 2.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.74"
    }
    tfe = {
      source  = "hashicorp/tfe"
      version = "~> 0.84"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.29.0"
    }
  }
}

provider "aws" {
  region  = "ap-northeast-2"
  profile = "personal"

  default_tags {
    tags = {
      Owner               = "bhyoo"
      Project             = "homelab"
      terraform-base-path = join("/", [replace(path.cwd, "/^.*?(homelab\\/)/", "$1"), "boostrap-saas"])
    }
  }
}

provider "cloudflare" {
  api_token = var.cloudflare_bootstrap_api_token
}

module "saas" {
  source = "./boostrap-saas"

  vultr_personal_access_token         = var.vultr_personal_access_token
  postmark_account_token              = var.postmark_account_token
  openai_api_key                      = var.openai_api_key
  liquid_api_key                      = var.liquid_api_key
  hermes_model_api                    = var.hermes_model_api
  grafana_telegram_bot_token          = var.grafana_telegram_bot_token
  grafana_telegram_chat_id            = var.grafana_telegram_chat_id
  hermes_isacmes_telegram_token       = var.hermes_isacmes_telegram_token
  hermes_isacmes_jay_telegram_token   = var.hermes_isacmes_jay_telegram_token
  hermes_yjyou_telegram_token         = var.hermes_yjyou_telegram_token
  github_app_private_key_bulgasaribot = var.github_app_private_key_bulgasaribot
  github_app_private_key_haechibot    = var.github_app_private_key_haechibot
  github_personal_access_token        = var.github_personal_access_token

  aws_admin_account_id  = 825808295984
  aws_admin_family_name = "Yoo"
  aws_admin_given_name  = "Byeonghoon"
  aws_admin_user_name   = "bhyoo"
  aws_admin_email       = "bhyoo@bhyoo.com"

  cloudflare_main_domain            = "bhyoo.com"
  cloudflare_token_issuer_api_token = var.cloudflare_token_issuer_api_token

  tfe_organization = "bhyoo"
  tfe_email        = "bhyoo@bhyoo.com"

  providers = {
    aws        = aws
    tfe        = tfe
    cloudflare = cloudflare
  }
}

# The issuer token is now created in the dashboard. Keep the old token alive
# until its replacement reaches the backbone workspace, then delete it there.
removed {
  from = module.saas.cloudflare_api_token.homelab_api_token_create

  lifecycle {
    destroy = false
  }
}

terraform {
  required_version = "~> 1.13"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.29.0"
    }
    vultr = {
      source  = "vultr/vultr"
      version = "~> 2.33.2"
    }
  }

  cloud {
    organization = "bhyoo"

    workspaces {
      name = "homelab-vultr"
    }
  }
}

provider "vultr" {
  api_key = var.vultr_pat
}
provider "cloudflare" {
  api_token = var.cloudflare_token_for_token_issuing
}

module "cluster" {
  source = "./vultr-cluster"

  instance_map = {
    v1 = {
      plan   = "vc2-1c-1gb"
      region = "sea"
    }
  }
  ssh_keys = {
    for name in ["desktop", "laptop", "mobile", "tablet", "office"] :
    name => trimspace(file("${path.module}/ssh_pub_keys/${name}.pub"))
  }

  cloudflare_main_zone_id = var.cloudflare_main_zone_id

  providers = {
    cloudflare = cloudflare
    vultr      = vultr
  }
}

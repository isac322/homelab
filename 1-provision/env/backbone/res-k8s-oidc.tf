# Public OIDC issuer for the cluster's ServiceAccount tokens.
#
# kube-apiserver signs ServiceAccount tokens with `iss` set to this URL
# (nix/modules/linux/k3s-host.nix). The Worker serves the discovery document
# and JWKS so AWS STS can verify those tokens, and External Secrets Operator
# reads SSM through an IAM role (AssumeRoleWithWebIdentity) instead of a
# static access key.
#
# files/k8s-oidc-backbone-jwks.json is `kubectl get --raw /openid/v1/jwks`.
# It holds public keys only. Refresh it if K3s rotates the ServiceAccount key
# (/var/lib/rancher/k3s/server/tls/service.key), keeping the old key listed
# until tokens signed with it expire.
locals {
  k8s_oidc_host   = "k8s-oidc-backbone.bhyoo.com"
  k8s_oidc_issuer = "https://${local.k8s_oidc_host}"
  # ServiceAccount whose tokens ESO exchanges for the role (values/external-secrets/backbone.yaml).
  external_secrets_aws_subject = "system:serviceaccount:kube-system:external-secrets-aws"
}

resource "cloudflare_workers_script" "k8s_oidc" {
  provider = cloudflare.k8s_oidc

  account_id         = var.cloudflare_account_id
  script_name        = "k8s-oidc-backbone"
  main_module        = "worker.js"
  content_file       = "${path.module}/files/k8s-oidc-worker.js"
  content_sha256     = filesha256("${path.module}/files/k8s-oidc-worker.js")
  compatibility_date = "2026-01-01"

  bindings = [
    {
      name = "ISSUER"
      type = "plain_text"
      text = local.k8s_oidc_issuer
    },
    {
      name = "JWKS"
      type = "plain_text"
      text = file("${path.module}/files/k8s-oidc-backbone-jwks.json")
    },
  ]
}

resource "cloudflare_workers_custom_domain" "k8s_oidc" {
  provider = cloudflare.k8s_oidc

  account_id = var.cloudflare_account_id
  zone_id    = var.cloudflare_main_zone_id
  hostname   = local.k8s_oidc_host
  service    = cloudflare_workers_script.k8s_oidc.script_name
}

resource "aws_iam_openid_connect_provider" "k8s" {
  url            = local.k8s_oidc_issuer
  client_id_list = ["sts.amazonaws.com"]

  # AWS fetches the discovery document when the provider is created.
  depends_on = [cloudflare_workers_custom_domain.k8s_oidc]
}

data "aws_iam_policy_document" "external_secrets_assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.k8s.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.k8s_oidc_host}:sub"
      values   = [local.external_secrets_aws_subject]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.k8s_oidc_host}:aud"
      values   = ["sts.amazonaws.com"]
    }
  }
}

data "aws_caller_identity" "current" {}

resource "aws_iam_role" "external_secrets" {
  name                 = "backbone-external-secrets"
  path                 = "/homelab/sa/"
  assume_role_policy   = data.aws_iam_policy_document.external_secrets_assume.json
  max_session_duration = 3600
  permissions_boundary = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:policy/homelab-sa-boundary"
}

resource "aws_iam_role_policy" "external_secrets_secret_read" {
  name   = "secret_read"
  role   = aws_iam_role.external_secrets.id
  policy = module.dns_secrets.secret_read_policy_json
}

# K3s signs tokens for this issuer. The operator-managed SaaS bootstrap owns
# its public discovery and JWKS; the hosted workspace manages AWS trust only.
locals {
  k8s_oidc_host   = "k8s-oidc-backbone.bhyoo.com"
  k8s_oidc_issuer = "https://${local.k8s_oidc_host}"
  # ServiceAccount whose tokens ESO exchanges for the role (values/external-secrets/backbone.yaml).
  external_secrets_aws_subject = "system:serviceaccount:kube-system:external-secrets-aws"
}

# Keep the deployed Worker serving while DNS drains to the static origin.
# Retire the domain and script in Cloudflare after the cutover is verified.
removed {
  from = cloudflare_workers_custom_domain.k8s_oidc

  lifecycle {
    destroy = false
  }
}

removed {
  from = cloudflare_workers_script.k8s_oidc

  lifecycle {
    destroy = false
  }
}

resource "aws_iam_openid_connect_provider" "k8s" {
  url             = local.k8s_oidc_issuer
  client_id_list  = ["sts.amazonaws.com"]
  thumbprint_list = var.k8s_oidc_tls_thumbprints

  lifecycle {
    prevent_destroy = true
  }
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

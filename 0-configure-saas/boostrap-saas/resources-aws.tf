data "aws_ssoadmin_instances" "instance" {}

################### SSO ###################

resource "aws_ssoadmin_permission_set" "AdministratorAccess" {
  name             = "AdministratorAccess"
  instance_arn     = tolist(data.aws_ssoadmin_instances.instance.arns)[0]
  session_duration = "PT12H"
}

resource "aws_ssoadmin_managed_policy_attachment" "AdministratorAccess" {
  instance_arn       = tolist(data.aws_ssoadmin_instances.instance.arns)[0]
  managed_policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"
  permission_set_arn = aws_ssoadmin_permission_set.AdministratorAccess.arn
}

resource "aws_identitystore_user" "admin" {
  identity_store_id = tolist(data.aws_ssoadmin_instances.instance.identity_store_ids)[0]

  display_name = join(" ", [var.aws_admin_given_name, var.aws_admin_family_name])
  user_name    = var.aws_admin_user_name

  name {
    family_name = var.aws_admin_family_name
    given_name  = var.aws_admin_given_name
  }

  emails {
    value   = var.aws_admin_email
    primary = true
    type    = "work"
  }
}

resource "aws_ssoadmin_account_assignment" "admin" {
  instance_arn       = tolist(data.aws_ssoadmin_instances.instance.arns)[0]
  permission_set_arn = aws_ssoadmin_permission_set.AdministratorAccess.arn

  principal_id   = aws_identitystore_user.admin.user_id
  principal_type = "USER"

  target_id   = var.aws_admin_account_id
  target_type = "AWS_ACCOUNT"
}

################### OIDC ###################

resource "aws_iam_openid_connect_provider" "terraform-cloud" {
  url             = "https://app.terraform.io"
  client_id_list  = ["aws.workload.identity"]
  thumbprint_list = ["9e99a48a9960b14926bb7f3b02e22da2b0ab7280"]
}

locals {
  terraform_cloud_role_path   = "/cicd/"
  terraform_cloud_deployer    = "terraform-cloud-deployer"
  terraform_cloud_planner     = "terraform-cloud-planner"
  iam_arn                     = "arn:aws:iam::${var.aws_admin_account_id}"
  homelab_sa_roles            = "${local.iam_arn}:role/homelab/sa/*"
  backbone_oidc_provider      = "${local.iam_arn}:oidc-provider/k8s-oidc-backbone.bhyoo.com"
  backbone_parameters         = "arn:aws:ssm:ap-northeast-2:${var.aws_admin_account_id}:parameter/homelab/cluster/backbone/*"
  terraform_cloud_aws_subject = "organization:${tfe_organization.this.name}:project:${tfe_project.homelab.name}:workspace:${tfe_workspace.backbone.name}"
}

resource "aws_iam_role" "terraform-cloud-planner" {
  name               = local.terraform_cloud_planner
  path               = local.terraform_cloud_role_path
  assume_role_policy = data.aws_iam_policy_document.terraform-cloud-assume-role["plan"].json
}

resource "aws_iam_role_policy" "terraform-cloud-planner" {
  name   = "resource-reader"
  role   = aws_iam_role.terraform-cloud-planner.id
  policy = data.aws_iam_policy_document.terraform-cloud-read-policy.json
}

resource "aws_iam_role" "terraform-cloud-deployer" {
  name               = local.terraform_cloud_deployer
  path               = local.terraform_cloud_role_path
  assume_role_policy = data.aws_iam_policy_document.terraform-cloud-assume-role["apply"].json

  # Publish the working plan role before removing plan access from the old role.
  depends_on = [tfe_variable.aws_plan_role_arn]
}
resource "aws_iam_role_policy" "terraform-cloud-deployer" {
  name   = "resource-manager"
  role   = aws_iam_role.terraform-cloud-deployer.id
  policy = data.aws_iam_policy_document.terraform-cloud-deployer-policy.json
}
data "aws_iam_policy_document" "terraform-cloud-assume-role" {
  for_each = toset(["plan", "apply"])

  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.terraform-cloud.arn]
    }

    condition {
      test     = "StringEquals"
      values   = ["aws.workload.identity"]
      variable = "app.terraform.io:aud"
    }

    condition {
      test     = "StringEquals"
      values   = ["${local.terraform_cloud_aws_subject}:run_phase:${each.key}"]
      variable = "app.terraform.io:sub"
    }
  }
}

data "aws_iam_policy_document" "terraform-cloud-read-policy" {
  statement {
    actions = [
      "iam:GetRole",
      "iam:GetRolePolicy",
      "iam:ListRolePolicies",
      "iam:ListAttachedRolePolicies",
      "iam:ListInstanceProfilesForRole",
      "iam:ListRoleTags",
    ]
    resources = [local.homelab_sa_roles]
  }

  statement {
    actions   = ["iam:GetOpenIDConnectProvider", "iam:ListOpenIDConnectProviderTags"]
    resources = [local.backbone_oidc_provider]
  }

  # The provider refreshes SecureString values even for write-only resources.
  statement {
    actions   = ["ssm:GetParameter", "ssm:ListTagsForResource"]
    resources = [local.backbone_parameters]
  }

  # The DescribeParameters API does not support resource-level permissions.
  statement {
    actions   = ["ssm:DescribeParameters"]
    resources = ["*"]
  }
}

resource "aws_iam_policy" "homelab-sa-boundary" {
  name        = "homelab-sa-boundary"
  description = "Maximum permissions for Homelab service-account roles"
  policy      = data.aws_iam_policy_document.homelab-sa-boundary.json
}

data "aws_iam_policy_document" "homelab-sa-boundary" {
  statement {
    actions   = ["ssm:GetParameter"]
    resources = [local.backbone_parameters]
  }

  # The service account reads SecureStrings encrypted with the default SSM key.
  statement {
    actions   = ["kms:Decrypt"]
    resources = ["arn:aws:kms:ap-northeast-2:${var.aws_admin_account_id}:key/*"]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["ssm.ap-northeast-2.amazonaws.com"]
    }
    condition {
      test     = "StringLike"
      variable = "kms:EncryptionContext:PARAMETER_ARN"
      values   = [local.backbone_parameters]
    }
  }
}

data "aws_iam_policy_document" "terraform-cloud-deployer-policy" {
  source_policy_documents = [data.aws_iam_policy_document.terraform-cloud-read-policy.json]

  # The boundary caps the permissions of every role the deployer can create or
  # grant access to. AttachRolePolicy stays implicitly denied because no role uses it.
  statement {
    effect = "Deny"
    actions = [
      "iam:CreateRole",
      "iam:PutRolePolicy",
      "iam:AttachRolePolicy",
      "iam:PutRolePermissionsBoundary",
      "iam:UpdateAssumeRolePolicy",
    ]
    resources = [local.homelab_sa_roles]
    condition {
      test     = "StringNotEquals"
      variable = "iam:PermissionsBoundary"
      values   = [aws_iam_policy.homelab-sa-boundary.arn]
    }
  }

  statement {
    effect    = "Deny"
    actions   = ["iam:DeleteRolePermissionsBoundary"]
    resources = [local.homelab_sa_roles]
  }

  # Only the independent operator credentials used by bootstrap manage this control plane.
  statement {
    effect  = "Deny"
    actions = ["iam:*"]
    resources = [
      aws_iam_policy.homelab-sa-boundary.arn,
      aws_iam_openid_connect_provider.terraform-cloud.arn,
      "${local.iam_arn}:role${local.terraform_cloud_role_path}${local.terraform_cloud_deployer}",
      "${local.iam_arn}:role${local.terraform_cloud_role_path}${local.terraform_cloud_planner}",
    ]
  }

  statement {
    effect = "Allow"
    actions = [
      "iam:CreateRole",
      "iam:PutRolePolicy",
      "iam:PutRolePermissionsBoundary",
      "iam:UpdateAssumeRolePolicy",
    ]
    resources = [local.homelab_sa_roles]
    condition {
      test     = "StringEquals"
      variable = "iam:PermissionsBoundary"
      values   = [aws_iam_policy.homelab-sa-boundary.arn]
    }
  }

  statement {
    actions = [
      "iam:UpdateRole",
      "iam:DeleteRole",
      "iam:TagRole",
      "iam:UntagRole",
      "iam:DeleteRolePolicy",
    ]
    resources = [local.homelab_sa_roles]
  }

  statement {
    effect = "Allow"
    actions = [
      "iam:CreateOpenIDConnectProvider",
      "iam:DeleteOpenIDConnectProvider",
      "iam:TagOpenIDConnectProvider",
      "iam:UntagOpenIDConnectProvider",
      "iam:UpdateOpenIDConnectProviderThumbprint",
      "iam:AddClientIDToOpenIDConnectProvider",
      "iam:RemoveClientIDFromOpenIDConnectProvider",
    ]
    resources = [local.backbone_oidc_provider]
  }

  statement {
    effect = "Allow"
    actions = [
      "ssm:PutParameter",
      "ssm:DeleteParameter",
      "ssm:RemoveTagsFromResource",
      "ssm:AddTagsToResource",
    ]
    resources = [local.backbone_parameters]
  }
}

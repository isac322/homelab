# Generate in the remote workspace: no operator-supplied sensitive variable is
# needed. Apply this before configuring API/client authentication consumers.
resource "random_password" "hindsight_api_key" {
  length  = 64
  special = false
}

resource "aws_ssm_parameter" "hindsight_api_key" {
  name             = "/homelab/cluster/${var.k8s_cluster_name}/token/hindsight/api"
  description      = local.secure_parameter_descriptions.hindsight_api_key
  type             = "SecureString"
  value_wo         = random_password.hindsight_api_key.result
  value_wo_version = parseint(substr(sha256("${local.secure_parameter_descriptions.hindsight_api_key}\n${random_password.hindsight_api_key.result}"), 0, 12), 16) + 1
}

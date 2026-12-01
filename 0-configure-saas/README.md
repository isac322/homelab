# Bootstrap external SaaS

This requires user interaction that preparing access credentials for external SaaS.

Provide local values through an ignored `.tfvars` file. Grafana-managed
Telegram alerts require both values:

```hcl
grafana_telegram_bot_token = "<BotFather token>"
grafana_telegram_chat_id   = "-1001234567890"
```

The `homelab-backbone` workspace also needs a fine-grained GitHub PAT:

```hcl
github_personal_access_token = "<fine-grained PAT>"
```

Create it under the `isac322` resource owner, select only the repositories
the backbone workspace manages (`isac322/flareway`, `isac322/krema`,
`isac322/pillar-csi`, `isac322/cc-lb`, `isac322/kwin-mcp`), and grant these
repository permissions:

- `Administration`: Read and write
- `Environments`: Read and write
- `Pages`: Read and write
- `Variables`: Read and write

GitHub grants `Metadata: Read` automatically. `Contents`, `Actions`, and
`Workflows` write permissions are not required. The bootstrap configuration
stores this value as the sensitive Terraform variable
`github_personal_access_token` in the `bhyoo/homelab-backbone` HCP Terraform
workspace. The existing token is "Terraform - homelab-backbone"; regenerate it
(same repositories and permissions) instead of creating a new one.

## Secrets stay out of the state

Every credential input is an `ephemeral` variable and reaches HCP Terraform
and SSM only through write-only arguments (`value_wo`), so the committed
`terraform.tfstate` holds none of them. Two consequences:

- `tfe_variable` keeps a hash of each write-only value, so changing a value in
  `.tfvars` still shows up as an update in the plan. A value changed outside
  Terraform (in the HCP Terraform UI) does not.
- `aws_ssm_parameter.cloudflare_origin_ca_key` is written only when its
  `value_wo_version` changes. After rotating `cloudflare_origin_ca_key`,
  increment `value_wo_version` in `boostrap-saas/resources-aws.tf`. Bump it
  in the same change as any other edit to that parameter (description, type),
  because an update without a version change is sent without the value.

`cloudflare_api_token.homelab_api_token_create` is the exception: the
Cloudflare provider has no write-only token, so the token it creates is still
stored in the state.

Earlier commits of `terraform.tfstate` still contain the values that were in
the state at the time; git-crypt protects them, but they stay in the history.

## Get credential

### AWS

#### Using SSO

`eval $(aws configure export-credentials --profile personal --format env)`

#### Root user

```Bash
export AWS_ACCESS_KEY_ID=...
export AWS_SECRET_ACCESS_KEY=...
export AWS_SESSION_TOKEN=...
```

### Terraform Cloud

https://registry.terraform.io/providers/hashicorp/tfe/latest/docs#authentication


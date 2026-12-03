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
`isac322/pillar-csi`, `isac322/cc-lb`, `isac322/kwin-mcp`,
`isac322/herdr-veil`, `isac322/herdr-keep`, `isac322/homelab`), and grant these
repository permissions:

- `Administration`: Read and write
- `Environments`: Read and write
- `Pages`: Read and write
- `Variables`: Read and write
- `Secrets`: Read and write (required for the `isac322/homelab` secret import)

GitHub grants `Metadata: Read` automatically. `Contents`, `Actions`, and
`Workflows` write permissions are not required. The bootstrap configuration
stores this value as the sensitive Terraform variable
`github_personal_access_token` in the `bhyoo/homelab-backbone` HCP Terraform
workspace. Update the existing "Terraform - homelab-backbone" token to cover
the repositories and permissions above. If GitHub issues a replacement value,
update the sensitive workspace variable before merging the import.

### Rotating `CHART_GITHUB_TOKEN`

Create a fine-grained PAT for `isac322/helm-charts` only, with `Contents: Read
and write`. Run `gh secret set CHART_GITHUB_TOKEN --repo isac322/homelab` and
paste the token at the prompt. Keep the token out of Terraform inputs and Git.
If the secret is missing, restore it with this command before applying; a
Terraform create would install only the placeholder.

## Secrets stay out of the state

Every credential input is an `ephemeral` variable and reaches HCP Terraform
only through write-only arguments (`value_wo`), so the committed
`terraform.tfstate` holds none of them. `tfe_variable` keeps a hash of each
write-only value, so changing a value in `.tfvars` still shows up as an update
in the plan. A value changed outside Terraform (in the HCP Terraform UI) does
not.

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

### AWS OIDC role and boundary cutover

The AWS variable set is attached only to the backbone workspace. The Vultr
workspace has no AWS provider. Use the local AWS administrator and HCP Terraform
credentials for this cutover; the HCP apply role cannot manage its own trust,
policies, or the service-account boundary.

1. Before merging a change that adds `permissions_boundary` to a provisioned
   role, stop new Terraform runs and let active runs finish. A push to `master`
   applies `1-provision` automatically, so bootstrap must go first.
2. In a checkout named `homelab` (the directory name affects default tags),
   use the PR configuration, decrypted bootstrap state, and local `.tfvars`.
   Run `terraform -chdir=0-configure-saas plan`. Check that it creates the
   planner and boundary, updates the existing deployer in place, and replaces
   the legacy variable with the two phase-specific variables. Stop if it
   proposes unrelated changes or replaces the deployer role.
3. Run `terraform -chdir=0-configure-saas apply` with the same inputs and review
   the plan again at the prompt. The existing AWS role remains the apply role.
   Keep the local state private and publish updates only through the existing
   encrypted state workflow.
4. Confirm the variable set has both phase-specific keys and no legacy key.
   Resume runs. Re-run the PR's Terraform workflow and check the backbone plan
   shows an in-place boundary attachment. Merge only after the plan passes
   with the new credentials. Check the ensuing backbone apply and verify that
   External Secrets still refreshes SSM-backed secrets.

If the post-cutover plan fails, leave the PR unmerged and correct the role or
variable set with local bootstrap credentials. To roll back the full cutover,
stop new runs, restore the previous bootstrap configuration locally, and
restore the previous workspace variable and trust before removing the split
variables. If the boundary is already attached, revert the provision
configuration and have a local AWS administrator remove the role's boundary
before deleting its managed policy; the HCP apply role cannot remove it.

### Cloudflare

The `cloudflare` provider authenticates with a custom API token,
`cloudflare_bootstrap_api_token`, not the Global API Key. The bootstrap only
reads the user, the API token permission groups, and the `bhyoo.com` zone, and
manages `cloudflare_api_token.homelab_api_token_create`. Create the token:

1. Dashboard: My Profile > API Tokens > Create Token > Create Custom Token.
2. Name: `homelab-bootstrap-saas`.
3. Permissions:
   - User > User Details > Read (`data.cloudflare_user.me`)
   - User > API Tokens > Edit (list permission groups, read and update
     `homelab_api_token_create`)
   - Zone > Zone > Read (`data.cloudflare_zone.main`)
4. Zone Resources: Include > Specific zone > `bhyoo.com`.
5. Client IP Address Filtering (recommended): Is in > the operator's current
   public IP, for example the management home IP `125.186.132.27/32`.
6. TTL (recommended): end date a few days out. Create a new token for the next
   bootstrap run instead of keeping a long-lived one.
7. Put it in the ignored `.tfvars` file:

   ```hcl
   cloudflare_bootstrap_api_token = "<token>"
   ```

8. `terraform plan`, then `terraform apply`.

Switching from the Global API Key to this token changes only provider
credentials. The provider configuration is not stored in resources, so the
plan must show `No changes`. In particular
`cloudflare_api_token.homelab_api_token_create` must not be replaced or
updated; stop if the plan shows otherwise.

After a successful apply, roll the Global API Key: My Profile > API Tokens >
Global API Key > Change. The old key is still in `.tfvars` backups and in
the encrypted state history, so rolling it is what makes those copies useless.
Then delete the old Global API Key and email entries from `.tfvars`.

### Terraform Cloud

https://registry.terraform.io/providers/hashicorp/tfe/latest/docs#authentication


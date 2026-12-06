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

Terraform stores the Cloudflare token values it creates in the encrypted
state. The Cloudflare provider does not expose write-only token values.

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
`cloudflare_bootstrap_api_token`, not the Global API Key. This short-lived
operator token manages the workspace credentials and the issuer's DNS.
Create it in the dashboard:

1. Dashboard: My Profile > API Tokens > Create Token > Create Custom Token.
2. Name: `homelab-bootstrap-saas`.
3. Permissions:
   - User > API Tokens > Edit (manage the workspace credentials)
   - Zone > Zone > Read (`data.cloudflare_zone.main`)
   - Zone > DNS > Edit (the issuer CNAME and its ACM validation record)
4. Zone Resources: Include > Specific zone > `bhyoo.com`.
5. Client IP Address Filtering (recommended): Is in > the operator's current
   public IP, for example the management home IP `125.186.132.27/32`.
6. TTL (recommended): end date a few days out. Create a new token for the next
   bootstrap run instead of keeping a long-lived one.
7. Put it in the ignored `.tfvars` file:

   ```hcl
   cloudflare_bootstrap_api_token = "<token>"
   ```

8. Check the plan before applying. Replacing only the bootstrap provider's
   credentials does not change managed resources.

If the old Global API Key has not been rolled, go to My Profile > API Tokens >
Global API Key > Change after a successful bootstrap apply. Remove the old key
and email inputs from `.tfvars`. Old backups and state history retain copies.

### Separate and rotate the Cloudflare workspace credentials

The Vultr workspace still uses Cloudflare to manage node A records. Its
workspace variable keeps the old input key during migration, but Terraform
now supplies a zone-scoped DNS token instead of the backbone issuer token.

1. Create the backbone token issuer in the dashboard: My Profile > API
   Tokens > Create Custom Token, named `homelab_api_token_create_<expiry>`.
   If the custom builder does not offer API Tokens, start from the "Create
   Additional Tokens" template and add the zone permissions. Cloudflare
   refuses API Tokens permissions on a token that another token creates
   (error 1001), so the bootstrap cannot create or rotate it.
   - User > API Tokens > Edit
   - Zone > Zone > Read and Zone > DNS > Edit, for the `bhyoo.com` zone only
   - No client IP filter: [HashiCorp does not publish fixed egress CIDRs for remote workers](https://developer.hashicorp.com/terraform/cloud-docs/architectural-details/ip-ranges).
   - TTL end date no more than 90 days ahead. Set a reminder at least seven
     days before it expires.
2. Put it in the ignored `.tfvars` as `cloudflare_token_issuer_api_token`.
   The bootstrap writes it to the backbone workspace's write-only
   `cloudflare_token_for_token_issuing` variable and never stores it.
   Remove the old `cloudflare_issuer_expires_on` and
   `cloudflare_issuer_allowed_ips` entries if present. On the first apply
   after the switch, Terraform forgets the previous Terraform-created issuer
   without deleting it: after a fresh backbone plan succeeds, delete that
   `homelab_api_token_create` token in the dashboard.
3. Before detaching the shared set, plan and apply only
   `module.saas.tfe_variable.vultr_cf_dns_token` and
   `module.saas.tfe_variable.vultr_cf_main_zone_id` using `-target` for both.
   Let any in-flight runs finish first. The workspace values take precedence
   over the non-priority set. Check that a Vultr plan can still read its zone
   and node records. The next full bootstrap apply detaches the old set.
4. Stage the replacement model gateway credential with a targeted bootstrap
   plan and apply for `module.saas.tfe_variable.model_gateway_cf_token`.
   The next backbone plan must read the existing model gateway resources
   using that credential and plan to revoke the old token. Apply only after
   those reads succeed. Until bootstrap publishes the replacement, the
   previous token remains active and its scope does not change.
5. To rotate the issuer, repeat steps 1 and 2 with a new token, wait for
   in-flight backbone runs to finish, then run a full bootstrap apply. The
   plan updates only `cf_token_generator`. Verify a fresh backbone plan, then
   delete the previous issuer in the dashboard.

### Move the K3s issuer off Workers

The existing issuer URL, IAM provider ARN, audience and trust subject stay
the same. A private S3 bucket holds only the two public OIDC documents.
CloudFront can read only those objects and only through its signed origin
access control. The local bootstrap AWS identity uploads them; neither
the hosted workspace nor a Cloudflare token can write to the bucket.

1. **Stage the origin.** From this revision, in the bootstrap root, plan and
   apply with `-target=module.saas.aws_s3_bucket_policy.k8s_oidc` and
   `-target=module.saas.aws_s3_object.k8s_oidc`. This provisions ACM validation,
   S3 and CloudFront without touching the issuer DNS record. Look up the
   deployed distribution hostname in CloudFront. For both OIDC paths, use
   `curl --connect-to "$issuer_host:443:$distribution_host:443" "https://$issuer_host$path"`
   to verify trusted TLS, status 200 and the same JSON as the live Worker.
   Confirm the JWKS also matches `kubectl get --raw /openid/v1/jwks`.
2. **Prepare AWS TLS fallback.** Check the IAM provider's current thumbprints.
   Follow [AWS's instructions](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_create_oidc_verify-thumbprint.html)
   to get the top intermediate from each endpoint's TLS chain, using the
   issuer hostname as SNI. Set the backbone workspace Terraform variable
   `k8s_oidc_tls_thumbprints` to an HCL list containing the current and new
   thumbprints (deduplicated). Apply the backbone change while the Worker
   still serves. Verify that IAM updates in place, that Terraform only
   forgets the Worker and its domain, and that STS still accepts a freshly
   projected token. AWS normally uses a trusted root and uses these values
   for fallback; neither endpoint requires TLS 1.3.
3. **Switch DNS directly.** The Worker Custom Domain owns the issuer's DNS
   record, so the CNAME cannot exist alongside it. Wait for in-flight
   backbone runs to finish. In the dashboard, remove the issuer hostname from
   the Worker's Domains, then immediately run the full bootstrap apply; it
   creates the DNS-only issuer CNAME. The issuer is unreachable between the
   two steps and while resolvers still cache the proxied answer (TTL 300 s).
   Only new STS exchanges fail during that window: synced Secrets stay in
   place and External Secrets retries.
4. **Verify.** Check that the zone's authoritative servers and public
   resolvers return the CloudFront CNAME, that both documents are correct
   without `--connect-to`, and that STS accepts a freshly projected token.
   Force a refresh of one `ExternalSecret` and confirm it syncs.
5. **Clean up.** After a successful refresh, delete the old Worker and its
   unused edge certificate if still present; the backbone apply already
   revoked its API token. Remove the old thumbprint once resolver caches have
   drained.

For the STS check, create a short token for the existing ESO ServiceAccount
with audience `sts.amazonaws.com`, pass it directly to
`aws sts assume-role-with-web-identity`, and request only
`AssumedRoleUser.Arn` as output. Do not log the token or returned credentials.

If verification fails, delete the issuer CNAME and re-add the hostname to the
Worker's Domains; the Worker script is untouched until step 5. Keep both TLS
thumbprints until the cutover passes.

The model gateway retains account-wide Workers Scripts Write and zone-scoped
Workers Routes Write for the script and its custom domain. Cloudflare's
[per-Worker roles](https://developers.cloudflare.com/workers/authorization/workers/#limitations)
do not support Worker creation or Custom Domains. The token can still modify
other Workers in the account and routes in the managed zone, but it has no
DNS Write grant. The issuer's DNS-only CNAME stays off the Worker proxy.
Any principal with DNS Write on the issuer's zone remains trusted for DNS
integrity.

To rotate the K3s signing key, apply the updated public JWKS from
`kubectl get --raw /openid/v1/jwks` through this bootstrap. Keep the old public
key in the JWKS until all tokens signed with it expire.

### Terraform Cloud

https://registry.terraform.io/providers/hashicorp/tfe/latest/docs#authentication


variable "vultr_pat" {
  type        = string
  description = "https://my.vultr.com/settings/#settingsapi"
  sensitive   = true
}

variable "cloudflare_token_for_token_issuing" {
  type        = string
  description = "Vultr DNS-only Cloudflare token (Zone Read and DNS Write for the main zone). The workspace input keeps its historical name for migration."
  sensitive   = true
}
variable "cloudflare_main_zone_id" {
  type        = string
  description = "Cloudflare zone id"
  sensitive   = true
}

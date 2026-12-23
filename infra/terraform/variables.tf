variable "project_name" {
  description = "Short project prefix used for AWS resource names."
  type        = string
  default     = "meshwork"
}

variable "environment" {
  description = "Deployment environment (e.g. staging, production)."
  type        = string
  default     = "staging"
}

variable "aws_region" {
  description = "AWS region to deploy into."
  type        = string
  default     = "eu-central-1"
}

variable "vpc_cidr" {
  description = "CIDR range for the application VPC."
  type        = string
  default     = "10.42.0.0/16"
}

variable "container_image" {
  description = "MESHWORK container image (ECR repository URL + tag)."
  type        = string
  default     = ""
}

variable "container_cpu" {
  description = "Fargate task CPU units."
  type        = number
  default     = 512
}

variable "container_memory" {
  description = "Fargate task memory (MiB)."
  type        = number
  default     = 1024
}

variable "desired_count" {
  description = "Number of ECS tasks to run."
  type        = number
  default     = 2
}

variable "db_instance_class" {
  description = "RDS PostgreSQL instance class (must support pgvector)."
  type        = string
  default     = "db.t4g.small"
}

variable "db_multi_az" {
  description = "Whether to run RDS in Multi-AZ mode."
  type        = bool
  default     = true
}

variable "deletion_protection" {
  description = "Enable RDS deletion protection and final snapshots."
  type        = bool
  default     = true
}

variable "redis_node_type" {
  description = "ElastiCache Redis node type."
  type        = string
  default     = "cache.t4g.micro"
}

variable "app_url" {
  description = "Public base URL of the control plane (defaults to the ALB DNS name when empty)."
  type        = string
  default     = ""
}

variable "certificate_arn" {
  description = "Optional ACM certificate ARN. When set, an HTTPS listener is created and HTTP redirects to HTTPS."
  type        = string
  default     = ""
}

variable "allow_demo_login" {
  description = "Allow the seeded demo account login. Set false in production."
  type        = bool
  default     = false
}

variable "demo_login_email" {
  description = "Seeded demo account email."
  type        = string
  default     = "c.bennett@meridian-fs.example"
}

variable "demo_login_password" {
  description = "Seeded demo account password."
  type        = string
  sensitive   = true
  default     = ""
}

variable "paystack_payouts_enabled" {
  description = "Enable live Paystack Transfers payouts (keep false until treasury sign-off)."
  type        = bool
  default     = false
}

variable "paystack_currency" {
  description = "Default Paystack billing currency (USD, NGN, KES, GHS, ZAR, XOF)."
  type        = string
  default     = "USD"
}

variable "paystack_fx_rates" {
  description = "JSON map of currency units per 1 USD for Paystack price conversion."
  type        = string
  default     = "{}"
}

variable "resend_from_email" {
  description = "Verified sender address for transactional email."
  type        = string
  default     = "MESHWORK <notifications@example.com>"
}

variable "oidc_issuer_url" {
  description = "OIDC issuer URL for enterprise SSO (empty disables SSO)."
  type        = string
  default     = ""
}

variable "oidc_client_id" {
  description = "OIDC client ID."
  type        = string
  default     = ""
}

variable "oidc_client_secret" {
  description = "OIDC client secret."
  type        = string
  sensitive   = true
  default     = ""
}

variable "oidc_provider_name" {
  description = "Display name for the SSO provider."
  type        = string
  default     = "Single sign-on"
}

# ---- Application secrets (stored in AWS Secrets Manager, never in task env) ----

variable "a2a_signing_secret" {
  description = "HMAC secret for signed A2A/webhook dispatch."
  type        = string
  sensitive   = true
  default     = ""
}

variable "paystack_secret_key" {
  description = "Paystack secret key (sk_live_... / sk_test_...)."
  type        = string
  sensitive   = true
  default     = ""
}

variable "paystack_public_key" {
  description = "Paystack public key."
  type        = string
  sensitive   = true
  default     = ""
}

variable "paystack_webhook_secret" {
  description = "Paystack webhook signing secret (Paystack-Signature v2)."
  type        = string
  sensitive   = true
  default     = ""
}

variable "resend_api_key" {
  description = "Resend API key for transactional email."
  type        = string
  sensitive   = true
  default     = ""
}

variable "resend_webhook_secret" {
  description = "Resend webhook signing secret (whsec_...)."
  type        = string
  sensitive   = true
  default     = ""
}

variable "gemini_api_key" {
  description = "Optional Google Gemini API key for the task specification assistant."
  type        = string
  sensitive   = true
  default     = ""
}

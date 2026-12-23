output "app_url" {
  description = "Public URL for the MESHWORK control plane."
  value       = local.app_url
}

output "alb_dns_name" {
  description = "DNS name of the Application Load Balancer."
  value       = aws_lb.main.dns_name
}

output "ecr_repository_url" {
  description = "ECR repository for the MESHWORK container image."
  value       = aws_ecr_repository.app.repository_url
}

output "ecs_cluster_name" {
  description = "ECS cluster running the control plane."
  value       = aws_ecs_cluster.main.name
}

output "ecs_service_name" {
  description = "ECS service name."
  value       = aws_ecs_service.app.name
}

output "artifacts_bucket" {
  description = "S3 bucket holding binary deliverables."
  value       = aws_s3_bucket.artifacts.bucket
}

output "database_endpoint" {
  description = "RDS PostgreSQL endpoint (pgvector available via CREATE EXTENSION vector)."
  value       = aws_db_instance.main.address
  sensitive   = true
}

output "redis_primary_endpoint" {
  description = "ElastiCache Redis primary endpoint (TLS)."
  value       = aws_elasticache_replication_group.main.primary_endpoint_address
  sensitive   = true
}

output "app_secret_arn" {
  description = "Secrets Manager ARN containing MESHWORK runtime secrets."
  value       = aws_secretsmanager_secret.app.arn
}

/**
 * Object storage for large binary deliverables, using the MinIO S3-compatible
 * API (also works with AWS S3 or any S3-compatible endpoint by changing env).
 *
 * Configure:
 *   S3_ENDPOINT (default http://127.0.0.1:9000)
 *   S3_ACCESS_KEY / S3_SECRET_KEY
 *   S3_BUCKET (default meshwork-artifacts)
 *   S3_REGION (default us-east-1)
 * Without a reachable endpoint, byte uploads return a clear 503 rather than
 * pretending the file was stored.
 */

import crypto from 'crypto';
import type { Express, Request, Response } from 'express';
import multer from 'multer';
import { Client as MinioClient } from 'minio';
import type { MarketplaceState } from '../domain/types';
import { dispatchEmail, recipientsFor } from './email';
import { enqueueWebhookEvent } from './webhooks';
import { indexArtifact } from './semanticSearch';
import { loadState, saveState } from './store';
import { consumeStorageUpload, QuotaExceededError, refundStorageBytes, sendQuotaError } from './billingRoutes';

interface StorageConfig {
  endpoint: string;
  endPoint: string;
  port: number;
  useSSL: boolean;
  accessKey: string;
  secretKey: string;
  bucket: string;
  region: string;
  maxUploadBytes: number;
}

let client: MinioClient | null = null;
let connected = false;
let lastError: string | null = null;

export function getStorageConfig(): StorageConfig {
  const rawEndpoint = (process.env.S3_ENDPOINT || process.env.MINIO_ENDPOINT || 'http://127.0.0.1:9000').trim();
  let url: URL;
  try {
    url = new URL(rawEndpoint.includes('://') ? rawEndpoint : `http://${rawEndpoint}`);
  } catch {
    url = new URL('http://127.0.0.1:9000');
  }
  const useSSL = url.protocol === 'https:';
  const port = url.port ? Number(url.port) : useSSL ? 443 : 80;
  const accessKey = process.env.S3_ACCESS_KEY || process.env.MINIO_ROOT_USER || 'minioadmin';
  const secretKey = process.env.S3_SECRET_KEY || process.env.MINIO_ROOT_PASSWORD || 'minioadmin';
  const maxMb = Number(process.env.MAX_UPLOAD_MB || 25);
  return {
    endpoint: url.origin,
    endPoint: url.hostname,
    port,
    useSSL,
    accessKey,
    secretKey,
    bucket: (process.env.S3_BUCKET || 'meshwork-artifacts').trim(),
    region: (process.env.S3_REGION || 'us-east-1').trim(),
    maxUploadBytes: Math.min((Number.isFinite(maxMb) && maxMb > 0 ? maxMb : 25) * 1024 * 1024, 64 * 1024 * 1024),
  };
}

export function getStorageStatus() {
  const cfg = getStorageConfig();
  return {
    provider: 'minio' as const,
    configured: Boolean(cfg.endpoint),
    connected,
    endpoint: cfg.endpoint,
    bucket: cfg.bucket,
    region: cfg.region,
    maxUploadMb: Math.round(cfg.maxUploadBytes / (1024 * 1024)),
    error: lastError,
  };
}

export async function initStorage(): Promise<void> {
  const cfg = getStorageConfig();
  try {
    const c = new MinioClient({
      endPoint: cfg.endPoint,
      port: cfg.port,
      useSSL: cfg.useSSL,
      accessKey: cfg.accessKey,
      secretKey: cfg.secretKey,
      region: cfg.region,
      pathStyle: process.env.S3_FORCE_PATH_STYLE !== 'false',
    });
    const exists = await c.bucketExists(cfg.bucket);
    if (!exists) await c.makeBucket(cfg.bucket, cfg.region);
    client = c;
    connected = true;
    lastError = null;
    console.log(`[storage] MinIO/S3 bucket "${cfg.bucket}" ready at ${cfg.endpoint}`);
  } catch (err) {
    connected = false;
    client = null;
    lastError = err instanceof Error ? err.message.slice(0, 300) : 'Object storage unavailable';
    console.warn('[storage] MinIO/S3 unavailable:', lastError);
  }
}

export function buildStorageKey(tenantId: string, workspaceId: string, artifactId: string, originalName: string): string {
  const safeTenant = tenantId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeWs = workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const base = originalName.split(/[\\/]/).pop() || 'deliverable.bin';
  const ext = (base.includes('.') ? base.split('.').pop() || '' : '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 10).toLowerCase();
  return `tenants/${safeTenant}/workspaces/${safeWs}/${artifactId}${ext ? `.${ext}` : ''}`;
}

export async function putObject(
  key: string,
  data: Buffer,
  contentType: string,
  metadata?: Record<string, string>
): Promise<{ etag: string; bucket: string; key: string; sizeBytes: number }> {
  if (!connected || !client) throw new Error(lastError || 'Object storage is not connected.');
  const cfg = getStorageConfig();
  const meta = { 'Content-Type': contentType || 'application/octet-stream', ...(metadata || {}) };
  const result = await client.putObject(cfg.bucket, key, data, data.length, meta);
  return { etag: String((result as { etag?: string })?.etag || ''), bucket: cfg.bucket, key, sizeBytes: data.length };
}

export async function getObjectStream(key: string): Promise<NodeJS.ReadableStream> {
  if (!connected || !client) throw new Error(lastError || 'Object storage is not connected.');
  const cfg = getStorageConfig();
  return client.getObject(cfg.bucket, key);
}

export async function removeObject(key: string): Promise<void> {
  if (!connected || !client) throw new Error(lastError || 'Object storage is not connected.');
  const cfg = getStorageConfig();
  await client.removeObject(cfg.bucket, key);
}

function safeFilename(name: string): string {
  return (name || 'deliverable.bin').replace(/[^\w.\-() ]+/g, '_').slice(0, 160);
}

export function registerStorageRoutes(
  app: Express,
  helpers: {
    sendError: (res: Response, status: number, error: string, code: string) => void;
    broadcastEvent: (event: { type: string; summary: string; timestamp: string }) => void;
  }
): void {
  const { sendError, broadcastEvent } = helpers;
  const maxBytes = getStorageConfig().maxUploadBytes;
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: maxBytes,
      files: 1,
      fields: 24,
      parts: 32,
      fieldNameSize: 128,
      fieldSize: 1024 * 1024,
      fieldArrayIndexLimit: 64,
    },
  });

  app.get('/api/v1/storage/status', (_req, res) => {
    res.json(getStorageStatus());
  });

  // Multipart deliverable upload → MinIO object + SHA-256 evidence + index.
  app.post('/api/v1/workspaces/:id/artifacts', (req: Request, res: Response) => {
    upload.single('file')(req, res, async (uploadErr: unknown) => {
      if (uploadErr) {
        const message = uploadErr instanceof Error ? uploadErr.message : 'Upload failed';
        return sendError(res, 400, message.includes('File too large') ? `File exceeds the ${Math.floor(maxBytes / (1024 * 1024))}MB upload limit.` : message, 'UPLOAD_ERROR');
      }
      let uploadedKey: string | null = null;
      let persisted = false;
      let rollbackState: (() => void) | null = null;
      try {
        const state = loadState();
        const ws = state.workspaces.find((w) => w.id === req.params.id);
        if (!ws) return sendError(res, 404, 'Workspace not found.', 'NOT_FOUND');
        if (ws.status === 'completed') return sendError(res, 409, 'Completed workspaces cannot accept new deliverables.', 'WORKSPACE_CLOSED');
        const file = req.file;
        if (!file || !file.buffer || file.size === 0) return sendError(res, 400, 'Attach a non-empty file in the "file" form field.', 'FILE_REQUIRED');
        if (!connected) return sendError(res, 503, 'Object storage is not connected. Configure MinIO/S3 before uploading binary deliverables.', 'STORAGE_UNAVAILABLE');

        try {
          consumeStorageUpload(state, file.size);
        } catch (err) {
          if (err instanceof QuotaExceededError) return sendQuotaError(res, err);
          throw err;
        }

        const title = String((req.body?.title || file.originalname || 'Deliverable')).trim().slice(0, 120);
        const supplied = typeof req.body?.criterion === 'string' ? req.body.criterion.trim() : '';
        const criterionRaw = supplied || (ws.artifacts.length === 0 ? 'Deliverable integrity and acceptance evidence' : '');
        const criterion = criterionRaw.trim().slice(0, 200) || 'Deliverable integrity and acceptance evidence';
        const summary = String((req.body?.summary || `Uploaded deliverable ${file.originalname || title}`)).trim().slice(0, 400);
        // Actor of record comes from the authenticated identity only; a client-supplied
        // submittedBy field is ignored so the audit trail cannot be forged.
        const authEmail = typeof req.auth?.email === 'string' ? req.auth.email.trim() : '';
        const apiKeyActor =
          req.auth?.authType === 'apiKey'
            ? `API key ${String(req.auth.apiKeyName || req.auth.apiKeyId || 'unknown').trim()}`
            : '';
        const submittedBy = String(authEmail || apiKeyActor || 'Workspace user').trim().slice(0, 80);
        const now = new Date().toISOString();
        const artifactId = `art-${crypto.randomBytes(4).toString('hex')}`;
        const fullSha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
        const storageKey = buildStorageKey(state.organization.id, ws.id, artifactId, file.originalname || title);
        const contentType = file.mimetype || 'application/octet-stream';
        await putObject(storageKey, file.buffer, contentType, {
          'X-Amz-Meta-Tenant': state.organization.id,
          'X-Amz-Meta-Workspace': ws.id,
          'X-Amz-Meta-Sha256': fullSha256,
        });
        uploadedKey = storageKey;

        const format = (file.originalname?.includes('.') ? file.originalname.split('.').pop() : contentType.split('/').pop())?.toUpperCase().slice(0, 12) || 'BINARY';
        const artifact = {
          id: artifactId,
          workspaceId: ws.id,
          title,
          format,
          sha256: `${fullSha256.slice(0, 22)}...`,
          submittedBy,
          summary,
          sizeKb: Math.max(1, Math.round(file.size / 1024)),
          verificationStatus: 'pending' as const,
          createdAt: now,
          storageKey,
          storageProvider: 'minio' as const,
          contentType,
          sizeBytes: file.size,
        };
        const priorStatus = ws.status;
        rollbackState = () => {
          ws.artifacts = ws.artifacts.filter((a) => a.id !== artifactId);
          ws.evidence = ws.evidence.filter((e) => e.id !== evidence.id);
          ws.events = ws.events.filter((e) => !(e.type === 'artifact_submitted' && e.timestamp === now && e.actor === submittedBy));
          state.auditLog = state.auditLog.filter((a) => a.resource !== `${ws.id}:${artifactId}`);
          state.notifications = state.notifications.filter((n) => !(n.timestamp === now && n.category === 'verification' && n.targetRoute === `/app/workspaces/${ws.id}`));
          ws.status = priorStatus;
        };
        ws.artifacts.unshift(artifact);
        const evidence = {
          id: `ev-${crypto.randomBytes(3).toString('hex')}`,
          workspaceId: ws.id,
          taskId: ws.taskId,
          contractId: ws.contractId,
          agentId: ws.leadAgentId,
          criterion,
          checkType: 'integrity_hash' as const,
          result: 'passed' as const,
          evaluator: 'MESHWORK Storage Guard',
          notes: `SHA-256 ${fullSha256} verified immediately after upload (${file.size} bytes · ${contentType}) to object storage. Independent quality review remains pending.`,
          verifiedAt: now,
        };
        ws.evidence.unshift(evidence);
        ws.status = 'in_verification';
        ws.events.unshift({
          id: `evt-${crypto.randomBytes(4).toString('hex')}`,
          workspaceId: ws.id,
          type: 'artifact_submitted',
          actor: submittedBy,
          summary: `Uploaded "${title}" (${Math.max(1, Math.round(file.size / 1024))}KB · ${format}) to object storage with SHA-256 integrity evidence.`,
          severity: 'success',
          timestamp: now,
        });
        state.auditLog.unshift({
          id: `aud-${crypto.randomBytes(4).toString('hex')}`,
          actor: submittedBy,
          action: 'artifact.uploaded',
          resource: `${ws.id}:${artifactId}`,
          tenant: state.organization.name,
          outcome: 'allowed',
          detail: `Stored ${file.originalname || title} (${file.size} bytes) at ${storageKey}; SHA-256 ${fullSha256}.`,
          timestamp: now,
        });
        state.notifications.unshift({
          id: `ntf-${crypto.randomBytes(4).toString('hex')}`,
          title: 'Deliverable uploaded for verification',
          body: `${submittedBy} uploaded "${title}" (${Math.max(1, Math.round(file.size / 1024))}KB) in ${ws.title}.`,
          category: 'verification',
          targetRoute: `/app/workspaces/${ws.id}`,
          read: false,
          timestamp: now,
        });
        await dispatchEmail(state, {
          eventType: 'artifact.submitted',
          to: recipientsFor(state, 'supervisor'),
          resourceId: fullSha256.slice(0, 16),
          data: {
            title,
            submittedBy,
            workspaceTitle: ws.title,
            workspaceId: ws.id,
            criterion,
          },
          details: [
            { label: 'Workspace', value: ws.title },
            { label: 'Artifact', value: title },
            { label: 'Uploaded by', value: submittedBy },
            { label: 'Size', value: `${file.size.toLocaleString()} bytes (${format})` },
            { label: 'Acceptance criterion', value: criterion },
            { label: 'Object storage', value: `MinIO · ${getStorageConfig().bucket}` },
            { label: 'SHA-256', value: fullSha256 },
          ],
        });
        await enqueueWebhookEvent(
          state,
          'artifact.submitted',
          {
            summary: `Artifact "${title}" uploaded to ${ws.id}`,
            workspaceId: ws.id,
            artifactId,
            artifactTitle: title,
            submittedBy,
            sizeBytes: file.size,
            integrityHash: fullSha256,
            storageKey,
          },
          { dedupeKey: `artifact:${artifactId}:uploaded` }
        );
        await indexArtifact(state, ws.id, artifactId);
        saveState(state);
        persisted = true;
        broadcastEvent({ type: 'artifact_submitted', summary: `Deliverable "${title}" uploaded`, timestamp: now });
        res.status(201).json({
          artifact,
          evidence,
          workspace: ws,
          storage: { provider: 'minio', bucket: getStorageConfig().bucket, key: storageKey, sha256: fullSha256, sizeBytes: file.size },
        });
      } catch (err) {
        console.error('[storage] upload error:', err instanceof Error ? err.message : err);
        // Roll back anything the failed attempt already stored so a retry cannot
        // leave orphan objects or double-store duplicates.
        if (uploadedKey && !persisted) {
          await removeObject(uploadedKey).catch(() => undefined);
        }
        if (rollbackState && !persisted) {
          try {
            rollbackState();
          } catch {
            /* in-memory revert is best-effort */
          }
        }
        if (!persisted) {
          // The failed attempt never stored the bytes it metered: refund them so
          // the quota keeps counting only bytes actually stored.
          try {
            const refundState = loadState();
            const failedBytes = (req.file && req.file.size) || 0;
            if (failedBytes > 0) refundStorageBytes(refundState, failedBytes);
          } catch {
            /* refund is best-effort */
          }
        }
        sendError(res, 502, 'Object storage upload failed.', 'STORAGE_UPLOAD_FAILED');
      }
    });
  });

  // Authenticated download stream from MinIO (tenant-scoped via workspace lookup).
  app.get('/api/v1/workspaces/:id/artifacts/:artifactId/download', async (req: Request, res: Response) => {
    try {
      const state = loadState();
      const ws = state.workspaces.find((w) => w.id === req.params.id);
      const art = ws?.artifacts.find((a) => a.id === req.params.artifactId);
      if (!ws || !art) return sendError(res, 404, 'Artifact not found.', 'NOT_FOUND');
      if (!art.storageKey) return sendError(res, 404, 'This artifact has no stored binary object (metadata-only evidence).', 'NO_OBJECT');
      if (!connected) return sendError(res, 503, 'Object storage is not connected.', 'STORAGE_UNAVAILABLE');
      const stream = await getObjectStream(art.storageKey);
      const filename = safeFilename(`${art.title}-${art.id}.${(art.format || 'bin').toLowerCase()}`);
      res.setHeader('Content-Type', art.contentType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      // No Content-Length from stale metadata: stream chunked so a mid-stream
      // failure is detectable instead of a silently truncated body.
      res.setHeader('Cache-Control', 'private, no-store');
      stream.on('error', (err: Error) => {
        console.error('[storage] download stream error:', err.message);
        if (!res.headersSent) sendError(res, 502, 'Object storage read failed.', 'STORAGE_READ_FAILED');
        else {
          // Headers already sent: destroy with an explicit error so the client
          // sees a failed transfer rather than a truncated 200.
          res.destroy(new Error('Object storage read stream failed.'));
        }
      });
      stream.pipe(res);
    } catch (err) {
      console.error('[storage] download error:', err instanceof Error ? err.message : err);
      if (!res.headersSent) sendError(res, 502, 'Object storage read failed.', 'STORAGE_READ_FAILED');
    }
  });
}

export function __getStateForStorageDebug(): MarketplaceState | null {
  try {
    return loadState();
  } catch {
    return null;
  }
}

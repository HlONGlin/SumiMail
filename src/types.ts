import type { Context } from 'hono';
import type { InboxHub } from './services/inbox-hub';

export interface Env {
  DB: D1Database;
  EMAIL?: SendEmail;
  SITE_CONFIG: KVNamespace;
  ASSETS?: Fetcher;
  MAIL_ASSETS?: R2Bucket;
  SECURITY_LOG?: AnalyticsEngineDataset;
  INBOX_HUB?: DurableObjectNamespace<InboxHub>;
  REALTIME_MODE?: 'do' | 'etag';
  SITE_ORIGIN?: string;
  AUTH_SECRET?: string;
  AUTH_GITHUB_ID?: string;
  AUTH_GITHUB_SECRET?: string;
  ALLOW_GITHUB_SIGNUP?: string;
  SESSION_SECRET?: string;
}

export type Role = 'emperor' | 'duke' | 'knight' | 'civilian';
export type Principal = {
  userId: string;
  roles: Role[];
  expiresAt: number;
} & ({ kind: 'session' } | { kind: 'key'; digest: string });
export type App = { Bindings: Env; Variables: { principal: Principal; validatedMailTag?: true } };
export type Ctx = Context<App>;
export type SqlValue = string | number | null;

export interface EmailRow {
  id: string;
  address: string;
  userId: string | null;
  created_at: number;
  expires_at: number;
}

export interface OtpSummary {
  otp: string | null;
  verifyLink: string | null;
  from: string | null;
  receivedAt: number | null;
}

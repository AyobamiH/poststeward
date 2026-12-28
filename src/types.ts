import type { FrozenPublication } from "./publications.ts";

export type Provider = "x" | "threads" | "linkedin";
export type Scope =
  | "read"
  | "campaign:write"
  | "publish"
  | "schedule"
  | "connections"
  | "automation"
  | "billing"
  | "admin";
export interface Actor {
  workspace: string;
  id: string;
  scopes: Scope[];
  grant?: string;
  /** Internal, only for a session-bound controlled publication. Never exported. */
  ownerSession?: string;
  /** Private reservation evidence. Never accepted from operation input. */
  deliveryScope?: "publish" | "schedule" | "automation";
  deliveryProducer?: Pick<Actor, "workspace" | "id" | "grant" | "scopes">;
}
export interface Identity {
  id: string;
  username: string;
}
export interface AccountCapabilities {
  oauth: boolean;
  refresh: boolean;
  readback: boolean;
  /** True only with granted scope evidence; absent means unknown. */
  metrics?: boolean;
}
export interface Account {
  alias: string;
  provider: Provider;
  identity: Identity;
  version: number;
  secret: string;
  active: boolean;
  verifiedAt: number;
  capabilities?: AccountCapabilities;
}
export interface Project {
  id: string;
  name: string;
  accounts: string[];
}
export interface Campaign {
  id: string;
  project: string;
  text: Record<string, string>;
  /** Immutable provider-specific part boundaries for every destination. */
  publications?: Record<string, FrozenPublication>;
  digest: string;
  createdAt: number;
  source?: { profile: string; sha: string; family: string };
}
export type DeliveryStatus =
  | "pending_approval"
  | "scheduled"
  | "executing"
  | "waiting_container"
  | "cancelled"
  | "published_verified"
  | "published_unverified"
  | "partial_effect"
  | "ambiguous_effect"
  | "failed"
  | "drift_blocked";
export interface Delivery {
  id: string;
  fingerprint: string;
  campaign: string;
  project: string;
  account: string;
  provider: Provider;
  identity: Identity;
  binding: number;
  text: string;
  digest: string;
  publication?: FrozenPublication;
  partIds?: string[];
  verifiedParts?: number;
  failedPartIndex?: number;
  dueAt: number;
  timezone: string;
  status: DeliveryStatus;
  createdAt: number;
  updatedAt: number;
  actor: Actor;
  automatic: boolean;
  approval?: {
    required: boolean;
    status: "pending" | "approved" | "rejected";
    requestedAt: number;
    reviewedAt?: number;
    reviewer?: string;
  };
  standing?: { revision: number; preparation: string; digest: string };
  policy?: string;
  policyVersion?: number;
  phase?:
    "identity" | "container_create" | "container_wait" | "publish" | "readback";
  claimUntil?: number;
  claimId?: string;
  reviewedRelease?: string;
  containerId?: string;
  containerChecks?: number;
  nextCheck?: number;
  postId?: string;
  url?: string;
  reason?: string;
  readbackAttempts?: number;
  nextReadbackAt?: number;
  lastReadbackAt?: number;
  metrics?: unknown;
}
export interface Entitlement {
  plan?: "professional" | "autonomous";
  kind: "subscription" | "pass";
  until: number;
  reference: string;
  customer?: string;
  revoked?: boolean;
}
export interface Profile {
  id: string;
  revision: number;
  project: string;
  repository: string;
  branch: string;
  path: string;
  templates: Record<string, string>;
  family: string;
  intervalMinutes: number;
  minSpacingMinutes: number;
  enabled: boolean;
  sha?: string;
  lastCheck?: number;
  nextRun: number;
  nextMetrics: number;
  lastMetricsAttempt?: number;
  lastMetricsSuccess?: number;
  metricsError?: string;
  error?: string;
  authority: Actor;
}
export interface Store {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
  delete(key: string): void;
  list<T>(prefix: string): T[];
  tx<T>(fn: () => T): T;
}
export interface Env {
  COMMERCIAL_CONTROLS?: string;
  PUBLIC_LAUNCH_RELEASE?: string;
  PROFESSIONAL_PRICE_AMOUNT_PENCE?: string;
  PROFESSIONAL_PRICE_ID?: string;
  X_ALLOWANCE_PRICE_ID?: string;
  X_ALLOWANCE_CENTS?: string;
  X_ALLOWANCE_MICROS?: string;
  DEPLOY_ENV?: string;
  EDGE_LIMITER: RateLimit;
  LOGIN_LIMITER: RateLimit;
  SIGNUP_MODE: "restricted" | "public";
  ALLOWED_OWNER_EMAILS: string;
  PUBLIC_WORKSPACE_LIMIT: string;
  PUBLIC_SIGNUPS_PER_HOUR: string;
  WORKSPACE_REQUEST_LIMIT: string;
  WORKSPACES: DurableObjectNamespace;
  IDENTITY: D1Database;
  ASSETS: Fetcher;
  PUBLIC_ORIGIN: string;
  RELEASE_SHA: string;
  ENCRYPTION_KEY: string;
  ENCRYPTION_KEY_NEXT?: string;
  ENCRYPTION_ROOT_WRITE?: "legacy" | "next";
  ROOT_ROTATION_TOKEN?: string;
  ROOT_ROTATION_EXPIRES_AT?: string;
  ENCRYPTION_KEY_VERSION?: string;
  OIDC_ISSUER: string;
  OIDC_CLIENT_ID: string;
  OIDC_CLIENT_SECRET: string;
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_APP_SLUG?: string;
  X_OAUTH_CLIENT_ID?: string;
  X_OAUTH_CLIENT_SECRET?: string;
  THREADS_OAUTH_CLIENT_ID?: string;
  THREADS_OAUTH_CLIENT_SECRET?: string;
  LINKEDIN_OAUTH_CLIENT_ID?: string;
  LINKEDIN_OAUTH_CLIENT_SECRET?: string;
  LINKEDIN_ORGANIZATION_OAUTH_CLIENT_ID?: string;
  LINKEDIN_ORGANIZATION_OAUTH_CLIENT_SECRET?: string;
  LINKEDIN_MEMBER_READBACK?: string;
  STRIPE_SANDBOX_ENABLED?: string;
  STRIPE_SANDBOX_GBP?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_ID?: string;
  ADVANCED_PRICE_AMOUNT_PENCE?: string;
  STRIPE_PROFILE_ID?: string;
  MPP_SECRET?: string;
  OPERATIONAL_ALERT_WEBHOOK_URL?: string;
  OPERATIONAL_ALERT_WEBHOOK_TOKEN?: string;
  ADVANCED_ENABLED: string;
  ADVANCED_ROLLOUT_MODE?: "disabled" | "canary" | "global" | "workspace";
  STAGING_WORKSPACE_SCOPE?: string;
  ADVANCED_CANARY_BPS?: string;
  ADVANCED_CANARY_SEED?: string;
  MPP_ENABLED: string;
  PUBLISHING_PAUSED: string;
  DAILY_DELIVERY_LIMIT: string;
  ACTIVE_SCHEDULE_LIMIT: string;
  LINKEDIN_VERSION: string;
}

import type {
  OpenFinanceConnectionStatus,
  OpenFinanceEventType,
  OpenFinanceExternalAccountType,
  OpenFinanceLiquidityType,
  OpenFinancePlanHorizon,
  OpenFinanceProvider,
  OpenFinanceRevokeReason,
  OpenFinanceSyncEventStatus,
} from '../domain/open-finance';
import type { OpenFinanceConnectionSnapshot } from '../security/open-finance-provider';
import type { Visibility, WorkspaceRole } from './types';

export interface OpenFinanceLinkedAccountRecord {
  readonly id: string;
  readonly connectionId: string;
  readonly workspaceId: string;
  readonly externalAccountId: string;
  readonly externalType: OpenFinanceExternalAccountType;
  readonly externalSubtype: string;
  readonly productName: string;
  readonly mask: string | null;
  readonly currency: string;
  readonly externalBalanceCents: number;
  readonly creditLimitCents: number | null;
  readonly statementDueDate: string | null;
  readonly yieldRateBps: number | null;
  readonly liquidityType: OpenFinanceLiquidityType;
  readonly qgAccountId: string | null;
  readonly qgCardId: string | null;
  readonly mappedBucketId: string | null;
  readonly mappedPlanNoteId: string | null;
  readonly mappedPlanHorizon: OpenFinancePlanHorizon | null;
  readonly autoSyncEnabled: boolean;
  readonly lastBalanceSyncedAt: string | null;
  readonly revokedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OpenFinanceConnectionRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly provider: OpenFinanceProvider;
  readonly institutionCode: string;
  readonly institutionName: string;
  readonly externalItemId: string | null;
  readonly externalConsentId: string | null;
  readonly consentScopes: readonly string[];
  readonly status: OpenFinanceConnectionStatus;
  readonly credentialsEncrypted: string | null;
  readonly consentGrantedAt: string | null;
  readonly consentExpiresAt: string | null;
  readonly lastSyncedAt: string | null;
  readonly lastSyncError: string | null;
  readonly revokedAt: string | null;
  readonly revokeReason: OpenFinanceRevokeReason | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly linkedAccounts: readonly OpenFinanceLinkedAccountRecord[];
}

export interface OpenFinanceSyncEventRecord {
  readonly id: string;
  readonly connectionId: string;
  readonly workspaceId: string;
  readonly provider: OpenFinanceProvider;
  readonly externalEventId: string;
  readonly eventType: OpenFinanceEventType;
  readonly payloadHash: string;
  readonly status: OpenFinanceSyncEventStatus;
  readonly transactionsIngested: number;
  readonly transactionsDeduplicated: number;
  readonly accountsUpdated: number;
  readonly reservesUpdated: number;
  readonly errorCode: string | null;
  readonly receivedAt: string;
  readonly processedAt: string | null;
}

export interface OpenFinanceSyncSummary {
  readonly accountsUpdated: number;
  readonly reservesUpdated: number;
  readonly transactionsIngested: number;
  readonly transactionsDeduplicated: number;
}

export interface CreatePendingConnectionInput {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly visibility: Visibility;
  readonly provider: OpenFinanceProvider;
  readonly institutionCode: string;
  readonly institutionName: string;
  readonly externalConsentId: string | null;
  readonly consentScopes: readonly string[];
  readonly credentialsEncrypted: string | null;
  readonly ipHash: string | null;
}

export interface GetConnectionForActorInput {
  readonly connectionId: string;
  readonly userId: string;
  readonly requireWriteRole?: boolean;
}

export interface ConnectionWithActorRole {
  readonly connection: OpenFinanceConnectionRecord;
  readonly role: WorkspaceRole;
}

export interface ListConnectionsInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly includeRevoked: boolean;
}

export interface SyncConnectionSnapshotInput {
  readonly connectionId: string;
  readonly actorUserId: string;
  readonly snapshot: OpenFinanceConnectionSnapshot;
  readonly credentialsEncrypted?: string | null;
  readonly isInitialCompletion: boolean;
  readonly eventType: OpenFinanceEventType;
  readonly externalEventId: string;
  readonly payloadHash: string;
  readonly ipHash: string | null;
}

export interface SyncConnectionResult {
  readonly connection: OpenFinanceConnectionRecord;
  readonly syncSummary: OpenFinanceSyncSummary;
}

export interface UpdateLinkedAccountMappingInput {
  readonly linkedAccountId: string;
  readonly userId: string;
  readonly qgAccountId?: string | null;
  readonly mappedBucketId?: string | null;
  readonly mappedPlanNoteId?: string | null;
  readonly mappedPlanHorizon?: OpenFinancePlanHorizon | null;
  readonly autoSyncEnabled?: boolean;
  readonly ipHash: string | null;
}

export interface PrepareConnectionRenewalInput {
  readonly connectionId: string;
  readonly userId: string;
  readonly externalConsentId: string | null;
  readonly credentialsEncrypted: string | null;
  readonly ipHash: string | null;
}

export interface RevokeConnectionInput {
  readonly connectionId: string;
  readonly userId: string;
  readonly revokeReason: OpenFinanceRevokeReason;
  readonly ipHash: string | null;
}

export interface RevokeConnectionResult {
  readonly connectionId: string;
  readonly provider: OpenFinanceProvider;
  readonly externalItemId: string | null;
  readonly revokedAt: string;
}

export interface ListSyncEventsInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly connectionId?: string;
  readonly limit: number;
}

export interface ProcessWebhookEventInput {
  readonly provider: OpenFinanceProvider;
  readonly externalEventId: string;
  readonly externalItemId: string;
  readonly eventType: OpenFinanceEventType;
  readonly payloadHash: string;
  readonly snapshot?: OpenFinanceConnectionSnapshot;
  readonly ipHash: string | null;
}

export interface ProcessWebhookEventResult {
  readonly status: 'PROCESSED' | 'IGNORED_DUPLICATE';
  readonly eventId: string;
  readonly syncSummary?: OpenFinanceSyncSummary;
}

export interface OpenFinanceRepository {
  assertWorkspaceWriteAccess(workspaceId: string, userId: string): Promise<void>;
  createPendingConnection(input: CreatePendingConnectionInput): Promise<OpenFinanceConnectionRecord>;
  getConnectionForActor(input: GetConnectionForActorInput): Promise<ConnectionWithActorRole>;
  listConnections(input: ListConnectionsInput): Promise<OpenFinanceConnectionRecord[]>;
  syncConnectionSnapshot(input: SyncConnectionSnapshotInput): Promise<SyncConnectionResult>;
  updateLinkedAccountMapping(
    input: UpdateLinkedAccountMappingInput,
  ): Promise<OpenFinanceLinkedAccountRecord>;
  prepareConnectionRenewal(
    input: PrepareConnectionRenewalInput,
  ): Promise<OpenFinanceConnectionRecord>;
  revokeConnection(input: RevokeConnectionInput): Promise<RevokeConnectionResult>;
  listSyncEvents(input: ListSyncEventsInput): Promise<OpenFinanceSyncEventRecord[]>;
  hasProcessedWebhookEvent(
    provider: OpenFinanceProvider,
    externalEventId: string,
  ): Promise<boolean>;
  findActiveConnectionByProviderItem(
    provider: OpenFinanceProvider,
    externalItemId: string,
  ): Promise<OpenFinanceConnectionRecord | null>;
  processWebhookEvent(input: ProcessWebhookEventInput): Promise<ProcessWebhookEventResult>;
  recordRejectedWebhookAudit(input: {
    readonly provider: OpenFinanceProvider;
    readonly externalItemId: string | null;
    readonly ipHash: string | null;
  }): Promise<void>;
}

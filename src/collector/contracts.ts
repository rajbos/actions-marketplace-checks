export interface DependentObservation {
  dependents?: string | number | null;
  dependentsLastUpdated?: string | null;
  [key: string]: unknown;
}

export interface ActionDefinitionRetry {
  attempts: number;
  lastAttempt: string;
  repoUpdatedAt: string | null;
}

export interface CollectorAction {
  name: string;
  mirrorFound?: boolean | null;
  mirrorLastUpdated?: string | null;
  dependents?: DependentObservation | null;
  actionType?: { actionType?: string | null; [key: string]: unknown } | null;
  actionDefinitionRetry?: ActionDefinitionRetry | null;
  [key: string]: unknown;
}

/** Metadata only. Pup owns the session and its credentials. */
export interface DatadogConnectionInfo {
  alias: string;
  site: string;
  orgUuid: string | null;
  status: 'valid' | 'expired' | 'no_token';
  expiresAt: string | null;
  hasRefresh: boolean;
  scopes: string[];
}

export interface DatadogMetricsQuery {
  query: string;
  /** Absolute Unix seconds (not milliseconds). */
  from: number;
  /** Absolute Unix seconds (not milliseconds), greater than from. */
  to: number;
}

export interface DatadogMetricSeries {
  metric: string;
  scope: string;
  tags: string[];
  /** Datadog's expression and index within a multi-expression request, if supplied. */
  expression?: string;
  queryIndex?: number;
  /** Timestamp in Unix milliseconds; null means a missing measurement. */
  points: Array<[number, number | null]>;
  /** Sample interval in milliseconds, if supplied by Datadog. */
  interval: number | null;
}

export interface DatadogMetricsResult {
  connection: {alias: string; site: string; orgUuid: string | null};
  query: string;
  from: number;
  to: number;
  series: DatadogMetricSeries[];
}

export interface DatadogConnection {
  metrics: {query(input: DatadogMetricsQuery): Promise<DatadogMetricsResult>};
}

// REQ-DD-001/003/006: worker-only, explicit connections; no token accessor.
export interface DatadogClient {
  connections(): Promise<DatadogConnectionInfo[]>;
  connection(alias: string): DatadogConnection;
}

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

export interface DatadogSqlQuery extends DatadogMetricsQuery {
  /** Row cap (1–10,000). Reaching it is an error, not a partial success. */
  rowLimit: number;
}

export interface DatadogSqlResult {
  connection: DatadogMetricsResult['connection'];
  query: string;
  from: number;
  to: number;
  columns: Array<{name: string; type: string}>;
  /** Cells are in column order. Array/object cells and unsafe integers are rejected. */
  rows: Array<Array<string | number | boolean | null>>;
}

export interface DatadogConnection {
  metrics: {query(input: DatadogMetricsQuery): Promise<DatadogMetricsResult>};
  /** Present only when the host separately opts this alias into DDSQL. */
  ddsql?: {query(input: DatadogSqlQuery): Promise<DatadogSqlResult>};
}

// REQ-DD-001/003/006: worker-only, explicit connections; no token accessor.
export interface DatadogClient {
  connections(): Promise<DatadogConnectionInfo[]>;
  connection(alias: string): DatadogConnection;
}

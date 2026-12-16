/** How long a thread lease lasts before another owner may take it over. */
export const LEASE_TTL_MS = 30000;
/** How often an active execution renews its lease; well inside LEASE_TTL_MS. */
export const LEASE_RENEW_INTERVAL_MS = 10000;

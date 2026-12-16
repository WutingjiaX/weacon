export interface CircuitHealth {
  failures: number;
  openUntil?: number;
}

/**
 * A successful response (and any application-level 4xx) proves that the Agent
 * transport is healthy, even when this action's failures are excluded from the
 * machine-wide circuit breaker. Only transport/server failures honor the
 * caller's failure-counting policy.
 */
export function recordCircuitResponse(
  health: CircuitHealth,
  response: { ok: boolean; status: number },
  affectsCircuitBreaker: boolean,
): void {
  if (response.ok || response.status < 500) {
    health.failures = 0;
    health.openUntil = 0;
    return;
  }
  if (affectsCircuitBreaker) health.failures += 1;
}

export function recordCircuitTransportFailure(
  health: CircuitHealth,
  affectsCircuitBreaker: boolean,
): void {
  if (affectsCircuitBreaker) health.failures += 1;
}

/**
 * Circuit breaker. After N failures in a row we stop calling a model for a
 * cooldown, so an outage costs us nothing per request. After the cooldown a
 * single probe goes through: success closes the circuit, failure reopens it.
 */
export class Breaker {
  private failures = 0;
  private openedAt = 0;
  private probing = false;

  constructor(private maxFailures: number, private cooldownMs: number, private now: () => number = Date.now) {}

  get open() { return this.failures >= this.maxFailures; }

  allow(): boolean {
    if (!this.open) return true;
    if (this.probing || this.now() - this.openedAt < this.cooldownMs) return false;
    this.probing = true;
    return true;
  }

  success() { this.failures = 0; this.probing = false; }

  failure() {
    this.failures++;
    this.probing = false;
    if (this.open) this.openedAt = this.now();
  }

  /** The attempt told us nothing (client left, bad request). Give the probe back. */
  neutral() { this.probing = false; }
}

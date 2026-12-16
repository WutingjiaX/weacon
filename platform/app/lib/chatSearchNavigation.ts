/** A selected search result may stay expanded after its scroll request is consumed. */
export class ChatSearchNavigationRequests {
  private consumedThrough = 0;
  pending: number | null = null;

  canNavigate(requestId: number) { return requestId > this.consumedThrough; }
  begin(requestId: number) { this.pending = requestId; }
  consume() {
    if (this.pending != null) this.consumedThrough = Math.max(this.consumedThrough, this.pending);
    this.pending = null;
  }
}

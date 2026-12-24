// One reload per Codex agent per adopted switch. The idle-aware handoff and the limited-agent recovery
// share one ledger: whoever claims an agent first reloads it; a failed reload does not count as that one.
// In memory only; a restart forgets it (a handoff resumed after a restart reloads at most once more).

export type ReloadState = "inflight" | "done" | "failed";
/** A reload request that never settles holds its claim no longer than this. */
const claimSeconds = 5 * 60;

export class ReloadLedger {
  private switches = new Map<string, Map<string, { state: ReloadState; since: number }>>();
  constructor(private now: () => number = () => Date.now() / 1000) {}

  /** True when the caller now owns the reload of this agent for this switch. Synchronous, so claims never interleave. */
  claim(switchKey: string, agentId: string): boolean {
    let agents = this.switches.get(switchKey);
    if (!agents) {
      agents = new Map();
      this.switches.set(switchKey, agents);
      // Keep only the newest switches.
      for (const old of [...this.switches.keys()].slice(0, Math.max(0, this.switches.size - 20))) this.switches.delete(old);
    }
    const state = this.state(switchKey, agentId);
    if (state === "inflight" || state === "done") return false;
    agents.set(agentId, { state: "inflight", since: this.now() });
    return true;
  }
  /** Records what really happens to the claimed request; a caller that stops waiting for it records nothing. */
  track(switchKey: string, agentId: string, request: Promise<unknown>) {
    const claim = this.switches.get(switchKey)?.get(agentId);
    void request.then(
      () => this.finish(switchKey, agentId, true),
      () => {
        // A late failure of a request whose claim was taken over says nothing about the newer one.
        if (this.switches.get(switchKey)?.get(agentId) === claim) this.finish(switchKey, agentId, false);
      },
    );
  }
  /** Called when a reload finished successfully: the agent's session (and app-server) just started. */
  onReloaded: ((agentId: string) => void) | null = null;
  finish(switchKey: string, agentId: string, ok: boolean) {
    this.switches.get(switchKey)?.set(agentId, { state: ok ? "done" : "failed", since: this.now() });
    if (ok) {
      try {
        this.onReloaded?.(agentId);
      } catch {
        // recording the start never changes a reload
      }
    }
  }
  state(switchKey: string, agentId: string): ReloadState | null {
    const claim = this.switches.get(switchKey)?.get(agentId);
    if (!claim || (claim.state === "inflight" && this.now() - claim.since >= claimSeconds)) return null;
    return claim.state;
  }
}

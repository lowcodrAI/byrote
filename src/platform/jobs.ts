import { ByroteError } from "../errors.js";

/** Jobs that run at once, for one tenant and in all, and how many more one tenant may have waiting. */
export interface JobLimits {
  perTenant: number;
  total: number;
  waiting: number;
}

export const DEFAULT_JOBS: JobLimits = { perTenant: 2, total: 16, waiting: 20 };

/** One job's place, from the request that asked for it until its work is done. */
export interface Turn {
  /** It has not begun. */
  readonly waiting: boolean;
  /** Resolves when the job may begin. Rejects when it never will. */
  readonly begun: Promise<void>;
  /** All that is left to do for this job, so that whoever drops it can wait for that. */
  settled?: Promise<unknown>;
  /** Gives the place back, whether the job began or not. */
  end(): void;
}

interface Place extends Turn {
  tenant: string;
  at: "tenant's line" | "shared line" | "running" | "over";
  begin(): void;
  refuse(reason: Error): void;
}

/**
 * The slots jobs run in (compile, verify, repair, code-first). They are not the runs' slots, for two reasons. A compile
 * holds its slot for as long as a model thinks, and the tenant's runs would wait behind it. And a platform may start a
 * job inside a tool call of a run and wait for it: a run that held the slot its own job needs would never end.
 *
 * As with runs, a job waits behind its tenant's limit first, and only then for a shared slot. So the shared line never
 * holds more than `perTenant` jobs of one tenant, however many it asked for.
 */
export class JobSlots {
  private readonly held = new Map<string, number>();
  private readonly line: Place[] = [];
  private readonly shared: Place[] = [];
  private running = 0;

  constructor(private readonly limits: JobLimits) {}

  take(tenant: string): Turn {
    const mustWait = this.running >= this.limits.total || (this.held.get(tenant) ?? 0) >= this.limits.perTenant;
    if (mustWait && [...this.line, ...this.shared].filter((place) => place.tenant === tenant).length >= this.limits.waiting) {
      throw new ByroteError("TOO_MANY_JOBS", `this tenant already has ${this.limits.waiting} jobs waiting, which is the most it may have. Send this one again once some of them are done`);
    }
    let begin!: () => void;
    let refuse!: (reason: Error) => void;
    const begun = new Promise<void>((resolve, reject) => {
      begin = resolve;
      refuse = reject;
    });
    // Whoever took the turn may be busy storing the job when it is dropped. That is not an unhandled rejection.
    begun.catch(() => undefined);
    const place: Place = {
      tenant, at: "tenant's line", begun, begin, refuse,
      get waiting() {
        return this.at === "tenant's line" || this.at === "shared line";
      },
      end: () => {
        this.leave(place);
        this.advance();
      },
    };
    this.line.push(place);
    this.advance();
    return place;
  }

  /** Refuses the jobs that have not begun, of one tenant or of all, and waits until each has been cleaned up after. */
  async drop(tenant: string | null, reason: Error): Promise<void> {
    const dropped = [...this.line, ...this.shared].filter((place) => tenant === null || place.tenant === tenant);
    // All of them leave before the lines move on, or one that is about to be dropped would begin.
    for (const place of dropped) this.leave(place);
    for (const place of dropped) place.refuse(reason);
    this.advance();
    await Promise.allSettled(dropped.map((place) => place.settled));
  }

  private leave(place: Place): void {
    if (place.at === "over") return;
    if (place.at === "tenant's line") this.line.splice(this.line.indexOf(place), 1);
    else {
      if (place.at === "shared line") this.shared.splice(this.shared.indexOf(place), 1);
      else this.running--;
      const held = this.held.get(place.tenant)! - 1;
      if (held) this.held.set(place.tenant, held);
      else this.held.delete(place.tenant);
    }
    place.at = "over";
  }

  private advance(): void {
    for (const place of [...this.line]) {
      const held = this.held.get(place.tenant) ?? 0;
      if (held >= this.limits.perTenant) continue;
      this.held.set(place.tenant, held + 1);
      this.line.splice(this.line.indexOf(place), 1);
      this.shared.push(place);
      place.at = "shared line";
    }
    while (this.running < this.limits.total && this.shared.length) {
      const place = this.shared.shift()!;
      this.running++;
      place.at = "running";
      place.begin();
    }
  }
}

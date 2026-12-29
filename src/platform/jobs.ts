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
  /** Gives the slot to the next job. This one is not over, and goes on counting as one of the tenant's that wait. */
  park(): void;
  /** Gives the place back, whether the job began or not. */
  end(): void;
}

interface Tenant {
  /** Its jobs that run, or are next for a shared slot: never more than `perTenant`. */
  held: number;
  waiting: number;
  line: Place[];
}

interface Place extends Turn {
  tenant: string;
  mine: Tenant;
  at: "new" | "tenant's line" | "shared line" | "running" | "parked" | "over";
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
 *
 * Sends that a person confirmed have a second set of these, with no total: while their writes go out they run nothing
 * here, and neither another tenant nor a long compile of their own may hold them up.
 */
export class JobSlots {
  private readonly tenants = new Map<string, Tenant>();
  private readonly shared: Place[] = [];
  private running = 0;

  constructor(private readonly limits: JobLimits) {}

  /** `always`: not refused, however many wait. For work whose first half is done, and was counted when it was taken on. */
  take(tenant: string, always = false): Turn {
    const mine = this.tenants.get(tenant) ?? { held: 0, waiting: 0, line: [] };
    // Nobody waits in line beside a free slot it may have, so a tenant at the bound has none. With a bound of 0, only a free slot will do.
    const free = this.running < this.limits.total && mine.held < this.limits.perTenant;
    if (!always && mine.waiting >= Math.max(this.limits.waiting, free ? 1 : 0)) {
      throw new ByroteError("TOO_MANY_JOBS", `this tenant already has ${this.limits.waiting} jobs waiting, which is the most it may have. Send this one again once some of them are done`);
    }
    this.tenants.set(tenant, mine);
    let begin!: () => void;
    let refuse!: (reason: Error) => void;
    const begun = new Promise<void>((resolve, reject) => {
      begin = resolve;
      refuse = reject;
    });
    // Whoever took the turn may be busy storing the job when it is dropped. That is not an unhandled rejection.
    begun.catch(() => undefined);
    const place: Place = {
      tenant, mine, at: "new", begun, begin, refuse,
      get waiting() {
        return this.at === "tenant's line" || this.at === "shared line";
      },
      park: () => {
        this.move(place, "parked");
        this.advance(mine);
      },
      end: () => {
        this.leave(place);
        this.advance(mine);
      },
    };
    this.move(place, "tenant's line");
    mine.line.push(place);
    this.advance(mine);
    return place;
  }

  /** Refuses the jobs that have not begun, of one tenant or of all, and waits until each has been cleaned up after. */
  async drop(tenant: string | null, reason: Error): Promise<void> {
    const lines = tenant === null ? [...this.tenants.values()] : [this.tenants.get(tenant)].filter((mine) => mine !== undefined);
    const dropped = [...lines.flatMap((mine) => mine.line), ...this.shared.filter((place) => tenant === null || place.tenant === tenant)];
    // All of them leave before the lines move on, or one that is about to be dropped would begin.
    for (const place of dropped) this.leave(place);
    for (const place of dropped) place.refuse(reason);
    for (const mine of lines) this.advance(mine);
    await Promise.allSettled(dropped.map((place) => place.settled));
  }

  private leave(place: Place): void {
    if (place.at === "over") return;
    if (place.at === "tenant's line") place.mine.line.splice(place.mine.line.indexOf(place), 1);
    if (place.at === "shared line") this.shared.splice(this.shared.indexOf(place), 1);
    this.move(place, "over");
    if (!place.mine.held && !place.mine.waiting) this.tenants.delete(place.tenant);
  }

  /** The counts follow from where a place is, so they change here and nowhere else. */
  private move(place: Place, to: Place["at"]): void {
    const count = (by: number): void => {
      if (place.at === "shared line" || place.at === "running") place.mine.held += by;
      if (place.waiting || place.at === "parked") place.mine.waiting += by;
      if (place.at === "running") this.running += by;
    };
    count(-1);
    place.at = to;
    count(1);
  }

  /** After a change to one tenant's places: nobody else's line can have moved. */
  private advance(mine: Tenant): void {
    while (mine.held < this.limits.perTenant && mine.line.length) {
      const place = mine.line.shift()!;
      this.move(place, "shared line");
      this.shared.push(place);
    }
    while (this.running < this.limits.total && this.shared.length) {
      const place = this.shared.shift()!;
      this.move(place, "running");
      place.begin();
    }
  }
}

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import type { Json, Trace, TraceCall } from "../types.js";

/**
 * A recording while its calls come in, one request each. It is cleaned of its secrets only when it is whole, at its
 * end: until then a secret of one call may be named or quoted by another. So what is stored in the meantime is
 * unreadable without the server's API key, which the database does not have. The first part is the recording without
 * its calls, and each other one is a call.
 */
export type SealedRecording = Pick<Trace, "id" | "name" | "startedAt"> & { sealed: string[] };

/** The parts were sealed with another key, or are not what this server sealed. */
export class Unopened extends Error {}

const IV = 12;
const TAG = 16;

export class Seal {
  private readonly key: Buffer;

  /** Slow on purpose, about 30 ms: a copy of the database is not to help anyone guess the API key. Made once, before the server listens. */
  constructor(apiKey: string) {
    this.key = scryptSync(apiKey, "byrote: an open recording", 32);
  }

  begin(tenant: string, { id, name, startedAt, calls, ...rest }: Trace): SealedRecording {
    const begun: SealedRecording = { id, name, startedAt, sealed: [] };
    begun.sealed.push(this.close(tenant, begun, rest as unknown as Json));
    for (const call of calls) this.add(tenant, begun, call);
    return begun;
  }

  add(tenant: string, to: SealedRecording, call: TraceCall): void {
    to.sealed.push(this.close(tenant, to, call as unknown as Json));
  }

  /** The recording as it came, or without `calls` only what it began with: enough to know that the key is still the same. */
  open(tenant: string, { sealed, ...of }: SealedRecording, calls = true): Trace {
    const [first, ...made] = (calls ? sealed : sealed.slice(0, 1)).map((part, n) => this.read(part, place(tenant, of.id, n)));
    return { ...of, ...(first as object), calls: made as unknown as TraceCall[] } as Trace;
  }

  private close(tenant: string, to: SealedRecording, part: Json): string {
    const iv = randomBytes(IV);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv, { authTagLength: TAG }).setAAD(place(tenant, to.id, to.sealed.length));
    const text = Buffer.concat([cipher.update(JSON.stringify(part), "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), text]).toString("base64");
  }

  private read(part: string, where: Buffer): Json {
    try {
      const bytes = Buffer.from(part, "base64");
      const decipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, IV), { authTagLength: TAG }).setAAD(where);
      decipher.setAuthTag(bytes.subarray(IV, IV + TAG));
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(IV + TAG)), decipher.final()]).toString("utf8")) as Json;
    } catch {
      throw new Unopened("a part of the recording does not open");
    }
  }
}

/** Bound to its part: one moved to another place, another recording or another tenant does not open. */
const place = (tenant: string, id: string, n: number): Buffer => Buffer.from(JSON.stringify([tenant, id, n]));

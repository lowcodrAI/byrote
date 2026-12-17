import { createHmac, timingSafeEqual } from "node:crypto";
import { sha256 } from "../canonical.js";

const TOLERANCE_SECONDS = 300;

/** `t=<unix seconds>,v1=<hex hmac-sha256 of "t.body">`: the timestamp is signed, so a capture goes stale. */
export function sign(secret: string, body: string, now = Date.now()): string {
  const t = Math.floor(now / 1000);
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

export type SignatureCheck = { ok: true; deliveryKey: string } | { ok: false; reason: string };

export function checkSignature(secret: string, body: string, header: string | undefined, now = Date.now()): SignatureCheck {
  if (!secret) return { ok: false, reason: "no secret configured" };
  const fields = new Map((header ?? "").split(",").map((part) => part.split("=", 2) as [string, string]));
  const t = Number(fields.get("t"));
  const given = Buffer.from(fields.get("v1") ?? "", "hex");
  if (!Number.isInteger(t) || given.length !== 32) return { ok: false, reason: "missing or malformed signature" };
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  if (!timingSafeEqual(given, expected)) return { ok: false, reason: "signature does not match" };
  if (Math.abs(now / 1000 - t) > TOLERANCE_SECONDS) return { ok: false, reason: "timestamp outside the five-minute window" };
  return { ok: true, deliveryKey: `webhook:${sha256(`${t}.${body}`)}` };
}

/**
 * What a platform signs for `POST /v1/hooks/{tenant}/{workflow}`: the hook it is meant for and its delivery id, then
 * the body. A signature for one tenant's hook is not one for another's, and a changed delivery id breaks it. The
 * JSON array is self-delimiting, so no tenant, workflow or delivery can be shifted into the body.
 */
export function hookPayload(tenant: string, workflow: string, delivery: string | undefined, body: string): string {
  return `${JSON.stringify([tenant, workflow, delivery ?? ""])}.${body}`;
}

/** The `Byrote-Signature` for one delivery to one tenant's webhook trigger. Send the same `delivery` as `Byrote-Delivery`. */
export function signHook(secret: string, hook: { tenant: string; workflow: string; delivery?: string }, body: string, now = Date.now()): string {
  return sign(secret, hookPayload(hook.tenant, hook.workflow, hook.delivery, body), now);
}

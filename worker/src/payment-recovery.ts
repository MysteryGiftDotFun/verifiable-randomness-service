import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import type Redis from "ioredis";
import { encodePaymentResponseHeader } from "@x402/core/http";
import type { HTTPTransportContext } from "@x402/core/server";
import type { SettleResponse } from "@x402/core/types";
import { exactPaymentIdentity } from "./exact-payment-identity.js";

interface StoredReply {
  owner: string;
  binding: string;
  state: "handling" | "settling" | "completed";
  body?: string;
  contentType?: string;
  status?: number;
  receipt?: string;
}
interface Operation {
  key: string;
  binding: string;
  owner?: string;
  reply?: StoredReply;
}
interface RecoveryContext {
  operation?: Operation;
  response: Response;
}

const MAX_REPLY_BYTES = 1024 * 1024;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const replaceOwned = `
local old = redis.call('GET', KEYS[1])
if not old then return 0 end
if cjson.decode(old).owner ~= ARGV[1] then return 0 end
if ARGV[2] == '' then return redis.call('DEL', KEYS[1]) end
redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
return 1
`;

/** Optional recovery is bound to the exact payment header and request. */
export function paymentRecovery(
  client: () => Redis | null,
  ttlSeconds: number,
  service: string,
) {
  const context = new AsyncLocalStorage<RecoveryContext>();

  function respond(response: Response, operation: Operation, record: StoredReply): void {
    if (record.binding !== operation.binding) {
      response.status(409).json({ error: "idempotency_conflict" });
    } else if (record.state === "completed") {
      response.setHeader("Cache-Control", "private, no-store");
      response.setHeader("Idempotency-Replayed", "true");
      response.setHeader("Payment-Response", record.receipt!);
      response.status(record.status!).type(record.contentType!).send(
        Buffer.from(record.body!, "base64"),
      );
    } else {
      response.setHeader("Retry-After", "2");
      response.status(202).json({ status: "pending", code: "PAYMENT_RECONCILIATION_REQUIRED" });
    }
  }

  async function replace(operation: Operation, record?: StoredReply): Promise<void> {
    const redis = client();
    if (!redis || !operation.owner) throw new Error("Recovery storage unavailable");
    const updated = await redis.eval(
      replaceOwned, 1, operation.key, operation.owner,
      record ? JSON.stringify(record) : "",
    );
    if (updated !== 1) throw new Error("Recovery operation lost");
    operation.reply = record;
  }

  return {
    async run(req: Request, res: Response, next: () => unknown) {
      const idempotencyKey = req.get("idempotency-key");
      if (!idempotencyKey) return next();
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(idempotencyKey)) {
        res.status(400).json({ error: "invalid_idempotency_key" });
        return;
      }
      const payment = req.get("payment-signature") || req.get("x-payment");
      if (!payment) return next();
      const redis = client();
      if (!redis) {
        res.status(503).json({ error: "recovery_backend_unavailable" });
        return;
      }
      const operation: Operation = {
        key: `paid-result:${service}:${exactPaymentIdentity(payment)}`,
        binding: digest(JSON.stringify([
          digest(payment), idempotencyKey, req.method, req.originalUrl, req.body ?? null,
        ])),
      };
      try {
        const stored = await redis.get(operation.key);
        if (stored) {
          respond(res, operation, JSON.parse(stored));
          return;
        }
        return context.run({ operation, response: res }, next);
      } catch {
        if (!res.headersSent) res.status(503).json({ error: "recovery_backend_unavailable" });
      }
    },

    async admit(): Promise<boolean> {
      const current = context.getStore();
      const operation = current?.operation;
      if (!operation) return true;
      const redis = client();
      if (!redis) throw new Error("Recovery storage unavailable");
      operation.owner = randomUUID();
      operation.reply = { owner: operation.owner, binding: operation.binding, state: "handling" };
      const inserted = await redis.set(
        operation.key, JSON.stringify(operation.reply), "EX", ttlSeconds, "NX",
      );
      if (inserted === "OK") return true;
      operation.owner = undefined;
      const stored = await redis.get(operation.key);
      if (stored) respond(current.response, operation, JSON.parse(stored));
      else current.response.status(503).json({ error: "recovery_backend_unavailable" });
      return false;
    },

    async cancel(): Promise<void> {
      const operation = context.getStore()?.operation;
      if (operation?.owner && operation.reply?.state === "handling") await replace(operation);
    },

    async beforeSettle(transport: unknown) {
      const current = context.getStore();
      const operation = current?.operation;
      if (!operation?.owner) return;
      const result = transport as HTTPTransportContext | undefined;
      try {
        const body = result?.responseBody;
        if (!body || body.length > MAX_REPLY_BYTES) throw new Error("Recovery response too large");
        await replace(operation, {
          ...operation.reply!,
          state: "settling",
          status: current.response.statusCode,
          contentType: String(current.response.getHeader("content-type") || "application/json"),
          body: body.toString("base64"),
        });
      } catch {
        return { abort: true as const, reason: "recovery_persistence_failed" };
      }
    },

    async afterSettle(result: SettleResponse): Promise<void> {
      const operation = context.getStore()?.operation;
      if (operation?.owner && operation.reply?.state === "settling") {
        await replace(operation, {
          ...operation.reply,
          state: "completed",
          receipt: encodePaymentResponseHeader(result),
        });
      }
    },
  };
}

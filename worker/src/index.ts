import "dotenv/config";
import express, { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import { DstackClient } from "@phala/dstack-sdk";
import { Keypair } from "@solana/web3.js";
import {
  commitToArweave,
  computeCommitmentHash,
  ArweaveCommitmentResult,
  RandomnessResult,
} from "./commitment.js";
import { LRUCache } from "lru-cache";
import Redis from "ioredis";
import rateLimit from "express-rate-limit";

// ESM __dirname equivalent
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// x402 Official packages - ESM imports
import { paymentMiddleware } from "@x402/express";

import {
  x402ResourceServer,
  HTTPFacilitatorClient,
  type RoutesConfig,
} from "@x402/core/server";

// Use official x402 schemes (merchant-side) with PayAI hosted facilitator
// NOTE: @payai/x402-* schemes are for SELF-HOSTED facilitators, NOT for PayAI hosted
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { ExactSvmScheme } from "@x402/svm/exact/server";

import { facilitator } from "@payai/facilitator";

import { renderLandingPage } from "./landing.js";
import { createDrawProof } from "./draw-proof.js";
import { paymentRecovery } from "./payment-recovery.js";
import { exactPaymentIdentity } from "./exact-payment-identity.js";
import {
  isProductionEnvironment,
  paidRngBlockReason,
  productionRequiresRedisReplay,
} from "./replay-policy.js";
import { shouldRollbackClaimOnStatus } from "./payment-rollback.js";

const app = express();
app.set("trust proxy", true);

app.use(express.json({ limit: "8mb" }));

// Strict CORS configuration
app.use(
  cors({
    origin:
      isProductionEnvironment()
        ? [
            "https://mysterygift.fun",
            "https://rng.mysterygift.fun",
            /\.mysterygift\.fun$/,
          ]
        : [
            "http://localhost:3000",
            "http://localhost:5173",
            "http://localhost:5174",
          ],
    credentials: true,
    optionsSuccessStatus: 200,
    exposedHeaders: [
      "idempotency-replayed",
      "retry-after",
      "payment-required",
      "payment-response",
      "PAYMENT-REQUIRED",
      "PAYMENT-RESPONSE",
      "PAYMENT-SIGNATURE",
    ],
  }),
);

const PORT = parseInt(process.env.PORT || "3000", 10);

// Configuration
const PRICE_PER_REQUEST_CENTS = 1; // $0.01 per attestation

const PAYMENT_WALLET = (() => {
  const wallet = process.env.PAYMENT_WALLET;
  if (!wallet) {
    if (isProductionEnvironment()) {
      throw new Error("CRITICAL: PAYMENT_WALLET must be set in production");
    }
    console.warn("[Config] PAYMENT_WALLET not set, using default dev wallet");
    return "3Qudd5FG8foyFnbKxwfkDktnuushG7CDHBMSNk9owAjx";
  }
  return wallet;
})();

const PAYMENT_WALLET_BASE = process.env.PAYMENT_WALLET_BASE || PAYMENT_WALLET;
const PAYMENT_WALLET_ROBINHOOD =
  process.env.PAYMENT_WALLET_ROBINHOOD || PAYMENT_WALLET_BASE;

// Robinhood Chain (eip155:4663 mainnet / 46630 testnet).
// USDG settlement requires a RH-capable facilitator (e.g. Solvador).
// Fail closed: only advertise RH rails when X402_FACILITATOR_URL_ROBINHOOD is set
// or X402_ROBINHOOD_ENABLED=true.
const ROBINHOOD_FACILITATOR_URL = (
  process.env.X402_FACILITATOR_URL_ROBINHOOD ||
  (process.env.X402_ROBINHOOD_ENABLED === "true"
    ? "https://api.solvador.com"
    : "")
).trim();
const ROBINHOOD_PAYMENTS_ENABLED = Boolean(ROBINHOOD_FACILITATOR_URL);
const USDG_ROBINHOOD = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const CAIP_SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const CAIP_SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const CAIP_BASE_MAINNET = "eip155:8453";
const CAIP_BASE_SEPOLIA = "eip155:84532";
const CAIP_ROBINHOOD_MAINNET = "eip155:4663";
const CAIP_ROBINHOOD_TESTNET = "eip155:46630";
const X402_EVM_PAYMENT_TIMEOUT_SECONDS = 60 * 60;
const X402_SVM_PAYMENT_TIMEOUT_SECONDS = 60;

function buildX402Accepts(price: string = "$0.01") {
  // network must be CAIP-2 (`namespace:reference`) for @x402 PaymentOption typing
  const accepts: Array<{
    scheme: "exact";
    price: string;
    network: `${string}:${string}`;
    payTo: string;
    asset?: string;
    maxTimeoutSeconds: number;
  }> = [
    {
      scheme: "exact",
      price,
      network: CAIP_SOLANA_MAINNET,
      payTo: PAYMENT_WALLET,
      maxTimeoutSeconds: X402_SVM_PAYMENT_TIMEOUT_SECONDS,
    },
    {
      scheme: "exact",
      price,
      network: CAIP_BASE_MAINNET,
      payTo: PAYMENT_WALLET_BASE,
      maxTimeoutSeconds: X402_EVM_PAYMENT_TIMEOUT_SECONDS,
    },
  ];
  if (ROBINHOOD_PAYMENTS_ENABLED) {
    accepts.push({
      scheme: "exact",
      price,
      network: CAIP_ROBINHOOD_MAINNET,
      payTo: PAYMENT_WALLET_ROBINHOOD,
      asset: USDG_ROBINHOOD,
      maxTimeoutSeconds: X402_EVM_PAYMENT_TIMEOUT_SECONDS,
    });
  }
  return accepts;
}

// Load version from package.json
const packageJson = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../package.json"), "utf-8"),
);
const VERSION = packageJson.version;

// x402 Facilitator Configuration - using PayAI SDKs for better compatibility
const facilitatorClient = new HTTPFacilitatorClient(facilitator);

// Create x402ResourceServer with PayAI schemes (better error handling)
const x402Server = new x402ResourceServer(facilitatorClient);

// Register official x402 schemes (merchant-side)
// These work with PayAI's hosted facilitator which provides feePayer addresses
x402Server
  .register(CAIP_BASE_MAINNET, new ExactEvmScheme()) // Base mainnet
  .register(CAIP_BASE_SEPOLIA, new ExactEvmScheme()) // Base Sepolia
  .register(CAIP_ROBINHOOD_MAINNET, new ExactEvmScheme()) // Robinhood Chain mainnet
  .register(CAIP_ROBINHOOD_TESTNET, new ExactEvmScheme()) // Robinhood Chain testnet
  .register(CAIP_SOLANA_MAINNET, new ExactSvmScheme()) // Solana mainnet
  .register(CAIP_SOLANA_DEVNET, new ExactSvmScheme()); // Solana devnet

console.log("[x402] Registered official x402 EVM and SVM schemes");
if (ROBINHOOD_PAYMENTS_ENABLED) {
  console.log(
    `[x402] Robinhood Chain payments enabled via ${ROBINHOOD_FACILITATOR_URL}`,
  );
} else {
  console.log(
    "[x402] Robinhood Chain payments disabled (set X402_FACILITATOR_URL_ROBINHOOD or X402_ROBINHOOD_ENABLED=true)",
  );
}

const SUPPORTED_NETWORKS = ROBINHOOD_PAYMENTS_ENABLED
  ? ["solana", "base", "robinhood"]
  : ["solana", "base"];
const PHALA_ATTESTATION_VERIFY_URL =
  process.env.PHALA_ATTESTATION_VERIFY_URL ||
  "https://cloud-api.phala.network/api/v1/attestations/verify";

// TEE deployment info
let TEE_INFO: {
  app_id: string;
  compose_hash: string;
  instance_id: string;
} = {
  app_id:
    process.env.PHALA_APP_ID || "4379c582b5c9cf28473de17932e9d62b4eb15995",
  compose_hash: "",
  instance_id: "",
};

let TEE_TYPE = "simulation";

function applyDstackEventLog(eventLog?: string | null): void {
  if (!eventLog) return;

  try {
    const events = JSON.parse(eventLog);
    if (!Array.isArray(events)) return;

    for (const event of events) {
      if (
        !event ||
        typeof event.event !== "string" ||
        typeof event.event_payload !== "string" ||
        !event.event_payload
      ) {
        continue;
      }

      if (event.event === "compose-hash") {
        TEE_INFO.compose_hash = event.event_payload;
      } else if (event.event === "instance-id") {
        TEE_INFO.instance_id = event.event_payload;
      } else if (event.event === "app-id") {
        TEE_INFO.app_id = event.event_payload;
      }
    }
  } catch {
    // Event log parsing failed; keep the last known identity values.
  }
}

function normalizeHex(value: unknown): string {
  return typeof value === "string"
    ? value.trim().replace(/^0x/i, "").toLowerCase()
    : "";
}

function getQuoteReportData(verificationResult: any): string {
  return (
    verificationResult?.quote?.body?.reportdata ||
    verificationResult?.quote?.body?.report_data ||
    verificationResult?.quote?.reportdata ||
    verificationResult?.quote?.report_data ||
    ""
  );
}

function reportDataMatches(actual: unknown, expected: unknown): boolean {
  const actualHex = normalizeHex(actual);
  const expectedHex = normalizeHex(expected);
  if (!actualHex || !expectedHex) return false;

  return (
    actualHex === expectedHex ||
    actualHex.endsWith(expectedHex) ||
    actualHex.startsWith(expectedHex)
  );
}

function buildAttestationChallenge(nonce?: unknown): {
  nonce: string;
  reportData: Buffer;
  reportDataHex: string;
} {
  const normalizedNonce =
    typeof nonce === "string" && nonce.trim()
      ? nonce.trim().slice(0, 128)
      : crypto.randomBytes(16).toString("hex");
  const reportData = crypto
    .createHash("sha256")
    .update("mystery-gift-rng-attestation-status-v1")
    .update(normalizedNonce)
    .digest();

  return {
    nonce: normalizedNonce,
    reportData,
    reportDataHex: reportData.toString("hex"),
  };
}

async function verifyQuoteHex(quoteHex: string, expectedReportDataHex?: string) {
  const verifyResponse = await fetch(PHALA_ATTESTATION_VERIFY_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ hex: quoteHex }),
    // @ts-ignore - AbortSignal.timeout is available in Node 18+.
    signal: (AbortSignal as any).timeout(5000),
  });

  if (!verifyResponse.ok) {
    const errorText = await verifyResponse.text();
    throw new Error(`Phala Cloud verification failed: ${errorText}`);
  }

  const result = await verifyResponse.json();
  const hardwareVerified = result.quote?.verified === true;
  const reportData = getQuoteReportData(result);
  const freshnessVerified = expectedReportDataHex
    ? reportDataMatches(reportData, expectedReportDataHex)
    : null;

  return {
    result,
    hardwareVerified,
    reportData,
    freshnessVerified,
    valid: hardwareVerified && freshnessVerified !== false,
  };
}

async function getLiveAttestationStatus(nonce?: unknown) {
  const dstack = getDstackClient();
  const checkedAt = new Date().toISOString();

  if (!dstack) {
    return {
      status: "simulation",
      verified: false,
      valid: false,
      checked_at: checkedAt,
      tee_type: TEE_TYPE,
      error: "TEE hardware not available (simulation mode)",
      checks: {
        confidential_hardware: "unavailable",
        verified_software: "unavailable",
        fresh_quote: "unavailable",
      },
    };
  }

  const challenge = buildAttestationChallenge(nonce);
  const quote = await dstack.getQuote(challenge.reportData);

  if (!quote || !quote.quote) {
    throw new Error("Failed to generate attestation");
  }

  applyDstackEventLog(quote.event_log);
  const verification = await verifyQuoteHex(quote.quote, challenge.reportDataHex);
  const verifiedSoftware = Boolean(TEE_INFO.compose_hash && TEE_INFO.app_id);
  const allVerified = verification.valid && verifiedSoftware;

  return {
    status: allVerified ? "verified" : "partial",
    verified: allVerified,
    valid: allVerified,
    checked_at: checkedAt,
    verified_by: "Phala Cloud Attestation API",
    tee_type: TEE_TYPE,
    app_id: TEE_INFO.app_id,
    compose_hash: TEE_INFO.compose_hash,
    instance_id: TEE_INFO.instance_id,
    quote_hex: quote.quote,
    event_log: quote.event_log,
    nonce: challenge.nonce,
    report_data_hex: challenge.reportDataHex,
    quote_report_data: verification.reportData,
    checks: {
      confidential_hardware: verification.hardwareVerified
        ? "verified"
        : "failed",
      verified_software: verifiedSoftware ? "verified" : "unknown",
      fresh_quote: verification.freshnessVerified ? "verified" : "failed",
    },
    verification_result: verification.result,
    verification: {
      phala_cloud_api: PHALA_ATTESTATION_VERIFY_URL,
      phala_dashboard: `https://cloud.phala.network/dashboard/cvms/${TEE_INFO.app_id}`,
      trust_center: "https://trust.phala.com/",
      attestation_explorer: "https://proof.t16z.com/",
    },
    source_code: {
      repository: "https://github.com/mysterygift/mystery-gift",
      path: "services/verifiable-randomness-service/worker",
    },
  };
}

// Arweave immutable proof configuration
const ARWEAVE_ENABLED = process.env.ARWEAVE_ENABLED !== "false"; // Enabled by default

// TEE-derived commitment keypair (for Arweave uploads via Turbo SDK)
let commitmentKeypair: Keypair | null = null;

/**
 * Derives a deterministic keypair from TEE hardware for signing Arweave data items.
 * Same pattern as verifiable-wallet-service's getVaultKey().
 */
async function getCommitmentKeypair(): Promise<Keypair | null> {
  if (commitmentKeypair) return commitmentKeypair;

  try {
    const dstack = getDstackClient();
    if (!dstack) throw new Error("dStack client not initialized");

    const keyResponse = await dstack.getKey(
      "/",
      "mystery-gift-rng-commitment-v1",
    );
    const seed = keyResponse.key.subarray(0, 32);
    commitmentKeypair = Keypair.fromSeed(seed);
    console.log(
      `[TEE] Commitment keypair derived: ${commitmentKeypair.publicKey.toBase58()}`,
    );
    return commitmentKeypair;
  } catch (e) {
    if (isProductionEnvironment()) {
      console.error(
        "[TEE] Failed to derive commitment keypair in production:",
        e,
      );
      return null;
    }

    console.warn(
      "[TEE] Commitment keypair derivation failed (simulation mode), using fallback",
    );
    const fallbackSeed = new Uint8Array(32).fill(7); // Deterministic fallback for dev
    commitmentKeypair = Keypair.fromSeed(fallbackSeed);
    console.log(
      `[TEE] Dev commitment keypair: ${commitmentKeypair.publicKey.toBase58()}`,
    );
    return commitmentKeypair;
  }
}

/**
 * Upload immutable proof to Arweave.
 * Non-blocking: if it fails, we still return the randomness result.
 */
async function runCommitments(
  seed: string,
  requestHash: string,
  attestation: string,
  endpoint: string,
  result: RandomnessResult,
  metadata?: Record<string, any>,
  passphrase?: string,
): Promise<{
  commitment_hash: string;
  arweave_tx: string | null;
  arweave_url: string | null;
  encrypted: boolean;
} | null> {
  if (!ARWEAVE_ENABLED) return null;

  const keypair = await getCommitmentKeypair();
  if (!keypair) {
    console.warn(
      "[TEE] Commitment keypair unavailable, skipping Arweave upload",
    );
    return null;
  }

  const commitmentHash = computeCommitmentHash(seed, requestHash);
  const appId = TEE_INFO.app_id;

  try {
    const arweaveResult = await commitToArweave(
      seed,
      attestation,
      requestHash,
      endpoint,
      appId,
      keypair,
      result,
      metadata,
      passphrase,
    );

    return {
      commitment_hash: commitmentHash,
      arweave_tx: arweaveResult.arweave_tx_id,
      arweave_url: arweaveResult.arweave_url,
      encrypted: arweaveResult.encrypted,
    };
  } catch (e) {
    console.warn("[TEE] Arweave commitment failed:", e);
    return {
      commitment_hash: commitmentHash,
      arweave_tx: null,
      arweave_url: null,
      encrypted: false,
    };
  }
}

// Redis client for persistent replay protection
let redis: Redis | null = null;
let redisAvailable = false;

function initRedis(): void {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    console.warn(
      productionRequiresRedisReplay()
        ? "[TEE] REDIS_URL not set; public paid RNG requests are unavailable in production"
        : "[TEE] REDIS_URL not set, using in-memory LRU cache (replay protection resets on restart)",
    );
    return;
  }

  redis = new Redis(redisUrl, {
    maxRetriesPerRequest: 3,
    retryStrategy(times) {
      if (times > 10) return null; // Stop retrying after 10 attempts
      return Math.min(times * 200, 5000);
    },
    lazyConnect: true,
  });

  redis.on("connect", () => {
    redisAvailable = false;
    console.log("[TEE] Redis connected; waiting for readiness");
  });

  redis.on("ready", () => {
    redisAvailable = true;
    console.log("[TEE] Redis ready — replay protection is persistent");
  });

  redis.on("error", (err) => {
    if (redisAvailable) {
      console.error(
        "[TEE] Redis error; persistent replay protection is unavailable:",
        err.message,
      );
    }
    redisAvailable = false;
  });

  redis.on("close", () => {
    redisAvailable = false;
    console.warn(
      "[TEE] Redis connection closed; persistent replay protection is unavailable",
    );
  });

  redis.connect().catch((err) => {
    console.warn(
      "[TEE] Redis initial connection failed; persistent replay protection is unavailable:",
      err.message,
    );
  });
}

initRedis();

function redisReadyForReplay(): boolean {
  return Boolean(redisAvailable && redis);
}

function replayBackendUnavailableError(): Error {
  return Object.assign(new Error("replay_backend_unavailable"), {
    code: "REPLAY_BACKEND_UNAVAILABLE",
  });
}

function isReplayBackendUnavailable(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === "REPLAY_BACKEND_UNAVAILABLE"
  );
}

// In-memory LRU fallback when Redis is unavailable (non-production only)
const PAYMENT_REPLAY_TTL_SECONDS = X402_EVM_PAYMENT_TIMEOUT_SECONDS;
const recovery = paymentRecovery(
  () => redisReadyForReplay() ? redis : null,
  PAYMENT_REPLAY_TTL_SECONDS,
  "rng",
);
x402Server.onBeforeSettle(async ({ transportContext }) => recovery.beforeSettle(transportContext));
x402Server.onAfterSettle(async ({ result }) => recovery.afterSettle(result));
x402Server.onVerifiedPaymentCanceled(async () => recovery.cancel());

const usedPayloadHashes = new LRUCache<string, boolean>({
  max: 10000,
  ttl: PAYMENT_REPLAY_TTL_SECONDS * 1000,
  ttlAutopurge: true,
});

// Replay protection helpers

/**
 * Atomically claim a payment payload hash for one-time use.
 * Redis: SET replay:{hash} 1 EX 3600 NX — true only if we created the key.
 * LRU: has-then-set within a single process (no races across event loop ticks
 * for the check+set pair since JS is single-threaded).
 * Production fails closed when Redis is unavailable (no LRU fallthrough).
 */
async function tryClaimPayloadHash(hash: string, legacyHash?: string): Promise<boolean> {
  if (productionRequiresRedisReplay() && !redisReadyForReplay()) {
    throw replayBackendUnavailableError();
  }

  if (redisReadyForReplay()) {
    try {
      // Respect encoded-header claims written before authorization identities.
      if (
        legacyHash &&
        legacyHash !== hash &&
        (await redis!.exists(`replay:${legacyHash}`))
      ) {
        return false;
      }
      // EVM proofs can remain valid for one hour; retain every claim for that maximum.
      const result = await redis!.set(
        `replay:${hash}`,
        "1",
        "EX",
        PAYMENT_REPLAY_TTL_SECONDS,
        "NX",
      );
      if (result === "OK") {
        usedPayloadHashes.set(hash, true);
        return true;
      }
      // null → key already exists
      return false;
    } catch {
      // Redis failed mid-op: production fail closed; otherwise fall through to LRU
      if (productionRequiresRedisReplay()) {
        throw replayBackendUnavailableError();
      }
    }
  }
  if (usedPayloadHashes.has(hash)) {
    return false;
  }
  usedPayloadHashes.set(hash, true);
  return true;
}

async function removePayloadHash(hash: string): Promise<void> {
  if (redisAvailable && redis) {
    try {
      await redis.del(`replay:${hash}`);
    } catch {
      // Redis failed, fall through to LRU
    }
  }
  usedPayloadHashes.delete(hash);
}

// Log cache stats periodically
setInterval(() => {
  const redisStatus = redisAvailable ? "connected" : "disconnected";
  console.log(
    `[TEE] Replay protection: redis=${redisStatus}, lru_fallback=${usedPayloadHashes.size}/${usedPayloadHashes.max}`,
  );
}, 3600000);

// Log payment configuration on startup
console.log(`[TEE] x402 facilitator: using @payai/facilitator`);
console.log(`[TEE] Supported networks: ${SUPPORTED_NETWORKS.join(", ")}`);

// dStack Client for Attestation
let client: DstackClient | null = null;

function getDstackClient(): DstackClient | null {
  if (client) return client;
  try {
    client = new DstackClient();
    console.log("[TEE] dStack client initialized successfully");
    return client;
  } catch (e) {
    // Check silently, will retry next time
    return null;
  }
}

// Initialize on startup if possible
getDstackClient();
if (!client) {
  console.log(
    "[TEE] dStack socket not found, client disabled (simulation mode)",
  );
}

// Usage tracking (in-memory for now, use Redis/DB in production)
const usageStats = {
  totalRequests: 0,
  paidRequests: 0,
  totalRevenueCents: 0,
};

/**
 * Client IP for rate limiting on TEE origins.
 * Trust CF / XFF only when TRUST_PROXY=true; otherwise use socket remote.
 * Do not use Express req.ip when TRUST_PROXY is false — with `trust proxy`
 * enabled, req.ip follows spoofable XFF on direct CVM hits.
 */
function originClientIp(args: {
  cfConnectingIp?: string;
  xForwardedFor?: string;
  socketRemote?: string;
  trustProxy: boolean;
}): string {
  if (args.trustProxy) {
    const cf = args.cfConnectingIp?.trim();
    if (cf) return cf;
    const xff = args.xForwardedFor?.split(",")[0]?.trim();
    if (xff) return xff;
  }
  const sock = (args.socketRemote || "").replace(/^::ffff:/, "").trim();
  return sock || "unknown";
}

function trustProxyEnabled(): boolean {
  return (process.env.TRUST_PROXY || "").toLowerCase() === "true";
}

function clientIpKey(req: Request): string {
  return originClientIp({
    cfConnectingIp: req.get("cf-connecting-ip") ?? undefined,
    xForwardedFor: req.get("x-forwarded-for") ?? undefined,
    socketRemote: req.socket?.remoteAddress,
    trustProxy: trustProxyEnabled(),
  });
}

// Rate limiters
const globalLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 100, // 100 requests per minute per IP
  message: { error: "Too many requests, please slow down" },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => clientIpKey(req),
  validate: false, // Disable validation when trust proxy is enabled
});

const paidLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20, // 20 paid requests per minute
  keyGenerator: (req) => {
    // Rate limit by payment payload hash OR IP
    // Check both X-Payment (legacy) and PAYMENT-SIGNATURE (x402 v2)
    const paymentHeader = req.get("X-Payment") || req.get("PAYMENT-SIGNATURE");
    if (paymentHeader) {
      return crypto
        .createHash("sha256")
        .update(paymentHeader)
        .digest("hex")
        .slice(0, 16);
    }
    return clientIpKey(req);
  },
  message: { error: "Rate limit exceeded for paid requests" },
  validate: false, // Disable validation when trust proxy is enabled
});

// Apply global rate limiter to all /v1/ routes
app.use("/v1/", globalLimiter);

/**
 * Internal service auth — raffle/Miss callers present a shared secret so they
 * can skip public x402. Secret from RNG_INTERNAL_SECRET or TEE_RANDOMNESS_API_KEY.
 */
function verifyInternalSecret(req: Request): boolean {
  const secret =
    process.env.RNG_INTERNAL_SECRET || process.env.TEE_RANDOMNESS_API_KEY || "";
  if (!secret) return false;

  const fromHeader = req.get("x-internal-secret") || "";
  const auth = req.get("authorization") || "";
  const bearer = auth.toLowerCase().startsWith("bearer ")
    ? auth.slice(7).trim()
    : "";
  const candidate = fromHeader || bearer;
  if (!candidate || candidate.length !== secret.length) return false;

  try {
    return crypto.timingSafeEqual(
      Buffer.from(candidate, "utf8"),
      Buffer.from(secret, "utf8"),
    );
  } catch {
    return false;
  }
}

function paymentPayloadHash(req: Request): string | null {
  const paymentHeader = req.get("payment-signature") || req.get("x-payment");
  return paymentHeader ? exactPaymentIdentity(paymentHeader) : null;
}

/**
 * Replay protection for paid payloads; no-op for internal-auth requests.
 * Claims the hash atomically (SET NX / LRU). On handler 400/5xx after a
 * successful claim, call rollbackClaimedPayment so the client can retry
 * with the same payload. Do not rollback 409 (already used).
 */
async function assertPaymentNotReplayed(
  req: Request,
  res: Response,
): Promise<boolean> {
  // Internal service auth skips public x402 and payment replay entirely
  if ((req as any).internalService) return true;
  const h = paymentPayloadHash(req);
  if (!h) return true;
  try {
    if (!(await recovery.admit())) return false;
    const legacyHeader = req.get("x-payment") || req.get("payment-signature");
    const legacyHash = legacyHeader
      ? crypto.createHash("sha256").update(legacyHeader).digest("hex")
      : undefined;
    const claimed = await tryClaimPayloadHash(h, legacyHash);
    if (!claimed) {
      await recovery.cancel();
      res.status(409).json({ error: "Payment payload already used" });
      return false;
    }
    (req as any).claimedPaymentHash = h;
    return true;
  } catch (error) {
    if (isReplayBackendUnavailable(error)) {
      res.status(503).json({ error: "replay_backend_unavailable" });
      return false;
    }
    throw error;
  }
}

/** Roll back a claimed payment hash after handler failure (400/5xx) so retry works */
async function rollbackClaimedPayment(req: Request): Promise<void> {
  const h = (req as any).claimedPaymentHash as string | undefined;
  if (!h) return;
  await recovery.cancel();
  await removePayloadHash(h);
  delete (req as any).claimedPaymentHash;
}

/** After a successful claim, 400 must roll back so the same payload can retry. */
async function rejectPaid400(
  req: Request,
  res: Response,
  body: object,
): Promise<void> {
  if (shouldRollbackClaimOnStatus(400)) {
    await rollbackClaimedPayment(req);
  }
  res.status(400).json(body);
}

// x402 Payment Middleware using official @x402/express
// This handles 402 responses, payment verification, and settlement automatically
const x402RouteAccepts = buildX402Accepts("$0.01");

const paidRoutes = {
  "POST /v1/randomness": {
    accepts: x402RouteAccepts,
    description: "TEE Randomness Request",
    mimeType: "application/json",
  },
  "POST /v1/random/number": {
    accepts: x402RouteAccepts,
    description: "Random Number Generation",
    mimeType: "application/json",
  },
  "POST /v1/random/pick": {
    accepts: x402RouteAccepts,
    description: "Random Pick from List",
    mimeType: "application/json",
  },
  "POST /v1/random/shuffle": {
    accepts: x402RouteAccepts,
    description: "Random List Shuffle",
    mimeType: "application/json",
  },
  "POST /v1/random/winners": {
    accepts: x402RouteAccepts,
    description: "Random Winner Selection",
    mimeType: "application/json",
  },
  "POST /v1/random/uuid": {
    accepts: x402RouteAccepts,
    description: "UUIDv4 Generation",
    mimeType: "application/json",
  },
  "POST /v1/random/dice": {
    accepts: x402RouteAccepts,
    description: "Dice Roll",
    mimeType: "application/json",
  },
} satisfies RoutesConfig;
const paidRandomPaths = new Set(
  Object.keys(paidRoutes).map((route) => route.slice("POST ".length)),
);
const x402Pay = paymentMiddleware(paidRoutes, x402Server);

// Internal secret bypasses x402; everyone else pays
app.use((req, res, next) => {
  const internalService = verifyInternalSecret(req);
  // Match Express: literals are case-insensitive and one trailing slash is optional.
  const routePath = req.path.toLowerCase().replace(/\/$/, "");
  const isPaidRequest = req.method === "POST" && paidRandomPaths.has(routePath);

  const processRequest = () => {
    const blockReason = paidRngBlockReason({
      isPaidRequest,
      internalService,
      redisReady: redisReadyForReplay(),
      teeReady: TEE_TYPE === "tdx",
    });
    if (blockReason) {
      return res.status(503).json({ error: blockReason });
    }
    if (internalService) {
      (req as any).internalService = true;
      return next();
    }
    if (!isPaidRequest) return next();
    return x402Pay(req, res, next);
  };

  if (internalService || !isPaidRequest) return processRequest();
  return recovery.run(req, res, processRequest);
});

/**
 * POST /v1/randomness
 * Returns raw 256-bit random seed with attestation
 */
app.post("/v1/randomness", paidLimiter, async (req: Request, res: Response) => {
  try {
    if (!(await assertPaymentNotReplayed(req, res))) return;

    const { request_hash, metadata, passphrase } = req.body;

    usageStats.totalRequests++;

    const paymentSignature =
      req.get("payment-signature") || req.get("x-payment");
    const rHash =
      request_hash ||
      (paymentSignature
        ? crypto
            .createHash("sha256")
            .update(paymentSignature)
            .digest("hex")
            .slice(0, 16)
        : crypto
            .createHash("sha256")
            .update(JSON.stringify(req.body))
            .digest("hex")
            .slice(0, 16));

    console.log(`[TEE] Randomness request:`, {
      payment: (req as any).paymentStatus,
      metadata,
      request_hash: rHash,
      total: usageStats.totalRequests,
    });

    const randomBytes = crypto.randomBytes(32);
    const seed = randomBytes.toString("hex");

    const attestation = await generateAttestation(seed, rHash);

    const result: RandomnessResult = {
      type: "randomness",
      value: seed,
      params: null,
    };

    const commitment = await runCommitments(
      seed,
      rHash,
      attestation,
      "/v1/randomness",
      result,
      metadata,
      passphrase,
    );

    res.json({
      operation: "randomness",
      random_seed: seed,
      attestation: attestation,
      timestamp: Date.now(),
      tee_type: TEE_TYPE,
      app_id: TEE_INFO.app_id,
      request_hash: rHash,
      ...(commitment && { commitment }),
    });
  } catch (error) {
    console.error("[TEE] Error generating randomness:", error);
    await rollbackClaimedPayment(req);
    res.status(500).json({ error: "Internal TEE Error" });
  }
});

/**
 * POST /v1/random/number
 * Returns a random integer between min and max (inclusive)
 * Body: { min?: number, max: number, request_hash?: string, passphrase?: string }
 */
app.post(
  "/v1/random/number",
  paidLimiter,
  async (req: Request, res: Response) => {
    try {
      if (!(await assertPaymentNotReplayed(req, res))) return;
      const { min = 1, max, request_hash, passphrase } = req.body;

      if (typeof max !== "number" || max < 1) {
        await rejectPaid400(req, res, {
          error: "max is required and must be a positive number",
        });
        return;
      }

      if (min >= max) {
        await rejectPaid400(req, res, { error: "min must be less than max" });
        return;
      }

      usageStats.totalRequests++;

      const randomBytes = crypto.randomBytes(32);
      const seed = randomBytes.toString("hex");

      const bigInt = BigInt("0x" + seed.slice(0, 16));
      const range = BigInt(max - min + 1);
      const randomNumber = Number(bigInt % range) + min;

      const rHash = request_hash || `number:${min}-${max}`;
      const attestation = await generateAttestation(seed, rHash);

      const result: RandomnessResult = {
        type: "number",
        value: randomNumber,
        params: { min, max },
      };

      const commitment = await runCommitments(
        seed,
        rHash,
        attestation,
        "/v1/random/number",
        result,
        undefined,
        passphrase,
      );

      res.json({
        operation: "number",
        number: randomNumber,
        min,
        max,
        random_seed: seed,
        attestation,
        timestamp: Date.now(),
        tee_type: TEE_TYPE,
        ...(commitment && { commitment }),
      });
    } catch (error) {
      console.error("[TEE] Error generating random number:", error);
      await rollbackClaimedPayment(req);
      res.status(500).json({ error: "Internal TEE Error" });
    }
  },
);

/**
 * POST /v1/random/pick
 * Picks one random item from a provided list
 * Body: { items: any[], request_hash?: string, passphrase?: string }
 */
app.post(
  "/v1/random/pick",
  paidLimiter,
  async (req: Request, res: Response) => {
    try {
      if (!(await assertPaymentNotReplayed(req, res))) return;
      const { items, request_hash, passphrase } = req.body;

      if (!Array.isArray(items) || items.length === 0) {
        await rejectPaid400(req, res, {
          error: "items must be a non-empty array",
        });
        return;
      }

      if (items.length > 100000) {
        await rejectPaid400(req, res, {
          error: "items array cannot exceed 100,000 elements",
        });
        return;
      }

      usageStats.totalRequests++;

      const randomBytes = crypto.randomBytes(32);
      const seed = randomBytes.toString("hex");

      const bigInt = BigInt("0x" + seed.slice(0, 16));
      const index = Number(bigInt % BigInt(items.length));
      const picked = items[index];

      const rHash = request_hash || `pick:${items.length}`;
      const attestation = await generateAttestation(seed, rHash);

      const result: RandomnessResult = {
        type: "pick",
        value: { item: picked, index },
        params: { total_items: items.length },
      };

      const commitment = await runCommitments(
        seed,
        rHash,
        attestation,
        "/v1/random/pick",
        result,
        undefined,
        passphrase,
      );

      res.json({
        operation: "pick",
        picked,
        index,
        total_items: items.length,
        random_seed: seed,
        attestation,
        timestamp: Date.now(),
        tee_type: TEE_TYPE,
        ...(commitment && { commitment }),
      });
    } catch (error) {
      console.error("[TEE] Error picking random item:", error);
      await rollbackClaimedPayment(req);
      res.status(500).json({ error: "Internal TEE Error" });
    }
  },
);

/**
 * POST /v1/random/shuffle
 * Shuffles a list using Fisher-Yates algorithm with TEE randomness
 * Body: { items: any[], request_hash?: string, passphrase?: string }
 */
app.post(
  "/v1/random/shuffle",
  paidLimiter,
  async (req: Request, res: Response) => {
    try {
      if (!(await assertPaymentNotReplayed(req, res))) return;
      const { items, request_hash, passphrase } = req.body;

      if (!Array.isArray(items) || items.length === 0) {
        await rejectPaid400(req, res, {
          error: "items must be a non-empty array",
        });
        return;
      }

      if (items.length > 1000) {
        await rejectPaid400(req, res, {
          error: "items array cannot exceed 1,000 elements for shuffle",
        });
        return;
      }

      if (request_hash !== undefined && typeof request_hash !== "string") {
        await rejectPaid400(req, res, { error: "request_hash must be a string" });
        return;
      }

      usageStats.totalRequests++;
      const { seed, proof, below } = createDrawProof(
        "shuffle",
        [items],
        request_hash ?? "",
      );
      const shuffled = [...items];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = below(i + 1);
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }

      const rHash = proof.request_hash;
      const attestation = await generateAttestation(seed, rHash);

      const result: RandomnessResult = {
        type: "shuffle",
        value: shuffled,
        params: { proof_version: proof.version, count: items.length },
      };

      const commitment = await runCommitments(
        seed,
        rHash,
        attestation,
        "/v1/random/shuffle",
        result,
        undefined,
        passphrase,
      );

      res.json({
        operation: "shuffle",
        shuffled,
        original_count: items.length,
        random_seed: seed,
        proof,
        attestation,
        timestamp: Date.now(),
        tee_type: TEE_TYPE,
        ...(commitment && { commitment }),
      });
    } catch (error) {
      console.error("[TEE] Error shuffling items:", error);
      await rollbackClaimedPayment(req);
      res.status(500).json({ error: "Internal TEE Error" });
    }
  },
);

/**
 * POST /v1/random/winners
 * Pick multiple unique winners from a list
 * Body: { items: any[], count: number, request_hash?: string, passphrase?: string }
 */
app.post(
  "/v1/random/winners",
  paidLimiter,
  async (req: Request, res: Response) => {
    try {
      if (!(await assertPaymentNotReplayed(req, res))) return;
      const { items, count = 1, request_hash, passphrase } = req.body;

      if (!Array.isArray(items) || items.length === 0) {
        await rejectPaid400(req, res, {
          error: "items must be a non-empty array",
        });
        return;
      }

      if (!Number.isInteger(count) || count < 1) {
        await rejectPaid400(req, res, {
          error: "count must be a positive integer",
        });
        return;
      }

      if (count > items.length) {
        await rejectPaid400(req, res, {
          error: "count cannot exceed the number of items",
        });
        return;
      }

      if (items.length > 100000) {
        await rejectPaid400(req, res, {
          error: "items array cannot exceed 100,000 elements",
        });
        return;
      }

      if (request_hash !== undefined && typeof request_hash !== "string") {
        await rejectPaid400(req, res, { error: "request_hash must be a string" });
        return;
      }

      usageStats.totalRequests++;
      const { seed, proof, below } = createDrawProof(
        "winners",
        [items, count],
        request_hash ?? "",
      );
      const indices = items.map((_, index) => index);
      const winners = [];
      for (let i = 0; i < count; i++) {
        const j = i + below(indices.length - i);
        [indices[i], indices[j]] = [indices[j], indices[i]];
        const index = indices[i];
        winners.push({ item: items[index], index, position: i + 1 });
      }

      const rHash = proof.request_hash;
      const attestation = await generateAttestation(seed, rHash);

      const result: RandomnessResult = {
        type: "winners",
        value: winners,
        params: { proof_version: proof.version, count: winners.length, total_items: items.length },
      };

      const commitment = await runCommitments(
        seed,
        rHash,
        attestation,
        "/v1/random/winners",
        result,
        undefined,
        passphrase,
      );

      res.json({
        operation: "winners",
        winners,
        count: winners.length,
        total_items: items.length,
        random_seed: seed,
        proof,
        attestation,
        timestamp: Date.now(),
        tee_type: TEE_TYPE,
        ...(commitment && { commitment }),
      });
    } catch (error) {
      console.error("[TEE] Error selecting winners:", error);
      await rollbackClaimedPayment(req);
      res.status(500).json({ error: "Internal TEE Error" });
    }
  },
);

/**
 * POST /v1/random/uuid
 * Generates a cryptographically secure UUIDv4
 * Body: { request_hash?: string, passphrase?: string }
 */
app.post(
  "/v1/random/uuid",
  paidLimiter,
  async (req: Request, res: Response) => {
    try {
      if (!(await assertPaymentNotReplayed(req, res))) return;
      const { request_hash, passphrase } = req.body;

      usageStats.totalRequests++;

      const randomBytes = crypto.randomBytes(32);
      const seed = randomBytes.toString("hex");

      const uuidBytes = randomBytes.slice(0, 16);
      uuidBytes[6] = (uuidBytes[6] & 0x0f) | 0x40;
      uuidBytes[8] = (uuidBytes[8] & 0x3f) | 0x80;

      const uuid = [
        uuidBytes.slice(0, 4).toString("hex"),
        uuidBytes.slice(4, 6).toString("hex"),
        uuidBytes.slice(6, 8).toString("hex"),
        uuidBytes.slice(8, 10).toString("hex"),
        uuidBytes.slice(10, 16).toString("hex"),
      ].join("-");

      const rHash = request_hash || `uuid`;
      const attestation = await generateAttestation(seed, rHash);

      const result: RandomnessResult = {
        type: "uuid",
        value: uuid,
        params: null,
      };

      const commitment = await runCommitments(
        seed,
        rHash,
        attestation,
        "/v1/random/uuid",
        result,
        undefined,
        passphrase,
      );

      res.json({
        operation: "uuid",
        uuid,
        random_seed: seed,
        attestation,
        timestamp: Date.now(),
        tee_type: TEE_TYPE,
        ...(commitment && { commitment }),
      });
    } catch (error) {
      console.error("[TEE] Error generating UUID:", error);
      await rollbackClaimedPayment(req);
      res.status(500).json({ error: "Internal TEE Error" });
    }
  },
);

/**
 * POST /v1/random/dice
 * Roll dice (e.g., 2d6, 1d20)
 * Body: { dice: string (e.g., "2d6"), request_hash?: string, passphrase?: string }
 */
app.post(
  "/v1/random/dice",
  paidLimiter,
  async (req: Request, res: Response) => {
    try {
      if (!(await assertPaymentNotReplayed(req, res))) return;
      const { dice, request_hash, passphrase } = req.body;

      if (typeof dice !== "string") {
        await rejectPaid400(req, res, {
          error: 'dice must be a string (e.g., "2d6", "1d20")',
        });
        return;
      }

      const match = dice.toLowerCase().match(/^(\d+)d(\d+)$/);
      if (!match) {
        await rejectPaid400(req, res, {
          error: 'Invalid dice format. Use "NdM" (e.g., "2d6", "1d20")',
        });
        return;
      }

      const numDice = parseInt(match[1], 10);
      const sides = parseInt(match[2], 10);

      if (numDice < 1 || numDice > 100) {
        await rejectPaid400(req, res, {
          error: "Number of dice must be between 1 and 100",
        });
        return;
      }

      if (sides < 2 || sides > 1000) {
        await rejectPaid400(req, res, {
          error: "Dice sides must be between 2 and 1000",
        });
        return;
      }

      if (request_hash !== undefined && typeof request_hash !== "string") {
        await rejectPaid400(req, res, { error: "request_hash must be a string" });
        return;
      }

      usageStats.totalRequests++;
      const { seed, proof, below } = createDrawProof(
        "dice",
        [numDice, sides],
        request_hash ?? "",
      );
      const rolls = Array.from({ length: numDice }, () => below(sides) + 1);
      const total = rolls.reduce((sum, roll) => sum + roll, 0);

      const rHash = proof.request_hash;
      const attestation = await generateAttestation(seed, rHash);

      const result: RandomnessResult = {
        type: "dice",
        value: { total, rolls },
        params: { proof_version: proof.version, dice, num_dice: numDice, sides },
      };

      const commitment = await runCommitments(
        seed,
        rHash,
        attestation,
        "/v1/random/dice",
        result,
        undefined,
        passphrase,
      );

      res.json({
        operation: "dice",
        dice,
        rolls,
        total,
        min_possible: numDice,
        max_possible: numDice * sides,
        random_seed: seed,
        proof,
        attestation,
        timestamp: Date.now(),
        tee_type: TEE_TYPE,
        ...(commitment && { commitment }),
      });
    } catch (error) {
      console.error("[TEE] Error rolling dice:", error);
      await rollbackClaimedPayment(req);
      res.status(500).json({ error: "Internal TEE Error" });
    }
  },
);

/**
 * GET /v1/health
 */
app.get("/v1/health", (_req: Request, res: Response) => {
  const production = isProductionEnvironment();
  const redisReady = redisReadyForReplay();
  const teeReady = TEE_TYPE === "tdx";
  const ready = !production || (redisReady && teeReady);

  res.status(ready ? 200 : 503).json({
    status: ready ? "ok" : "degraded",
    service: "verifiable-randomness-service",
    tee_type: TEE_TYPE,
    version: VERSION,
    environment: production
      ? "production"
      : process.env.APP_ENVIRONMENT ||
        process.env.ENVIRONMENT ||
        process.env.NODE_ENV ||
        "development",
    readiness: {
      tee: teeReady ? "ready" : "unavailable",
      replay_protection: redisReady
        ? "redis"
        : production
          ? "unavailable"
          : "in_memory",
    },
    timestamp: new Date().toISOString(),
    x402_enabled: true,
    price_per_request: `$${(PRICE_PER_REQUEST_CENTS / 100).toFixed(2)}`,
    app_id: TEE_INFO.app_id,
    compose_hash: TEE_INFO.compose_hash,
    instance_id: TEE_INFO.instance_id,
    verification_available: TEE_TYPE === "tdx",
    arweave_enabled: ARWEAVE_ENABLED,
    endpoints: [
      "POST /v1/randomness - Raw 256-bit seed",
      "POST /v1/random/number - Random number in range",
      "POST /v1/random/pick - Pick one from list",
      "POST /v1/random/shuffle - Shuffle a list",
      "POST /v1/random/winners - Pick multiple winners",
      "POST /v1/random/uuid - Generate UUIDv4",
      "POST /v1/random/dice - Roll dice (e.g., 2d6)",
    ],
  });
});

const STATIC_DIR = path.join(__dirname, "..", "static");

function sendStaticFile(res: Response, relative: string, type: string): void {
  const full = path.resolve(STATIC_DIR, relative);
  if (!full.startsWith(path.resolve(STATIC_DIR))) {
    res.status(400).json({ error: "invalid path" });
    return;
  }
  if (!fs.existsSync(full)) {
    res.status(404).json({ error: "not found" });
    return;
  }
  res.type(type).send(fs.readFileSync(full, "utf8"));
}

app.get("/llms.txt", (_req: Request, res: Response) => {
  sendStaticFile(res, "llms.txt", "text/plain");
});
app.get("/openapi.yaml", (_req: Request, res: Response) => {
  sendStaticFile(res, "openapi.yaml", "text/yaml");
});
app.get("/connectors/muse.md", (_req: Request, res: Response) => {
  sendStaticFile(res, "connectors/muse.md", "text/markdown");
});

/**
 * GET / - Landing page
 */
app.get("/", (_req: Request, res: Response) => {
  const appId = TEE_INFO.app_id;
  const composeHash = TEE_INFO.compose_hash || "Loading...";
  const cluster = process.env.PHALA_CLUSTER || "prod9";
  const nodeUrl = `https://${appId}-8090.dstack-pha-${cluster}.phala.network/`;
  const heliusRpcUrl = process.env.HELIUS_RPC_URL || "";
  const baseRpcUrl = process.env.BASE_RPC_URL || "";

  const html = renderLandingPage({
    version: VERSION,
    teeType: TEE_TYPE,
    paymentWallet: PAYMENT_WALLET,
    paymentWalletBase: PAYMENT_WALLET_BASE,
    paymentWalletRobinhood: PAYMENT_WALLET_ROBINHOOD,
    heliusRpcUrl,
    baseRpcUrl,
    robinhoodRpcUrl:
      process.env.ROBINHOOD_RPC_URL ||
      "https://rpc.mainnet.chain.robinhood.com",
    facilitatorUrl: "https://facilitator.payai.network",
    supportedNetworks: SUPPORTED_NETWORKS,
    arweaveEnabled: ARWEAVE_ENABLED,
    appId,
    composeHash,
    nodeUrl,
    environment: isProductionEnvironment()
      ? "production"
      : process.env.APP_ENVIRONMENT ||
        process.env.ENVIRONMENT ||
        process.env.NODE_ENV ||
        "development",
    reownProjectId:
      process.env.REOWN_PROJECT_ID ||
      process.env.VITE_REOWN_PROJECT_ID ||
      "",
  });

  res.setHeader("Cache-Control", "no-store");
  res.type("html").send(html);
});

/**
 * GET /v1/attestation - Public verification data
 * Returns attestation info for independent verification
 */
app.get("/v1/attestation", async (_req: Request, res: Response) => {
  try {
    const dstack = getDstackClient();

    if (!dstack) {
      res.json({
        tee_type: TEE_TYPE,
        verified: false,
        error: "TEE hardware not available (simulation mode)",
        verification_url: null,
      });
      return;
    }

    // Get fresh attestation quote for verification
    const challenge = buildAttestationChallenge(_req.query?.nonce);
    const quote = await dstack.getQuote(challenge.reportData);

    if (!quote || !quote.quote) {
      res.status(500).json({ error: "Failed to generate attestation" });
      return;
    }

    applyDstackEventLog(quote.event_log);

    res.json({
      tee_type: TEE_TYPE,
      verified: true,
      app_id: TEE_INFO.app_id,
      compose_hash: TEE_INFO.compose_hash,
      instance_id: TEE_INFO.instance_id,
      quote_hex: quote.quote,
      event_log: quote.event_log,
      nonce: challenge.nonce,
      report_data_hex: challenge.reportDataHex,
      verification: {
        phala_cloud_api: PHALA_ATTESTATION_VERIFY_URL,
        phala_dashboard: `https://cloud.phala.network/dashboard/cvms/${TEE_INFO.app_id}`,
        instructions:
          "POST the quote_hex and report_data_hex to /v1/verify or use /v1/attestation/status for a verified display payload",
      },
      source_code: {
        repository: "https://github.com/mysterygift/mystery-gift",
        path: "services/verifiable-randomness-service/worker",
      },
    });
  } catch (error) {
    console.error("[TEE] Attestation info error:", error);
    res.status(500).json({ error: "Failed to get attestation info" });
  }
});

/**
 * GET /v1/attestation/status - Fresh quote plus server-side verification
 * Used by the landing page for the always-visible TEE verification badge.
 */
app.get("/v1/attestation/status", async (req: Request, res: Response) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const status = await getLiveAttestationStatus(req.query?.nonce);
    res.json(status);
  } catch (error) {
    console.error("[TEE] Attestation status error:", error);
    res.status(500).json({
      status: "failed",
      verified: false,
      valid: false,
      checked_at: new Date().toISOString(),
      tee_type: TEE_TYPE,
      error:
        error instanceof Error
          ? error.message
          : "Failed to verify attestation status",
      checks: {
        confidential_hardware: "failed",
        verified_software: "unknown",
        fresh_quote: "failed",
      },
    });
  }
});

/**
 * POST /v1/verify - Verify an attestation quote
 * Uses Phala Cloud's centralized verification API
 */
app.post("/v1/verify", async (req: Request, res: Response) => {
  try {
    const { attestation, quote_hex, expected_report_data_hex } = req.body;

    let quoteToVerify: string | undefined;

    // Accept either base64-encoded attestation or raw hex quote
    if (attestation) {
      try {
        const decoded = JSON.parse(
          Buffer.from(attestation, "base64").toString(),
        );
        if (decoded.type === "mock-tee-attestation") {
          res.json({
            valid: false,
            error: "Mock attestation cannot be verified",
            tee_type: "simulation",
          });
          return;
        }
        quoteToVerify = decoded.quote;
      } catch {
        res.status(400).json({ error: "Invalid attestation format" });
        return;
      }
    } else if (quote_hex) {
      quoteToVerify = quote_hex;
    }

    if (!quoteToVerify) {
      res
        .status(400)
        .json({ error: "Missing attestation or quote_hex parameter" });
      return;
    }

    const verification = await verifyQuoteHex(
      quoteToVerify,
      expected_report_data_hex,
    );

    res.json({
      valid: verification.valid,
      hardware_verified: verification.hardwareVerified,
      fresh_quote:
        expected_report_data_hex === undefined
          ? null
          : verification.freshnessVerified === true,
      quote_report_data: verification.reportData,
      verification_result: verification.result,
      verified_by: "Phala Cloud Attestation API",
      verified_at: new Date().toISOString(),
    });
  } catch (error) {
    console.error("[TEE] Verification error:", error);
    res.status(500).json({
      valid: false,
      error: error instanceof Error ? error.message : "Verification failed",
    });
  }
});

/**
 * Shared page template for static pages (Terms, Privacy)
 */
function renderStaticPage(title: string, content: string): string {
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} | MYSTERY GIFT</title>
  
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Sometype+Mono:ital,wght@0,400;0,500;0,600;0,700;1,400&display=swap" rel="stylesheet">
  
  <style>
    :root {
      --bg: #09090b;
      --panel-bg: rgba(20, 20, 23, 0.85);
      --panel-border: rgba(255, 255, 255, 0.08);
      --text-main: #FAFAFA;
      --text-muted: #A1A1AA;
      --accent: #FF4D00;
      --font: 'Sometype Mono', monospace;
    }

    * { margin: 0; padding: 0; box-sizing: border-box; }

    body {
      font-family: var(--font);
      background-color: var(--bg);
      color: var(--text-main);
      min-height: 100vh;
      /* Question Mark Texture */
      background-image: url("data:image/svg+xml,%3Csvg width='400' height='400' viewBox='0 0 400 400' xmlns='http://www.w3.org/2000/svg'%3E%3Cstyle%3Etext { font-family: monospace; fill: %23ffffff; opacity: 0.02; font-weight: bold; user-select: none; }%3C/style%3E%3Ctext x='50' y='80' font-size='120' transform='rotate(15 50,80)'%3E?%3C/text%3E%3Ctext x='300' y='150' font-size='80' transform='rotate(-20 300,150)'%3E?%3C/text%3E%3Ctext x='150' y='300' font-size='160' transform='rotate(10 150,300)'%3E?%3C/text%3E%3Ctext x='350' y='350' font-size='60' transform='rotate(30 350,350)'%3E?%3C/text%3E%3Ctext x='100' y='200' font-size='40' opacity='0.04' transform='rotate(-45 100,200)'%3E?%3C/text%3E%3Ctext x='250' y='50' font-size='90' transform='rotate(5 250,50)'%3E?%3C/text%3E%3Ctext x='20' y='380' font-size='70' transform='rotate(-15 20,380)'%3E?%3C/text%3E%3C/svg%3E");
    }

    .container {
      max-width: 800px;
      margin: 0 auto;
      padding: 3rem 2rem;
    }

    .back-link {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      color: var(--text-muted);
      text-decoration: none;
      font-size: 0.85rem;
      margin-bottom: 2rem;
      transition: color 0.2s;
    }

    .back-link:hover {
      color: var(--accent);
    }

    .content-card {
      background: var(--panel-bg);
      border: 1px solid var(--panel-border);
      border-radius: 12px;
      padding: 2.5rem;
      backdrop-filter: blur(20px);
      -webkit-backdrop-filter: blur(20px);
    }

    h1 {
      font-size: 2rem;
      font-weight: 700;
      margin-bottom: 0.5rem;
      text-transform: uppercase;
      letter-spacing: -0.02em;
    }

    .subtitle {
      color: var(--accent);
      font-size: 0.85rem;
      font-weight: 600;
      margin-bottom: 2rem;
      text-transform: uppercase;
      letter-spacing: 0.1em;
    }

    h2 {
      font-size: 1.1rem;
      font-weight: 600;
      margin-top: 2rem;
      margin-bottom: 1rem;
      color: var(--text-main);
    }

    p, li {
      font-size: 0.9rem;
      line-height: 1.7;
      color: var(--text-muted);
      margin-bottom: 1rem;
    }

    ul {
      padding-left: 1.5rem;
      margin-bottom: 1rem;
    }

    li {
      margin-bottom: 0.5rem;
    }

    a {
      color: var(--accent);
      text-decoration: none;
    }

    a:hover {
      text-decoration: underline;
    }

    .footer {
      text-align: center;
      padding: 2rem;
      color: var(--text-muted);
      font-size: 0.75rem;
    }

    .footer a {
      color: var(--text-muted);
      margin: 0 0.5rem;
    }
  </style>
</head>
<body>
  <div class="container">
    <a href="/" class="back-link">&larr; Back to Home</a>
    <div class="content-card">
      ${content}
    </div>
  </div>
  <div class="footer">
    &copy; 2026 MYSTERY GIFT &bull; <a href="/terms">Terms</a> &bull; <a href="/privacy">Privacy</a> &bull; <a href="https://x.com/mysterygift_fun" target="_blank">X</a>
  </div>
</body>
</html>
  `;
}

/**
 * GET /changelog - Changelog Page
 */
app.get("/changelog", (_req: Request, res: Response) => {
  const changelogPath = path.join(__dirname, "../CHANGELOG.md");
  let md = "";
  try {
    md = fs.readFileSync(changelogPath, "utf-8");
  } catch (e) {
    md = "Changelog not found.";
  }

  let sections: string[] = [];
  let currentSection = "";
  let preamble = "";
  let inVersion = false;
  let inList = false;
  const lines = md.split("\n");

  for (const line of lines) {
    let l = line.trim();

    // Header Detection
    if (l.startsWith("## ")) {
      // New Version Block
      if (inVersion) {
        if (inList) {
          currentSection += "</ul>\n";
          inList = false;
        }
        sections.push(currentSection);
      } else {
        // End of preamble
        if (inList) {
          preamble += "</ul>\n";
          inList = false;
        }
      }
      inVersion = true;
      currentSection = `<h2>${l.slice(3)}</h2>`;
    }
    // Main Title (Skip or add to preamble)
    else if (l.startsWith("# ")) {
      // Title usually "Changelog", we ignore it or add to preamble
      continue;
    }
    // Content Parsing
    else {
      let htmlLine = "";
      if (!l) {
        if (inList) {
          htmlLine = "</ul>\n";
          inList = false;
        }
      } else if (l.startsWith("### ")) {
        if (inList) {
          htmlLine += "</ul>\n";
          inList = false;
        }
        htmlLine += `<h3>${l.slice(4)}</h3>`;
      } else if (l.startsWith("- ")) {
        if (!inList) {
          htmlLine += "<ul>\n";
          inList = true;
        }
        let text = l.slice(2);
        text = text.replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>");
        text = text.replace(/`([^`]*)`/g, "<code>$1</code>");
        text = text.replace(
          /\[(.*?)\]\((.*?)\)/g,
          '<a href="$2" target="_blank">$1</a>',
        );
        htmlLine += `<li>${text}</li>`;
      } else {
        if (inList) {
          htmlLine += "</ul>\n";
          inList = false;
        }
        htmlLine += `<p>${l}</p>`;
      }

      if (inVersion) currentSection += htmlLine;
      else preamble += htmlLine;
    }
  }

  // Push last section
  if (inList) {
    if (inVersion) currentSection += "</ul>\n";
    else preamble += "</ul>\n";
  }
  if (inVersion) sections.push(currentSection);

  // Reverse Order (Oldest First)
  sections.reverse();

  let content = preamble + sections.join("\n");

  res.type("html").send(renderStaticPage("Changelog", content));
});

/**
 * GET /terms - Terms of Service
 */
app.get("/terms", (_req: Request, res: Response) => {
  const content = `
    <h1>Terms of Service</h1>
    <div class="subtitle">Last Updated: January 2026</div>
    
    <h2>1. Acceptance of Terms</h2>
    <p>By accessing or using the Mystery Gift TEE Randomness Service ("Service"), you agree to be bound by these Terms of Service. If you do not agree to these terms, do not use the Service.</p>
    
    <h2>2. Description of Service</h2>
    <p>Mystery Gift provides a verifiable randomness service running inside an Intel TDX Trusted Execution Environment (TEE). The Service generates cryptographically secure random numbers with remote attestation proofs.</p>
    
    <h2>3. Payment Terms</h2>
    <p>The Service operates on a pay-per-request model using the x402 protocol:</p>
    <ul>
      <li>Standard rate: $0.01 USD per request</li>
      <li>Payments accepted in USDC on Solana/Base, and USDG on Robinhood Chain when enabled</li>
      <li>All payments are final and non-refundable</li>
      <li>All requests require $0.01 USDC payment via x402 protocol</li>
    </ul>
    
    <h2>4. Permitted Use</h2>
    <p>You may use the Service for:</p>
    <ul>
      <li>NFT mints and digital collectibles</li>
      <li>Gaming and lottery applications</li>
      <li>Fair selection and raffle systems</li>
      <li>Any lawful purpose requiring verifiable randomness</li>
    </ul>
    
    <h2>5. Prohibited Use</h2>
    <p>You may not use the Service for:</p>
    <ul>
      <li>Any illegal gambling activities in your jurisdiction</li>
      <li>Fraudulent or deceptive practices</li>
      <li>Attempting to compromise or exploit the TEE environment</li>
      <li>Denial of service attacks or abuse</li>
    </ul>
    
    <h2>6. Disclaimer of Warranties</h2>
    <p>THE SERVICE IS PROVIDED "AS IS" WITHOUT WARRANTIES OF ANY KIND. We do not guarantee uninterrupted service availability. While the TEE provides hardware-level security guarantees, we make no warranty regarding fitness for any particular purpose.</p>
    
    <h2>7. Limitation of Liability</h2>
    <p>IN NO EVENT SHALL MYSTERY GIFT BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, OR CONSEQUENTIAL DAMAGES ARISING FROM USE OF THE SERVICE.</p>
    
    <h2>8. Changes to Terms</h2>
    <p>We reserve the right to modify these terms at any time. Continued use of the Service after changes constitutes acceptance of the new terms.</p>
    
    <h2>9. Contact</h2>
    <p>For questions about these Terms, contact us on <a href="https://x.com/mysterygift_fun" target="_blank">X</a>.</p>
  `;

  res.type("html").send(renderStaticPage("Terms of Service", content));
});

/**
 * GET /privacy - Privacy Policy
 */
app.get("/privacy", (_req: Request, res: Response) => {
  const content = `
    <h1>Privacy Policy</h1>
    <div class="subtitle">Last Updated: January 2026</div>
    
    <h2>1. Information We Collect</h2>
    <p>When you use the Mystery Gift TEE Randomness Service, we may collect:</p>
    <ul>
      <li><strong>Wallet Addresses:</strong> Public Solana wallet addresses used for payments</li>
      <li><strong>Transaction Data:</strong> Payment transaction signatures for verification</li>
      <li><strong>Request Metadata:</strong> Timestamps, request types, and attestation data</li>
      <li><strong>Technical Data:</strong> IP addresses and request headers for security purposes</li>
    </ul>
    
    <h2>2. How We Use Information</h2>
    <p>We use collected information to:</p>
    <ul>
      <li>Process and verify payments</li>
      <li>Prevent fraud and replay attacks</li>
      <li>Generate usage statistics (anonymized)</li>
      <li>Improve and maintain the Service</li>
    </ul>
    
    <h2>3. TEE Security</h2>
    <p>All randomness generation occurs within an Intel TDX Trusted Execution Environment. This means:</p>
    <ul>
      <li>Random seeds are generated in hardware-isolated memory</li>
      <li>Even service operators cannot access or predict random values</li>
      <li>Remote attestation proves the integrity of the execution environment</li>
    </ul>
    
    <h2>4. Data Retention</h2>
    <p>We retain:</p>
    <ul>
      <li>Payment validity: up to 1 hour on EVM; about 60–90 seconds on Solana</li>
      <li>Usage statistics: Aggregated and anonymized, retained indefinitely</li>
      <li>Error logs: 30 days for debugging purposes</li>
    </ul>
    
    <h2>5. Data Sharing</h2>
    <p>We do not sell or share your personal information with third parties, except:</p>
    <ul>
      <li>When required by law</li>
      <li>To prevent fraud or security threats</li>
      <li>Anonymized, aggregated statistics may be shared publicly</li>
    </ul>
    
    <h2>6. Blockchain Transparency</h2>
    <p>Please note that Solana blockchain transactions are public. Wallet addresses and transaction data are visible on the public blockchain regardless of our privacy practices.</p>
    
    <h2>7. Your Rights</h2>
    <p>You have the right to:</p>
    <ul>
      <li>Access information we hold about your wallet address</li>
      <li>Request deletion of non-essential data</li>
      <li>Opt out of non-essential data collection</li>
    </ul>
    
    <h2>8. Changes to Policy</h2>
    <p>We may update this Privacy Policy periodically. Changes will be posted on this page with an updated revision date.</p>
    
    <h2>9. Contact</h2>
    <p>For privacy-related inquiries, contact us on <a href="https://x.com/mysterygift_fun" target="_blank">X</a>.</p>
  `;

  res.type("html").send(renderStaticPage("Privacy Policy", content));
});

/**
 * Helper to interact with TEE hardware for attestation via dStack SDK
 */
async function generateAttestation(
  seed: string,
  requestHash: string,
): Promise<string> {
  // Combine seed and request hash to prevent replay attacks
  const reportData = crypto
    .createHash("sha256")
    .update(seed)
    .update(requestHash || "")
    .digest();

  try {
    // Use dStack SDK to get quote
    const dstack = getDstackClient();
    if (!dstack) throw new Error("dStack client not initialized");

    // Pass the raw Buffer (32 bytes) directly to the SDK
    // The SDK handles sending this as the report_data for the quote
    const quote = await dstack.getQuote(reportData);

    if (quote && quote.quote) {
      applyDstackEventLog(quote.event_log);

      // Wrap the real quote in a JSON object to match the server's expected format
      // and provide additional verification data (event log, etc.)
      return Buffer.from(
        JSON.stringify({
          type: "tdx-attestation",
          quote: quote.quote,
          event_log: quote.event_log,
          algorithm: "sha256",
          provider: "phala-dstack",
        }),
      ).toString("base64");
    } else {
      throw new Error("Invalid quote response from SDK");
    }
  } catch (error) {
    console.warn(
      "[TEE] Attestation failed, falling back to simulation:",
      error,
    );

    // In production, refuse to serve mock attestations
    if (isProductionEnvironment()) {
      console.error(
        "[TEE] CRITICAL: TEE attestation failed in production — refusing to serve mock",
      );
      throw new Error("TEE attestation unavailable in production");
    }

    // Fallback for development/simulation mode only
    return Buffer.from(
      JSON.stringify({
        type: "mock-tee-attestation",
        report_data: reportData.toString("hex"),
        timestamp: Date.now(),
        warning: "No TEE hardware detected - simulation mode",
      }),
    ).toString("base64");
  }
}

async function refreshTeeInfoFromQuote(dstack: DstackClient): Promise<void> {
  try {
    const reportData = crypto
      .createHash("sha256")
      .update("mystery-gift-rng-startup-identity")
      .digest();
    const quote = await Promise.race([
      dstack.getQuote(reportData),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);

    if (quote?.event_log) {
      applyDstackEventLog(quote.event_log);
      console.log("[TEE] TEE identity loaded from dStack event log", {
        app_id: TEE_INFO.app_id,
        compose_hash: TEE_INFO.compose_hash,
        instance_id: TEE_INFO.instance_id,
      });
    }
  } catch (error) {
    console.warn("[TEE] Unable to pre-load TEE identity:", error);
  }
}

// Start server
async function start() {
  // Global error handler for uncaught exceptions
  process.on("uncaughtException", (err) => {
    console.error("[TEE] Uncaught Exception:", err);
  });

  process.on("unhandledRejection", (reason, promise) => {
    console.error("[TEE] Unhandled Rejection at:", promise, "reason:", reason);
  });

  // Try to detect TEE type via SDK info
  const dstack = getDstackClient();
  if (dstack) {
    try {
      // SDK doesn't have explicit "detect" but getting info should work
      const info = await dstack.info().catch(() => null);
      if (info) {
        TEE_TYPE = "tdx";
        console.log("[TEE] dStack detected, running in TDX mode");
        await refreshTeeInfoFromQuote(dstack);
      } else {
        console.log("[TEE] dStack not detected, running in simulation mode");
      }
    } catch (e) {
      console.log("[TEE] Error checking dStack status:", e);
    }
  }

  // Initialize commitment keypair for Arweave uploads
  if (ARWEAVE_ENABLED) {
    const kp = await getCommitmentKeypair();
    if (kp) {
      console.log(
        `[TEE] Arweave proofs enabled, key: ${kp.publicKey.toBase58()}`,
      );
    } else {
      console.warn(
        "[TEE] Arweave proofs enabled but keypair derivation failed",
      );
    }
  } else {
    console.log("[TEE] Arweave proofs disabled via ARWEAVE_ENABLED=false");
  }

  // CRITICAL: Warn loudly if running in simulation mode in production
  if (TEE_TYPE === "simulation" && isProductionEnvironment()) {
    console.error("=".repeat(80));
    console.error(
      "[TEE] CRITICAL WARNING: Running in SIMULATION mode in PRODUCTION",
    );
    console.error(
      "[TEE] Attestations will be REFUSED. TEE hardware is required for production.",
    );
    console.error("=".repeat(80));
  }

  // Determine static path based on environment
  // Production: /app/static (Docker volume)
  // Local dev: ./static (relative to project root)
  let staticPath = "/app/static";
  if (!fs.existsSync(staticPath)) {
    staticPath = path.join(__dirname, "..", "static");
    if (!fs.existsSync(staticPath)) {
      staticPath = path.join(process.cwd(), "static");
    }
  }
  console.log(`[TEE] Serving static from: ${staticPath}`);

  if (fs.existsSync(staticPath)) {
    app.use("/assets", express.static(staticPath));
    app.use("/static", express.static(staticPath));
    app.use(express.static(staticPath));
  }

  // Also try /app/dist as fallback
  const distPath = "/app/dist";
  if (fs.existsSync(distPath)) {
    app.use(express.static(distPath));
  }

  // Explicit route for landing-client.js - handles both local dev and production
  app.get("/landing-client.js", (req, res) => {
    // Check multiple possible locations
    const possiblePaths = [
      path.join(__dirname, "..", "static", "landing-client.js"),
      path.join(process.cwd(), "static", "landing-client.js"),
      path.join(staticPath, "landing-client.js"),
      "/app/static/landing-client.js",
      "/app/dist/landing-client.js",
    ];

    let filePath = null;
    for (const p of possiblePaths) {
      if (fs.existsSync(p)) {
        filePath = p;
        break;
      }
    }

    if (filePath) {
      console.log(`[TEE] Serving landing-client.js from: ${filePath}`);
      res.setHeader("Content-Type", "application/javascript");
      res.setHeader("Cache-Control", "no-store");
      res.send(fs.readFileSync(filePath, "utf-8"));
    } else {
      console.error(
        `[TEE] landing-client.js not found. Searched: ${possiblePaths.join(", ")}`,
      );
      res.status(404).send("Not found");
    }
  });

  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`[TEE] Randomness Worker v2.8 running on port ${PORT}`);
    console.log(`[TEE] Environment: ${TEE_TYPE.toUpperCase()}`);
  });

  // Graceful shutdown
  const shutdown = () => {
    console.log("[TEE] Shutting down...");
    server.close(() => {
      console.log("[TEE] Server closed");
      process.exit(0);
    });
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

start();

export { app };

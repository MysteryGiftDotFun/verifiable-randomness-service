import { createHash } from "node:crypto";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import {
  isEIP3009Payload,
  isPermit2Payload,
  type ExactEvmPayloadV2,
} from "@x402/evm";
import { decodeTransactionFromPayload, transactionMessageHash } from "@x402/svm";

/**
 * Called after the x402 middleware verifies the exact payment. Keep this format
 * aligned across the independently deployed TCG and RNG services.
 */
export function exactPaymentIdentity(encoded: string): string {
  const digest = (parts: string[]) =>
    createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  try {
    const { accepted, payload } = decodePaymentSignatureHeader(encoded);
    if (accepted.scheme === "exact" && accepted.network.startsWith("eip155:")) {
      const evm = payload as ExactEvmPayloadV2;
      if (isPermit2Payload(evm)) {
        const { from, nonce } = evm.permit2Authorization;
        return digest([
          "permit2",
          accepted.network,
          from.toLowerCase(),
          BigInt(nonce).toString(),
        ]);
      }
      if (isEIP3009Payload(evm)) {
        const { from, nonce } = evm.authorization;
        return digest([
          "eip3009",
          accepted.network,
          accepted.asset.toLowerCase(),
          from.toLowerCase(),
          BigInt(nonce).toString(),
        ]);
      }
    }
    if (
      accepted.scheme === "exact" &&
      accepted.network.startsWith("solana:") &&
      typeof payload.transaction === "string"
    ) {
      const transaction = decodeTransactionFromPayload({ transaction: payload.transaction });
      return digest(["solana", accepted.network, transactionMessageHash(transaction)]);
    }
  } catch {
    // Older proofs retain their encoded-header replay identity.
  }
  return createHash("sha256").update(encoded).digest("hex");
}

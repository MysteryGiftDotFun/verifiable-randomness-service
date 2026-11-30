import { createHash, createHmac, randomBytes } from "node:crypto";

const VERSION = "hmac-sha256-v1";
const UINT32_RANGE = 2 ** 32;

export function createDrawProof(
  operation: "shuffle" | "winners" | "dice",
  input: unknown[],
  challenge: string,
) {
  const requestHash = createHash("sha256")
    .update(JSON.stringify([VERSION, operation, input, challenge]))
    .digest("hex");
  const seed = randomBytes(32);
  const context = Buffer.alloc(36);
  context.write(requestHash, 0, "hex");
  let counter = 0;
  let block = Buffer.alloc(0);
  let offset = 0;

  function below(bound: number): number {
    const limit = UINT32_RANGE - (UINT32_RANGE % bound);
    for (;;) {
      if (offset === block.length) {
        context.writeUInt32BE(counter++, 32);
        block = createHmac("sha256", seed).update(context).digest();
        offset = 0;
      }
      const value = block.readUInt32BE(offset);
      offset += 4;
      if (value < limit) return value % bound;
    }
  }

  return {
    seed: seed.toString("hex"),
    proof: { version: VERSION, request_hash: requestHash },
    below,
  };
}

export function computeRequestHash(
  operation: "shuffle" | "winners" | "dice",
  input: unknown[],
  challenge: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify([VERSION, operation, input, challenge]))
    .digest("hex");
}

export function verifyRequestHash(
  operation: "shuffle" | "winners" | "dice",
  input: unknown[],
  challenge: string,
  requestHash: string,
): boolean {
  return computeRequestHash(operation, input, challenge) === requestHash;
}

import { pinProblem } from "@orrn/auth/pin";
import { z } from "zod";

import { TRPCMetaError } from "./errorMeta";

export const pinInput = z.string().max(16);

/** The rules for a new PIN, whoever chooses it. `meta.reason` tells the screen which words to show. */
export function assertPinChoice(pin: string) {
  const problem = pinProblem(pin);
  if (problem) throw new TRPCMetaError({ code: "BAD_REQUEST", message: problem === "format" ? "A PIN is 6 digits" : "That PIN is too easy to guess", meta: { reason: "PIN_WEAK" } });
}

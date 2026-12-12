import { z } from "zod";

// Reject uppercase instead of rewriting case-sensitive object keys.
export const uuid = z.uuid().lowercase();
export const trimmedUuid = z.string().trim().pipe(uuid);

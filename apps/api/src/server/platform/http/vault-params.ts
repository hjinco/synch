import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { trimmedUuid } from "../uuid";

export const vaultParams = zValidator("param", z.object({ vaultId: trimmedUuid }));
export const blobParams = zValidator(
  "param",
  z.object({ vaultId: trimmedUuid, blobId: trimmedUuid }),
);

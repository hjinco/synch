import { zValidator } from "@hono/zod-validator";
import { z } from "zod";

const id = z.string().trim().min(1);
export const vaultParams = zValidator("param", z.object({ vaultId: id }));
export const blobParams = zValidator("param", z.object({ vaultId: id, blobId: id }));

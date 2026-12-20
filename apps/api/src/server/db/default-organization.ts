import { asc, eq } from "drizzle-orm";
import type { AppDb } from "./client";
import { member } from "./d1";

export async function readDefaultOrganizationIdForUser(
  db: AppDb,
  userId: string,
): Promise<string | null> {
  const [first] = await db
    .select({ organizationId: member.organizationId })
    .from(member)
    .where(eq(member.userId, userId))
    .orderBy(asc(member.createdAt))
    .limit(1);
  return first?.organizationId ?? null;
}

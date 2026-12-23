export function invitationStatus(invite: { status: string; expiresAt: Date }, now: number) {
  return invite.status === "pending" && invite.expiresAt.getTime() <= now
    ? "expired"
    : invite.status;
}

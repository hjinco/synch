import { signOut } from "./api";
import { localUrl, signIn } from "./navigation";

const resumeKey = "synch.resumeAccountDeletion";
const noticeKey = "synch.accountDeleted";

// The regular sign-in page handles email, social providers and OIDC. Only
// reopen the dialog for the same account and never persist the confirmation.
export async function reauthenticate(userId: string, locale: string, fallback: string) {
  await signOut(fallback);
  signInForDeletion(userId, locale);
}

export function signInForDeletion(userId: string, locale: string) {
  try {
    sessionStorage.setItem(resumeKey, userId);
  } catch {
    // When storage is unavailable the user can reopen the menu after login.
  }
  signIn(locale);
}

function consume(key: string) {
  try {
    const value = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    return value;
  } catch {
    return null;
  }
}

export function resumeDeletion(userId: string) {
  return consume(resumeKey) === userId;
}

export function consumeDeletionNotice() {
  return consume(noticeKey) === "1";
}

export function finishDeletion(userId: string, locale: string) {
  try {
    sessionStorage.setItem(noticeKey, "1");
  } catch {
    // Navigation still completes without the one-time notice.
  }
  try {
    localStorage.removeItem(`synch.organization.${userId}`);
  } catch {
    // The server has already removed all sessions.
  }
  location.replace(localUrl("/signin", locale));
}

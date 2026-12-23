import type { AppDb } from "../db/client";
import { AccountService, createAccountStore } from "../modules/account";
import {
  createSharingStore,
  deliverSharingRefreshes,
  type SharingInvalidator,
} from "../modules/sharing";

export function createAccountService(
  db: AppDb,
  coordinator: SharingInvalidator,
  billingBaseUrl?: string,
) {
  const sharing = createSharingStore(db);
  return new AccountService(
    createAccountStore(db),
    (tasks) => deliverSharingRefreshes(tasks, sharing, coordinator),
    billingBaseUrl,
  );
}

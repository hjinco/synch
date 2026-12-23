import type { AppDb } from "../../../db/client";
import type { SharingStore } from "./contracts";

import { createAccessStore } from "./access";
import { createInvitationsStore } from "./invitations";
import { createKeyRequestsStore } from "./key-requests";
import { createOrganizationsStore } from "./organizations";
import { createRefreshStore } from "./refresh";

export function createSharingStore(db: AppDb) {
  return {
    ...createOrganizationsStore(db),
    ...createAccessStore(db),
    ...createInvitationsStore(db),
    ...createKeyRequestsStore(db),
    ...createRefreshStore(db),
  } satisfies SharingStore;
}

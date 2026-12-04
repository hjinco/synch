import type {
	SyncTokenIssueInput,
	SyncTokenIssueResponse,
} from "./token";

export interface IssueSyncToken {
	issueSyncToken(input: SyncTokenIssueInput): Promise<SyncTokenIssueResponse>;
}

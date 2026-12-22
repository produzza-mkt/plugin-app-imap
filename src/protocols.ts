import type { AppPasswordScope } from "@/lib/api/scopes";
import { imapIsOffered, submissionIsOffered } from "./lib/imap/config";

/** The app password scopes this server really accepts, so nobody can mint a credential nothing answers. */
export function offeredProtocols(): AppPasswordScope[] {
	const protocols: AppPasswordScope[] = [];
	if (imapIsOffered(process.env)) protocols.push("imap");
	if (submissionIsOffered(process.env)) protocols.push("submission");
	return protocols;
}

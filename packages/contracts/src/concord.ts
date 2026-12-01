import * as Schema from "effect/Schema";

export const ConcordStatus = Schema.Struct({
  connection: Schema.Literals(["local", "signing_in", "connected", "reconnect"]),
  listening: Schema.Int,
  reconnecting: Schema.Int,
});
export type ConcordStatus = typeof ConcordStatus.Type;

export const ConcordLogin = Schema.Struct({
  authorizationUrl: Schema.String,
});

export class ConcordOperationError extends Schema.TaggedError<ConcordOperationError>()(
  "ConcordOperationError",
  {
    reason: Schema.Literals([
      "cloud_unavailable",
      "credential_store",
      "login_required",
      "login_in_progress",
    ]),
  },
) {
  override get message() {
    switch (this.reason) {
      case "cloud_unavailable":
        return "Concord Cloud sign-in is unavailable. Try again in a moment.";
      case "credential_store":
        return "Concord Desktop could not access this machine’s credential store.";
      case "login_required":
        return "Sign in to Concord Cloud again.";
      case "login_in_progress":
        return "Concord Cloud sign-in is already in progress.";
    }
  }
}

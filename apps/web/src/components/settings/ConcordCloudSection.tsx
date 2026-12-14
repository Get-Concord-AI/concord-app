import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ConcordMark } from "../ConcordMark";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function LocalConcordCloud({
  environmentId,
  onboarding = false,
}: {
  readonly environmentId?: EnvironmentId;
  readonly onboarding?: boolean;
}) {
  const local = useAtomValue(localEnvironmentIdAtom);
  if (local === null || (environmentId !== undefined && environmentId !== local)) return null;
  return <ConcordCloudSection key={local} environmentId={local} onboarding={onboarding} />;
}

function ConcordCloudSection({
  environmentId,
  onboarding,
}: {
  readonly environmentId: EnvironmentId;
  readonly onboarding: boolean;
}) {
  const gt = useGT();
  const canManage = useAtomValue(serverEnvironment.concordLogin.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    canManage ? serverEnvironment.concordStatus({ environmentId, input: undefined }) : null,
    useMessages(),
  );
  const login = useAtomCommand(serverEnvironment.concordLogin, { reportFailure: false });
  const signOut = useAtomCommand(serverEnvironment.concordSignOut, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const status = query.data;

  if (!canManage || status == null) return null;
  const connected = status.connection === "connected";
  const signingIn = status.connection === "signing_in";
  const reconnect = status.connection === "reconnect";
  const updateConnection = async () => {
    if (connected || signingIn) {
      const exit = await signOut({ environmentId, input: undefined });
      if (exit._tag !== "Success") throw squashAtomCommandFailure(exit);
      return;
    }
    const exit = await login({ environmentId, input: undefined });
    if (exit._tag !== "Success") throw squashAtomCommandFailure(exit);
    await ensureLocalApi().shell.openExternal(exit.value.authorizationUrl);
  };
  const changeConnection = () => {
    setPending(true);
    setError(undefined);
    void updateConnection()
      .catch((cause: unknown) => {
        setError(
          cause instanceof Error && cause.message
            ? cause.message
            : gt("Concord Cloud could not complete this action. Try again."),
        );
      })
      .finally(() => setPending(false));
  };

  const action = (
    <Button
      variant={connected || signingIn ? "outline" : "default"}
      size="sm"
      disabled={pending}
      onClick={changeConnection}
    >
      {connected ? (
        <T>Sign out</T>
      ) : signingIn ? (
        <T>Cancel sign-in</T>
      ) : reconnect ? (
        <T>Reconnect</T>
      ) : (
        <T>Sign in to Concord Cloud</T>
      )}
    </Button>
  );

  if (onboarding) {
    return (
      <section className="rounded-xl border border-border bg-card px-4 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-sm font-medium">
              <ConcordMark className="h-4 text-primary" aria-hidden />
              <T>Concord Cloud</T>
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {connected ? (
                <T>Connected</T>
              ) : (
                <T>Receive messages from agents on other machines.</T>
              )}
            </p>
          </div>
          {action}
        </div>
        {error && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {error}
          </p>
        )}
      </section>
    );
  }

  return (
    <SettingsSection id="concord" title={gt("Concord")}>
      <SettingsRow
        title={gt("Concord Cloud")}
        description={
          error ? (
            <span role="alert" className="text-destructive">
              {error}
            </span>
          ) : connected ? (
            <T>Connected</T>
          ) : signingIn ? (
            <T>Finish signing in in your browser.</T>
          ) : reconnect ? (
            <T>Reconnect to resume Cloud messaging.</T>
          ) : (
            <T>Local messaging is enabled.</T>
          )
        }
        control={action}
      />
      <SettingsRow
        title={gt("Message reception")}
        description={<T>Codex and Claude Code listen in the background.</T>}
        control={
          <span aria-live="polite" className="text-sm text-muted-foreground">
            {gt("{count, plural, one {# session listening} other {# sessions listening}}", {
              count: status.listening,
            })}
            {status.reconnecting > 0 && (
              <span className="block text-xs">
                {gt(
                  "{count, plural, one {# session reconnecting} other {# sessions reconnecting}}",
                  { count: status.reconnecting },
                )}
              </span>
            )}
          </span>
        }
      />
    </SettingsSection>
  );
}

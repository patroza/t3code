import { copyText, openUrl } from "../../platform/native.ts";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState, useRef, useEffect } from "react";
import { msg } from "gt-i18n";
import { useMessages } from "../../i18n/messages.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { githubActionTokenSettings } from "@t3tools/client-runtime/platform";
import { connectionAtomRuntime } from "../../connection/runtime.ts";
import type { SecretRow as Secret, ActionLine as Action } from "./SourceControlScreens.tsx";

const tokenSettingsAtom = connectionAtomRuntime.atom(githubActionTokenSettings);

export function PersonalGitHubToken({
  SecretRow,
  ActionLine,
}: {
  SecretRow: typeof Secret;
  ActionLine: typeof Action;
}) {
  const result = useAtomValue(tokenSettingsAtom);
  const refresh = useAtomRefresh(tokenSettingsAtom);
  const settings = AsyncResult.getOrElse(result, () => null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const m = useMessages();
  const title = m(msg("GitHub PR actions on this device"));
  const help = m(
    msg(
      "Sends your token to the selected server for GitHub.com PR actions and permissions. Background checks use the server account.",
    ),
  );
  const placeholder = m(msg("Saved. Enter a new token to replace it"));
  const error = m(msg("The settings could not be saved."));
  const remove = m(msg("Remove"));
  const saveLabel = m(msg("Save"));
  const empty = m(msg("Personal access token"));
  const login = m(msg("Sign in with GitHub"));
  const cancel = m(msg("Cancel"));
  const verify = m(msg("Copy code and open GitHub"));
  const active = m(msg("GitHub connected"));
  const loginError = m(msg("GitHub sign-in failed. Please try again."));
  const [code, setCode] = useState("");
  const [signing, setSigning] = useState(false);
  const [signInFailed, setSignInFailed] = useState(false);
  const attempt = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      attempt.current?.abort();
    },
    [],
  );
  const cancelLogin = () => {
    attempt.current?.abort();
    setSigning(false);
    setCode("");
  };
  const verifyCode = (value: string) => {
    copyText(value);
    openUrl("https://github.com/login/device");
  };
  const start = async () => {
    if (!settings || (attempt.current && !attempt.current.signal.aborted)) return;
    const controller = new AbortController();
    attempt.current = controller;
    setSigning(true);
    setFailed(false);
    setSignInFailed(false);
    try {
      await settings.signIn((value) => {
        if (!controller.signal.aborted) {
          setCode(value);
          verifyCode(value);
        }
      }, controller.signal);
      if (!controller.signal.aborted) refresh();
    } catch {
      if (!controller.signal.aborted) setSignInFailed(true);
    }
    if (!controller.signal.aborted) cancelLogin();
  };
  const locked = !settings || saving || signing;
  const save = async (value: string) => {
    if (!settings || saving) return;
    setSignInFailed(false);
    setSaving(true);
    setFailed(false);
    try {
      await settings.save(value);
      refresh();
    } catch {
      setFailed(true);
    }
    setSaving(false);
  };
  const description = signInFailed
    ? loginError
    : failed || AsyncResult.isFailure(result)
      ? error
      : help;
  return (
    <GroupedSection title={title} footer={description}>
      {code ? (
        <ActionLine
          icon="arrow.up.right"
          title={verify + " · " + code}
          onPress={() => verifyCode(code)}
        />
      ) : null}
      {signing ? (
        <ActionLine icon="trash" title={cancel} onPress={cancelLogin} />
      ) : settings ? (
        <ActionLine
          icon="person.crop.circle"
          title={settings.connected ? active : login}
          disabled={locked}
          onPress={() => void start()}
        />
      ) : null}
      <SecretRow
        title={empty}
        {...(settings?.saved ? { subtitle: placeholder } : {})}
        placeholder={empty}
        confirmText={saveLabel}
        disabled={locked}
        onEntered={(value) => {
          if (value.trim()) void save(value);
        }}
      />
      {settings?.saved ? (
        <ActionLine
          icon="trash"
          title={remove}
          destructive
          disabled={locked}
          onPress={() => void save("")}
        />
      ) : null}
    </GroupedSection>
  );
}

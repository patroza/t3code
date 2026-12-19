import * as Clipboard from "expo-clipboard";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { githubActionTokenSettings } from "@t3tools/client-runtime/platform";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useAtomValue, useAtomRefresh } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useState, useRef, useEffect } from "react";
import { useGT } from "gt-react-native";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { Button } from "../../components/ui/Button";
import { SettingsSection } from "./components/SettingsSection";

const tokenSettingsAtom = connectionAtomRuntime.atom(githubActionTokenSettings);

export function PersonalGitHubToken() {
  const result = useAtomValue(tokenSettingsAtom);
  const refresh = useAtomRefresh(tokenSettingsAtom);
  const settings = AsyncResult.getOrElse(result, () => null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [draft, setDraft] = useState("");
  const gt = useGT();
  const title = gt`GitHub PR actions on this device`;
  const help = gt`Sends your token to the selected server for GitHub.com PR actions and permissions. Background checks use the server account.`;
  const placeholder = gt`Saved. Enter a new token to replace it`;
  const error = gt`The settings could not be saved.`;
  const remove = gt`Remove`;
  const saveLabel = gt`Save`;
  const empty = gt`Personal access token`;
  const client = gt`GitHub OAuth client ID`;
  const login = gt`Sign in with GitHub`;
  const cancel = gt`Cancel`;
  const verify = gt`Copy code and open GitHub`;
  const active = gt`GitHub connected`;
  const loginError = gt`GitHub sign-in failed. Check the client ID and try again.`;
  const [id, setId] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [signing, setSigning] = useState(false);
  const [signInFailed, setSignInFailed] = useState(false);
  const attempt = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Stop polling GitHub when the settings screen closes.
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
  const start = async (id: string) => {
    if (!settings || !id.trim() || (attempt.current && !attempt.current.signal.aborted)) return;
    const controller = new AbortController();
    attempt.current = controller;
    setSigning(true);
    setFailed(false);
    setSignInFailed(false);
    try {
      await settings.signIn(id, setCode, controller.signal);
      if (!controller.signal.aborted) refresh();
    } catch {
      if (!controller.signal.aborted) setSignInFailed(true);
    }
    if (!controller.signal.aborted) cancelLogin();
  };
  const verifyCode = () => {
    void Clipboard.setStringAsync(code)
      .catch(() => false)
      .then(() => tryOpenExternalUrl("https://github.com/login/device", "provider-auth"));
  };
  const locked = !settings || saving || signing;
  const save = async (value: string) => {
    if (!settings || saving) return;
    setSignInFailed(false);
    setSaving(true);
    setFailed(false);
    try {
      await settings.save(value);
      setDraft("");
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
    <SettingsSection title={title} footer={description}>
      {code ? <Button label={verify + " · " + code} onPress={verifyCode} /> : null}
      {signing ? (
        <Button label={cancel} onPress={cancelLogin} />
      ) : (
        <>
          <SecretTextInput
            accessibilityLabel={client}
            secret={false}
            placeholder={client}
            value={id ?? settings?.clientId ?? ""}
            onChangeText={setId}
            onSubmitEditing={(value) => void start(value)}
            editable={!locked}
          />
          <Button
            label={settings?.clientId ? active : login}
            disabled={locked || !(id ?? settings?.clientId)?.trim()}
            onPress={() => void start(id ?? settings?.clientId ?? "")}
          />
        </>
      )}
      <SecretTextInput
        accessibilityLabel={title}
        placeholder={settings?.saved ? placeholder : empty}
        value={draft}
        onChangeText={setDraft}
        onSubmitEditing={(value) => {
          if (value.trim()) void save(value);
        }}
        editable={!locked}
      />
      <Button
        label={saveLabel}
        disabled={locked || !draft.trim()}
        onPress={() => void save(draft)}
      />
      {settings?.saved ? (
        <Button label={remove} tone="secondary" disabled={locked} onPress={() => void save("")} />
      ) : null}
    </SettingsSection>
  );
}

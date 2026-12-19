import { githubActionTokenSettings } from "@t3tools/client-runtime/platform";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useAtomValue, useAtomRefresh } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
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
  const locked = !settings || saving;
  const save = async (value: string) => {
    if (!settings || saving) return;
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
  const description = failed || AsyncResult.isFailure(result) ? error : help;
  return (
    <SettingsSection title={title} footer={description}>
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

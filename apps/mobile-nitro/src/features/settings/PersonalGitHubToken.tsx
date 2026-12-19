import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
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
  const locked = !settings || saving;
  const save = async (value: string) => {
    if (!settings || saving) return;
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
  const description = failed || AsyncResult.isFailure(result) ? error : help;
  return (
    <GroupedSection title={title} footer={description}>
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

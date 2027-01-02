import { githubActionTokenSettings } from "@t3tools/client-runtime/platform";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useAtomValue, useAtomRefresh } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState } from "react";
import { useGT } from "gt-react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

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
  const save = async (value: string | (() => Promise<void>)) => {
    if (!settings || saving) return;
    setSaving(true);
    setFailed(false);
    try {
      await (typeof value === "string" ? settings.save(value) : value());
      setDraft("");
      refresh();
    } catch {
      setFailed(true);
    }
    setSaving(false);
  };
  const description = failed || AsyncResult.isFailure(result) ? error : help;
  return (
    <>
      <div className="grid gap-2">
        <Label htmlFor="personal-github-token">{title}</Label>
        <p className="text-xs text-muted-foreground">{description}</p>
        {settings?.useCli ? (
          <Button
            size="xs"
            variant="outline"
            disabled={locked || settings.cli}
            onClick={() => {
              if (settings.useCli) void save(settings.useCli);
            }}
          >
            {settings.cli ? gt`Using local GitHub CLI` : gt`Use local GitHub CLI`}
          </Button>
        ) : null}
        <div className="flex items-center gap-2">
          <Input
            id="personal-github-token"
            type="password"
            autoComplete="off"
            disabled={locked}
            placeholder={settings?.saved && !settings.cli ? placeholder : empty}
            value={draft}
            onChange={(event) => setDraft(event.currentTarget.value)}
          />
          {settings?.saved ? (
            <Button size="xs" variant="outline" disabled={locked} onClick={() => void save("")}>
              {remove}
            </Button>
          ) : null}
          <Button size="xs" disabled={locked || !draft.trim()} onClick={() => void save(draft)}>
            {saveLabel}
          </Button>
        </div>
      </div>
      <div className="-mb-3 border-t pt-4 text-sm font-medium">{gt`Server credentials`}</div>
    </>
  );
}

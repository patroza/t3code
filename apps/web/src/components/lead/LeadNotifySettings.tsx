import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { isElectron } from "../../env";
import {
  leadNotify,
  leadNotifyOnAtom,
  setLeadNotifyOn,
  testLeadNotify,
} from "../../state/leadNotifyFork";
import { onlyAppUseAtom, setOnlyAppUse } from "../../state/appUseFork";
import { SettingsRow } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";

/** Mounted in Settings, Notifications. Hidden while no connected server has the feature. */
export function LeadNotifySettings() {
  const gt = useGT();
  const on = useAtomValue(leadNotifyOnAtom);
  const senders = useAtomValue(leadNotify.sendersAtom);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (senders.length === 0) return null;

  const run = async (work: () => Promise<string | null>) => {
    setBusy(true);
    setProblem(null);
    setProblem(await work());
    setBusy(false);
  };
  const blocked = isElectron
    ? gt`Your system did not show it. Allow notifications from T3 Code in its settings. Until then your phone gets them.`
    : gt`Your browser blocks notifications. Allow them for this page and try again. They need HTTPS.`;

  return (
    <>
      <SettingsRow
        title={gt`Notify me when a lead needs me`}
        description={
          <T>
            For questions and approvals under your leads, on the computer you used last. When you
            are away from it, your phone gets them.
          </T>
        }
        status={problem}
        devicePreference
        control={
          <div className="flex items-center gap-2">
            {on ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void run(async () => ((await testLeadNotify()) ? null : blocked))}
              >
                <T>Send a test notification</T>
              </Button>
            ) : null}
            <Switch
              checked={on}
              disabled={busy}
              aria-label={gt`Notify me when a lead needs me`}
              onCheckedChange={(next) =>
                void run(async () => ((await setLeadNotifyOn(next)) === next ? null : blocked))
              }
            />
          </div>
        }
      />
      {isElectron ? <OnlyAppUseSetting disabled={!on} /> : null}
    </>
  );
}

/** Not in a browser, which counts only its own page anyway. */
function OnlyAppUseSetting({ disabled }: { readonly disabled: boolean }) {
  const gt = useGT();
  const on = useAtomValue(onlyAppUseAtom);
  return (
    <SettingsRow
      title={gt`Only count this computer while I use T3 Code`}
      description={
        <T>
          For a shared computer. Games, videos or other people using it won't bring lead
          notifications here.
        </T>
      }
      devicePreference
      control={
        <Switch
          checked={on}
          disabled={disabled}
          aria-label={gt`Only count this computer while I use T3 Code`}
          onCheckedChange={setOnlyAppUse}
        />
      }
    />
  );
}

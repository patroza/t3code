import { msg } from "gt-i18n";
import { useMessages } from "../../i18n/messages.ts";
import { confirmAction } from "../../ui/uikit.ts";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";

export function useAdminMerge(
  pr: PullRequestDetail,
  available: boolean,
  method: string,
  submit: (head: string) => void,
) {
  const id = "admin-merge";
  const head = pr.headSha;
  const enabled = available && pr.viewerPermissions.adminMerge && head;
  const m = useMessages();
  const title = m(msg("Merge as admin"));
  const question = m(msg("Bypass required reviews, checks and the merge queue?"));
  const items = enabled ? [{ id, title, group: "", on: false, disabled: false }] : [];
  const confirm = () => {
    if (enabled)
      void confirmAction({
        title: question,
        message: "#" + pr.number + " · " + method,
        actionTitle: title,
      }).then((ok) => {
        if (ok) submit(head);
      });
  };
  return { id, items, confirm };
}

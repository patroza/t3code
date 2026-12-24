import { useGT } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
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
  const gt = useGT();
  const title = gt`Merge as admin`;
  const question = gt`Bypass required reviews, checks and the merge queue?`;
  const items = enabled ? [{ id, title, image: "exclamationmark.triangle" }] : [];
  const confirm = () => {
    if (enabled)
      Dialog.alert(question, "#" + pr.number + " · " + method, [
        { text: gt`Cancel`, style: "cancel" },
        { text: title, style: "destructive", onPress: () => submit(head) },
      ]);
  };
  return { id, items, confirm };
}

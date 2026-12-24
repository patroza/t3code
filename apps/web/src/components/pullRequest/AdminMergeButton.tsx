import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import { useGT } from "gt-react";
import { readLocalApi } from "~/localApi";
import { Button } from "../ui/button";

export function AdminMergeButton({
  detail,
  method,
  disabled,
  available,
  onConfirm,
}: {
  detail: PullRequestDetail | null;
  method: string;
  disabled: boolean;
  available: boolean;
  onConfirm: () => void;
}) {
  const gt = useGT();
  if (
    !available ||
    !detail?.viewerPermissions.adminMerge ||
    detail.isDraft ||
    detail.state !== "open" ||
    detail.mergeability === "conflicting"
  )
    return null;
  const confirm = async () => {
    if (
      await readLocalApi()?.dialogs.confirm(
        gt`Merge #${{ number: detail.number }} as admin using ${{ method }}? This may bypass required reviews, checks and the merge queue.`,
        { variant: "destructive" },
      )
    )
      onConfirm();
  };
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={disabled}
      onClick={() => void confirm()}
    >{gt`Merge as admin`}</Button>
  );
}

import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import type { MenuItem } from "../../ui/MenuButton.tsx";

/** The long-press menu of an answer on a question card. */
export const cardOptionMenu = (m: MessageResolver): ReadonlyArray<MenuItem> => [
  { id: "copy", title: m(msg("Copy")), group: "", on: false, systemImage: "doc.on.doc" },
];

export const copyCardOption = (label: string, description: string | undefined): void =>
  copyText([label, description].filter(Boolean).join("\n"));

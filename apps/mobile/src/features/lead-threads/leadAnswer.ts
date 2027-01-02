/**
 * Fork: answering a lead's question on its notification. modules/t3-lead-push sends the answer, as
 * this app may be closed and its own sign-ins locked. Here it only gets what it needs for that.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { requireOptionalNativeModule } from "expo";
import * as Notifications from "expo-notifications";
import { getMessages, msg } from "gt-react-native";

import { ANSWER_ACTION_PREFIX } from "./leadPushPath";

interface LeadAnswerModule {
  readonly setTexts: (texts: Record<string, string>) => void;
  readonly putServer: (
    environmentId: string,
    phoneId: string,
    key: string,
    urls: ReadonlyArray<string>,
  ) => boolean;
  readonly removeServer: (environmentId: string) => boolean;
  readonly removeAllServers: () => boolean;
}
/** Null in a build from before it, on Android and on Expo Go. */
const native = requireOptionalNativeModule<LeadAnswerModule>("T3LeadAnswer");

export const canAnswerOnNotification = native !== null;

/** LeadAnswerFork.ts names the same categories, by how many options have a button. */
const MAX_CHOICES = 3;

/**
 * The reply field comes first, because a double tap on an Apple Watch presses the first button.
 * Every button asks for the unlocked device: T3 cannot tell a harmless question from an approval.
 */
export async function registerAnswerButtons(): Promise<void> {
  if (native === null) return;
  const m = await getMessages();
  native.setTexts({
    unconfirmed: m(
      msg`Could not confirm that your answer arrived: ${{ answer: "{answer}" }}. Answer again, or open the app to check.`,
    ),
    over: m(msg("Not sent: this question was already answered or taken back.")),
    refused: m(
      msg`The server did not take your answer: ${{ answer: "{answer}" }}. Answer again, or open the app.`,
    ),
  });
  const options = { opensAppToForeground: false, isAuthenticationRequired: true };
  for (let choices = 0; choices <= MAX_CHOICES; choices += 1) {
    await Notifications.setNotificationCategoryAsync(`${ANSWER_ACTION_PREFIX}${choices}`, [
      {
        identifier: `${ANSWER_ACTION_PREFIX}reply`,
        buttonTitle: m(msg("Reply")),
        textInput: { submitButtonTitle: m(msg("Send")), placeholder: m(msg("Your answer")) },
        options,
      },
      ...Array.from({ length: choices }, (_, index) => ({
        identifier: `${ANSWER_ACTION_PREFIX}${index + 1}`,
        buttonTitle: m(msg`Option ${{ number: index + 1 }}`),
        options,
      })),
    ]);
  }
}

/** What a server said when it was told of this phone. Without a key it takes no answers. */
export function noteAnswerKey(
  environmentId: EnvironmentId,
  answers: { readonly phoneId: string; readonly key: string } | undefined,
  urls: ReadonlyArray<string>,
): void {
  if (native === null) return;
  const stored =
    answers === undefined
      ? native.removeServer(environmentId)
      : native.putServer(environmentId, answers.phoneId, answers.key, urls);
  if (!stored) console.warn("[lead-push] could not store the key for answers");
}

export const forgetAnswerKeys = (): void => void native?.removeAllServers();

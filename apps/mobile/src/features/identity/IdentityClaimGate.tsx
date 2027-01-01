import { T } from "gt-react-native";
import { useGT as useCopyTranslation } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { filterPeopleForTypeahead } from "@t3tools/client-runtime/state/identity";
import { IDENTITY_CLAIM_TYPEAHEAD_MIN_CHARS, IdentityUsername } from "@t3tools/contracts/identity";
import { useMemo, useState } from "react";
import { ActivityIndicator, Modal, Pressable, TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { identityClaimRequiredEnvironmentIdsAtom, identityEnvironment } from "../../state/identity";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

/** Ask for remotes before the primary environment, showing one claim modal at a time. */
export function IdentityClaimGate() {
  const { environments } = useEnvironments();
  const claimRequiredIds = useAtomValue(identityClaimRequiredEnvironmentIdsAtom);
  const candidates = useMemo(() => {
    const secondary = environments.filter(
      (environment) => environment.entry.target._tag !== "PrimaryConnectionTarget",
    );
    const primary = environments.filter(
      (environment) => environment.entry.target._tag === "PrimaryConnectionTarget",
    );
    return [...secondary, ...primary];
  }, [environments]);

  const promptedId = candidates.find((environment) =>
    claimRequiredIds.includes(environment.environmentId),
  )?.environmentId;

  // One body per environment, so a half-typed name survives a reconnect.
  return candidates.map((environment) => (
    <IdentityClaimGateBody
      key={environment.environmentId}
      environment={environment}
      prompted={environment.environmentId === promptedId}
    />
  ));
}

function IdentityClaimGateBody(props: {
  readonly environment: EnvironmentPresentation;
  readonly prompted: boolean;
}) {
  const translateCopy = useCopyTranslation();

  const environmentId = props.environment.environmentId;
  const target = useMemo(() => ({ environmentId, input: {} as const }), [environmentId]);
  const snapshotQuery = useEnvironmentQuery(identityEnvironment.snapshot(target));
  const claimQuery = useEnvironmentQuery(identityEnvironment.sessionClaim(target));
  const claimCommand = useAtomCommand(identityEnvironment.claim, {
    label: "identity-claim",
    reportFailure: true,
  });
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const suggestions = useMemo(() => {
    if (!snapshotQuery.data) return [];
    return filterPeopleForTypeahead(
      snapshotQuery.data.people,
      query,
      IDENTITY_CLAIM_TYPEAHEAD_MIN_CHARS,
    );
  }, [query, snapshotQuery.data]);

  if (!props.prompted) {
    return null;
  }

  const submit = async (username: string) => {
    const normalized = username.trim().toLowerCase();
    const exact = snapshotQuery.data?.people.find((person) => person.username === normalized);
    if (!exact) {
      setError(translateCopy`Pick a username from the server map.`);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const result = await claimCommand({
        environmentId,
        input: {
          username: IdentityUsername.make(exact.username),
          method: "typeahead",
        },
      });
      // Asking again would close the prompt and lose the error.
      if (result._tag === "Failure") setError(translateCopy`Claim failed`);
      else claimQuery.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : translateCopy`Claim failed`);
    }
    setSubmitting(false);
  };

  const envLabel = props.environment.label.trim() || "this environment";

  return (
    <Modal
      visible
      animationType="fade"
      transparent
      statusBarTranslucent
      testID="identity-claim-gate"
      onRequestClose={() => {
        // Required claim — keep the modal.
      }}
    >
      <View className="flex-1 items-center justify-center bg-backdrop px-5">
        <View className="w-full max-w-md rounded-2xl border border-border bg-card p-5">
          <Text className="text-xs font-semibold tracking-widest text-muted-foreground uppercase">
            <T>Shared environment · </T>
            {envLabel}
          </Text>
          <Text className="mt-2 text-xl font-semibold text-foreground">
            <T>Who are you?</T>
          </Text>
          <Text className="mt-2 text-sm text-muted-foreground">
            {envLabel}
            <T> uses a closed identity map. Type at least</T> {IDENTITY_CLAIM_TYPEAHEAD_MIN_CHARS}
            <T> characters, then choose a map match.</T>
          </Text>
          <TextInput
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            editable={!submitting}
            placeholder={translateCopy`e.g. patroza`}
            placeholderTextColor="#888"
            value={query}
            onChangeText={(value) => {
              setQuery(value);
              setError(null);
            }}
            onSubmitEditing={() => void submit(query)}
            className="mt-4 rounded-lg border border-border bg-background px-3 py-2.5 text-base text-foreground"
            testID="identity-claim-input"
          />
          {suggestions.length > 0 ? (
            <View className="mt-2 max-h-48 overflow-hidden rounded-lg border border-border">
              {suggestions.map((person) => (
                <Pressable
                  key={person.personId}
                  disabled={submitting}
                  onPress={() => {
                    setQuery(person.username);
                    void submit(person.username);
                  }}
                  className="border-b border-border px-3 py-2.5 active:bg-subtle"
                >
                  <Text className="text-base font-medium text-foreground">{person.username}</Text>
                  {person.name ? (
                    <Text className="text-xs text-muted-foreground">{person.name}</Text>
                  ) : null}
                </Pressable>
              ))}
            </View>
          ) : null}
          {error ? <Text className="mt-2 text-sm text-destructive">{error}</Text> : null}
          <Pressable
            disabled={submitting}
            onPress={() => void submit(query)}
            className="mt-4 items-center rounded-lg bg-primary px-4 py-2.5"
          >
            {submitting ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text className="text-base font-semibold text-primary-foreground">
                <T>Save identity</T>
              </Text>
            )}
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

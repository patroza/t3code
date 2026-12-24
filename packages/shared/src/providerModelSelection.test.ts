import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  legacyGrokReplacementSelection,
  parseProviderModelFlags,
  resolveProviderModelSelection,
} from "./providerModelSelection.ts";

const providers = [
  {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    models: [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        shortName: "5.4",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "gpt-5.6",
        name: "GPT-5.6",
        shortName: "5.6",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "gpt-5.5",
        name: "GPT-5.5",
        isCustom: false,
        capabilities: null,
      },
    ],
  },
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    models: [
      {
        slug: "claude-opus-4-6",
        name: "Claude Opus 4.6",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        aliases: ["opus", "opus-5.5", "claude-opus-5.5"],
        isCustom: false,
        capabilities: null,
      },
    ],
  },
  {
    instanceId: ProviderInstanceId.make("grok"),
    driver: ProviderDriverKind.make("grok"),
    enabled: true,
    installed: true,
    models: [
      {
        slug: "grok-build",
        name: "Grok Build",
        isCustom: false,
        capabilities: null,
      },
    ],
  },
  {
    instanceId: ProviderInstanceId.make("cursor"),
    driver: ProviderDriverKind.make("cursor"),
    enabled: true,
    installed: true,
    models: [
      {
        slug: "claude-opus-4-6",
        name: "Opus 4.6",
        isCustom: false,
        capabilities: null,
      },
      {
        slug: "composer-2",
        name: "Composer 2",
        isCustom: false,
        capabilities: null,
      },
    ],
  },
];

// Upstream retired the `grok` driver and rebranded Cursor as Grok Build.
const grokBuildProviders = [
  {
    instanceId: ProviderInstanceId.make("opencode"),
    driver: ProviderDriverKind.make("opencode"),
    enabled: true,
    installed: true,
    models: [{ slug: "grok-4.7", name: "Grok 4.7", isCustom: false, capabilities: null }],
  },
  ...providers.map((provider) =>
    provider.instanceId === "grok"
      ? { ...provider, enabled: false }
      : provider.instanceId === "cursor"
        ? {
            ...provider,
            models: [
              ...provider.models,
              { slug: "grok-4.7", name: "Grok 4.7", isCustom: false, capabilities: null },
            ],
          }
        : provider,
  ),
];

const fallbackSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

describe("provider/model message settings", () => {
  it("strips provider and model flags from the agent prompt", () => {
    expect(
      parseProviderModelFlags(
        "--discord --provider claudeAgent investigate --model claude-opus-4-6 now",
      ),
    ).toEqual({
      provider: "claudeAgent",
      model: "claude-opus-4-6",
      discord: true,
      prompt: "investigate now",
    });
  });

  it("resolves a provider-only override to an available model", () => {
    expect(
      resolveProviderModelSelection({
        providers,
        preferredSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
        fallbackSelection,
        overrideInstanceId: "claudeAgent",
      }),
    ).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-4-6",
    });
  });

  it("matches a model-only override to its native provider instead of the sticky default", () => {
    expect(
      resolveProviderModelSelection({
        providers,
        preferredSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-build",
        },
        fallbackSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-build",
        },
        overrideModel: "gpt-5.6",
      }),
    ).toEqual({
      instanceId: "codex",
      model: "gpt-5.6",
    });
  });

  it("prefers the native Claude provider over Cursor for a Claude model-only override", () => {
    expect(
      resolveProviderModelSelection({
        providers,
        preferredSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-build",
        },
        fallbackSelection,
        overrideModel: "claude-opus-4-6",
      }),
    ).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-4-6",
    });
  });

  it("resolves a short model name and keeps prefixed names working", () => {
    expect(
      resolveProviderModelSelection({
        providers,
        preferredSelection: fallbackSelection,
        fallbackSelection,
        overrideModel: "opus-5.5",
      }),
    ).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
    });
    expect(
      resolveProviderModelSelection({
        providers,
        preferredSelection: fallbackSelection,
        fallbackSelection,
        overrideModel: "claude-opus-5.5",
      }),
    ).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
    });
    expect(
      resolveProviderModelSelection({
        providers,
        preferredSelection: fallbackSelection,
        fallbackSelection,
        overrideModel: "claude-opus-5-5",
      }),
    ).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
    });
  });

  it("treats a codex- prefix as optional compatibility spelling", () => {
    expect(
      resolveProviderModelSelection({
        providers,
        preferredSelection: {
          instanceId: ProviderInstanceId.make("grok"),
          model: "grok-build",
        },
        fallbackSelection,
        overrideModel: "codex-gpt-5.5",
      }),
    ).toEqual({
      instanceId: "codex",
      model: "gpt-5.5",
    });
  });

  it("prefers an exact short alias over a fuzzy match on the sticky provider", () => {
    expect(
      resolveProviderModelSelection({
        providers,
        preferredSelection: {
          instanceId: ProviderInstanceId.make("cursor"),
          model: "composer-2",
        },
        fallbackSelection,
        overrideModel: "opus",
      }),
    ).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
    });
  });

  it("canonicalizes a short name when the provider is explicit", () => {
    expect(
      resolveProviderModelSelection({
        providers,
        preferredSelection: fallbackSelection,
        fallbackSelection,
        overrideInstanceId: "claudeAgent",
        overrideModel: "opus-5.5",
      }),
    ).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
    });
  });

  it("returns null instead of the default model when an unknown override is rejected", () => {
    expect(
      resolveProviderModelSelection({
        providers,
        preferredSelection: fallbackSelection,
        fallbackSelection,
        overrideModel: "opus-9",
        rejectUnknownOverride: true,
      }),
    ).toBeNull();
  });

  it("still falls back to the default model when an unknown override is allowed", () => {
    expect(
      resolveProviderModelSelection({
        providers,
        preferredSelection: fallbackSelection,
        fallbackSelection,
        overrideModel: "opus-9",
      }),
    ).toEqual({
      instanceId: "codex",
      model: "gpt-5.4",
    });
  });

  it("keeps the sticky provider when the model-only override is available there", () => {
    expect(
      resolveProviderModelSelection({
        providers,
        preferredSelection: {
          instanceId: ProviderInstanceId.make("cursor"),
          model: "composer-2",
        },
        fallbackSelection,
        overrideModel: "claude-opus-4-6",
      }),
    ).toEqual({
      instanceId: "cursor",
      model: "claude-opus-4-6",
    });
  });

  it("prefers Grok Build over other catalogs for a grok model-only override", () => {
    expect(
      resolveProviderModelSelection({
        providers: grokBuildProviders,
        preferredSelection: fallbackSelection,
        fallbackSelection,
        overrideModel: "grok-4.7",
      }),
    ).toEqual({ instanceId: "cursor", model: "grok-4.7" });
  });

  it("resolves a --provider grok override to Grok Build unless grok is enabled", () => {
    for (const overrideInstanceId of ["grok", "grok-build"]) {
      expect(
        resolveProviderModelSelection({
          providers: grokBuildProviders,
          preferredSelection: fallbackSelection,
          fallbackSelection,
          overrideInstanceId,
          overrideModel: "grok-4.7",
        }),
      ).toEqual({ instanceId: "cursor", model: "grok-4.7" });
    }
    expect(
      resolveProviderModelSelection({
        providers: grokBuildProviders,
        preferredSelection: fallbackSelection,
        fallbackSelection,
        overrideInstanceId: "grok",
      }),
    ).toEqual({ instanceId: "cursor", model: "claude-opus-4-6" });
    // An enabled instance really named `grok` keeps the override.
    expect(
      resolveProviderModelSelection({
        providers,
        preferredSelection: fallbackSelection,
        fallbackSelection,
        overrideInstanceId: "grok",
      }),
    ).toEqual({ instanceId: "grok", model: "grok-build" });
  });

  it("moves a thread on the retired grok instance to Grok Build", () => {
    expect(
      legacyGrokReplacementSelection(
        { instanceId: ProviderInstanceId.make("grok"), model: "grok-4.7" },
        grokBuildProviders,
      ),
    ).toEqual({ instanceId: "cursor", model: "grok-4.7" });
    expect(
      legacyGrokReplacementSelection(
        { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" },
        grokBuildProviders,
      ),
    ).toEqual({ instanceId: "cursor", model: "claude-opus-4-6" });
    expect(
      legacyGrokReplacementSelection(
        { instanceId: ProviderInstanceId.make("grok"), model: "grok-build" },
        providers,
      ),
    ).toBeUndefined();
    expect(
      legacyGrokReplacementSelection(
        { instanceId: ProviderInstanceId.make("kimi"), model: "kimi-k2" },
        grokBuildProviders,
      ),
    ).toBeUndefined();
  });
});

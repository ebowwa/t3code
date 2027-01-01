import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Hex from "effect/encoding/Hex";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";

const ProviderOptions = Schema.Struct({
  baseURL: Schema.optionalKey(Schema.String),
  apiKey: Schema.optionalKey(Schema.String),
});
const OpenCodeConfig = Schema.Struct({
  provider: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Struct({ options: Schema.optionalKey(ProviderOptions) })),
  ),
});
const decodeConfig = Schema.decodeOption(fromLenientJson(OpenCodeConfig));

const QuotaLimit = Schema.Struct({
  type: Schema.String,
  unit: Schema.Finite,
  percentage: Schema.Finite,
  nextResetTime: Schema.optionalKey(Schema.Finite),
});
const QuotaResponse = Schema.Struct({
  data: Schema.Struct({ limits: Schema.Array(QuotaLimit) }),
});

// Z.AI reports token quotas in hours: unit 3 is the 5-hour window, unit 6 the weekly one.
const ZAI_TOKEN_WINDOWS: ReadonlyMap<
  number,
  {
    readonly id: string;
    readonly kind: ServerProviderUsageWindow["kind"];
    readonly label: string;
    readonly windowDurationMins: number;
  }
> = new Map([
  [3, { id: "zai_session", kind: "session", label: "ZAI session", windowDurationMins: 5 * 60 }],
  [6, { id: "zai_weekly", kind: "weekly", label: "ZAI weekly", windowDurationMins: 7 * 24 * 60 }],
]);

const MAX_INSTANT_MS = 8_640_000_000_000_000;

const readConfigText = Effect.fn("readConfigText")(function* (environment: NodeJS.ProcessEnv) {
  const inline = environment.OPENCODE_CONFIG_CONTENT?.trim();
  if (inline) return inline;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = environment.HOME || environment.USERPROFILE || (yield* HostProcess.HomeDirectory);
  const configHome = environment.XDG_CONFIG_HOME || path.join(home, ".config");
  const candidates: string[] = [];
  if (environment.OPENCODE_CONFIG?.trim()) candidates.push(environment.OPENCODE_CONFIG.trim());
  if (environment.OPENCODE_CONFIG_DIR?.trim()) {
    candidates.push(path.join(environment.OPENCODE_CONFIG_DIR.trim(), "opencode.jsonc"));
    candidates.push(path.join(environment.OPENCODE_CONFIG_DIR.trim(), "opencode.json"));
  }
  candidates.push(path.join(configHome, "opencode", "opencode.jsonc"));
  candidates.push(path.join(configHome, "opencode", "opencode.json"));
  for (const candidate of candidates) {
    const text = yield* fs.readFileString(candidate).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(error),
      }),
    );
    if (text !== undefined) return text;
  }
  return undefined;
});

/** The ZAI coding-plan key an instance's own OpenCode config points at api.z.ai with, if any. */
const findZaiApiKey = (configText: string, environment: NodeJS.ProcessEnv): string | undefined => {
  const config = Option.getOrUndefined(decodeConfig(configText));
  for (const provider of Object.values(config?.provider ?? {})) {
    const baseURL = provider.options?.baseURL?.trim();
    if (!baseURL) continue;
    let origin: string | undefined;
    try {
      origin = new URL(baseURL).origin;
    } catch {
      continue;
    }
    if (origin !== "https://api.z.ai") continue;
    const raw = provider.options?.apiKey?.trim();
    const envName = raw?.match(/^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/)?.[1];
    const key = (envName ? environment[envName]?.trim() : raw) || environment.ZAI_API_KEY?.trim();
    if (key) return key;
  }
  return undefined;
};

/** External OpenCode servers own their credentials; never read the host's account for them. */
export const readZaiUsageLimits = Effect.fn("readZaiUsageLimits")(function* (input: {
  readonly enabled: boolean;
  readonly serverUrl: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const unsupported = makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  const failed = (message: string) =>
    makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message });
  if (!input.enabled || input.serverUrl.trim()) return unsupported;

  return yield* Effect.gen(function* () {
    const configText = yield* readConfigText(input.environment);
    const apiKey =
      configText === undefined ? undefined : findZaiApiKey(configText, input.environment);
    if (!apiKey) return unsupported;

    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.get("https://api.z.ai/api/monitor/usage/quota/limit").pipe(
        HttpClientRequest.bearerToken(apiKey),
      ),
    );
    if (response.status < 200 || response.status >= 300)
      return failed(
        `Z.AI usage request failed (HTTP ${response.status}).${
          response.status === 401 ? " Check the ZAI API key." : ""
        }`,
      );
    const decoded = yield* HttpClientResponse.schemaBodyJson(QuotaResponse)(response).pipe(
      Effect.option,
    );
    if (Option.isNone(decoded)) return failed("T3 Code could not read the Z.AI usage response.");
    const windows: ServerProviderUsageWindow[] = [];
    for (const limit of decoded.value.data.limits) {
      // TIME_LIMIT entries cap concurrency, not spend; they are not usage windows.
      if (limit.type !== "TOKENS_LIMIT") continue;
      const spec = ZAI_TOKEN_WINDOWS.get(limit.unit);
      if (spec === undefined) continue;
      windows.push({
        ...spec,
        usedPercent: clampPercent(limit.percentage),
        ...(limit.nextResetTime === undefined || Math.abs(limit.nextResetTime) > MAX_INSTANT_MS
          ? {}
          : { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(limit.nextResetTime)) }),
      });
    }
    const digest = yield* Digest.Digest;
    // Unkeyed hashes match across environments; random ZAI keys resist offline guessing.
    const credentialFingerprint = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(`zai\0${apiKey}`))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
    return {
      ...makeUsageLimits({ checkedAt, windows }),
      credentialFingerprint,
    };
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.catch((error) =>
      Effect.succeed(
        failed(
          Cause.isTimeoutError(error)
            ? "The Z.AI usage check timed out after 5 seconds."
            : error._tag === "HttpClientError"
              ? "Could not reach Z.AI to read usage."
              : "Could not read the OpenCode configuration.",
        ),
      ),
    ),
  );
});

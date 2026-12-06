import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildJudgeSystemPrompt, buildJudgeUserPayload } from "../prompt.ts";
import { readBoundedResponseText } from "../ratchet.ts";
import type { ConfiguredJudge, JudgeInput, JudgeRunOptions, JudgeRunner, JudgeVerdict } from "../types.ts";

export interface AnthropicWifConfig {
  federationRuleId: string;
  organizationId: string;
  serviceAccountId: string;
  workspaceId?: string;
  identityTokenFile?: string;
  oidcRequestUrl?: string;
  oidcRequestToken?: string;
}

function sanitizeErrorText(raw: string, maxChars = 200): string {
  return raw.replace(/[<>\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxChars);
}

async function formatAnthropicHttpError(
  prefix: string,
  res: Response,
  signal?: AbortSignal
): Promise<string> {
  let detail = "";
  try {
    const raw = await readBoundedResponseText(res, 4096, signal);
    if (raw.trim().length > 0) {
      try {
        const parsed = JSON.parse(raw) as {
          error?: { type?: unknown; message?: unknown } | string;
          error_description?: unknown;
        };
        if (parsed.error && typeof parsed.error === "object") {
          const errType =
            typeof parsed.error.type === "string" ? sanitizeErrorText(parsed.error.type, 64) : "";
          const errMsg =
            typeof parsed.error.message === "string"
              ? sanitizeErrorText(parsed.error.message, 200)
              : "";
          detail = errType && errMsg ? `${errType}: ${errMsg}` : errType || errMsg;
        } else if (typeof parsed.error === "string") {
          const errCode = sanitizeErrorText(parsed.error, 64);
          const errDesc =
            typeof parsed.error_description === "string"
              ? sanitizeErrorText(parsed.error_description, 200)
              : "";
          detail = errCode && errDesc ? `${errCode}: ${errDesc}` : errCode || errDesc;
        } else {
          detail = sanitizeErrorText(raw, 200);
        }
      } catch {
        detail = sanitizeErrorText(raw, 200);
      }
    }
  } catch {
    await res.body?.cancel().catch(() => {});
  }
  return detail ? `${prefix}: HTTP ${res.status} (${detail})` : `${prefix}: HTTP ${res.status}`;
}

/**
 * Acquire a short-lived Anthropic access token (`sk-ant-oat01-...`) via Workload Identity Federation (WIF):
 * 1. Reads a pre-fetched JWT from `ANTHROPIC_IDENTITY_TOKEN_FILE` OR fetches one directly from GitHub Actions'
 *    `ACTIONS_ID_TOKEN_REQUEST_URL` with `audience=https://api.anthropic.com`.
 * 2. Exchanges the OIDC assertion at `POST ${baseUrl}/v1/oauth/token` using `urn:ietf:params:oauth:grant-type:jwt-bearer`.
 */
export async function exchangeAnthropicWifToken(options: {
  baseUrl: string;
  wif: AnthropicWifConfig;
  maxResponseBytes?: number;
  signal?: AbortSignal;
}): Promise<string> {
  const { baseUrl, wif, maxResponseBytes = 32_768, signal } = options;

  let assertion = "";
  if (wif.identityTokenFile) {
    assertion = readFileSync(wif.identityTokenFile, "utf8").trim();
  } else if (wif.oidcRequestUrl && wif.oidcRequestToken) {
    const reqUrl = new URL(wif.oidcRequestUrl);
    reqUrl.searchParams.set("audience", "https://api.anthropic.com");
    const oidcRes = await fetch(reqUrl.toString(), {
      method: "GET",
      signal,
      headers: {
        authorization: `Bearer ${wif.oidcRequestToken}`,
        accept: "application/json",
      },
    });
    if (!oidcRes.ok) {
      await oidcRes.body?.cancel().catch(() => {});
      throw new Error(`GitHub OIDC token request failed: HTTP ${oidcRes.status}`);
    }
    const oidcRaw = await readBoundedResponseText(oidcRes, maxResponseBytes, signal);
    const oidcJson = JSON.parse(oidcRaw) as { value?: unknown };
    if (typeof oidcJson.value !== "string" || oidcJson.value.trim().length === 0) {
      throw new Error("GitHub OIDC response contained no token value");
    }
    assertion = oidcJson.value.trim();
  } else {
    throw new Error(
      "Anthropic WIF requires ANTHROPIC_IDENTITY_TOKEN_FILE or ACTIONS_ID_TOKEN_REQUEST_URL + ACTIONS_ID_TOKEN_REQUEST_TOKEN"
    );
  }

  const payload: Record<string, string> = {
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
    federation_rule_id: wif.federationRuleId,
    organization_id: wif.organizationId,
    service_account_id: wif.serviceAccountId,
  };
  if (wif.workspaceId) {
    payload.workspace_id = wif.workspaceId;
  }

  const tokenRes = await fetch(`${baseUrl}/v1/oauth/token`, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!tokenRes.ok) {
    throw new Error(
      await formatAnthropicHttpError("Anthropic WIF token exchange failed", tokenRes, signal)
    );
  }
  const tokenRaw = await readBoundedResponseText(tokenRes, maxResponseBytes, signal);
  const tokenJson = JSON.parse(tokenRaw) as { access_token?: unknown };
  if (typeof tokenJson.access_token !== "string" || tokenJson.access_token.trim().length === 0) {
    throw new Error("Anthropic WIF exchange returned no access_token");
  }
  return tokenJson.access_token.trim();
}

export function createAnthropicJudge(options?: {
  apiKey?: string;
  authToken?: string;
  wif?: AnthropicWifConfig;
  model?: string;
  baseUrl?: string;
  maxResponseBytes?: number;
}): JudgeRunner & ConfiguredJudge {
  const apiKey = options?.apiKey ?? process.env.ANTHROPIC_API_KEY ?? "";
  const staticBearer = options?.authToken ?? process.env.ANTHROPIC_AUTH_TOKEN ?? "";
  const model = options?.model ?? process.env.ANTHROPIC_MODEL ?? "claude-opus-5-5";
  const baseUrl = (options?.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com").replace(
    /\/+$/,
    ""
  );
  const maxResponseBytes = options?.maxResponseBytes ?? 262_144;

  const resolveWif = (): AnthropicWifConfig | undefined => {
    if (options?.wif) return options.wif;
    const federationRuleId = process.env.ANTHROPIC_FEDERATION_RULE_ID ?? "";
    const organizationId = process.env.ANTHROPIC_ORGANIZATION_ID ?? "";
    const serviceAccountId = process.env.ANTHROPIC_SERVICE_ACCOUNT_ID ?? "";
    if (!federationRuleId || !organizationId || !serviceAccountId) {
      return undefined;
    }
    return {
      federationRuleId,
      organizationId,
      serviceAccountId,
      workspaceId: process.env.ANTHROPIC_WORKSPACE_ID || undefined,
      identityTokenFile: process.env.ANTHROPIC_IDENTITY_TOKEN_FILE || undefined,
      oidcRequestUrl: process.env.ACTIONS_ID_TOKEN_REQUEST_URL || undefined,
      oidcRequestToken: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || undefined,
    };
  };

  const runner: JudgeRunner = async (
    input: JudgeInput,
    runOptions?: JudgeRunOptions
  ): Promise<JudgeVerdict> => {
    const apiVersion = process.env.ANTHROPIC_API_VERSION ?? "2026-10-21";
    const authHeaders: Record<string, string> = {};
    const wif = resolveWif();

    if (apiKey) {
      authHeaders["x-api-key"] = apiKey;
    } else if (staticBearer) {
      authHeaders.authorization = `Bearer ${staticBearer}`;
    } else if (wif) {
      const accessToken = await exchangeAnthropicWifToken({
        baseUrl,
        wif,
        signal: runOptions?.signal,
      });
      authHeaders.authorization = `Bearer ${accessToken}`;
    } else {
      throw new Error(
        "Missing Anthropic credentials (configure Workload Identity Federation env vars or ANTHROPIC_API_KEY)"
      );
    }

    // Anthropic API 2026-10-21 rejects sampling parameters (`temperature`, `top_p`, `top_k`) with HTTP 400,
    // and counts `claude-opus-5-5` adaptive thinking tokens toward `max_tokens`.
    const res = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      signal: runOptions?.signal,
      headers: {
        "content-type": "application/json",
        "anthropic-version": apiVersion,
        ...authHeaders,
      },
      body: JSON.stringify({
        model,
        max_tokens: 8192,
        system: buildJudgeSystemPrompt(
          input.allowedConventionIds,
          input.conventions,
          input.testObligations
        ),
        messages: [{ role: "user", content: buildJudgeUserPayload(input) }],
      }),
    });

    if (!res.ok) {
      throw new Error(await formatAnthropicHttpError("Anthropic", res, runOptions?.signal));
    }
    const wireText = await readBoundedResponseText(res, maxResponseBytes, runOptions?.signal);
    const body = JSON.parse(wireText) as {
      stop_reason?: string | null;
      content?: Array<{ type: string; text?: string }>;
    };
    if (body.stop_reason === "max_tokens") {
      throw new Error("Anthropic response truncated at max_tokens");
    }
    const text = (body.content ?? [])
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n")
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();
    const jsonMatch = /\{[\s\S]*\}/.exec(text);
    if (!jsonMatch) {
      throw new Error(`Anthropic response contained no JSON object (stop_reason=${body.stop_reason ?? "unknown"})`);
    }
    const parsed = JSON.parse(jsonMatch[0]) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Anthropic JSON output was not an object");
    }
    return {
      ...(parsed as unknown as JudgeVerdict),
      provider: "anthropic",
      model,
    };
  };

  return Object.assign(runner, {
    provider: "anthropic",
    model,
    run: runner,
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const raw = readFileSync(0, "utf8");
  const input = JSON.parse(raw) as JudgeInput;
  const judge = createAnthropicJudge({ model: process.argv[2] });
  Promise.resolve(judge(input))
    .then((out) => {
      process.stdout.write((typeof out === "string" ? out : JSON.stringify(out)) + "\n");
    })
    .catch((err: unknown) => {
      process.stderr.write(String(err) + "\n");
      process.exit(1);
    });
}

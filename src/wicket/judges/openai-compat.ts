import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildJudgeSystemPrompt, buildJudgeUserPayload } from "../prompt.ts";
import { readBoundedResponseText } from "../ratchet.ts";
import type { ConfiguredJudge, JudgeInput, JudgeRunOptions, JudgeRunner, JudgeVerdict } from "../types.ts";

/**
 * Provider-agnostic OpenAI-compatible Chat Completions adapter (`fetch`, zero SDK deps, bounded wire bytes).
 * Works with DeepSeek (`https://api.deepseek.com/v1`), OpenAI, OpenRouter, and local Ollama (`http://localhost:11434/v1`).
 */
export function createOpenAiCompatJudge(options?: {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  providerName?: string;
  maxResponseBytes?: number;
}): JudgeRunner & ConfiguredJudge {
  const apiKey = options?.apiKey ?? process.env.OPENAI_API_KEY ?? "";
  const model = options?.model ?? process.env.OPENAI_MODEL ?? "gpt-6.1-terra";
  const baseUrl = (options?.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(
    /\/+$/,
    ""
  );
  const providerName = options?.providerName ?? "openai-compat";
  const maxResponseBytes = options?.maxResponseBytes ?? 65_536;

  const runner: JudgeRunner = async (
    input: JudgeInput,
    runOptions?: JudgeRunOptions
  ): Promise<JudgeVerdict> => {
    const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\b/.test(baseUrl);
    if (!apiKey && !isLocalhost) {
      throw new Error(`Missing API key for ${providerName}`);
    }
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      signal: runOptions?.signal,
      headers,
      body: JSON.stringify({
        model,
        max_tokens: 1024,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: buildJudgeSystemPrompt(
              input.allowedConventionIds,
              input.conventions,
              input.testObligations
            ),
          },
          { role: "user", content: buildJudgeUserPayload(input) },
        ],
      }),
    });

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`${providerName} HTTP ${res.status}`);
    }
    const wireText = await readBoundedResponseText(res, maxResponseBytes, runOptions?.signal);
    const body = JSON.parse(wireText) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = body.choices?.[0]?.message?.content?.trim() ?? "";
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return {
      ...(parsed as unknown as JudgeVerdict),
      provider: providerName,
      model,
    };
  };

  return Object.assign(runner, {
    provider: providerName,
    model,
    run: runner,
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const raw = readFileSync(0, "utf8");
  const input = JSON.parse(raw) as JudgeInput;
  const judge = createOpenAiCompatJudge({ model: process.argv[2] });
  Promise.resolve(judge(input))
    .then((out) => {
      process.stdout.write((typeof out === "string" ? out : JSON.stringify(out)) + "\n");
    })
    .catch((err: unknown) => {
      process.stderr.write(String(err) + "\n");
      process.exit(1);
    });
}

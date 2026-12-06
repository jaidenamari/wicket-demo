import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildJudgeSystemPrompt, buildJudgeUserPayload } from "../prompt.ts";
import type { JudgeInput, JudgeRunner, JudgeVerdict } from "../types.ts";

/**
 * Provider-agnostic OpenAI-compatible Chat Completions adapter (`fetch`, zero SDK deps).
 * Works with OpenAI, OpenRouter, DeepSeek, Gemini OpenAI-compat, and local Ollama (`http://localhost:11434/v1`).
 */
export function createOpenAiCompatJudge(options?: {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  providerName?: string;
}): JudgeRunner {
  const apiKey = options?.apiKey ?? process.env.OPENAI_API_KEY ?? "";
  const model = options?.model ?? process.env.OPENAI_MODEL ?? "gpt-5-mini";
  const baseUrl = (options?.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(
    /\/+$/,
    ""
  );
  const providerName = options?.providerName ?? "openai-compat";

  return async (input: JudgeInput): Promise<JudgeVerdict> => {
    const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\b/.test(baseUrl);
    if (!apiKey && !isLocalhost) {
      throw new Error("Missing OPENAI_API_KEY");
    }
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: buildJudgeSystemPrompt(input.allowedConventionIds) },
          { role: "user", content: buildJudgeUserPayload(input) },
        ],
      }),
    });

    if (!res.ok) {
      throw new Error(`${providerName} HTTP ${res.status}`);
    }
    const body = (await res.json()) as {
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

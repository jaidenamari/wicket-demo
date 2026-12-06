import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildJudgeSystemPrompt, buildJudgeUserPayload } from "../prompt.ts";
import type { JudgeInput, JudgeRunner, JudgeVerdict } from "../types.ts";

export function createAnthropicJudge(options?: {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}): JudgeRunner {
  const apiKey = options?.apiKey ?? process.env.ANTHROPIC_API_KEY ?? "";
  const model = options?.model ?? process.env.ANTHROPIC_MODEL ?? "claude-sonnet-4-5";
  const baseUrl = (options?.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com").replace(
    /\/+$/,
    ""
  );

  return async (input: JudgeInput): Promise<JudgeVerdict> => {
    if (!apiKey) {
      throw new Error("Missing ANTHROPIC_API_KEY");
    }
    const res = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 1024,
        temperature: 0,
        system: buildJudgeSystemPrompt(input.allowedConventionIds),
        messages: [{ role: "user", content: buildJudgeUserPayload(input) }],
      }),
    });

    if (!res.ok) {
      throw new Error(`Anthropic HTTP ${res.status}`);
    }
    const body = (await res.json()) as {
      content?: Array<{ type: string; text?: string }>;
    };
    const text = body.content?.find((c) => c.type === "text")?.text?.trim() ?? "";
    const jsonMatch = /\{[\s\S]*\}/.exec(text);
    if (!jsonMatch) {
      throw new Error("Anthropic response contained no JSON object");
    }
    const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
    return {
      ...(parsed as unknown as JudgeVerdict),
      provider: "anthropic",
      model,
    };
  };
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

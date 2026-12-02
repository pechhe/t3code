# Inferred owner attention

Measures whether the shipped turn-end classifier prompt (`apps/server/src/orchestration-v2/inferredOwnerAttention.ts`) and decision adapter (`apps/server/src/decisions/adapters.ts`) distinguish idle threads waiting on an owner decision/action/go-ahead from completed threads, passive background waits, and optional housekeeping reminders.

## Run

From `evals/`:

```sh
pnpm inferred-owner-attention --out runs/inferred-owner-attention
pnpm inferred-owner-attention --out runs/inferred-owner-attention --samples 1 --case explicit-waiting-on-you
pnpm inferred-owner-attention --provider openrouter --model ~typesafe/jev-latest --out runs/inferred-or
pnpm inferred-owner-attention --out runs/inferred-new --baseline runs/inferred-owner-attention/results.json
```

Default provider is `jev` (`jev-1.14.0` via `https://api.typesafe.ai/v1/systemone`), reading `TYPESAFE_API_KEY` from repo `.env`, the environment, or Bitwarden Secrets Manager (`bws`). Passing `--provider openrouter` or `--provider openai` uses `OPENROUTER_API_KEY` or `OPENAI_API_KEY`. `--model` overrides the model for `--provider openrouter` (direct `jev` and `openai` use their fixed engine models), and `--baseline` requires the same provider and model.

## Cost

12 cases × 3 samples = 36 short classifier calls (~150–300 input tokens each), costing under $0.001 total on Jev.

## Add a case

Add a synthetic, anonymized case (using `acme/app` and `/home/user`) to `cases.ts` whenever a real thread misclassifies an owner decision or raises a false positive on passive housekeeping/waits.

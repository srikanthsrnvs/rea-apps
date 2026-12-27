# Markets in Hermes

The benchmark compares direct tool use with a separate JSON planning step. It runs an installed model locally against the installed Hermes agent. The model used on 18 December 2026 was VisualInference/Qwen4-35B-A3B-MLX-2bit-24GB.

## Setup

Use Node 24.21 or newer, the Python interpreter used by Hermes, and a Python environment with mlx_vlm and the model already cached. Run from the Markets package directory. Set HERMES_ROOT if your checkout differs from ~/.hermes/hermes-agent. The isolated profile sits under the output directory. Use a fresh directory you own. Hermes may bootstrap an environment there. Do not run two tests in the same directory simultaneously.

Start the local model on a free loopback port in a separate terminal.

```sh
HF_HUB_OFFLINE=1 APC_ENABLED=1 APC_MEMORY_MAX_GB=3 APC_MEMORY_RESERVE_GB=4 \
  APC_CHECKPOINT_ENTRIES=5 APC_DISK_MAX_GB=0 "$MLXPY" -m mlx_vlm.server \
  --host 127.0.0.1 --port 18573 --model VisualInference/Qwen4-35B-A3B-MLX-2bit-24GB \
  --prefill-step-size 1024 --max-num-seqs 1 --max-tokens 512
```

Set HERMESPY to the Hermes interpreter, MARKETS_MODEL to override the model and MARKETS_URL to override the local endpoint. The defaults match the command above. Try one read with the actual Markets server.

```sh
OUT="$(mktemp -d)"
"$HERMESPY" -I eval/markets/hermes.py ask "$OUT" "Compare BTC and ETH for the last calendar month."
```

Each question is independent. The CLI shows the validated plan and compact observations. For a renderer, send the original plan to `node bin/markets run --renderer`. It returns full data. The model has no file or display tools. Host confirmation is required before claiming a chart was displayed.

## Reproduce the comparison

```sh
for mode in legacy single six guided plan; do
  "$HERMESPY" -I eval/markets/hermes.py "$mode" "$OUT/$mode.jsonl"
done
HOLDOUT=1 "$HERMESPY" -I eval/markets/hermes.py plan "$OUT/extra.jsonl"
VALIDATION=1 "$HERMESPY" -I eval/markets/hermes.py plan "$OUT/validation.jsonl"
python3 eval/markets/grade.py "$OUT"/{legacy,single,six,guided,plan,extra,validation}.jsonl
```

The local fixture replaces remote data with a fixed receipt after discovery, validation and dispatch. No credentials or account operations are needed. The legacy control exposes all 58 schemas against this fixture only. The other arms cover one merged schema, six focused schemas, the same six with worked examples, and a JSON planner whose validated requests are dispatched through Hermes. The latter sends no tool schemas to the model. Both prompt and tool names are available locally in guide.txt, src/markets-plan.txt and `node bin/markets tools`. The native guide uses the server-qualified names at run time.

Pass one or more case IDs after the output path for a subset. HOLDOUT selects the ten additional prompts used for refinement. VALIDATION selects the ten fresh checks. PLAN_V1 or PLAN_V2 selects an earlier prompt for fixture tests. The first version predates the required BTC guard and uses the original dispatch path. Use the current prompt for new requests.

## Separate live check

```sh
"$HERMESPY" -I eval/markets/hermes.py plan-live "$OUT/public.jsonl" quote history compare book fx snapshot
```

Inspect returned statuses and coverage directly. Live mode uses an allowlist of anonymous reads and a Bitcoin recorder. It does not record fixture traces. Do not run the routing grader on live results. The direct counterpart is `live`.

## Interpretation

Temperature was set to zero, reasoning disabled, with 256 output tokens per generation and four agent iterations. Each prompt used a fresh conversation. Hermes shared one MCP process per run. For direct calls the prompt ended with “For this test, once the requested lookups succeed, say only OK.” Planning used “Return the Markets requests JSON for” and the question. It finishes at dispatch without another answering turn.

The scoring script checks accepted adapter names and required arguments. “Clean” additionally requires the expected call count with no extra attempts or errors. No-lookup cases require an answer and zero calls. Output prose and financial accuracy are outside the rubric. The aggregated flow test requires an across-venue request. A filter for one venue fails that test.

| Interface | Routed out of 20 | Clean | Calls | First input tokens |
| --- | ---: | ---: | ---: | ---: |
| Original 58 | 16 | 8 | 37 | 23,032 |
| One merged | 7 | 4 | 19 | 4,534 |
| Six alone | 6 | 2 | 56 | 5,078 |
| Six with examples | 17 | 10 | 35 | 5,663 |
| Final JSON planner | 20 | 20 | 20 | 1,543 |

One trial per question. First input lengths come from the MLX server's full prompt log, before cached prefixes. Calls count observed attempts including rejections. Malformed model output can fail before dispatch. Hermes paused 23 attempts in the unguided six-tool run after three rejected calls. Native runs and planning have different stopping points, so their times are not equivalent.

The planner retained 20/20 on the primary set through three prompt versions. The first two versions reached 8/10 on the extra set. The final version reached 10/10 after a combined price-and-indicator example, an explicit BTC requirement in plans, and a strict JSON ending. The final prompt also routed 10/10 fresh cases. All six live public checks returned ok. The comparison reported unverified range coverage. Derivatives were evaluated using fixtures. These results describe a single model and setup.

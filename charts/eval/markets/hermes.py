"""Isolated Hermes AIAgent benchmark. Run with the Python interpreter used by Hermes."""

import os, sys, json, shutil, time, subprocess
from pathlib import Path

src = Path(__file__).resolve().parent
if len(sys.argv) < 3 or sys.argv[1] not in (
    "legacy",
    "single",
    "six",
    "guided",
    "plan",
    "live",
    "plan-live",
    "ask",
):
    raise SystemExit(
        'Usage: hermes.py MODE OUTPUT [CASES ...] or hermes.py ask STATE_DIRECTORY "your question"'
    )
mode = sys.argv[1]
asking = mode == "ask"
if asking and (len(sys.argv) != 4 or not sys.argv[3].strip()):
    raise SystemExit("Supply a nonempty question")
out = Path(sys.argv[2]).resolve()
if asking:
    out = out / "interactive.jsonl"
elif out.exists():
    raise SystemExit("Choose a fresh output filename for each run.")
out.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
model = os.getenv("MARKETS_MODEL", "VisualInference/Qwen4-35B-A3B-MLX-2bit-24GB")
url = os.getenv("MARKETS_URL", "http://127.0.0.1:18573/v1")
home = out.parent / "isolated-hermes"
home.mkdir(mode=0o700, exist_ok=True)
os.environ["HERMES_HOME"] = str(home)
sys.path.insert(
    0, str(Path(os.getenv("HERMES_ROOT", Path.home() / ".hermes/hermes-agent")))
)
import hermes_bootstrap

trace = home / "trace.jsonl"
server = "charts" if mode == "legacy" else "markets"
cmd = (
    [str(src.parents[1] / "bin/markets"), "mcp"]
    if asking
    else [str(src / "fixture.mjs"), mode, str(trace)]
    if mode not in ("live", "plan-live")
    else [str(src / "public.mjs")]
)
config = {
    "model": {
        "default": model,
        "provider": "custom",
        "base_url": url,
        "context_length": 65536,
    },
    "memory": {"memory_enabled": False, "user_profile_enabled": False},
    "tools": {"tool_search": {"enabled": "off"}},
    "display": {"streaming": False, "tool_progress": "off"},
    "mcp_servers": {
        server: {
            "command": shutil.which("node"),
            "args": cmd,
            "timeout": 45,
            "supports_parallel_tool_calls": False,
        }
    },
}
(home / "config.yaml").write_text(json.dumps(config))
from tools.mcp_oauth import suppress_interactive_oauth
from tools.mcp_tool_discovery import discover_mcp_tools
from tools.mcp_tool_lifecycle import shutdown_mcp_servers
from run_agent import AIAgent
from openai.resources.chat.completions import Completions

# Map the Hermes disabled setting to the local Qwen4 template's spelling.
create = Completions.create


def measured(self, *args, **kw):
    kw["reasoning_effort"] = "off"
    kw["temperature"] = 0
    kw["extra_body"] = {
        **(kw.get("extra_body") or {}),
        "enable_thinking": False,
        "reasoning_effort": "off",
    }
    return create(self, *args, **kw)


Completions.create = measured

import httpx

send = httpx.Client.send


def observed(self, request, *args, **kw):
    catalog = []
    if request.url.path.endswith("/chat/completions"):
        catalog = json.loads(request.content).get("tools", [])
    if catalog:
        usage.append(
            dict(
                tools=len(catalog),
                schema_bytes=len(
                    json.dumps(
                        catalog, ensure_ascii=False, separators=(",", ":")
                    ).encode()
                ),
            )
        )
        if not out.with_suffix(".tools.json").exists():
            out.with_suffix(".tools.json").write_text(json.dumps(catalog))
    return send(self, request, *args, **kw)


httpx.Client.send = observed
with suppress_interactive_oauth():
    tools = discover_mcp_tools(allowed_mcp_names=[server])
if not asking:
    print(mode, model, len(tools), flush=True)
assert tools
cases = json.loads(
    (
        src
        / (
            "validation.json"
            if os.getenv("VALIDATION")
            else "holdout.json"
            if os.getenv("HOLDOUT")
            else "cases.json"
        )
    ).read_text()
)
guide = (src / "guide.txt").read_text() if mode in ("guided", "live") else None
if guide:
    guide = guide.replace("markets_", "mcp__markets__markets_")
if asking:
    cases = [("ask", sys.argv[3])]
    if os.getenv("PLAN_V1") or os.getenv("PLAN_V2"):
        raise SystemExit("Use the current planner for live queries.")
planning = mode in ("plan", "plan-live", "ask")
if planning:
    from model_tools import handle_function_call

    guide = (
        (src / "plan-v1.txt")
        if os.getenv("PLAN_V1")
        else (src / "plan-v2.txt")
        if os.getenv("PLAN_V2")
        else (src.parents[1] / "src/markets-plan.txt")
    ).read_text()
try:
    for key, prompt in cases:
        if not asking and sys.argv[3:] and key not in sys.argv[3:]:
            continue
        trace.write_text("")
        calls = []
        usage = []

        def on_tool(cid, name, args, result):
            calls.append(
                {
                    "name": name,
                    "args": args,
                    "result": str(result)
                    if asking
                    else str(result)[: 12000 if mode in ("live", "plan-live") else 500],
                }
            )

        agent = AIAgent(
            base_url=url,
            api_key="local-testing",
            provider="custom",
            model=model,
            max_iterations=4,
            enabled_toolsets=[] if planning else ["mcp-" + server],
            quiet_mode=True,
            tool_progress_mode="off",
            skip_context_files=True,
            load_soul_identity=False,
            skip_memory=True,
            skip_background_review=True,
            reasoning_config={"effort": "none", "enabled": False},
            request_overrides={
                "temperature": 0,
                "extra_body": {"enable_thinking": False},
            },
            max_tokens=256,
            tool_complete_callback=on_tool,
            ephemeral_system_prompt=guide,
            run_budget_seconds=180,
        )
        agent._persist_disabled = True
        try:
            start = time.monotonic()
            suffix = (
                " Keep the answer short."
                if mode == "live" or os.getenv("HOLDOUT")
                else " For this test, once the requested lookups succeed, say only OK."
            )
            res = agent.run_conversation(
                user_message=("Return the Markets requests JSON for: " + prompt)
                if planning
                else prompt + suffix
            )
            if planning:
                try:
                    plan = json.loads(res["final_response"])["requests"]
                    if not isinstance(plan, list) or len(plan) > 6:
                        raise ValueError("Expected at most six requests")
                    allowed = [
                        "quote",
                        "history",
                        "scan",
                        "perps",
                        "liquidity",
                        "research",
                    ]
                    if not all(
                        isinstance(t, dict) and t.get("op") in allowed for t in plan
                    ):
                        raise ValueError("Invalid tool")
                    if not os.getenv("PLAN_V1"):
                        checked = subprocess.run(
                            [
                                shutil.which("node"),
                                str(src.parents[1] / "bin/markets"),
                                "check",
                            ],
                            input=res["final_response"],
                            text=True,
                            capture_output=True,
                            timeout=5,
                        )
                        if checked.returncode:
                            raise ValueError(checked.stderr.strip())
                        plan = json.loads(checked.stdout)["requests"]
                    for i, call in enumerate(plan):
                        name = "mcp__markets__markets_" + call["op"]
                        args = {k: v for k, v in call.items() if k != "op"}
                        result = handle_function_call(
                            name,
                            args,
                            tool_call_id="plan_" + str(i),
                            enabled_toolsets=["mcp-markets"],
                        )
                        on_tool(str(i), name, args, result)
                except (ValueError, KeyError, TypeError) as e:
                    res["error"] = str(e)
            if asking:
                if res.get("error"):
                    raise SystemExit(
                        "No valid request plan. " + str(res["error"])[:300]
                    )
                print(json.dumps(json.loads(res["final_response"]), indent=2))
                if not calls:
                    print("No lookup requested or unsupported coverage.")
                for call in calls:
                    try:
                        body = json.loads(call["result"])
                        if isinstance(body, dict) and isinstance(
                            body.get("result"), str
                        ):
                            body = json.loads(body["result"])
                        print(json.dumps(body, indent=2, ensure_ascii=False))
                    except ValueError:
                        print(call["result"])
                continue
            record = dict(
                mode=mode,
                case=key,
                prompt=prompt,
                model=model,
                seconds=round(time.monotonic() - start, 2),
                calls=calls,
                usage=usage,
                routes=[json.loads(x) for x in trace.read_text().splitlines()],
                answer=res.get("final_response", ""),
                error=res.get("error"),
                input_tokens=res.get("input_tokens"),
                api_calls=res.get("api_calls"),
            )
            print(json.dumps(record, default=str), flush=True)
            with out.open("a") as f:
                print(json.dumps(record, default=str), file=f)
        finally:
            agent.release_clients()
finally:
    shutdown_mcp_servers()
    trace.unlink(missing_ok=True)

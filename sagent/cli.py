"""Command line entry points."""

from __future__ import annotations

import json
import threading
import webbrowser
from pathlib import Path

import typer
from rich.console import Console
from rich.table import Table

from .agent.core import Agent, AgentConfig
from .config import load_dotenv, load_settings, user_data_dir
from .council.demo import build_demo
from .council.engine import CouncilEngine
from .council.models import RoomSpec
from .council.validators import validate_room
from .flow.demo import build_demo as build_flow_demo
from .flow.engine import FlowEngine
from .flow.models import FlowSpec
from .flow.validators import validate_flow
from .providers import ProviderError, get_provider
from .providers.mock import MockProvider
from .roles import RoleStore, apply_roles
from .skills import SkillStore
from .tools.builtin import build_default_registry

app = typer.Typer(help="Sagent — a self-hosted personal agent.", no_args_is_help=True)
council_app = typer.Typer(help="Multi-agent meeting room.", no_args_is_help=True)
app.add_typer(council_app, name="council")

flow_app = typer.Typer(help="Pipeline orchestration.", no_args_is_help=True)
app.add_typer(flow_app, name="flow")

console = Console()


@app.callback()
def _bootstrap() -> None:
    """Load .env before any command runs."""
    load_dotenv()


@app.command()
def chat(
    task: str = typer.Argument(..., help="One instruction for the agent."),
    model: str = typer.Option("mock", help="Provider: mock / deepseek / openai / moonshot."),
) -> None:
    """Run a single agent on one task."""
    settings = load_settings()
    settings.ensure_dirs()

    try:
        provider = get_provider(model)
    except (ProviderError, ValueError) as exc:
        console.print(f"[red]{exc}[/red]")
        raise typer.Exit(code=1) from exc

    registry = build_default_registry()
    agent = Agent(
        config=AgentConfig(model=model),
        provider=provider,
        registry=registry,
        workspace=settings.workspace,
        data_dir=settings.sessions_dir,
        skills=SkillStore(user_data_dir() / "skills"),
    )
    result = agent.run(task)

    console.print(result.output)
    console.print(
        f"[dim]turns={result.turns} tool_calls={result.tool_calls} "
        f"tokens={result.tokens_in + result.tokens_out} stop={result.stopped_reason}[/dim]"
    )


@app.command()
def skills() -> None:
    """List skills the agent has learned from past runs."""
    store = SkillStore(user_data_dir() / "skills")
    items = store.all()

    if not items:
        console.print("[dim]还没有积累任何 skill[/dim]")
        return

    table = Table(title="Skills")
    table.add_column("名称")
    table.add_column("适用场景", overflow="fold")
    table.add_column("使用", justify="right")
    table.add_column("创建")
    for item in items:
        table.add_row(item.name, item.when, str(item.uses), item.created)
    console.print(table)


@app.command()
def serve(
    port: int = typer.Option(8765, help="Port for the local web client."),
    open_browser: bool = typer.Option(True, "--open/--no-open", help="Open browser on start."),
) -> None:
    """Start the local web client (browser UI)."""
    import uvicorn

    url = f"http://127.0.0.1:{port}"
    console.print(f"[green]Sagent[/green] 客户端启动中：{url}")
    console.print("[dim]按 Ctrl+C 停止[/dim]")

    if open_browser:
        threading.Timer(1.2, lambda: webbrowser.open(url)).start()

    uvicorn.run("sagent.web.server:app", host="127.0.0.1", port=port, log_level="warning")


def _print_flow(result) -> None:
    table = Table(title=f"工作流 {result.flow_id}")
    table.add_column("节点")
    table.add_column("状态")
    table.add_column("第几次", justify="right")
    table.add_column("判定")

    seen: dict[str, int] = {}
    for run in result.runs:
        seen[run.node_id] = seen.get(run.node_id, 0) + 1
        verdict = run.gate.verdict if run.gate else "-"
        star = "✓" if verdict == "pass" else "✕"
        table.add_row(run.node_id, f"{star} {verdict}", str(seen[run.node_id]), "")

    console.print(table)
    status = {
        "done": "[green]完成[/green]",
        "partial": "[yellow]部分完成[/yellow]",
        "failed": "[red]失败[/red]",
    }.get(str(result.status), str(result.status))
    console.print(
        f"{status}  token {result.tokens}  耗时 {result.elapsed_seconds}s  "
        f"报告 {result.report_path}"
    )


@flow_app.command("demo")
def flow_demo() -> None:
    """Run the scripted pipeline (no model calls, no cost)."""
    settings = load_settings()
    settings.ensure_dirs()

    spec, scripts = build_flow_demo(settings.workspace)
    apply_roles(spec.actors, RoleStore())
    providers = {aid: MockProvider(script=list(items)) for aid, items in scripts.items()}

    def factory(actor):  # noqa: ANN001
        return providers.get(actor.id) or MockProvider()

    engine = FlowEngine(
        spec=spec,
        registry=build_default_registry(),
        provider_factory=factory,
        root=settings.data_dir / "flows",
    )
    _print_flow(engine.run())


@flow_app.command("run")
def flow_run(
    spec_path: Path = typer.Argument(..., help="Path to a flow spec JSON."),
    provider: str = typer.Option("deepseek", help="Provider for every station."),
) -> None:
    """Run a pipeline described by a JSON file."""
    settings = load_settings()
    settings.ensure_dirs()

    data = json.loads(spec_path.read_text(encoding="utf-8"))
    data.setdefault("workspace", str(settings.workspace))
    spec = FlowSpec(**data)

    problems = validate_flow(spec)
    if problems:
        console.print("[red]工作流配置不合法：[/red]")
        for problem in problems:
            console.print(f"  - {problem}")
        raise typer.Exit(code=1)

    try:
        engine = FlowEngine(
            spec=spec,
            registry=build_default_registry(),
            provider_factory=lambda actor: get_provider(provider),
            root=settings.data_dir / "flows",
        )
    except ProviderError as exc:
        console.print(f"[red]{exc}[/red]")
        raise typer.Exit(code=1) from exc

    _print_flow(engine.run())


@flow_app.command("validate")
def flow_validate(spec_path: Path = typer.Argument(...)) -> None:
    """Check a flow spec without running it."""
    data = json.loads(spec_path.read_text(encoding="utf-8"))
    data.setdefault("workspace", str(Path.cwd()))
    problems = validate_flow(FlowSpec(**data))
    if not problems:
        console.print("[green]配置合法[/green]")
        return
    for problem in problems:
        console.print(f"[yellow]- {problem}[/yellow]")


@council_app.command("demo")
def council_demo(
    provider: str = typer.Option("mock", "--provider", help="mock / deepseek / openai / moonshot"),
) -> None:
    """Run the demo room. mock = scripted and free; a real provider costs money."""
    settings = load_settings()
    settings.ensure_dirs()

    spec, scripts = build_demo(settings.workspace)
    apply_roles(spec.seats, RoleStore())

    if provider == "mock":
        # one provider per seat, reused across rounds — otherwise every seat
        # replays its first line and the room looks busier than it is
        providers = {
            seat.id: MockProvider(script=list(scripts.get(seat.id, []))) for seat in spec.seats
        }

        def factory(seat) -> MockProvider:
            return providers[seat.id]
    else:
        try:
            get_provider(provider)
        except (ProviderError, ValueError) as exc:
            console.print(f"[red]{exc}[/red]")
            raise typer.Exit(code=1) from exc

        def factory(seat):  # noqa: ANN001
            return get_provider(provider)

    engine = CouncilEngine(
        spec=spec,
        registry=build_default_registry(),
        provider_factory=factory,
        root=settings.rooms_dir,
    )
    result = engine.run()
    _print_result(result)


@council_app.command("run")
def council_run(
    spec_path: Path = typer.Argument(..., help="Path to a room spec JSON."),
    resume: bool = typer.Option(False, "--resume", help="Continue from checkpoint."),
) -> None:
    """Run a room described by a JSON file (mock provider)."""
    settings = load_settings()
    settings.ensure_dirs()

    data = json.loads(spec_path.read_text(encoding="utf-8"))
    data.setdefault("workspace", str(settings.workspace))
    spec = RoomSpec(**data)

    problems = validate_room(spec)
    if problems:
        console.print("[red]配置不合法：[/red]")
        for problem in problems:
            console.print(f"  - {problem}")
        raise typer.Exit(code=1)

    scripts: dict[str, list] = {}
    for seat in spec.seats:
        scripts[seat.id] = []

    providers = {
        seat.id: MockProvider(script=list(scripts.get(seat.id, []))) for seat in spec.seats
    }

    def factory(seat) -> MockProvider:
        return providers[seat.id]

    engine = CouncilEngine(
        spec=spec,
        registry=build_default_registry(),
        provider_factory=factory,
        root=settings.rooms_dir,
    )
    result = engine.run(resume=resume)
    _print_result(result)


def _print_result(result) -> None:
    table = Table(title=f"会议室 {result.room_id}")
    table.add_column("轮", justify="right")
    table.add_column("议题", overflow="fold")
    table.add_column("采纳")
    table.add_column("产物")
    table.add_column("进展", justify="right")

    for record in result.rounds:
        table.add_row(
            str(record.round),
            record.agenda.question if record.agenda else "-",
            record.decision.adopted_seat if record.decision else "-",
            "是" if record.artifact_changed else "否",
            str(record.progress.delta),
        )

    console.print(table)
    status = (
        "[green]达成[/green]"
        if result.achieved
        else f"[yellow]未达成（{result.stopped_reason}）[/yellow]"
    )
    console.print(
        f"{status}  轮次 {len(result.rounds)}   tokens {result.tokens_in}   "
        f"耗时 {result.elapsed_seconds}s   报告 {result.report_path}"
    )


@council_app.command("validate")
def council_validate(spec_path: Path = typer.Argument(...)) -> None:
    """Check a room spec before spending anything on it."""
    data = json.loads(spec_path.read_text(encoding="utf-8"))
    spec = RoomSpec(**data)
    problems = validate_room(spec)
    if not problems:
        console.print("[green]配置合法[/green]")
        return
    for problem in problems:
        console.print(f"[yellow]- {problem}[/yellow]")


if __name__ == "__main__":
    app()

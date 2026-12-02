"""Procedural memory.

A skill is a markdown file describing how a task was solved. After a
non-trivial run we distil one; before the next run we match skills against
the task and inject the relevant ones into the system prompt.

This is the difference between "it did the job" and "it gets faster at the
job". Borrowed from Hermes Agent's learning loop.
"""

from __future__ import annotations

import re
import time
from pathlib import Path

from pydantic import BaseModel, Field

_FRONT_MATTER = re.compile(r"^---\s*\n(.*?)\n---\s*\n(.*)$", re.S)
_WORD = re.compile(r"[a-zA-Z_][a-zA-Z0-9_]*|\d+")
_CJK = re.compile(r"[\u4e00-\u9fff]")


class Skill(BaseModel):
    name: str
    when: str = ""
    tools: list[str] = Field(default_factory=list)
    created: str = ""
    uses: int = 0
    body: str = ""
    path: str = ""

    def render(self) -> str:
        return (
            "---\n"
            f"name: {self.name}\n"
            f"when: {self.when}\n"
            f"tools: {', '.join(self.tools)}\n"
            f"created: {self.created}\n"
            f"uses: {self.uses}\n"
            "---\n\n"
            f"{self.body.strip()}\n"
        )


def _tokens(text: str) -> set[str]:
    """Cheap bilingual tokenizer: words for latin, bigrams for CJK."""
    lower = text.lower()
    words = set(_WORD.findall(lower))
    chars = _CJK.findall(lower)
    bigrams = {"".join(chars[i : i + 2]) for i in range(len(chars) - 1)}
    return words | bigrams


def _parse(text: str, path: Path) -> Skill | None:
    match = _FRONT_MATTER.match(text)
    if not match:
        return None

    meta: dict[str, str] = {}
    for line in match.group(1).splitlines():
        if ":" in line:
            key, value = line.split(":", 1)
            meta[key.strip()] = value.strip()

    try:
        uses = int(meta.get("uses", "0") or 0)
    except ValueError:
        uses = 0

    return Skill(
        name=meta.get("name") or path.stem,
        when=meta.get("when", ""),
        tools=[t.strip() for t in meta.get("tools", "").split(",") if t.strip()],
        created=meta.get("created", ""),
        uses=uses,
        body=match.group(2).strip(),
        path=str(path),
    )


class SkillStore:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.root.mkdir(parents=True, exist_ok=True)

    def all(self) -> list[Skill]:
        skills: list[Skill] = []
        for path in sorted(self.root.glob("*.md")):
            try:
                skill = _parse(path.read_text(encoding="utf-8"), path)
            except OSError:
                continue
            if skill:
                skills.append(skill)
        return skills

    def match(self, task: str, limit: int = 2, min_score: int = 2) -> list[Skill]:
        query = _tokens(task)
        if not query:
            return []

        scored: list[tuple[int, Skill]] = []
        for skill in self.all():
            haystack = f"{skill.name} {skill.when} {skill.body}"
            score = len(query & _tokens(haystack))
            if score >= min_score:
                scored.append((score, skill))

        scored.sort(key=lambda pair: pair[0], reverse=True)
        return [skill for _, skill in scored[:limit]]

    def save(self, name: str, when: str, body: str, tools: list[str]) -> Skill:
        slug = re.sub(r"[^0-9a-zA-Z\u4e00-\u9fff]+", "-", name).strip("-")[:40] or "skill"
        skill = Skill(
            name=name,
            when=when,
            tools=list(dict.fromkeys(tools)),  # a tool used three times is still one tool
            created=time.strftime("%Y-%m-%d"),
            body=body.strip(),
        )
        path = self.root / f"{slug}.md"
        skill.path = str(path)
        path.write_text(skill.render(), encoding="utf-8")
        return skill

    def bump(self, skill: Skill) -> None:
        skill.uses += 1
        if skill.path:
            Path(skill.path).write_text(skill.render(), encoding="utf-8")


def render_for_prompt(skills: list[Skill]) -> str:
    if not skills:
        return ""
    parts = ["## 以往成功经验（可参考，不必照搬）"]
    for skill in skills:
        parts.append(f"### {skill.name}\n适用场景：{skill.when}\n\n{skill.body}")
    return "\n\n".join(parts)


DISTILL_PROMPT = """你在整理一个可复用的操作经验。

任务：{task}
用到的工具：{tools}
执行过程摘要：
{transcript}

把这次成功做法总结成一个 skill，要求：
1. 步骤具体到可以直接照做，不要写"分析一下"这种空话
2. 只保留关键判断点和坑，不要复述全部输出
3. 如果这个任务太简单、没有复用价值，只回复 SKIP

否则只输出下面格式的 markdown，不要代码块包裹：

---
name: 简短名字
when: 什么情况下该用这个 skill
---

## 步骤
1. ...
2. ...

## 注意
- ...
"""


def build_distill_prompt(task: str, tools: list[str], transcript: str) -> str:
    return DISTILL_PROMPT.format(
        task=task,
        tools=", ".join(tools) or "（无）",
        transcript=transcript[:2500],
    )


def parse_distilled(text: str) -> tuple[str, str, str] | None:
    """Return (name, when, body) or None when the model said SKIP."""
    if not text or "SKIP" in text[:20]:
        return None

    match = _FRONT_MATTER.match(text.strip())
    if not match:
        return None

    meta: dict[str, str] = {}
    for line in match.group(1).splitlines():
        if ":" in line:
            key, value = line.split(":", 1)
            meta[key.strip()] = value.strip()

    name = meta.get("name", "").strip()
    when = meta.get("when", "").strip()
    body = match.group(2).strip()
    if not name or not body:
        return None
    return name, when, body

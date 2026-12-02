"""Roles: built-ins, persistence, and expansion into seats/actors."""

from __future__ import annotations

from pathlib import Path

from sagent.roles import BUILTIN_ROLES, RoleStore, apply_roles, role_or_default


def _store(tmp_path: Path) -> RoleStore:
    return RoleStore(root=tmp_path / "roles")


def test_builtins_are_available_without_files(tmp_path: Path) -> None:
    store = _store(tmp_path)
    ids = {role.id for role in store.all()}

    assert {"general", "architect", "implementer", "reviewer"} <= ids
    assert all(role.builtin for role in store.all())


def test_editing_a_builtin_shadows_it(tmp_path: Path) -> None:
    store = _store(tmp_path)
    original = store.get("reviewer")
    assert original is not None

    edited = original.model_copy(update={"persona": "耐心解释", "version": original.version + 1})
    store.save(edited)

    reloaded = store.get("reviewer")
    assert reloaded is not None
    assert reloaded.persona == "耐心解释"
    assert reloaded.builtin is False


def test_deleting_the_copy_restores_the_builtin(tmp_path: Path) -> None:
    store = _store(tmp_path)
    original = store.get("reviewer")
    assert original is not None
    store.save(original.model_copy(update={"persona": "改过的"}))

    assert store.delete("reviewer") is True

    restored = store.get("reviewer")
    assert restored is not None
    assert restored.persona == original.persona
    assert restored.builtin is True


def test_create_avoids_id_collisions(tmp_path: Path) -> None:
    store = _store(tmp_path)
    first = store.create("巡检员", "检查一切", ["read_file"])
    second = store.create("巡检员", "再检查一遍", ["read_file"])

    assert first.id != second.id


def test_expand_roles_into_entities(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.save(
        RoleStore(root=tmp_path / "roles")
        .get("reviewer")
        .model_copy(update={"persona": "换了语气", "tools": ["read_file"]})
    )

    class Entity:
        role_id = "reviewer"
        persona = "原始"
        tools = ["read_file", "list_dir"]
        output_contract = "原始契约"

    entity = Entity()
    apply_roles([entity], store)

    assert entity.persona == "换了语气"
    assert entity.tools == ["read_file"]


def test_unknown_role_falls_back_to_general(tmp_path: Path) -> None:
    store = _store(tmp_path)
    role = role_or_default(store, "does-not-exist")

    assert role.id == "general"


def test_builtin_list_is_not_mutated_by_edits(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.save(store.get("reviewer").model_copy(update={"persona": "外部改动"}))

    # the module-level template must stay pristine
    template = next(role for role in BUILTIN_ROLES if role.id == "reviewer")
    assert template.persona != "外部改动"

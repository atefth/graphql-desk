"""Compose actual source-resolver records without inventing fragment references."""

import unittest
from dataclasses import FrozenInstanceError, replace
from unittest.mock import patch

from graphql import build_schema, parse, print_ast, validate

from graphql_desk import graphql
from graphql_desk.fragments import (
    FragmentIndex,
    SchemaContext,
    index_fragments,
    unused_colocated_fragment_diagnostics,
)
from graphql_desk.source_graph import (
    DocumentIdentity,
    FactoryBinding,
    ModuleSnapshot,
    ProjectBindings,
    ProjectSources,
    resolve_project,
)

_SCHEMA = """
interface Node { id: ID! }
type User implements Node { id: ID! name: String friend: User }
type Org implements Node { id: ID! title: String }
type Query { user: User node: Node hello: String }
"""


def module(
    name: str,
    source: str,
    version: int = 1,
    project: str = "p",
    package: bool = False,
) -> ModuleSnapshot:
    return ModuleSnapshot(
        project,
        name,
        f"file:///{project}/{name}.py",
        version,
        "from graphql_desk import graphql\n" + source,
        package,
    )


class FragmentTests(unittest.TestCase):
    def setUp(self) -> None:
        self.schema = build_schema(_SCHEMA)
        self.context = SchemaContext("default", self.schema, "schema-generation-1")
        self.schemas: dict[tuple[str, str | None], SchemaContext] = {
            ("p", "default"): self.context
        }

    def resolve(
        self, *modules: ModuleSnapshot, collect_document_imports: bool = False
    ) -> ProjectSources:
        result = resolve_project(
            tuple(modules),
            bindings=(
                ProjectBindings("p", ("default",), "default"),
                ProjectBindings("other", ("default",), "default"),
            ),
            collect_document_imports=collect_document_imports,
        )
        self.assertEqual(result.diagnostics, ())
        return result

    def names(self, result: FragmentIndex, binding: str) -> list[str | None]:
        document = next(
            item for item in result.documents if item.call.binding == binding
        )
        return [fact.name for fact in document.definitions]

    def test_function_local_fragment_reaches_indexed_operation(self) -> None:
        sources = self.resolve(
            module(
                "query",
                "def read():\n"
                '    card = graphql("fragment Card on User { id name }")\n'
                '    return graphql("query UserCard { user { ...Card } }", '
                "fragments=[card])\n",
            )
        )
        index = index_fragments(sources, schemas=self.schemas)
        self.assertEqual(index.diagnostics, ())
        self.assertEqual(len(index.documents), 2)
        operation = next(
            item for item in index.documents if item.call.source.startswith("query")
        )
        self.assertEqual(operation.definitions[0].name, "UserCard")
        self.assertEqual(
            [item.name for item in operation.definitions], ["UserCard", "Card"]
        )

    def test_rejected_owners_preserve_transitive_causes_and_independent_success(
        self,
    ) -> None:
        sources = self.resolve(
            module("leaf", 'leaf=graphql("fragment Leaf on User {")', version=3),
            module(
                "left",
                "from leaf import leaf\n"
                'left=graphql("fragment Left on User { ...Leaf }",[leaf])',
            ),
            module(
                "right",
                "from leaf import leaf\n"
                'right=graphql("fragment Right on User { ...Leaf }",[leaf])',
            ),
            module(
                "query",
                "from left import left\nfrom right import right\n"
                'q=graphql("query Q { user { ...Left ...Right } }",[left,right])\n'
                'good=graphql("{ hello }")',
            ),
        )
        result = index_fragments(sources, schemas=self.schemas)
        self.assertEqual([item.call.binding for item in result.documents], ["good"])
        failed = {item.call.binding: item for item in result.unavailable}
        self.assertEqual(set(failed), {"leaf", "left", "right", "q"})
        originals = {call.binding: call for call in sources.calls}
        for name, item in failed.items():
            self.assertIs(item.call, originals[name])
            self.assertIn(failed["leaf"].diagnostics[0], item.diagnostics)
            self.assertTrue(item.diagnostics)
        leaf = failed["leaf"]
        self.assertEqual(leaf.call.module.version, 3)
        self.assertEqual(leaf.call.module.uri, "file:///p/leaf.py")
        # Dependency diagnostics display at references, not the owning call.
        left = failed["left"]
        self.assertEqual(left.diagnostics[0].range, left.call.fragments[0].range)
        self.assertNotEqual(left.diagnostics[0].range, left.call.range)
        with self.assertRaises(FrozenInstanceError):
            setattr(left, "call", originals["q"])
        with self.assertRaises(FrozenInstanceError):
            setattr(result, "unavailable", ())
        self.assertEqual(FragmentIndex((), ()).unavailable, ())

    def test_rejected_context_and_resolver_failure_boundaries(self) -> None:
        sources = self.resolve(module("q", 'q=graphql("{ hello }")'))
        contexts: tuple[dict[tuple[str, str | None], SchemaContext], ...] = (
            {},
            {("p", "default"): replace(self.context, schema_name="bad")},
        )
        for schemas in contexts:
            with self.subTest(schemas=schemas):
                result = index_fragments(sources, schemas=schemas)
                self.assertEqual(result.documents, ())
                self.assertIs(result.unavailable[0].call, sources.calls[0])
                self.assertEqual(result.unavailable[0].diagnostics, result.diagnostics)
        unresolved = resolve_project(
            (module("q", 'bad=graphql(dynamic)\ngood=graphql("{ hello }")'),),
            bindings=(ProjectBindings("p", ("default",), "default"),),
        )
        result = index_fragments(unresolved, schemas=self.schemas)
        self.assertTrue(result.diagnostics)
        self.assertEqual(result.unavailable, ())
        self.assertEqual([item.call.binding for item in result.documents], ["good"])

    def test_unused_colocated_fragment_imports_are_graph_diagnostics(self) -> None:
        fragment = module("fragments", 'card=graphql("fragment Card on User { id }")')
        consumer = module(
            "main",
            'from fragments import card as ui_card\nquery=graphql("{ user { id } }")',
        )
        sources = self.resolve(consumer, fragment, collect_document_imports=True)
        index = index_fragments(sources, schemas=self.schemas)
        diagnostics = unused_colocated_fragment_diagnostics(sources, index)
        self.assertEqual(
            [item.code for item in diagnostics], ["unused-colocated-fragment"]
        )
        self.assertEqual(diagnostics[0].module.module, "main")
        self.assertEqual(
            consumer.source[diagnostics[0].range.start : diagnostics[0].range.end],
            "from fragments import card as ui_card",
        )

        (imported,) = sources.document_imports
        for owner in (
            replace(imported.module, project="other"),
            replace(imported.module, uri="file:///p/old/main.py"),
            replace(imported.module, version=2),
        ):
            with self.subTest(owner=owner):
                mismatched = replace(
                    sources, document_imports=(replace(imported, module=owner),)
                )
                self.assertEqual(
                    unused_colocated_fragment_diagnostics(mismatched, index), ()
                )

        used = module(
            "main",
            "from fragments import card as ui_card\n"
            'query=graphql("{ user { ...Card } }", [ui_card])',
        )
        used_sources = self.resolve(used, fragment, collect_document_imports=True)
        used_index = index_fragments(used_sources, schemas=self.schemas)
        self.assertEqual(
            unused_colocated_fragment_diagnostics(used_sources, used_index), ()
        )

    def test_colocated_import_warning_ignores_reexports_and_other_modules(self) -> None:
        fragment = module("fragments", 'card=graphql("fragment Card on User { id }")')
        reexport = module("reexports", "from fragments import card as public_card")
        consumer = module(
            "main",
            "from reexports import public_card\n"
            'query=graphql("{ user { ...Card } }", [public_card])',
        )
        unused = module(
            "unused",
            'from fragments import card\nquery=graphql("{ hello }")',
        )
        other = module(
            "other",
            'from fragments import card\nquery=graphql("{ user { ...Card } }", [card])',
        )
        sources = self.resolve(
            reexport,
            consumer,
            fragment,
            unused,
            other,
            collect_document_imports=True,
        )
        index = index_fragments(sources, schemas=self.schemas)
        diagnostics = unused_colocated_fragment_diagnostics(sources, index)
        self.assertEqual([item.module.module for item in diagnostics], ["unused"])

    def test_unaliased_dotted_import_resolves_module_exports(self) -> None:
        package = module("pkg", "", package=True)
        fragment = module(
            "pkg.fragments", 'card=graphql("fragment Card on User { id }")'
        )
        consumer = module(
            "main",
            'import pkg.fragments\nquery=graphql("{ user { id } }")',
        )
        sources = self.resolve(
            consumer, fragment, package, collect_document_imports=True
        )
        index = index_fragments(sources, schemas=self.schemas)
        diagnostics = unused_colocated_fragment_diagnostics(sources, index)
        self.assertEqual([item.module.module for item in diagnostics], ["main"])

    def test_fragment_use_requires_exact_document_and_schema_identity(self) -> None:
        default_fragment = module(
            "default_fragments",
            "from generated.default import graphql as gql\n"
            'card=gql("fragment Card on User { id }")',
        )
        other_fragment = module(
            "other_fragments",
            "from generated.other import graphql as gql\n"
            'card=gql("fragment Card on User { id }")',
        )
        consumer = module(
            "main",
            "from default_fragments import card as default_card\n"
            "from other_fragments import card as other_card\n"
            "from generated.other import graphql as gql\n"
            'query=gql("{ user { ...Card } }", [other_card])',
        )
        bindings = ProjectBindings(
            "p",
            ("default", "other"),
            "default",
            (
                FactoryBinding("generated.default", "graphql", "default"),
                FactoryBinding("generated.other", "graphql", "other"),
            ),
        )
        sources = resolve_project(
            (default_fragment, other_fragment, consumer),
            bindings=(bindings,),
            collect_document_imports=True,
        )
        schemas: dict[tuple[str, str | None], SchemaContext] = {
            ("p", "default"): self.context,
            ("p", "other"): SchemaContext("other", self.schema, "other-generation"),
        }
        index = index_fragments(sources, schemas=schemas)
        diagnostics = unused_colocated_fragment_diagnostics(sources, index)
        self.assertEqual(
            [item.message for item in diagnostics],
            [
                "Imported fragment 'Card' is not composed by a GraphQL document "
                "in this module."
            ],
        )
        self.assertEqual(
            diagnostics[0].range.start,
            consumer.source.index("from default_fragments"),
        )

    def test_source_rejected_calls_preserve_ownership_through_indexing(self) -> None:
        snapshot = module("q", 'bad=graphql(dynamic)\ngood=graphql("{ hello }")')
        sources = resolve_project(
            (snapshot,), bindings=(ProjectBindings("p", ("default",), "default"),)
        )
        result = index_fragments(sources, schemas=self.schemas)
        self.assertIs(result.rejected_calls, sources.unavailable)
        self.assertEqual(len(result.rejected_calls), 1)
        rejected = result.rejected_calls[0]
        self.assertEqual(rejected.binding, "bad")
        self.assertEqual(rejected.module, sources.diagnostics[0].module)
        self.assertEqual(rejected.diagnostics, sources.diagnostics)
        self.assertEqual(
            snapshot.source[rejected.range.start : rejected.range.end],
            "graphql(dynamic)",
        )
        with self.assertRaises(FrozenInstanceError):
            setattr(result, "rejected_calls", ())
        self.assertEqual(FragmentIndex((), ()).rejected_calls, ())
        self.assertEqual(result.unavailable, ())
        self.assertEqual([item.call.binding for item in result.documents], ["good"])

    def test_imported_diamond_matches_runtime_order_dedup_and_primary(self) -> None:
        sources = self.resolve(
            module("leaf", 'leaf=graphql("fragment Leaf on User { id }")'),
            module(
                "left",
                "from leaf import leaf\n"
                'left=graphql("fragment Left on User { ...Leaf name }",[leaf])',
            ),
            module(
                "right",
                "from leaf import leaf\n"
                'right=graphql("fragment Right on User { ...Leaf }",[leaf])',
            ),
            module(
                "query",
                "from left import left\n"
                "from right import right\n"
                'q=graphql("query Q { user { ...Left ...Right } }",[left,right,left])',
            ),
        )
        result = index_fragments(sources, schemas=self.schemas)
        self.assertEqual(result.diagnostics, ())
        self.assertEqual(self.names(result, "q"), ["Q", "Left", "Leaf", "Right"])
        leaf = graphql("fragment Leaf on User { id }")
        left = graphql("fragment Left on User { ...Leaf name }", [leaf])
        right = graphql("fragment Right on User { ...Leaf }", [leaf])
        runtime = graphql("query Q { user { ...Left ...Right } }", [left, right, left])
        q = next(item for item in result.documents if item.call.binding == "q")
        self.assertEqual(
            "\n\n".join(fact.printed for fact in q.definitions), print_ast(runtime.ast)
        )
        self.assertIsNone(q.primary_fragment)
        assert q.selected_operation is not None
        self.assertEqual(q.selected_operation.name, "Q")
        indexed_left = next(
            item for item in result.documents if item.call.binding == "left"
        )
        assert indexed_left.primary_fragment is not None
        self.assertEqual(indexed_left.primary_fragment.name, "Left")
        self.assertEqual(indexed_left.primary_fragment.type_condition, "User")
        self.assertEqual(q.schema_identity, ("p", "default"))
        self.assertEqual(q.context_token, "schema-generation-1")
        self.assertIs(
            q.call, next(call for call in sources.calls if call.binding == "q")
        )
        with self.assertRaises(FrozenInstanceError):
            setattr(q, "context_token", "changed")

    def test_inline_and_reexported_documents_use_actual_targets(self) -> None:
        sources = self.resolve(
            module("definitions", 'fragment=graphql("fragment F on User { id }")'),
            module("exports", "from definitions import fragment as exported"),
            module(
                "query",
                "import exports as alias\n"
                'q=graphql("{ user { ...F ...G } }",[alias.exported,'
                'graphql("fragment G on User { name }")])',
            ),
        )
        result = index_fragments(sources, schemas=self.schemas)
        self.assertEqual(result.diagnostics, ())
        self.assertEqual(self.names(result, "q"), [None, "F", "G"])
        q = next(item for item in result.documents if item.call.binding == "q")
        self.assertEqual(
            {dep.module for dep in q.dependencies}, {"definitions", "exports", "query"}
        )

    def test_duplicate_local_and_conflicting_imported_fragments_fail(self) -> None:
        for text in (
            'bad=graphql("fragment F on User { id } fragment F on User { id }")',
            'a=graphql("fragment F on User { id }")\n'
            'b=graphql("fragment F on User { name }")\n'
            'bad=graphql("{ user { ...F } }",[a,b])',
        ):
            sources = self.resolve(module("q", text))
            result = index_fragments(sources, schemas=self.schemas)
            self.assertFalse(
                any(item.call.binding == "bad" for item in result.documents)
            )
            self.assertTrue(result.diagnostics)
        identical = self.resolve(
            module(
                "q",
                'a=graphql("fragment F on User { id }")\n'
                'b=graphql("fragment F on User {\\n'
                " id\\n"
                '}")\n'
                'q=graphql("{ user { ...F } }",[a,b])',
            )
        )
        result = index_fragments(identical, schemas=self.schemas)
        self.assertEqual(result.diagnostics, ())
        self.assertEqual(self.names(result, "q"), [None, "F"])

    def test_invalid_graphql_fragments_do_not_remove_unrelated_valid_documents(
        self,
    ) -> None:
        for source in (
            "fragment F on Missing { id }",
            "fragment F on String { id }",
            "fragment F on User { ...Missing }",
            "fragment F on User { ...F }",
            "fragment F on User { ...G } fragment G on User { ...F }",
            "fragment F on User { ... on Org { title } }",
            "fragment",
        ):
            with self.subTest(source=source):
                sources = self.resolve(
                    module("q", f'bad=graphql({source!r})\ngood=graphql("{{ hello }}")')
                )
                result = index_fragments(sources, schemas=self.schemas)
                self.assertEqual(
                    [item.call.binding for item in result.documents], ["good"]
                )
                self.assertTrue(result.diagnostics)

    def test_compact_fragment_visit_matches_full_validation(self) -> None:
        for source in (
            "query Q($x: [[Missing!]!]!) { user { id } }",
            "query { user { ...Missing } }",
            "query { user { ... on Missing { id } } }",
            "query { user { ... on String { id } } }",
            "fragment F on Missing { id }",
            "fragment F on String { id }",
            "query { node { ... on User { ... { ... on Org { title } } } } }",
            "query { node { ... on User { id } } user { ... on Org { title } } }",
            "fragment F on Node { ... on User { friend { ...Missing } } }",
            "query { user { alias: friend { ...F } } } fragment F on Org { title }",
            "fragment F on User { ...G } fragment G on User { ...F }",
            "query { user { " + " ".join(f"...Bad{i}" for i in range(110)) + " } }",
        ):
            with self.subTest(source=source):
                sources = self.resolve(module("q", f"q=graphql({source!r})"))
                expected = index_fragments(sources, schemas=self.schemas)
                self.assertTrue(expected.diagnostics)
                compact = index_fragments(
                    sources, schemas=self.schemas, _compact_operations=True
                )
                self.assertEqual(compact.diagnostics, expected.diagnostics)
                self.assertFalse(compact.documents)

        # A valid path must not also pay for a second, complete traversal.
        source = (
            "query Q($show: Boolean!) { user { ...F @include(if: $show) } "
            "node { ... on User { name } ... on Org { title } } } "
            "fragment F on Node { ... on User { friend { id } } }"
        )
        sources = self.resolve(module("q", f"q=graphql({source!r})"))
        with patch("graphql_desk.fragments.validate", wraps=validate) as full:
            result = index_fragments(
                sources, schemas=self.schemas, _compact_operations=True
            )
            self.assertEqual(result.diagnostics, ())
            self.assertEqual(len(result.documents), 1)
            full.assert_not_called()

    def test_fragment_errors_keep_python_anchor_and_syntax_excerpt(self) -> None:
        for source, message in (
            ("fragment F on Missing { id }", "Unknown type 'Missing'."),
            (
                "fragment F on User {\n id\n",
                "GraphQL request:2:4\n1 | fragment F on User {\n2 |  id\n  |    ^",
            ),
        ):
            with self.subTest(source=source):
                invocation = f"graphql({source!r})"
                snapshot = module("q", f"# 😀\nq={invocation}", version=4)
                sources = self.resolve(snapshot)
                (call,) = sources.calls
                result = index_fragments(sources, schemas=self.schemas)
                (diagnostic,) = result.diagnostics
                self.assertEqual(diagnostic.code, "invalid-fragments")
                self.assertEqual(
                    (diagnostic.module, diagnostic.range), (call.module, call.range)
                )
                self.assertEqual(
                    snapshot.source[diagnostic.range.start : diagnostic.range.end],
                    invocation,
                )
                self.assertIn(message, diagnostic.message)

    def test_operation_targets_and_selection_are_explicit(self) -> None:
        sources = self.resolve(
            module(
                "q",
                'op=graphql("query Other { hello }")\nbad=graphql("{ hello }",[op])\n'
                'selected=graphql("fragment F on User { id } query A { hello } '
                'query B { hello }",operation="B")',
            )
        )
        result = index_fragments(sources, schemas=self.schemas)
        self.assertFalse(any(item.call.binding == "bad" for item in result.documents))
        self.assertIn(
            "operation-as-fragment", {item.code for item in result.diagnostics}
        )
        selected = next(
            item for item in result.documents if item.call.binding == "selected"
        )
        self.assertIsNone(selected.primary_fragment)
        assert selected.selected_operation is not None
        self.assertEqual(selected.selected_operation.name, "B")
        self.assertEqual([fact.name for fact in selected.definitions], ["F", "A", "B"])
        for source, selector in (
            ("query A { hello } query B { hello }", None),
            ("query A { hello }", "Missing"),
            ("{ hello } query A { hello }", "A"),
            ("query A { hello } query A { hello }", "A"),
            ("fragment F on User { id }", "F"),
        ):
            with self.subTest(source=source):
                records = self.resolve(
                    module("q", f"bad=graphql({source!r},operation={selector!r})")
                )
                invalid = index_fragments(records, schemas=self.schemas)
                self.assertEqual(invalid.documents, ())
                self.assertTrue(invalid.diagnostics)

    def test_none_schema_requires_explicit_context_and_tokens_must_match(self) -> None:
        records = resolve_project((module("q", 'q=graphql("{ hello }")'),))
        self.assertIsNone(records.calls[0].schema_name)
        missing = index_fragments(records, schemas=self.schemas)
        self.assertEqual(missing.documents, ())
        self.assertEqual(missing.diagnostics[0].code, "missing-schema-context")
        explicit = index_fragments(records, schemas={("p", None): self.context})
        self.assertEqual(explicit.diagnostics, ())
        self.assertEqual(explicit.documents[0].schema_identity, ("p", "default"))
        wrong = index_fragments(
            self.resolve(module("q", 'q=graphql("{ hello }")')),
            schemas={("p", "default"): replace(self.context, schema_name="other")},
        )
        self.assertEqual(wrong.documents, ())
        fragment, query = self.resolve(
            module(
                "q",
                'f=graphql("fragment F on User { id }")\n'
                'q=graphql("{ user { ...F } }",[f])',
            )
        ).calls
        mismatch = index_fragments(
            ProjectSources((replace(fragment, schema_name=None), query), ()),
            schemas={
                **self.schemas,
                ("p", None): replace(self.context, token="new-generation"),
            },
        )
        self.assertFalse(any(d.call.binding == "q" for d in mismatch.documents))
        self.assertIn("schema-context-mismatch", {d.code for d in mismatch.diagnostics})

    def test_versioned_unsaved_dependency_changes_recompute_without_mutation(
        self,
    ) -> None:
        query = module(
            "query", 'from leaf import leaf\nq=graphql("{ user { ...F } }",[leaf])', 3
        )
        old = self.resolve(
            module("leaf", 'leaf=graphql("fragment F on User { id }")', 1), query
        )
        new = self.resolve(
            module("leaf", 'leaf=graphql("fragment F on User { name }")', 2), query
        )
        first = index_fragments(old, schemas=self.schemas)
        second = index_fragments(new, schemas=self.schemas)
        self.assertEqual(first.diagnostics, ())
        self.assertEqual(second.diagnostics, ())
        old_q = next(item for item in first.documents if item.call.binding == "q")
        new_q = next(item for item in second.documents if item.call.binding == "q")
        self.assertIn("id", old_q.definitions[1].printed)
        self.assertIn("name", new_q.definitions[1].printed)
        self.assertEqual(
            {d.version for d in new_q.dependencies if d.module == "leaf"}, {2}
        )
        self.assertEqual(
            {d.version for d in old_q.dependencies if d.module == "leaf"}, {1}
        )
        stale = ProjectSources((old.calls[-1], *new.calls[:-1]), ())
        invalid = index_fragments(stale, schemas=self.schemas)
        self.assertFalse(any(item.call.binding == "q" for item in invalid.documents))

    def test_warm_index_only_materializes_needed_cached_fragments(self) -> None:
        leaf = module("leaf", 'leaf=graphql("fragment F on User { id }")')
        query = module(
            "query",
            'from leaf import leaf\nq=graphql("query Old { user { ...F } }",[leaf])',
        )
        sibling = module("sibling", 'other=graphql("{ hello }")')
        old = index_fragments(self.resolve(leaf, query, sibling), schemas=self.schemas)
        new = self.resolve(
            leaf,
            replace(query, source=query.source.replace("Old", "New"), version=2),
            sibling,
        )
        cold = index_fragments(new, schemas=self.schemas)
        with (
            patch("graphql_desk.fragments.parse", wraps=parse) as parse_graphql,
            patch(
                "graphql_desk.fragments.validate", wraps=validate
            ) as validate_graphql,
        ):
            warm = index_fragments(
                new,
                schemas=self.schemas,
                previous_documents=old.documents,
                unchanged_schemas=frozenset({("p", "default")}),
            )
        self.assertEqual(warm, cold)
        self.assertEqual(parse_graphql.call_count, 2)
        self.assertEqual(validate_graphql.call_count, 1)

        leaf_doc, *other_docs = old.documents
        (definition,) = leaf_doc.definitions
        broken = replace(leaf_doc, definitions=(replace(definition, printed="stale"),))
        self.assertEqual(
            index_fragments(
                new,
                schemas=self.schemas,
                previous_documents=(broken, *other_docs),
                unchanged_schemas=frozenset({("p", "default")}),
            ),
            cold,
        )

    def test_warm_index_rechecks_changed_edges_conflicts_and_mixed_versions(
        self,
    ) -> None:
        leaf = module("leaf", 'leaf=graphql("fragment F on User { id }")')
        query = module(
            "query", 'from leaf import leaf\nq=graphql("{ user { ...F } }",[leaf])'
        )
        original = self.resolve(leaf, query)
        old = index_fragments(original, schemas=self.schemas)
        old_leaf, old_query = original.calls
        changed = self.resolve(
            replace(leaf, source=leaf.source.replace("User", "Fake")), query
        )
        self.assertEqual(
            old_query,
            changed.calls[1],
            "Same metadata does not prove equal transitive source",
        )

        conflicting = replace(
            original, calls=(replace(old_leaf, source="{ hello }"), *original.calls)
        )
        mixed = replace(
            original,
            calls=(
                *original.calls,
                replace(old_leaf, module=replace(old_leaf.module, version=2)),
            ),
        )
        missing = replace(original, calls=(old_query,))
        (reference,) = old_query.fragments
        cycle = replace(
            original,
            calls=(
                replace(
                    old_leaf,
                    fragments=(
                        replace(
                            reference,
                            target=DocumentIdentity(old_query.module, old_query.range),
                            reference_module=old_leaf.module,
                        ),
                    ),
                ),
                old_query,
            ),
        )
        for sources in (changed, conflicting, mixed, missing, cycle):
            cold = index_fragments(sources, schemas=self.schemas)
            warm = index_fragments(
                sources,
                schemas=self.schemas,
                previous_documents=old.documents,
                unchanged_schemas=frozenset({("p", "default")}),
            )
            self.assertEqual(warm, cold)
            self.assertTrue(warm.diagnostics)

    def test_guarded_invalid_reference_records_cannot_publish(self) -> None:
        sources = self.resolve(
            module(
                "q",
                'f=graphql("fragment F on User { id }")\n'
                'q=graphql("{ user { ...F } }",[f])',
            )
        )
        fragment, query = sources.calls
        reference = query.fragments[0]
        for target in (
            replace(
                reference.target,
                module=replace(reference.target.module, project="other"),
            ),
            replace(
                reference.target, module=replace(reference.target.module, version=99)
            ),
            DocumentIdentity(query.module, query.range),
        ):
            with self.subTest(target=target):
                changed = replace(query, fragments=(replace(reference, target=target),))
                result = index_fragments(
                    ProjectSources((fragment, changed), ()), schemas=self.schemas
                )
                self.assertFalse(
                    any(item.call.binding == "q" for item in result.documents)
                )
                self.assertTrue(result.diagnostics)

    def test_schema_and_project_contexts_are_isolated(self) -> None:
        sources = self.resolve(
            module("one", 'f=graphql("fragment F on User { id }")'),
            module("two", 'f=graphql("fragment F on User { name }")', project="other"),
        )
        result = index_fragments(
            sources, schemas={**self.schemas, ("other", "default"): self.context}
        )
        self.assertEqual(len(result.documents), 2)
        self.assertEqual(result.diagnostics, ())
        fragment, query = self.resolve(
            module(
                "q",
                'f=graphql("fragment F on User { id }")\n'
                'q=graphql("{ user { ...F } }",[f])',
            )
        ).calls
        changed = replace(fragment, schema_name="second")
        reference = replace(
            query.fragments[0], target=DocumentIdentity(changed.module, changed.range)
        )
        result = index_fragments(
            ProjectSources((changed, replace(query, fragments=(reference,))), ()),
            schemas={
                **self.schemas,
                ("p", "second"): replace(self.context, schema_name="second"),
            },
        )
        self.assertFalse(any(item.call.binding == "q" for item in result.documents))

    def test_parse_once_and_complexity_failure_discard_affected_dependents(
        self,
    ) -> None:
        sources = self.resolve(
            module(
                "q",
                'f=graphql("fragment F on User { id }")\n'
                'q=graphql("{ user { ...F } }",[f,f])',
            )
        )
        from graphql import parse

        with patch("graphql_desk.fragments.parse", wraps=parse) as parser:
            result = index_fragments(sources, schemas=self.schemas)
        self.assertEqual(result.diagnostics, ())
        self.assertEqual(parser.call_count, len(sources.calls))
        with patch("graphql_desk.fragments.print_ast", side_effect=RecursionError):
            result = index_fragments(sources, schemas=self.schemas)
        self.assertEqual(result.documents, ())
        self.assertIn("source-too-complex", {item.code for item in result.diagnostics})

    def test_source_diagnostics_preserved_and_validation_complexity_fails_closed(
        self,
    ) -> None:
        sources = resolve_project(
            (module("q", 'bad=graphql(dynamic)\ngood=graphql("{ hello }")'),),
            bindings=(ProjectBindings("p", ("default",), "default"),),
        )
        self.assertTrue(sources.diagnostics)
        result = index_fragments(sources, schemas=self.schemas)
        self.assertEqual(result.diagnostics, sources.diagnostics)
        self.assertEqual([d.call.binding for d in result.documents], ["good"])
        with patch("graphql_desk.fragments.validate", side_effect=RecursionError):
            failed = index_fragments(sources, schemas=self.schemas)
        self.assertEqual(failed.documents, ())
        self.assertIn("source-too-complex", {d.code for d in failed.diagnostics})


if __name__ == "__main__":
    unittest.main()

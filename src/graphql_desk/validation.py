"""Shared executable-document validation policy; no discovery or execution."""

import re
from functools import lru_cache

from graphql import (
    SKIP,
    DirectiveNode,
    DocumentNode,
    GraphQLError,
    GraphQLSchema,
    KnownDirectivesRule,
    Node,
    NoUnusedFragmentsRule,
    OperationDefinitionNode,
    TypeInfo,
    ValidationContext,
    Visitor,
    assert_valid_schema,
    specified_rules,
    validate,
    visit,
)
from graphql.language.ast import QUERY_DOCUMENT_KEYS
from graphql.language.visitor import EnterLeaveVisitor
from graphql.validation.rules.custom.no_deprecated import NoDeprecatedCustomRule
from graphql.validation.validation_context import VariableUsage, VariableUsageVisitor

# GraphQLSP's pinned built-in unknown-directive suppression list.
_CLIENT_DIRECTIVES = frozenset(
    {
        "populate",
        "client",
        "unmask",
        "_unmask",
        "_optional",
        "_relayPagination",
        "_simplePagination",
        "_required",
        "optional",
        "required",
        "arguments",
        "argumentDefinitions",
        "connection",
        "refetchable",
        "relay",
        "inline",
    }
)


# The pinned rules read names and aliases on their owners. graphql-core also
# excludes descriptions from validation, since they are not input literals.
_EDITOR_KEYS = {
    kind: tuple(k for k in keys if k not in ("name", "alias", "description"))
    for kind, keys in QUERY_DOCUMENT_KEYS.items()
}
_RULES = tuple(rule for rule in specified_rules if rule is not NoUnusedFragmentsRule)


@lru_cache(maxsize=64)
def _interested_rules(kind: str) -> tuple[int, ...]:
    # Only cache indices. Rule instances hold per-document state and source nodes.
    methods = ("enter", "leave", "enter_" + kind, "leave_" + kind)
    return tuple(
        index
        for index, rule in enumerate((VariableUsageVisitor, *_RULES))
        if any(hasattr(rule, method) for method in methods)
    )


class _EditorRules(Visitor):
    """Dispatch only active callbacks instead of polling every rule at each node."""

    def __init__(self, info: TypeInfo, rules: list[Visitor]) -> None:
        super().__init__()
        self.info = info
        self.rules = rules
        self.skipping: list[Node | None] = [None] * len(rules)

    def get_enter_leave_for_kind(self, kind: str) -> EnterLeaveVisitor:
        cached = self.enter_leave_map.get(kind)
        if cached is not None:
            return cached
        methods = tuple(
            (i, self.rules[i].get_enter_leave_for_kind(kind))
            for i in _interested_rules(kind)
        )
        enter_type = getattr(self.info, "enter_" + kind, None)
        leave_type = getattr(self.info, "leave_" + kind, None)
        skipping = self.skipping

        def enter(node: Node, *args: object) -> None:
            if enter_type:
                enter_type(node)
            for i, method in methods:
                if method.enter and skipping[i] is None:
                    action = method.enter(node, *args)
                    if action is SKIP:
                        skipping[i] = node
                    elif action is not None:
                        raise GraphQLError("Unsupported editor validation action")

        def leave(node: Node, *args: object) -> None:
            for i, method in methods:
                if skipping[i] is node:
                    skipping[i] = None
                elif method.leave and skipping[i] is None:
                    action = method.leave(node, *args)
                    if action is not None and action is not SKIP:
                        raise GraphQLError("Unsupported editor validation action")
            if leave_type:
                leave_type()

        callbacks = self.enter_leave_map[kind] = EnterLeaveVisitor(enter, leave)
        return callbacks


class _EditorContext(ValidationContext):
    variables: VariableUsageVisitor
    _primary_usages: list[VariableUsage] | None = None

    def get_recursive_variable_usages(
        self, operation: OperationDefinitionNode
    ) -> list[VariableUsage]:
        if operation is not self.document.definitions[0]:
            return super().get_recursive_variable_usages(operation)
        # At first operation exit only its own uses have been visited. Cache by
        # identity so the three variable rules don't hash the entire tree again.
        if self._primary_usages is None:
            uses = self.variables.usages.copy()
            for fragment in self.get_recursively_referenced_fragments(operation):
                uses.extend(self.get_variable_usages(fragment))
            self._primary_usages = uses
        return self._primary_usages


def validate_document(
    schema: GraphQLSchema,
    document: DocumentNode,
    *,
    client_directives: tuple[str, ...] = (),
    _editor: bool = False,
) -> tuple[GraphQLError, ...]:
    """Validate supplied AST nodes, preserving their original source locations.

    Client names suppress only unknown-directive errors. Directives defined by
    the schema retain ordinary argument/location validation. Fragment-only and
    explicitly composed documents may contain otherwise unused fragments.
    """
    if any(
        re.fullmatch(r"[_A-Za-z][_0-9A-Za-z]*", item) is None
        for item in client_directives
    ):
        raise ValueError("Client directives must be GraphQL names without @")
    client_names = _CLIENT_DIRECTIVES | set(client_directives)

    class KnownClientDirectives(KnownDirectivesRule):
        def enter_directive(
            self,
            node: DirectiveNode,
            key: object,
            parent: object,
            path: object,
            ancestors: list[Node],
        ) -> None:
            if node.name.value in client_names and not schema.get_directive(
                node.name.value
            ):
                return
            super().enter_directive(node, key, parent, path, ancestors)

    rules = [
        KnownClientDirectives if rule is KnownDirectivesRule else rule
        for rule in _RULES
    ]
    if (
        _editor
        and document.definitions
        and isinstance(document.definitions[0], OperationDefinitionNode)
    ):
        assert_valid_schema(schema)
        info = TypeInfo(schema)

        def stop(error: GraphQLError) -> None:
            raise error

        context = _EditorContext(schema, document, info, stop)
        context.variables = VariableUsageVisitor(info)
        visitors = _EditorRules(
            info, [context.variables, *(rule(context) for rule in rules)]
        )
        try:
            visit(document, visitors, _EDITOR_KEYS)
        except GraphQLError:
            # Keep graphql-core's diagnostic ordering, locations and error cap.
            pass
        else:
            return ()
    return tuple(validate(schema, document, rules))


def validate_deprecations(
    schema: GraphQLSchema, document: DocumentNode
) -> tuple[GraphQLError, ...]:
    """Return GraphiQL-compatible deprecated field/argument warnings."""
    return tuple(validate(schema, document, (NoDeprecatedCustomRule,)))

"""Shared executable-document validation policy; no discovery or execution."""

import re

from graphql import (
    DirectiveNode,
    DocumentNode,
    FragmentDefinitionNode,
    GraphQLError,
    GraphQLSchema,
    KnownDirectivesRule,
    Node,
    NoUnusedFragmentsRule,
    OperationDefinitionNode,
    ParallelVisitor,
    TypeInfo,
    TypeInfoVisitor,
    ValidationContext,
    assert_valid_schema,
    specified_rules,
    validate,
    visit,
)
from graphql.language.ast import QUERY_DOCUMENT_KEYS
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


class _EditorContext(ValidationContext):
    variables: VariableUsageVisitor

    def get_variable_usages(
        self, node: OperationDefinitionNode | FragmentDefinitionNode
    ) -> list[VariableUsage]:
        # At operation exit the parallel visitor has seen exactly the first
        # operation. graphql-core appends referenced fragment uses to this copy.
        if (
            isinstance(node, OperationDefinitionNode)
            and node is self.document.definitions[0]
        ):
            return self.variables.usages.copy()
        return super().get_variable_usages(node)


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
        for rule in specified_rules
        if rule is not NoUnusedFragmentsRule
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
        visitors = ParallelVisitor(
            [context.variables, *(rule(context) for rule in rules)]
        )
        try:
            visit(document, TypeInfoVisitor(info, visitors), _EDITOR_KEYS)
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

import { propertyName } from './ast.mjs';
import { binding, globalName, origin, sameSlot, unwrap } from './value-origin.mjs';
import { setVisitorKeys, walk } from './walk.mjs';

const isFunction = (node) =>
  node?.type === 'FunctionDeclaration' ||
  node?.type === 'FunctionExpression' ||
  node?.type === 'ArrowFunctionExpression';

export function owner(node) {
  while (node && !isFunction(node) && node.type !== 'Program') {
    node = node.parent;
  }
  return node;
}

export function find(root, predicate, descend = false) {
  let found;
  if (root) {
    walk(root, (node) => {
      if (found || (!descend && isFunction(node))) {
        return false;
      }
      if (predicate(node)) {
        found = node;
        return false;
      }
    });
  }
  return found;
}

export function callable(source, expr) {
  const value = origin(source, expr);
  if (isFunction(value)) {
    return value;
  }
  const decl = binding(source, value)?.defs[0]?.node;
  if (decl?.type === 'FunctionDeclaration') {
    return decl;
  }
}

export function same(source, a, b, depth = 0) {
  if (!a || !b || depth > 24) {
    return false;
  }
  const left = origin(source, a);
  const right = origin(source, b);
  if (left === right || sameSlot(source, left, right)) {
    return true;
  }
  if (left.type === 'Literal' && right.type === 'Literal') {
    return left.value === right.value;
  }
  return (
    left.type === 'MemberExpression' &&
    right.type === left.type &&
    propertyName(left) !== undefined &&
    propertyName(left) === propertyName(right) &&
    same(source, left.object, right.object, depth + 1)
  );
}

export function typed(source, expr, names) {
  const id = unwrap(expr);
  const def = binding(source, id)?.defs[0];
  if (!def || (def.type !== 'Parameter' && def.parent?.kind !== 'const')) {
    return false;
  }
  const type = def.name?.typeAnnotation?.typeAnnotation;
  return (type?.types ?? [type]).some(
    (part) => part?.type === 'TSTypeReference' && names.includes(globalName(source, part.typeName)),
  );
}

function makeRule(pattern, visitors, enforcementPattern) {
  return {
    create(context) {
      setVisitorKeys(context.sourceCode.visitorKeys);
      if (!pattern.test(context.sourceCode.text)) {
        return {};
      }
      const mode = context.options?.[0];
      if (
        mode === 'enforce' &&
        enforcementPattern &&
        !enforcementPattern.test(context.sourceCode.text)
      ) {
        return {};
      }
      return visitors(
        context.sourceCode,
        (node, message, proven = false) => {
          if (mode !== 'enforce' || proven) {
            context.report({
              node,
              message: mode === 'audit' && proven ? '[enforced] ' + message : message,
            });
          }
        },
        context,
      );
    },
  };
}

export function qualifyingRule(pattern, visitors, enforcementPattern, docs) {
  return {
    ...makeRule(pattern, visitors, enforcementPattern),
    meta: {
      type: 'problem',
      ...(docs ? { docs } : null),
      schema: [{ enum: ['audit', 'enforce'] }],
    },
  };
}

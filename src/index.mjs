import { propertyName } from './ast.mjs';
import { callable, find, owner, qualifyingRule, same, typed } from './flow.mjs';
import { binding, globalName, origin, unwrap } from './value-origin.mjs';

const methods = new Set(['text', 'json', 'arrayBuffer', 'bytes', 'blob', 'formData']);
const bodies = ['Request', 'Response'];

function fetchCall(source, call) {
  if (call?.type !== 'CallExpression') {
    return false;
  }
  const callee = origin(source, call.callee);
  return (
    globalName(source, callee) === 'fetch' ||
    (propertyName(callee) === 'fetch' &&
      ['globalThis', 'self', 'window'].includes(globalName(source, origin(source, callee.object))))
  );
}

function typedBody(source, expr) {
  let current = unwrap(expr);
  const seen = new Set();
  while (current?.type === 'Identifier') {
    if (typed(source, current, bodies)) {
      return true;
    }
    const variable = binding(source, current);
    if (!variable || seen.has(variable) || variable.defs.length !== 1) {
      break;
    }
    seen.add(variable);
    const { node: declaration, parent } = variable.defs[0];
    if (
      declaration.type !== 'VariableDeclarator' ||
      declaration.id.type !== 'Identifier' ||
      parent.kind !== 'const' ||
      !declaration.init
    ) {
      break;
    }
    current = unwrap(declaration.init);
  }
  return false;
}

function body(source, expr, seen = new Set()) {
  const node = origin(source, expr);
  if (!node || seen.has(node)) {
    return;
  }
  seen.add(node);
  if (typedBody(source, expr) || typed(source, node, bodies)) {
    return node;
  }
  if (node.type === 'AwaitExpression' && fetchCall(source, origin(source, node.argument))) {
    return node;
  }
  if (node.type === 'NewExpression' && bodies.includes(globalName(source, node.callee))) {
    return node;
  }
  if (
    node.type === 'CallExpression' &&
    propertyName(node.callee) === 'clone' &&
    body(source, node.callee.object, seen)
  ) {
    return node;
  }
}

function buffered(source, expr) {
  const value = origin(source, expr);
  if (value?.type !== 'AwaitExpression') {
    return;
  }
  const call = origin(source, value.argument);
  if (call.type !== 'CallExpression' || !methods.has(propertyName(call.callee))) {
    return;
  }
  const receiver = body(source, call.callee.object);
  if (receiver && receiver.type !== 'NewExpression') {
    return call;
  }
}

// Return the bound and whether exceeding it enters the guarded arm. Exclude
// presence tests (including the common zero-length JSON special case).
function limitCheck(source, node) {
  const parent = node.parent;
  const field = propertyName(node);
  if (
    ['slice', 'substring', 'subarray'].includes(field) &&
    parent.type === 'CallExpression' &&
    parent.arguments.length >= 2
  ) {
    return { bound: origin(source, parent.arguments[1]), exceeds: false };
  }
  if (
    !['length', 'byteLength', 'size'].includes(field) ||
    parent.type !== 'BinaryExpression' ||
    !['>', '>=', '<', '<='].includes(parent.operator)
  ) {
    return;
  }
  const left = parent.left === node;
  const bound = origin(source, left ? parent.right : parent.left);
  if (
    bound.type === 'Literal' &&
    (typeof bound.value !== 'number' ||
      bound.value <= 0 ||
      (bound.value === 1 &&
        ((left && ['<', '>='].includes(parent.operator)) ||
          (!left && ['>', '<='].includes(parent.operator)))))
  ) {
    return;
  }
  const exceeds = left === parent.operator.startsWith('>');
  if (
    !exceeds &&
    parent.parent.type === 'IfStatement' &&
    parent.parent.test === parent &&
    find(parent.parent.consequent, (n) => n.type === 'ThrowStatement')
  ) {
    return;
  }
  return { bound, exceeds };
}

export const rule = qualifyingRule(
  /arrayBuffer|bytes|blob|text|\\u/u,
  (source, report) => {
    if (!/slice|substring|subarray|length|byteLength|size|\\u/u.test(source.text)) {
      return {};
    }
    const seen = new Map();
    function check(call, expr, local) {
      if (
        !call ||
        seen.get(call)?.proven ||
        !['arrayBuffer', 'text', 'bytes', 'blob'].includes(propertyName(call.callee))
      ) {
        return;
      }
      const limit = limitCheck(source, expr);
      if (!limit) {
        return;
      }
      const branch = expr.parent.parent;
      const reject =
        branch.type === 'IfStatement' &&
        branch.test === expr.parent &&
        (branch.consequent.type === 'ThrowStatement' ||
          branch.consequent.body?.[0]?.type === 'ThrowStatement');
      const receiver = origin(source, call.callee.object);
      const request =
        receiver.type === 'AwaitExpression' ? origin(source, receiver.argument) : null;
      const url = origin(source, request?.arguments?.[0]);
      const proven =
        local &&
        limit.exceeds &&
        reject &&
        ['byteLength', 'size'].includes(propertyName(expr)) &&
        limit.bound.type === 'Literal' &&
        Number.isSafeInteger(limit.bound.value) &&
        fetchCall(source, request) &&
        owner(branch) === owner(call) &&
        (url?.type !== 'Literal' || /^https?:/iu.test(url.value));
      seen.set(call, { proven });
    }
    return {
      'Program:exit'() {
        for (const [call, { proven }] of seen) {
          report(
            call,
            'This size check runs after the entire body has been buffered. For an input limit, count bytes while reading the stream.',
            proven,
          );
        }
      },
      MemberExpression(node) {
        if (limitCheck(source, node)) {
          check(buffered(source, node.object), node, true);
        }
      },
      CallExpression(node) {
        if (!node.arguments.length || node.callee.type !== 'Identifier') {
          return;
        }
        const fn = callable(source, node.callee);
        if (!fn) {
          return;
        }
        for (let i = 0; i < node.arguments.length; i++) {
          const param = fn.params[i];
          if (param?.type !== 'Identifier') {
            continue;
          }
          const call = buffered(source, node.arguments[i]);
          if (!call) {
            continue;
          }
          const use = find(
            fn.body,
            (n) =>
              n.type === 'MemberExpression' &&
              same(source, n.object, param) &&
              limitCheck(source, n),
          );
          if (use) {
            check(call, use, false);
          }
        }
      },
    };
  },
  /byteLength|size|\\u/u,
  {
    description:
      'Disallow enforcing size limits or truncating Fetch Request/Response bodies only after buffering the entire payload into memory.',
    url: 'https://github.com/irvinebroque/oxlint-no-unbounded-body-read',
  },
);

export default {
  meta: { name: 'oxlint-no-unbounded-body-read' },
  rules: { 'no-unbounded-body-read': rule },
};

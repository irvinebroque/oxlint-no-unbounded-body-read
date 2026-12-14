const SKIP = new Set(['parent', 'loc', 'range', 'tokens', 'comments']);

let visitorKeys;

export function setVisitorKeys(keys) {
  if (keys) {
    visitorKeys = keys;
  }
}

export function walk(node, visitor, parent) {
  if (!node || visitor(node, parent) === false) {
    return;
  }
  const keys = visitorKeys?.[node.type];
  if (keys) {
    for (const key of keys) {
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (item && typeof item.type === 'string') {
            walk(item, visitor, node);
          }
        }
      } else if (child && typeof child.type === 'string') {
        walk(child, visitor, node);
      }
    }
    return;
  }
  for (const key of Object.keys(node)) {
    if (SKIP.has(key)) {
      continue;
    }
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item.type === 'string') {
          walk(item, visitor, node);
        }
      }
    } else if (child && typeof child.type === 'string') {
      walk(child, visitor, node);
    }
  }
}

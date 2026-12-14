// A checker for the rules of OpenAPI 3.1 that can be verified without a validator library: the
// shape of the document, unique operation ids, every path parameter declared, every `$ref` and
// security scheme resolvable, and none of the 3.0-only constructs that 3.1 dropped. It returns
// the list of violations; an empty list is a document that passes.

const METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);
const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);
const COMPONENT_NAME = /^[a-zA-Z0-9._-]+$/;

type Json = Record<string, any>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function resolvePointer(doc: Json, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined;
  let node: any = doc;
  for (const raw of ref.slice(2).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!isObject(node) && !Array.isArray(node)) return undefined;
    node = (node as any)[key];
  }
  return node;
}

export function validateOpenApi31(doc: unknown): string[] {
  const errors: string[] = [];
  const fail = (where: string, message: string) => errors.push(`${where}: ${message}`);
  if (!isObject(doc)) return ['document: must be an object'];

  if (typeof doc.openapi !== 'string' || !/^3\.1\.\d+$/.test(doc.openapi)) {
    fail('openapi', `must be a 3.1.x version string, got ${JSON.stringify(doc.openapi)}`);
  }
  if (!isObject(doc.info)) fail('info', 'is required');
  else {
    if (typeof doc.info.title !== 'string' || !doc.info.title) fail('info.title', 'is required');
    if (typeof doc.info.version !== 'string' || !doc.info.version)
      fail('info.version', 'is required');
  }
  if (doc.servers !== undefined) {
    if (!Array.isArray(doc.servers)) fail('servers', 'must be an array');
    else
      doc.servers.forEach(
        (s, i) => typeof s?.url === 'string' || fail(`servers[${i}]`, 'needs a url')
      );
  }
  if (!isObject(doc.paths) && !isObject(doc.components) && !doc.webhooks) {
    fail('document', 'needs paths, components or webhooks');
  }

  const schemes = isObject(doc.components?.securitySchemes) ? doc.components.securitySchemes : {};
  for (const [name, scheme] of Object.entries<any>(schemes)) {
    const where = `components.securitySchemes.${name}`;
    if (!COMPONENT_NAME.test(name)) fail(where, 'name has characters components do not allow');
    if (!['apiKey', 'http', 'oauth2', 'openIdConnect', 'mutualTLS'].includes(scheme?.type)) {
      fail(where, `unknown type ${JSON.stringify(scheme?.type)}`);
    }
    if (scheme?.type === 'apiKey') {
      if (!['query', 'header', 'cookie'].includes(scheme.in)) fail(where, 'apiKey needs in');
      if (typeof scheme.name !== 'string' || !scheme.name) fail(where, 'apiKey needs name');
    }
    if (scheme?.type === 'http' && typeof scheme.scheme !== 'string')
      fail(where, 'http needs scheme');
  }

  const declaredTags = new Set<string>();
  if (doc.tags !== undefined) {
    if (!Array.isArray(doc.tags)) fail('tags', 'must be an array');
    else {
      for (const tag of doc.tags) {
        if (typeof tag?.name !== 'string') fail('tags', 'every tag needs a name');
        else if (declaredTags.has(tag.name)) fail('tags', `duplicate tag ${tag.name}`);
        else declaredTags.add(tag.name);
      }
    }
  }

  const checkSecurity = (where: string, security: unknown) => {
    if (!Array.isArray(security)) return fail(where, 'must be an array');
    for (const requirement of security) {
      if (!isObject(requirement)) fail(where, 'requirements must be objects');
      else {
        for (const [name, scopes] of Object.entries(requirement)) {
          if (!(name in schemes)) fail(where, `names the undeclared scheme ${name}`);
          if (!Array.isArray(scopes)) fail(where, `scopes of ${name} must be an array`);
        }
      }
    }
  };

  const operationIds = new Set<string>();
  const paths = isObject(doc.paths) ? doc.paths : {};
  for (const [template, item] of Object.entries<any>(paths)) {
    const at = `paths.${template}`;
    if (!template.startsWith('/')) fail(at, 'must start with "/"');
    if (/:[A-Za-z_]/.test(template)) fail(at, 'still has a :name parameter');
    if (!isObject(item)) {
      fail(at, 'must be an object');
      continue;
    }
    const templateNames = [...template.matchAll(/\{([^}]+)\}/g)].map(m => m[1]);
    if (new Set(templateNames).size !== templateNames.length) fail(at, 'repeats a parameter');

    for (const [key, operation] of Object.entries<any>(item)) {
      if (!METHODS.has(key)) {
        if (!/^(summary|description|servers|parameters|\$ref|x-.*)$/.test(key)) {
          fail(at, `unknown key ${key}`);
        }
        continue;
      }
      const where = `${at}.${key}`;
      if (!isObject(operation)) {
        fail(where, 'must be an object');
        continue;
      }
      if (operation.operationId !== undefined) {
        if (typeof operation.operationId !== 'string') fail(where, 'operationId must be a string');
        else if (operationIds.has(operation.operationId)) {
          fail(where, `operationId ${operation.operationId} is not unique`);
        } else operationIds.add(operation.operationId);
      }
      for (const tag of operation.tags ?? []) {
        if (!declaredTags.has(tag)) fail(where, `uses the undeclared tag ${tag}`);
      }

      const seen = new Set<string>();
      const declared = new Set<string>();
      for (const [i, param] of (operation.parameters ?? []).entries()) {
        const p = isObject(param) && param.$ref ? resolvePointer(doc, param.$ref) : param;
        if (!isObject(p)) {
          fail(`${where}.parameters[${i}]`, 'must be an object or a resolvable $ref');
          continue;
        }
        if (typeof p.name !== 'string' || !['query', 'header', 'path', 'cookie'].includes(p.in)) {
          fail(`${where}.parameters[${i}]`, 'needs a name and a valid "in"');
          continue;
        }
        const id = `${p.in}:${p.name}`;
        if (seen.has(id)) fail(where, `parameter ${id} is listed twice`);
        seen.add(id);
        if (p.in === 'path') {
          declared.add(p.name);
          if (p.required !== true) fail(where, `path parameter ${p.name} must be required: true`);
        }
        if (p.schema === undefined && p.content === undefined) {
          fail(where, `parameter ${p.name} needs a schema or content`);
        }
      }
      for (const name of templateNames) {
        if (!declared.has(name)) fail(where, `path parameter {${name}} is not declared`);
      }
      for (const name of declared) {
        if (!templateNames.includes(name)) fail(where, `declares {${name}}, which the path lacks`);
      }

      if (operation.requestBody !== undefined) {
        const body = operation.requestBody;
        if (!isObject(body) || (!body.$ref && !isObject(body.content))) {
          fail(where, 'requestBody needs content');
        }
      }
      if (!isObject(operation.responses) || Object.keys(operation.responses).length === 0) {
        fail(where, 'needs at least one response');
      } else {
        for (const [code, response] of Object.entries<any>(operation.responses)) {
          if (!/^([1-5]\d\d|[1-5]XX|default)$/.test(code)) fail(where, `bad status code ${code}`);
          if (!isObject(response)) fail(where, `response ${code} must be an object`);
          else if (!response.$ref && typeof response.description !== 'string') {
            fail(where, `response ${code} needs a description`);
          }
        }
      }
      if (operation.security !== undefined) checkSecurity(`${where}.security`, operation.security);
    }
  }

  // Every component name is legal, and every $ref in the document resolves.
  for (const [group, members] of Object.entries<any>(doc.components ?? {})) {
    if (!isObject(members)) continue;
    for (const name of Object.keys(members)) {
      if (!COMPONENT_NAME.test(name)) fail(`components.${group}`, `illegal name ${name}`);
    }
  }
  const walk = (node: unknown, where: string, inSchema: boolean) => {
    if (Array.isArray(node)) return node.forEach((n, i) => walk(n, `${where}[${i}]`, inSchema));
    if (!isObject(node)) return;
    if (typeof node.$ref === 'string' && resolvePointer(doc, node.$ref) === undefined) {
      fail(where, `$ref ${node.$ref} does not resolve`);
    }
    if (inSchema) {
      if ('nullable' in node)
        fail(where, '"nullable" is OpenAPI 3.0; 3.1 uses type: [..., "null"]');
      if (
        typeof node.exclusiveMinimum === 'boolean' ||
        typeof node.exclusiveMaximum === 'boolean'
      ) {
        fail(where, 'boolean exclusiveMinimum/exclusiveMaximum is OpenAPI 3.0');
      }
      if ('$schema' in node || '$defs' in node)
        fail(
          where,
          `${'$schema' in node ? '$schema' : '$defs'} must not be nested in the document`
        );
      const type = node.type;
      for (const t of Array.isArray(type) ? type : type === undefined ? [] : [type]) {
        if (!TYPES.has(t)) fail(where, `unknown type ${JSON.stringify(t)}`);
      }
      if (node.required !== undefined && !Array.isArray(node.required)) {
        fail(where, '"required" must be an array');
      }
    }
    for (const [key, value] of Object.entries(node)) {
      // Names inside these maps are free-form, not keywords.
      const childIsSchema = inSchema || key === 'schema';
      if (key === 'properties' && isObject(value)) {
        for (const [prop, schema] of Object.entries(value))
          walk(schema, `${where}.properties.${prop}`, true);
      } else if (
        key === 'example' ||
        key === 'examples' ||
        key === 'default' ||
        key === 'const' ||
        key === 'enum'
      ) {
        continue;
      } else {
        walk(value, `${where}.${key}`, childIsSchema);
      }
    }
  };
  walk(doc, '#', false);
  if (isObject(doc.components?.schemas)) {
    for (const [name, schema] of Object.entries(doc.components.schemas)) {
      walk(schema, `components.schemas.${name}`, true);
    }
  }
  if (doc.security !== undefined) checkSecurity('security', doc.security);
  return [...new Set(errors)];
}

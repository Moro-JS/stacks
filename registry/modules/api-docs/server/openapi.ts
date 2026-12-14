// Builds the OpenAPI 3.1 document from the kit's route table. Pure: routes and settings in,
// document and a list of problems out, so it is tested without a server.
import type { RouteDescription } from '@morojs/stacks/kit';
import { convert, type JsonObject } from './schema.js';

export interface OpenApiSettings {
  title: string;
  version: string;
  description?: string;
  servers: { url: string; description?: string }[];
  /** Path prefixes left out of the document. */
  exclude: string[];
  /**
   * Module name to the plain name its tag shows, overriding the module's manifest `title`
   * (`route.moduleTitle`); a module with neither is tagged by its name.
   */
  moduleTitles: Record<string, string>;
  /** Name of the session cookie, described in the `cookieAuth` security scheme. */
  sessionCookie: string;
}

export interface BuiltDocument {
  document: JsonObject;
  /** One line for each schema that could not be represented exactly. */
  problems: string[];
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

const SCHEMAS = '#/components/schemas';
const RESPONSES = '#/components/responses';

export function isExcluded(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some(raw => {
    const prefix = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
    return path === prefix || path.startsWith(`${prefix}/`) || prefix === '/';
  });
}

const pascal = (word: string): string =>
  word
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(part => part[0].toUpperCase() + part.slice(1))
    .join('');

/** `listOrgs` -> `List orgs`. */
function humanize(name: string): string {
  const spaced = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_.-]+/g, ' ')
    .toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

interface PathForm {
  /** The OpenAPI template, `/api/orgs/{id}`. */
  template: string;
  names: string[];
}

/**
 * `:id` becomes `{id}`; a `*` becomes `{wildcard}`. A route with an optional parameter
 * (`/orgs/:id?`) is served at two paths, which OpenAPI cannot express with one, so it gets one
 * path item for each.
 */
export function pathForms(path: string): PathForm[] {
  const star = path.replace(/\*/g, '{wildcard}');
  const templates = [star.replace(/:([A-Za-z_][A-Za-z0-9_]*)\??/g, '{$1}')];
  if (/\/:[A-Za-z_][A-Za-z0-9_]*\?/.test(star)) {
    templates.push(star.replace(/\/:[A-Za-z_][A-Za-z0-9_]*\?/g, '') || '/');
  }
  return templates.map(template => ({
    template,
    names: [...template.matchAll(/\{([^}]+)\}/g)].map(m => m[1]),
  }));
}

/** An id built from the path of a route that has no contract name: `GET /orgs/:id` -> `getOrgsById`. */
function plainOperationName(route: RouteDescription): string {
  const rest = route.path.replace(`/api/${route.module}`, '');
  const parts = rest
    .split('/')
    .filter(Boolean)
    .map(segment =>
      segment.startsWith(':')
        ? `By${pascal(segment.replace(/[:?]/g, ''))}`
        : segment === '*'
          ? 'Wildcard'
          : pascal(segment)
    );
  return `${route.method.toLowerCase()}${parts.join('') || 'Root'}`;
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

interface Parameter extends JsonObject {
  name: string;
  in: 'path' | 'query';
}

/** One OpenAPI parameter per property of an object schema. */
function parametersOf(
  schema: JsonObject,
  location: 'path' | 'query',
  components: Record<string, JsonObject>
): Parameter[] | null {
  let object = schema;
  const ref = typeof schema.$ref === 'string' ? schema.$ref : undefined;
  if (ref?.startsWith(`${SCHEMAS}/`)) {
    const target = components[ref.slice(SCHEMAS.length + 1)];
    if (!target) return null;
    object = target;
  }
  if (!isObject(object.properties)) return null;
  const required = Array.isArray(object.required) ? (object.required as string[]) : [];
  return Object.entries(object.properties).map(([name, property]) => {
    const { description, ...rest } = isObject(property) ? property : ({} as JsonObject);
    return {
      name,
      in: location,
      required: location === 'path' ? true : required.includes(name),
      ...(typeof description === 'string' ? { description } : {}),
      schema: rest,
    };
  });
}

const errorResponses: Record<string, [string, number, string]> = {
  ValidationFailed: ['validation_failed', 400, 'The path, query or body did not match its schema.'],
  Unauthenticated: ['unauthenticated', 401, 'No valid session or token.'],
  Forbidden: ['forbidden', 403, 'The caller lacks the permission the route needs.'],
  InternalError: [
    'internal',
    500,
    'Anything else; the message is generic and the detail is logged.',
  ],
};

function sharedComponents(): { schemas: Record<string, JsonObject>; responses: JsonObject } {
  const schemas: Record<string, JsonObject> = {
    SuccessEnvelope: {
      type: 'object',
      description: 'Every successful response. `data` is what the route returns.',
      required: ['success', 'data'],
      properties: { success: { const: true }, data: {} },
    },
    ErrorDetail: {
      type: 'object',
      required: ['path', 'message'],
      properties: {
        path: { type: 'string', description: 'Dotted path of the field that failed.' },
        message: { type: 'string' },
      },
    },
    ErrorEnvelope: {
      type: 'object',
      description: 'Every failed response.',
      required: ['success', 'error', 'code'],
      properties: {
        success: { const: false },
        error: { type: 'string', description: 'A message a person can read.' },
        code: { type: 'string', description: 'A stable code to branch on, such as `not_found`.' },
        details: { type: 'array', items: { $ref: `${SCHEMAS}/ErrorDetail` } },
      },
    },
  };
  const responses: JsonObject = {};
  for (const [name, [code, , description]] of Object.entries(errorResponses)) {
    responses[name] = {
      description: `${description} Code \`${code}\`.`,
      content: { 'application/json': { schema: { $ref: `${SCHEMAS}/ErrorEnvelope` } } },
    };
  }
  return { schemas, responses };
}

export function buildOpenApi(
  routes: readonly RouteDescription[],
  settings: OpenApiSettings
): BuiltDocument {
  const problems: string[] = [];
  const { schemas, responses } = sharedComponents();
  const paths: Record<string, JsonObject> = {};
  const usedIds = new Set<string>();
  const securityUsed = { cookieAuth: false, bearerAuth: false };

  const kept = routes.filter(route => !isExcluded(route.path, settings.exclude));
  const titleOf = (route: RouteDescription): string | undefined =>
    settings.moduleTitles[route.module] ?? route.moduleTitle;

  // Tag names are module titles; two modules with the same title fall back to their names.
  const tagOf = new Map<string, string>();
  for (const route of kept) {
    if (tagOf.has(route.module)) continue;
    const title = titleOf(route);
    const shared = title
      ? kept.some(r => r.module !== route.module && titleOf(r) === title)
      : false;
    tagOf.set(route.module, title && !shared ? title : route.module);
  }

  for (const route of kept) {
    const baseId = route.name
      ? `${route.module}.${route.name}`
      : `${route.module}.${plainOperationName(route)}`;
    const effectiveAuth =
      route.permission !== undefined && route.auth !== 'required' ? 'required' : route.auth;

    const convertPart = (
      part: 'params' | 'query' | 'body' | 'response',
      io: 'input' | 'output'
    ): JsonObject | undefined => {
      const zod = route[part];
      if (!zod) return undefined;
      const converted = convert(zod, io, `${baseId}.${part}`, schemas);
      problems.push(...converted.problems);
      return converted.schema;
    };
    const paramsSchema = convertPart('params', 'input');
    const querySchema = convertPart('query', 'input');
    const bodySchema = convertPart('body', 'input');
    const responseSchema = convertPart('response', 'output');
    const declared = paramsSchema ? parametersOf(paramsSchema, 'path', schemas) : null;
    const queryParams = querySchema ? parametersOf(querySchema, 'query', schemas) : null;
    if (paramsSchema && !declared) {
      problems.push(`${baseId}.params: not an object schema; every path parameter is a string`);
    }
    if (querySchema && !queryParams) {
      problems.push(`${baseId}.query: not an object schema; left out of the parameters`);
    }

    const forms = pathForms(route.path);
    forms.forEach((form, index) => {
      let operationId = index === 0 ? baseId : `${baseId}.${index + 1}`;
      for (let n = 2; usedIds.has(operationId); n += 1) operationId = `${baseId}.${n}`;
      usedIds.add(operationId);

      const parameters: Parameter[] = [];
      for (const name of form.names) {
        const found = declared?.find(p => p.name === name);
        parameters.push(found ?? { name, in: 'path', required: true, schema: { type: 'string' } });
      }
      for (const extra of declared ?? []) {
        if (!form.names.includes(extra.name) && index === 0) {
          problems.push(`${baseId}.params: "${extra.name}" is not in the path ${route.path}`);
        }
      }
      if (queryParams) parameters.push(...queryParams);

      const operation: JsonObject = {
        operationId,
        tags: [tagOf.get(route.module)!],
        summary: route.name ? humanize(route.name) : `${route.method} ${route.path}`,
        description: [
          effectiveAuth === 'public'
            ? 'Open to anyone.'
            : effectiveAuth === 'optional'
              ? 'Signing in is optional.'
              : 'Requires sign-in.',
          route.permission ? `Requires the permission \`${route.permission}\`.` : undefined,
        ]
          .filter(Boolean)
          .join(' '),
        'x-module': route.module,
        'x-auth': effectiveAuth,
        'x-requires-sign-in': effectiveAuth === 'required',
        ...(route.permission ? { 'x-permission': route.permission } : {}),
      };
      if (parameters.length > 0) operation.parameters = parameters;
      if (bodySchema) {
        operation.requestBody = {
          required: true,
          content: { 'application/json': { schema: bodySchema } },
        };
      }

      const scopes = route.permission ? [route.permission] : [];
      if (effectiveAuth === 'public') {
        operation.security = [];
      } else {
        securityUsed.cookieAuth = true;
        securityUsed.bearerAuth = true;
        operation.security = [
          { cookieAuth: scopes },
          { bearerAuth: scopes },
          ...(effectiveAuth === 'optional' ? [{}] : []),
        ];
      }

      const okSchema = responseSchema
        ? {
            allOf: [
              { $ref: `${SCHEMAS}/SuccessEnvelope` },
              { type: 'object', properties: { data: responseSchema } },
            ],
          }
        : { $ref: `${SCHEMAS}/SuccessEnvelope` };
      const result: JsonObject = {
        '200': {
          description: 'The route succeeded.',
          content: { 'application/json': { schema: okSchema } },
        },
      };
      const failures = ['InternalError'];
      if (route.params || route.query || route.body) failures.unshift('ValidationFailed');
      if (effectiveAuth === 'required') failures.push('Unauthenticated');
      if (route.permission) failures.push('Forbidden');
      for (const name of failures) {
        result[String(errorResponses[name][1])] = { $ref: `${RESPONSES}/${name}` };
      }
      operation.responses = Object.fromEntries(
        Object.entries(result).sort(([a], [b]) => Number(a) - Number(b))
      );

      const item = (paths[form.template] ??= {});
      const method = route.method.toLowerCase();
      if ((METHODS as readonly string[]).includes(method)) item[method] = operation;
    });
  }

  const securitySchemes: JsonObject = {};
  if (securityUsed.cookieAuth) {
    securitySchemes.cookieAuth = {
      type: 'apiKey',
      in: 'cookie',
      name: settings.sessionCookie,
      description: 'The session cookie set by signing in.',
    };
  }
  if (securityUsed.bearerAuth) {
    securitySchemes.bearerAuth = {
      type: 'http',
      scheme: 'bearer',
      description: 'A session token, for clients that are not a browser.',
    };
  }

  const components: JsonObject = { schemas, responses };
  if (Object.keys(securitySchemes).length > 0) components.securitySchemes = securitySchemes;

  const tagNames = [...new Set(tagOf.values())];
  const nameOfTag = (tag: string) => [...tagOf.entries()].find(([, t]) => t === tag)?.[0] ?? tag;
  const document: JsonObject = {
    openapi: '3.1.0',
    info: {
      title: settings.title,
      version: settings.version,
      ...(settings.description ? { description: settings.description } : {}),
    },
    servers: settings.servers,
    tags: tagNames.map(tag => ({
      name: tag,
      description: `Routes of the ${nameOfTag(tag)} module.`,
      'x-module': nameOfTag(tag),
    })),
    paths,
    components,
  };
  return { document, problems };
}

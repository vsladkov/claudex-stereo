// A validator for the JSON Schema subset the plugin's own output schemas use
// (type, properties, required, additionalProperties, items, enum, minimum,
// maximum, minLength). For a runtime that cannot enforce a schema itself, the
// companion checks the answer and asks again. A schema that asks for more
// than this subset is refused up front (unsupportedSchemaKeywords): a
// constraint nothing checks would pass any answer.

type Schema = Record<string, unknown>;

function typeOf(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  return typeof value === 'number' && Number.isInteger(value) ? 'integer' : typeof value;
}

function matchesType(value: unknown, wanted: string): boolean {
  const actual = typeOf(value);
  return actual === wanted || (wanted === 'number' && actual === 'integer');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const ENFORCED_KEYWORDS: ReadonlySet<string> = new Set([
  'type',
  'enum',
  'minLength',
  'minimum',
  'maximum',
  'items',
  'properties',
  'required',
  'additionalProperties',
]);
// Keywords that describe a schema and constrain nothing.
const ANNOTATION_KEYWORDS: ReadonlySet<string> = new Set([
  '$schema',
  '$id',
  '$comment',
  'title',
  'description',
  'default',
  'examples',
]);

const TYPE_NAMES: ReadonlySet<string> = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
]);

function isScalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

// Whether a keyword's value has the one form the check reads. `properties`
// and `items` hold schemas, which are judged on their own.
function hasCheckedForm(key: string, value: unknown): boolean {
  switch (key) {
    case 'type':
      return typeof value === 'string'
        ? TYPE_NAMES.has(value)
        : Array.isArray(value) &&
            value.length > 0 &&
            value.every((entry) => typeof entry === 'string' && TYPE_NAMES.has(entry));
    case 'enum':
      return Array.isArray(value) && value.every(isScalar);
    case 'minLength':
      return typeof value === 'number' && Number.isInteger(value) && value >= 0;
    case 'minimum':
    case 'maximum':
      return typeof value === 'number' && Number.isFinite(value);
    case 'required':
      return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
    case 'additionalProperties':
      return typeof value === 'boolean';
    case 'properties':
      return isRecord(value);
    default:
      return true;
  }
}

// What in `schema` validateJsonSchema would not check, each with the path of
// the schema it is in: a keyword outside the subset, or a keyword whose value
// is not in the form the check reads. None means every constraint the schema
// states is enforced.
export function unsupportedSchemaKeywords(schema: unknown, path = '$'): string[] {
  if (!isRecord(schema)) {
    return [`${path} (not a schema object)`];
  }
  const found: string[] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (ANNOTATION_KEYWORDS.has(key)) {
      continue;
    }
    if (!ENFORCED_KEYWORDS.has(key)) {
      found.push(`${key} at ${path}`);
    } else if (!hasCheckedForm(key, value)) {
      found.push(`${key} at ${path} (not in a form that is checked)`);
    } else if (key === 'properties') {
      for (const [name, property] of Object.entries(value as Schema)) {
        found.push(...unsupportedSchemaKeywords(property, `${path}.${name}`));
      }
    } else if (key === 'items') {
      found.push(...unsupportedSchemaKeywords(value, `${path}[]`));
    }
  }
  return found;
}

// A number JSON.parse could not represent (1e400 reads as Infinity) would be
// written back as null: wherever one is, the value is not what was answered.
function nonFiniteNumbers(value: unknown, path: string): string[] {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? [] : [`${path} is a number too large to represent`];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => nonFiniteNumbers(item, `${path}[${index}]`));
  }
  if (isRecord(value)) {
    return Object.entries(value).flatMap(([key, item]) => nonFiniteNumbers(item, `${path}.${key}`));
  }
  return [];
}

// Every way `value` departs from `schema`, each naming the path it is at
// (`$.findings[0].severity`); none means the value is valid.
export function validateJsonSchema(value: unknown, schema: unknown): string[] {
  return [...nonFiniteNumbers(value, '$'), ...validate(value, schema, '$')];
}

function validate(value: unknown, schema: unknown, path: string): string[] {
  if (!isRecord(schema)) {
    return [];
  }
  const errors: string[] = [];
  const types =
    typeof schema.type === 'string'
      ? [schema.type]
      : Array.isArray(schema.type)
        ? schema.type.filter((entry): entry is string => typeof entry === 'string')
        : [];
  if (types.length > 0 && !types.some((wanted) => matchesType(value, wanted))) {
    return [`${path} must be ${types.join(' or ')}, not ${typeOf(value)}`];
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((allowed) => allowed === value)) {
    errors.push(
      `${path} must be one of ${schema.enum.map((entry) => JSON.stringify(entry)).join(', ')}`,
    );
  }
  if (typeof value === 'string' && typeof schema.minLength === 'number') {
    // Characters, not UTF-16 units: one emoji is one.
    if ([...value].length < schema.minLength) {
      errors.push(`${path} must have at least ${schema.minLength} character(s)`);
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path} must be at least ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path} must be at most ${schema.maximum}`);
    }
  }
  if (Array.isArray(value) && isRecord(schema.items)) {
    value.forEach((item, index) => {
      errors.push(...validate(item, schema.items as Schema, `${path}[${index}]`));
    });
  }
  if (isRecord(value)) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (typeof key === 'string' && !Object.hasOwn(value, key)) {
        errors.push(`${path}.${key} is required`);
      }
    }
    for (const [key, item] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        errors.push(...validate(item, properties[key], `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key} is not an allowed property`);
      }
    }
  }
  return errors;
}

// The JSON object in a model's answer: the whole text, or the one fenced
// block or outermost braces inside it. Null when none parses.
export function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(trimmed);
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  const candidates = [
    trimmed,
    fenced?.[1] ?? '',
    start !== -1 && end > start ? trimmed.slice(start, end + 1) : '',
  ];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) {
        return parsed;
      }
    } catch {
      // Try the next reading of the text.
    }
  }
  return null;
}

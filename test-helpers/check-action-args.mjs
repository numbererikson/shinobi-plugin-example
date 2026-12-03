// Shared by the tests of every plugin in this repository.
//
// Shinobi (0.19.0 and newer) checks the arguments of every tool call against
// the tool's inputSchema before the handler runs: for a call from an MCP
// client, for a button, a text field or a form on a plugin page, and for a
// button on a notification. A page that sends an argument the schema does not
// describe gets "invalid arguments: unknown argument 'x'", and its button does
// nothing. These helpers let a test find that before a user does:
//
//   checkArgs(schema, args)        the check Shinobi makes, with the same answers
//   collectActions(blocks)         every tool call a rendered page can send
//   watchPage(def, into)           the same, gathered at every render of a page
//   notificationActions(pushes)    every tool call the buttons of pushes can send
//   problemsWith(actions, tools)   what is wrong with them, as readable lines
//   watchReads(tool, args, reads)  which arguments a handler really reads
//   undeclaredReads(reads, tools)  the ones its schema does not declare
//
// Plain ESM, no dependency.

// ---- the check ------------------------------------------------------------------
// A port of Shinobi's src/lib/validate-args.ts. Checked: type, enum, const,
// required, properties, additionalProperties, items, minimum, maximum,
// exclusiveMinimum, exclusiveMaximum, minLength, maxLength, pattern, minItems,
// maxItems. A schema (or a part of one) with anyOf, oneOf, allOf, not, if or
// $ref is passed through unchecked. Accepted spellings: text that spells a
// number or a boolean where the schema wants one, a number where it wants
// text, a JSON-encoded list or object where it wants one, and null for an
// optional argument ("not given"). `__proto__` is never an argument.

const UNCHECKED_KEYWORDS = ['anyOf', 'oneOf', 'allOf', 'not', 'if', '$ref'];
const MAX_REPORTED = 5;

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function typeList(type) {
  if (typeof type === 'string') return [type];
  if (Array.isArray(type)) {
    const names = type.filter((t) => typeof t === 'string');
    return names.length > 0 ? names : null;
  }
  return null;
}

function isType(type, value) {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
    case 'null':
      return value === null;
    default:
      return true; // a type the check does not know is not a reason to refuse
  }
}

/** The value in the spelling the schema asks for, or unchanged when it cannot be read that way. */
function coerce(types, value) {
  if (types.some((t) => isType(t, value))) return value;
  if (typeof value === 'string') {
    const text = value.trim();
    if ((types.includes('number') || types.includes('integer')) && /^-?\d+(\.\d+)?$/.test(text)) {
      const n = Number(text);
      if (Number.isFinite(n) && (types.includes('number') || Number.isInteger(n))) return n;
    }
    if (types.includes('boolean') && (text === 'true' || text === 'false')) return text === 'true';
    if ((types.includes('array') && text.startsWith('[')) || (types.includes('object') && text.startsWith('{'))) {
      try {
        const parsed = JSON.parse(text);
        if (types.some((t) => (t === 'array' || t === 'object') && isType(t, parsed))) return parsed;
      } catch {
        // not JSON: reported as the wrong type below
      }
    }
  }
  if (typeof value === 'number' && Number.isFinite(value) && types.includes('string')) return String(value);
  return value;
}

const A_TYPE = { string: 'text', number: 'a number', integer: 'a whole number', boolean: 'true or false', array: 'a list', object: 'an object', null: 'null' };

function show(value) {
  if (Array.isArray(value)) return 'a list';
  if (isPlainObject(value)) return 'an object';
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

const named = (path) => (path === '' ? 'the arguments' : `argument '${path}'`);

function check(schema, value, path, errors) {
  if (UNCHECKED_KEYWORDS.some((k) => k in schema)) return value;

  const types = typeList(schema.type);
  let v = value;
  if (types) {
    v = coerce(types, value);
    if (!types.some((t) => isType(t, v))) {
      errors.push(`${named(path)} must be ${types.map((t) => A_TYPE[t] ?? t).join(' or ')} (got ${show(value)})`);
      return value;
    }
  }

  const allowed = schema.enum;
  if (Array.isArray(allowed) && !allowed.includes(v)) {
    errors.push(`${named(path)} must be one of: ${allowed.map((a) => String(a)).join(', ')} (got ${show(value)})`);
    return v;
  }
  if ('const' in schema && schema.const !== v) {
    errors.push(`${named(path)} must be ${show(schema.const)} (got ${show(value)})`);
    return v;
  }

  if (typeof v === 'number') {
    const { minimum, maximum, exclusiveMinimum, exclusiveMaximum } = schema;
    if (typeof minimum === 'number' && v < minimum) errors.push(`${named(path)} must be at least ${minimum} (got ${v})`);
    if (typeof maximum === 'number' && v > maximum) errors.push(`${named(path)} must be at most ${maximum} (got ${v})`);
    if (typeof exclusiveMinimum === 'number' && v <= exclusiveMinimum) errors.push(`${named(path)} must be more than ${exclusiveMinimum} (got ${v})`);
    if (typeof exclusiveMaximum === 'number' && v >= exclusiveMaximum) errors.push(`${named(path)} must be less than ${exclusiveMaximum} (got ${v})`);
  }

  if (typeof v === 'string') {
    const { minLength, maxLength, pattern } = schema;
    if (typeof minLength === 'number' && v.length < minLength) {
      errors.push(minLength === 1 ? `${named(path)} must not be empty` : `${named(path)} must be at least ${minLength} characters (got ${v.length})`);
    }
    if (typeof maxLength === 'number' && v.length > maxLength) errors.push(`${named(path)} must be at most ${maxLength} characters (got ${v.length})`);
    if (typeof pattern === 'string') {
      let matches = true;
      try {
        matches = new RegExp(pattern, 'u').test(v);
      } catch {
        matches = true; // a pattern the engine cannot read is the schema's fault, not the caller's
      }
      if (!matches) errors.push(`${named(path)} does not have the expected form (${pattern})`);
    }
  }

  if (Array.isArray(v)) {
    const { minItems, maxItems, items } = schema;
    if (typeof minItems === 'number' && v.length < minItems) errors.push(`${named(path)} needs at least ${minItems} item${minItems === 1 ? '' : 's'} (got ${v.length})`);
    if (typeof maxItems === 'number' && v.length > maxItems) errors.push(`${named(path)} takes at most ${maxItems} item${maxItems === 1 ? '' : 's'} (got ${v.length})`);
    if (isPlainObject(items)) return v.map((item, i) => check(items, item, `${path}[${i}]`, errors));
    return v;
  }

  if (isPlainObject(v) && (types?.includes('object') || isPlainObject(schema.properties))) return checkObject(schema, v, path, errors);
  return v;
}

function checkObject(schema, value, path, errors) {
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required.filter((r) => typeof r === 'string') : [];
  const extra = schema.additionalProperties;
  const out = {};
  // defineProperty, not assignment: a key named __proto__ must stay a plain key.
  const keep = (key, kept) => Object.defineProperty(out, key, { value: kept, enumerable: true, writable: true, configurable: true });

  for (const [key, raw] of Object.entries(value)) {
    const childPath = path === '' ? key : `${path}.${key}`;
    if (key === '__proto__') {
      errors.push(`unknown argument '${childPath}'`);
      continue;
    }
    const sub = Object.hasOwn(properties, key) ? properties[key] : undefined;
    if (!isPlainObject(sub)) {
      if (extra === false) {
        const takes = Object.keys(properties);
        errors.push(`unknown argument '${childPath}'${path === '' ? ` (this tool takes: ${takes.length > 0 ? takes.join(', ') : 'no arguments'})` : ''}`);
      } else {
        keep(key, isPlainObject(extra) ? check(extra, raw, childPath, errors) : raw);
      }
      continue;
    }
    const nullable = typeList(sub.type)?.includes('null') ?? false;
    if ((raw === null || raw === undefined) && !required.includes(key) && !nullable) continue; // "not given"
    keep(key, check(sub, raw, childPath, errors));
  }

  for (const key of required) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) errors.push(`${named(path === '' ? key : `${path}.${key}`)} is required`);
  }
  return out;
}

/**
 * What Shinobi answers to a call of a tool with this inputSchema and these
 * arguments: `{ ok: true, args }` with the arguments as the handler receives
 * them, or `{ ok: false, error }` with the message the caller is shown.
 */
export function checkArgs(inputSchema, rawArgs) {
  if (rawArgs !== undefined && rawArgs !== null && !isPlainObject(rawArgs)) {
    return { ok: false, error: `the arguments must be an object (got ${show(rawArgs)})` };
  }
  const args = rawArgs ?? {};
  if (!isPlainObject(inputSchema)) return { ok: true, args };

  const errors = [];
  const checked = check(inputSchema, args, '', errors);
  if (errors.length > 0) {
    const shown = errors.slice(0, MAX_REPORTED).join('; ');
    return { ok: false, error: errors.length > MAX_REPORTED ? `${shown}; and ${errors.length - MAX_REPORTED} more` : shown };
  }
  return { ok: true, args: isPlainObject(checked) ? checked : args };
}

// ---- what a page can send -------------------------------------------------------
// As the dashboard sends it: a button sends its `args`; a text field sends
// { ...args, [arg]: <the typed text, trimmed, never empty> }; a form sends
// { ...args, <name>: <value>, … } with a toggle, a slider and a select always
// in it, a number as a number, and an empty text or number left out.

const INPUT_MAX = 500; // Shinobi's limits when a block names none
const TEXT_MAX = { text: 200, textarea: 1000 };

const fieldKind = (f) => (['text', 'textarea', 'number', 'select', 'slider', 'toggle'].includes(f.kind) ? f.kind : 'text');
const optionValues = (f) => (Array.isArray(f.options) ? f.options : []).map((o) => (o && typeof o === 'object' ? o.value : o)).filter((v) => typeof v === 'string' && v !== '');
const numberOr = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/** One value a user can send through a form field: the lowest or first one, or the highest or last one. */
function fieldSample(f, high) {
  const kind = fieldKind(f);
  if (kind === 'toggle') return high ? true : f.value === true;
  if (kind === 'select') {
    const values = optionValues(f);
    return high ? values.at(-1) : (values.includes(f.value) ? f.value : values[0]);
  }
  if (kind === 'number' || kind === 'slider') {
    const min = numberOr(f.min, kind === 'slider' ? 0 : undefined);
    const max = numberOr(f.max, kind === 'slider' ? 10 : undefined);
    if (high) return max ?? numberOr(f.value, min ?? 1);
    return min ?? numberOr(f.value, Math.min(1, max ?? 1));
  }
  return typeof f.value === 'string' && f.value.trim() !== '' ? f.value.trim() : 'x';
}

/**
 * Every tool call the blocks of a rendered page can send, as
 * `{ tool, args, from, typed }`. `from` says where on the page it comes from.
 * `typed` names the arguments a user types as free text, with the number of
 * characters the page lets them type.
 *
 * A form gives several calls: its lowest values, its highest values, only
 * the fields it marks as required, and one per further choice of each select,
 * so every value a field offers is seen.
 * `sample(tool, name)` may return the text to use for a text field whose
 * tool expects a certain form (a date, a time); the default is the field's
 * own value, or "x".
 */
export function collectActions(blocks, { sample = () => undefined } = {}) {
  const out = [];
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== 'object') continue;

    if (block.type === 'actions') {
      for (const b of Array.isArray(block.buttons) ? block.buttons : []) {
        if (b && typeof b.tool === 'string') out.push({ tool: b.tool, args: { ...(b.args ?? {}) }, from: `button "${b.label ?? b.tool}"`, typed: {} });
      }
    }

    if (block.type === 'input' && typeof block.tool === 'string' && typeof block.arg === 'string') {
      const text = sample(block.tool, block.arg) ?? 'x';
      out.push({
        tool: block.tool,
        args: { ...(block.args ?? {}), [block.arg]: text },
        from: `text field "${block.label ?? block.placeholder ?? block.button ?? block.arg}"`,
        typed: { [block.arg]: numberOr(block.maxLength, INPUT_MAX) },
      });
    }

    if (block.type === 'form' && typeof block.tool === 'string') {
      const fields = (Array.isArray(block.fields) ? block.fields : []).filter((f) => f && typeof f.name === 'string');
      const name = `form "${block.title ?? block.button ?? block.tool}"`;
      const typed = {};
      for (const f of fields) {
        const kind = fieldKind(f);
        if (kind === 'text' || kind === 'textarea') typed[f.name] = numberOr(f.maxLength, TEXT_MAX[kind]);
      }
      const filled = (high, choice = {}) => {
        const args = { ...(block.args ?? {}) };
        for (const f of fields) {
          const kind = fieldKind(f);
          const given = (kind === 'text' || kind === 'textarea') ? sample(block.tool, f.name) : undefined;
          args[f.name] = Object.hasOwn(choice, f.name) ? choice[f.name] : given ?? fieldSample(f, high);
        }
        return args;
      };
      out.push({ tool: block.tool, args: filled(false), from: `${name}, lowest values`, typed });
      out.push({ tool: block.tool, args: filled(true), from: `${name}, highest values`, typed });
      // What goes out when the user fills in only what the form insists on: a
      // toggle, a slider and a select always have a value, the rest may be empty.
      const bare = { ...(block.args ?? {}) };
      for (const f of fields) {
        const kind = fieldKind(f);
        if (kind === 'toggle' || kind === 'slider' || kind === 'select' || f.required === true) bare[f.name] = filled(false)[f.name];
      }
      out.push({ tool: block.tool, args: bare, from: `${name}, only the required fields`, typed });
      for (const f of fields) {
        if (fieldKind(f) !== 'select') continue;
        for (const value of optionValues(f).slice(1, -1)) {
          out.push({ tool: block.tool, args: filled(false, { [f.name]: value }), from: `${name}, ${f.name} = ${value}`, typed });
        }
      }
    }
  }
  return out;
}

/**
 * A page definition whose every render also writes the calls of that page
 * into `into`: register this in place of the plugin's own definition, and a
 * test sees the actions of every state any test rendered. Works for a render
 * that answers at once and for one that returns a promise.
 */
export function watchPage(def, into, options) {
  const note = (page) => {
    into.push(...collectActions(page?.blocks, options));
    return page;
  };
  return {
    ...def,
    render: (...args) => {
      const page = def.render(...args);
      return page && typeof page.then === 'function' ? page.then(note) : note(page);
    },
  };
}

/** Every tool call the buttons of these notifications can send (what was passed to registry.notify). */
export function notificationActions(notifications) {
  const out = [];
  for (const n of Array.isArray(notifications) ? notifications : []) {
    for (const a of Array.isArray(n?.actions) ? n.actions : []) {
      if (a && typeof a.tool === 'string') out.push({ tool: a.tool, args: { ...(a.args ?? {}) }, from: `notification "${n.title ?? ''}", button "${a.label ?? a.tool}"`, typed: {} });
    }
  }
  return out;
}

const schemaOf = (tools, name) => {
  const def = tools instanceof Map ? tools.get(name) : tools?.[name];
  return def && typeof def === 'object' ? def.inputSchema : undefined;
};
const knows = (tools, name) => (tools instanceof Map ? tools.has(name) : Object.hasOwn(tools ?? {}, name));

/**
 * What is wrong with these calls, one readable line each; empty when every
 * call would reach its handler. `tools` maps a tool name to its definition
 * (`{ inputSchema }`), as a Map or a plain object. Besides the check itself,
 * a text a user types may not be longer on the page than the schema takes.
 */
export function problemsWith(actions, tools) {
  const problems = new Set();
  for (const a of actions) {
    if (!knows(tools, a.tool)) {
      problems.add(`${a.from}: calls ${a.tool}, which this plugin does not register`);
      continue;
    }
    const schema = schemaOf(tools, a.tool);
    const checked = checkArgs(schema, a.args);
    if (!checked.ok) problems.add(`${a.from} → ${a.tool} ${JSON.stringify(a.args)}: ${checked.error}`);
    for (const [arg, length] of Object.entries(a.typed ?? {})) {
      const limit = isPlainObject(schema) && isPlainObject(schema.properties) && isPlainObject(schema.properties[arg]) ? schema.properties[arg].maxLength : undefined;
      if (typeof limit === 'number' && length > limit) {
        problems.add(`${a.from} → ${a.tool}: the page lets ${length} characters be typed into '${arg}', the schema takes ${limit}`);
      }
    }
  }
  return [...problems];
}

// ---- what a handler reads -------------------------------------------------------

const NOT_ARGUMENTS = new Set(['toJSON', 'then', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', 'length']);

/**
 * `args` wrapped so that every argument the handler of `tool` asks for by name
 * is written into `reads` (a Map of tool name → Set of names). Pass the result
 * to the handler in place of the arguments.
 */
export function watchReads(tool, args, reads) {
  if (!isPlainObject(args)) return args;
  if (!reads.has(tool)) reads.set(tool, new Set());
  const seen = reads.get(tool);
  const note = (key) => {
    if (typeof key === 'string' && !NOT_ARGUMENTS.has(key)) seen.add(key);
  };
  return new Proxy(args, {
    get(target, key, receiver) {
      note(key);
      return Reflect.get(target, key, receiver);
    },
    has(target, key) {
      note(key);
      return Reflect.has(target, key);
    },
  });
}

/**
 * The arguments handlers read that their schema does not declare, as
 * "tool: name" lines. Since Shinobi refuses or drops what a schema does not
 * declare, such an argument can never arrive: the schema or the handler is wrong.
 */
export function undeclaredReads(reads, tools) {
  const out = [];
  for (const [tool, names] of reads) {
    const schema = schemaOf(tools, tool);
    const declared = isPlainObject(schema) && isPlainObject(schema.properties) ? schema.properties : {};
    for (const name of names) if (!Object.hasOwn(declared, name)) out.push(`${tool}: ${name}`);
  }
  return out.sort();
}

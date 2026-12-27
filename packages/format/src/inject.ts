import { ev } from "@intl-t/format/eval";
import { format } from "@intl-t/format/formatters";
import { globalState, type FormatOptions } from "@intl-t/format/state";
import type { Values, Content, Variables } from "@intl-t/format/types";

export { ev };

export function nested(content: string) {
  const matches = content.matchAll(/(?<!`)({|})/g);
  let open = 0;
  let startIndex: number | undefined;
  for (const { index, 0: match } of matches) {
    if (match == `{`) open++ == 0 && (startIndex = index);
    else if (--open == 0 ? true : open < 0 && (open = 0))
      return { value: content.slice(startIndex, index + 1), index: startIndex, offset: index };
  }
  return null;
}

// Hardened against catastrophic backtracking (CWE-1333 / GHSA-rgx2-wxxf-mhq9):
// every alternative in the repeated group starts with a distinct character and matches an
// atomic, non-overlapping token, so a fragment never splits exponentially many ways.
export const variableRegex =
  /{{?(\w+|(?:\((?:[^()]|\([^()]*\))*\)|[=+!><\-&|%*/?:#\w]|{\w+}|"[^"]*"|'[^']*')+)\s*(?:[,.;]+\s*(\w+)\s*)?(?:[,.;]+(.*))?}}?/s;
export const instructionsRegex =
  /(?:(?<t1>(?<k1>\w+))|(?<kn1>'|")(?<k2>.*?)(?<!`)\k<kn1>|(?<k3>(?:[=+!><\-&|%*?:]*(?:#|\([^()]*\)|\w|{\w+}|(?<kn2>'|").*?(?<!`)\k<kn2>|\[[^\]]*\]|\/[^/]*\/w*))+))(?:[\s=>]|:(?!:\w))*(?:(?<=[\s:=>])(?<t_1>(?<v1>[\w#+-]+))(?=$|[,\s;])|(?<vn1>'|")(?<v2>.*?)(?<!`)\k<vn1>|(?<v3>{.*(?<!`)(?<vn2>})))|:?:?(?<t2>(?<k4>\w+))(?:[\\/](?<t_2>(?<v4>[\w.,+-]+))|\((?:(?<t_3>(?<v5>\w+))|(?<vn3>'|")(?<v6>.*?)(?<!`)\k<vn3>)\))?/s;
// Second layer: a single {…} fragment longer than this is treated as literal text instead of
// being parsed, bounding worst-case regex work regardless of future pattern edits.
export const MAX_FRAGMENT_LENGTH = 1e4;

// Values are data, never template syntax. Each inserted value is escaped with the template escape
// character (`) so no parser reads braces, `#`, markup, quotes or backticks from it, and only the
// outermost call unescapes. Callers that parse the output further (option branches, React chunk
// injection) pass KEEP_ESCAPES and unescape once they are done.
export const KEEP_ESCAPES = Symbol.for("intl-t.inject.keep-escapes");
const escapeValue = (value: unknown) => String(value).replace(/[`{}#<>"']/g, "`$&");
export const unescapeContent = (content: string) => content.replace(/`(.)/g, "$1");
const own = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

// ICU `plural` / `selectordinal` select CLDR categories with Intl.PluralRules (cached per locale and type).
const CLDR_CATEGORY = /^(zero|one|two|few|many|other)$/;
const EXACT = /^=\s*(-?\d+(?:\.\d+)?)$/;
const pluralRules = new Map<string, Intl.PluralRules>();
function pluralCategory(n: number, locale: string | undefined, type: Intl.PluralRuleType) {
  const id = `${locale}|${type}`;
  let rules = pluralRules.get(id);
  if (!rules) {
    try {
      rules = new Intl.PluralRules(locale, { type });
    } catch {
      rules = new Intl.PluralRules(undefined, { type });
    }
    pluralRules.set(id, rules);
  }
  return rules.select(n);
}
const instructionRegex = /{(.*)}/s;

export function instructionsMatch(content: string) {
  const instructions = [] as RegExpMatchArray[];
  let match: RegExpMatchArray | null;
  while ((match = content.match(instructionsRegex))) {
    const { groups = {}, index = 0 } = match;
    for (let k of ["k", "v", "t", "kn", "vn", "tn"]) for (let i = 1; !groups[k] && i <= 6; i++) groups[k] ??= groups[k + i]!;
    if (groups?.vn == "}") {
      const { value, offset } = nested(groups.v!) as { value: string; offset: number };
      content = content.slice(match[0].indexOf(groups.v!) + index + offset);
      groups.v = value.match(instructionRegex)?.[1] || value;
    } else content = content.slice(index + match[0].length);
    instructions.push(match);
  }
  return instructions;
}

export interface InjectOptions extends Record<string, any> {
  fallback?: string;
  onMissingVariable?: "keep" | "empty" | ((name: string, target: string) => any);
  evaluator?: typeof ev;
}
export function injectVariables<T extends string, V extends Values>(
  content: T = "" as T,
  variables: Partial<Variables<T>> & V = {} as any,
  formatOptions: FormatOptions = this || {},
) {
  if (!content || !variables || !(content.includes("{") || content.includes("`"))) return content as never;
  const {
    fallback = "",
    onMissingVariable = "keep",
    locale = globalState.locale,
    enabledEval,
    evaluator = ev,
  } = formatOptions as InjectOptions;
  let match: RegExpMatchArray | null | undefined;
  let fragment: ReturnType<typeof nested>;
  const matches = new Set();
  let cursor = 0;
  while ((fragment = nested(content.slice(cursor)))) {
    if (fragment.value.length > MAX_FRAGMENT_LENGTH) {
      // Over-long fragment: leave it as literal text and advance past it.
      cursor += fragment.offset + 1;
      continue;
    }
    if (!(match = fragment.value.match(variableRegex))) break;
    let [target, key = fallback as string, action = "", instruction = action] = match;
    if (matches.has(target)) {
      cursor += content.slice(cursor).indexOf(target) + target.length;
      continue;
    }
    matches.add(target);
    if (fallback) key = key.replace(/#+/g, fallback);
    let v: any;
    if (!key.match(/^\w+$/)) {
      const k = key.match(/\w+/)?.[0] ?? fallback;
      // single pass: an inserted JSON value is never scanned again
      key = key.replace(/{(\w+)}|(\w+)/g, (m, ref, word = ref) => (own(variables, word) ? JSON.stringify(variables[word]) : m));
      v = evaluator?.(key, enabledEval);
      key = k;
    } else v = variables[key];
    let value;
    if (v === undefined) {
      if (typeof onMissingVariable === "function") v = onMissingVariable(key, target);
      else {
        if (onMissingVariable !== "keep") content = content.replaceAll(target, "") as T;
        else cursor += content.slice(cursor).indexOf(target) + target.length;
        continue;
      }
    }
    const icuType = /^(plural|selectordinal|ordinal)$/i.exec(action.trim())?.[1].toLowerCase();
    const options = { ...formatOptions } as any;
    const instructions = instructionsMatch(instruction).map(({ groups = {} }) => {
      const { k: name, v: val, t, t_ } = groups;
      action += "\n" + (t || "") + "\n" + (t_ || "");
      options[name] = val;
      return { name, val };
    });
    action += `\n${key}`;
    switch (true) {
      case typeof v === "function" || /^(react|chunk)s?$/im.test(action):
        value = `<${key} ${instruction}/>`;
        break;
      case Array.isArray(v):
        value = escapeValue(format.list(v as string[], options, locale));
        break;
      case /^(time)?(relativ[eoa]|remain(ing)?)s?(time?)?$/im.test(action):
        value = escapeValue(format.relative(v, options, locale));
        break;
      case v instanceof Date ||
        (/^(time|now|hou?ra?|tiempo|today|date|fecha)s?$/im.test(action) &&
          (isNaN(new Date(v as string).getTime()) ? false : ((v = new Date(v as string)), true))):
        if (action.match(/^(short|sm)$/im)) options.style = "short";
        else if (action.match(/^(medium|md)$/im)) options.style = "medium";
        else if (action.match(/^(long|lg|verbose)$/im)) options.style = "long";
        else if (action.match(/^(full|xl)$/im)) options.style = "full";
        if (/^verbose$/im.test(action)) ((options.timeStyle ??= options.style), (options.dateStyle ??= options.style));
        else if (!options.timeStyle && !/^(date|fecha|today)s?$/im.test(action) && /^(time|now|tiempo|hou?ra?)s?$/im.test(action))
          options.timeStyle = options.style || "short";
        else options.dateStyle ??= options.style;
        value = escapeValue(format.date(v, options, locale));
        break;
      default: {
        // ICU semantics for typed plural/selectordinal: exact `=N` (on n), then the CLDR category of
        // n - offset, then extended intl-t guards, then `other`. `zero` also matches n = 0 (intl-t extension).
        const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
        const icu = icuType && Number.isFinite(n);
        if (icu) {
          const category = pluralCategory(n - (Number(options.offset) || 0), locale, icuType === "plural" ? "cardinal" : "ordinal");
          const exact = instructions.find(({ name }) => Number(EXACT.exec(name)?.[1]) === n);
          const zero = n === 0 ? instructions.find(({ name }) => name === "zero") : undefined;
          const match = category === "other" ? undefined : instructions.find(({ name }) => name === category);
          value = (exact ?? zero ?? match)?.val;
        }
        if (value === undefined)
          for (let { name, val } of instructions) {
            if (icu && CLDR_CATEGORY.test(name)) continue;
            try {
              if (
                v == name.match(/^=?(?<k>'|")(.*)(?<!`)\k<k>$/)?.[2] ||
                (EXACT.test(name) && Number(EXACT.exec(name)![1]) === Number(v)) ||
                (/[^\w\s]/.test(name)
                  ? ((name = name.replace(/(?<![=<>&|!])([=&|])(?![=&|])/g, "$1$1")),
                    /\/.+\/\w*$/.test(name) && (name += ".test(String(#))"),
                    (name = name.replace(/(?<=[|&])(?=[=<>])/g, "#")),
                    /^[^\w#"'/({`[\]]/.test(name) ? (name = `#${name}`) : null,
                    // single pass: an inserted JSON value is never scanned again
                    (name = name.replace(/#|{(\w+)}/g, (_, ref) => JSON.stringify(ref === undefined ? v : variables[ref]))),
                    evaluator?.(name, enabledEval))
                  : name == v) ||
                /^(ot(her|r[ao])|alway)s?$/im.test(name) ||
                (v ? /^(yea?[hs]?|y[ue]p|true?|s[íi].?|[sytv])$/im.test(name) : /^(no.?|false?|[nf])$/im.test(name)) ||
                (typeof v === "number" || !isNaN(v)
                  ? (v == 0 && /^([zc]ero|draw|tie|tabl[ea])s?$/i.test(name)) ||
                    (action.includes("ordinal") &&
                      String(v).match(
                        /^(one|uno)s?$/i.test(name)
                          ? /(?<!1)1$/
                          : /^(two|do[zs]e?n?)s?$/i.test(name)
                            ? /(?<!1)2$/
                            : /^(thre+|tre)s?$/i.test(name)
                              ? /(?<!1)3$/
                              : (null as unknown as string),
                      )) ||
                    (v == 1 && /^(one|[ui]nit|uno)s?$/i.test(name)) ||
                    (v == 2 && /^(two|pai?r|du(ale?|o)|do[sz]e?n?)s?$/i.test(name)) ||
                    (v == 3 && /^(thre+|tre|trio?)s?$/i.test(name)) ||
                    (v > 4 && v < Infinity && /^(many|a? *lot|much[ao]?)s?$/i.test(name)) ||
                    (v > 1 && v < 4 && /^(few|a? *little|poc[ao]|paucal)s?$/i.test(name)) ||
                    (v < 5 && /^(paucal|vario|alguno|cuanto)s?$/i.test(name)) ||
                    (v > 0 && /^(surplu|debit|profit|worth)s?$/i.test(name)) ||
                    (v < 0 && /^(deficit|lose?|de(bt|uda?)|credito?)s?$/i.test(name))
                  : false)
              ) {
                value = val;
                break;
              }
            } catch {}
          }
        if (icu && value === undefined) value = instructions.find(({ name }) => name === "other")?.val;
        if (typeof v === "number" || (icu && options.offset)) {
          if (options.offset) v -= options.offset;
          if (options.scale) v *= options.scale;
          if (action.match(/\bint/i)) v = Math.floor(v);
          if (
            (/^(currenc[yi]e?|cashe?|dinero|bill|money|price|coin|monto)s?$/im.test(action) &&
              ((options.style = "currency"), (options.currency ??= "USD"))) ||
            (/^(p[eo]rcent.*|rati?[eo]|taxe?)s?$/im.test(action) && (options.style = "percent")) ||
            (/^(n.m(ero|ber)|digit|decimal|c.(pher|fra)|quantit[iy]e?|cantidad)s?$/im.test(action) && (options.style = "decimal"))
          )
            v = format.number(v, options, locale);
        }
        value?.includes("{") && (value = injectVariables(value as T, variables, { ...options, [KEEP_ESCAPES]: true }));
        break;
      }
    }
    value = value?.replace(/(?<!`)#/g, () => escapeValue(v)) ?? escapeValue(v);
    content = content.replaceAll(target, () => String(value)) as T;
  }
  if ((formatOptions as Record<symbol, unknown> | undefined)?.[KEEP_ESCAPES]) return content as Content<T>;
  return unescapeContent(content) as Content<T>;
}

export { injectVariables as inject };

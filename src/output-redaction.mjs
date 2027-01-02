import { createHmac, randomBytes } from "node:crypto";

const REDACTED = "[REDACTED]";
const DEFAULT_MAX_TEXT_BYTES = 4 * 1024 * 1024;
const PLACEHOLDER_RE = /^\[REDACTED(?:_[A-Z0-9_]+)?\]$/i;
const SAFE_LITERAL_RE = /^(?:null|undefined|true|false|none|nil|nan|void|this|self|super|await|async|new|typeof|keyof|readonly|function|class|return|throw|yield|import|export|default|string|number|boolean|object|any|unknown|never|symbol|bigint|int|float|bool|str|bytes|dict|list|tuple|\[REDACTED(?:_[A-Z0-9_]+)?\])$/i;
const NON_SECRET_TOKEN_FIELD = /(?:^|[_.-])(?:next[_-]?page|prev[_-]?page|page|cancel|cancellation|continuation|cursor|resume|sync|max|min|input|output|prompt|total|completion|cache|cached|reasoning|thinking|ast|lex|lexer|parse|parser|syntax|next|prev|current|first|last|expected|peek)[_.-]?token$/i;
const SENSITIVE_FIELD = /(?:api[_-]?key|access[_-]?key|secret[_-]?access[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|client[_-]?secret|service[_-]?role[_-]?key|anon[_-]?key|secret|password|passwd|authorization|private[_-]?key|credential|csrf[_-]?token|webhook[_-]?secret|signing[_-]?secret)$/i;
const AMBIGUOUS_SECRET_LABEL = /^(?:token|secret|credential)$/i;
const DOTTED_IDENTIFIER_RE = /^(?:[A-Za-z_$][A-Za-z_$]*\??\.)+[A-Za-z_$][A-Za-z_$]*$/;
const PURE_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z_]*$/;
const CODE_CALL_RE = /^[A-Za-z_$][A-Za-z0-9_$.]*\(/;
const PUNCTUATION_ONLY_RE = /^[\s.,;:!?()[\]{}<>/\\|+=*&^%$#@~`-]+$/;

const PRIVATE_KEY_PATTERN = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g;
const URI_CREDENTIAL_PATTERN = /(\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|https?):\/\/)([^/\s:@"'`<>]+:[^/\s@"'`<>]+)(@[^\s"'`<>]+)/gi;
const AUTH_FIELD = /^(?:proxy-)?authorization$/i;
const AUTH_SCHEME_PATTERN = /\b(?:Bearer|Basic)[ \t]+([A-Za-z0-9._~+/-]+=*)/gi;
// An escaped newline ends with an "n", so word-boundary matching misses the next header.
const WIRE_AUTH_HEADER = /((?:\\r)?\\n[ \t]*)(?:proxy-)?authorization[ \t]*:[^\\'"\r\n]*(?=(?:\\r)?\\n|[\r\n]|['"](?:[\s,;.)\]}]|$)|$)/gi;
const AUTH_LINE = /^([ \t]*(?:proxy-)?authorization[ \t]*:[ \t]*)([a-z][\w.-]*[ \t]+(?:\[REDACTED(?:_[A-Z0-9_]+)?\]|[a-z0-9._~+/-])[^\r\n]*)?$/gim;
// A leading `Scheme <token>` inside an Authorization line value. Deterministic redaction
// (outbound proxy) keys the placeholder by the secret so a header and a bare copy of the
// same secret share one tag; the default redactor emits the plain [REDACTED] marker.
const AUTH_LINE_SCHEME = /^(?:Bearer|Basic)[ \t]+([A-Za-z0-9._~+/-]+=*)/i;
// A scheme followed only by an already-redacted placeholder: re-redacting such a line
// must not produce a second marker (for example `Authorization: [REDACTED] [REDACTED]`).
const AUTH_LINE_REDACTED_VALUE = /^(?:Bearer|Basic)[ \t]+(\[REDACTED(?:_[A-Z0-9_]+)?\])(?=$|[ \t])/i;
// Header value context, optionally after an opening quote (for example `"Authorization": "Bearer ..."`).
const AUTH_HEADER_VALUE_CONTEXT = /(?:authorization["']?[ \t]*[:=][ \t]*["'\x60]?)$/i;
// Ordinary English words that follow "Bearer" in documentation prose far more often
// than a real bearer credential. Real credentials are opaque tokens, not these words.
const BEARER_PROSE_WORDS = new Set([
  "token", "tokens", "auth", "authentication", "authorisation", "authorization",
  "header", "headers", "scheme", "schemes", "format", "formats",
  "credential", "credentials", "prefix", "value", "values", "string", "strings",
  "mode", "type", "flow", "example", "examples", "placeholder", "redacted",
  "usage", "support", "supported", "only", "required", "optional", "invalid",
  "missing", "expired", "based", "standard", "spec", "specification", "protocol",
  "compatible",
  "fix", "fixes", "bug", "bugs", "issue", "issues", "test", "tests", "check", "checks",
  "guard", "rule", "rules", "prose", "pattern", "patterns", "handling", "redaction",
  "parsing", "logic", "helper", "match", "matching", "case", "cases", "word", "words",
  "phrase", "phrases",
]);

function isBearerProseToken(token) {
  const bare = token.replace(/\.+$/, "");
  if (!/^[A-Za-z]+(?:-[A-Za-z]+)*$/.test(bare)) return false;
  return bare.split("-").every(part => BEARER_PROSE_WORDS.has(part.toLowerCase()));
}

const TOKEN_PATTERNS = [
  /\bsk-(?:proj|live|svcacct|admin|test|org|or-v1)-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-ant-api\d+-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[A-Za-z0-9_-]{35}\b/g,
  /\b(?:pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bhf_[A-Za-z0-9]{20,}\b/g,
  /\bgsk_[A-Za-z0-9]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];
const LABELLED_SECRET = /(["']?)(\b(?:[A-Za-z_][A-Za-z0-9_.-]*[_.-])?(?:api[_ -]?key|access[_ -]?(?:key|token)|secret[_ -]?access[_ -]?key|refresh[_ -]?token|id[_ -]?token|auth[_ -]?token|bearer[_ -]?token|session[_ -]?token|bot[_ -]?token|client[_ -]?secret|service[_ -]?role[_ -]?key|anon[_ -]?key|password|passwd|authorization|private[_ -]?key|csrf[_ -]?token|webhook[_ -]?secret|signing[_ -]?secret|shared[_ -]?secret|jwt[_ -]?secret|app[_ -]?secret|token|secret|credential)\b)\1(\s*(?::(?![:=])|=(?![=>]))\s*)(\[REDACTED(?:_[A-Z0-9_]+)?\]|"(?:\\[^\r\n]?|[^"\\\r\n])*"?|'(?:\\[^\r\n]?|[^'\\\r\n])*'?|[^\s,;}\]`"']+)/gi;

export function createSecretRedactor({ deterministic = false, hmacKey, maxTextBytes = DEFAULT_MAX_TEXT_BYTES } = {}) {
  const key = deterministic ? (hmacKey ?? randomBytes(32)) : null;

  function makePlaceholder(kind, secret, counter) {
    counter.count++;
    if (!deterministic || kind === "AUTH") return REDACTED;
    const tag = createHmac("sha256", key).update(kind).update("\0").update(secret).digest("hex").slice(0, 8);
    return `[REDACTED_${kind}_${tag}]`;
  }

  function redactTextInternal(value, counter) {
    if (typeof value !== "string") throw new Error("credential_redaction_failed");
    if (Buffer.byteLength(value, "utf8") > maxTextBytes) throw new Error("credential_redaction_failed");
    let result = value;
    result = result.replace(PRIVATE_KEY_PATTERN, match => makePlaceholder("PRIVATE_KEY", match, counter));
    result = result.replace(URI_CREDENTIAL_PATTERN, (match, scheme, creds, host) => {
      if (PLACEHOLDER_RE.test(creds)) return match;
      return scheme + makePlaceholder("SECRET", creds, counter) + host;
    });
    result = result.replace(WIRE_AUTH_HEADER, (match, newline) => newline + makePlaceholder("AUTH", match, counter));
    // Normalize whole `Authorization:` header lines before scheme-level matching so the
    // header value never leaks through as a `[REDACTED_KEY_<tag>]` fragment after the scheme.
    result = result.replace(AUTH_LINE, (match, prefix, value) => {
      if (!value) return makePlaceholder("AUTH", match, counter);
      const redacted = AUTH_LINE_REDACTED_VALUE.exec(value);
      // Already redacted by an earlier pass: keep the single marker instead of adding another.
      if (redacted) return prefix + redacted[1] + value.slice(redacted[0].length);
      if (deterministic) {
        const scheme = AUTH_LINE_SCHEME.exec(value);
        if (scheme) {
          // The deterministic outbound redactor keys placeholders by the secret itself so
          // `Authorization: Bearer <secret>` maps to the same tag as a bare copy of that
          // secret; anything after the token stays in place.
          return prefix + makePlaceholder("KEY", scheme[1], counter) + value.slice(scheme[0].length);
        }
      }
      return prefix + makePlaceholder("AUTH", value, counter);
    });
    result = result.replace(AUTH_SCHEME_PATTERN, (match, token, offset, source) => {
      const context = source.slice(Math.max(0, offset - 64), offset);
      if (/^bearer\b/i.test(match)) {
        // Inside an Authorization field value the scheme always introduces a credential,
        // even when the value happens to be a prose word (for example `Bearer token`).
        if (AUTH_HEADER_VALUE_CONTEXT.test(context)) return makePlaceholder("KEY", token, counter);
        // Elsewhere "Bearer" is usually an English scheme name ("Bearer token",
        // "Bearer authentication"); keep ordinary prose words intact.
        if (isBearerProseToken(token)) return match;
        return makePlaceholder("KEY", token, counter);
      }
      // Outside a header or quoted value, distinguish short English phrases from
      // unpadded Basic credentials. A Basic payload contains a user/password separator.
      if (!/(?:authorization["']?[ \t]*[:=][ \t]*|["'\x60])$/i.test(context)) {
        const word = /^([a-z]+(?:-[a-z]+)*|\d+[a-z]+)\.*$/i.exec(token)?.[1];
        if (word && (word.includes("-") || (word.length < 16 && !Buffer.from(word, "base64").includes(0x3a)))) return match;
      }
      return makePlaceholder("KEY", token, counter);
    });
    for (const pattern of TOKEN_PATTERNS) {
      result = result.replace(pattern, match => makePlaceholder("KEY", match, counter));
    }
    result = result.replace(LABELLED_SECRET, (match, labelQuote, label, sep, rawVal) => {
      if (NON_SECRET_TOKEN_FIELD.test(label)) return match;
      const prefix = labelQuote + label + labelQuote + sep;
      const startsDouble = rawVal.startsWith('"');
      const startsSingle = !startsDouble && rawVal.startsWith("'");
      const doubleQuoted = startsDouble && rawVal.length >= 2 && rawVal.endsWith('"');
      const singleQuoted = startsSingle && rawVal.length >= 2 && rawVal.endsWith("'");
      const unclosedQuote = (startsDouble && !doubleQuoted) || (startsSingle && !singleQuoted);
      const isQuoted = doubleQuoted || singleQuoted || unclosedQuote;
      const quote = doubleQuoted ? '"' : singleQuoted ? "'" : "";
      let inner = quote ? rawVal.slice(1, -1) : unclosedQuote ? rawVal.slice(1) : rawVal;
      let trailing = "";
      if (!isQuoted) {
        const punct = /[.!?:]+$/.exec(inner);
        if (punct) {
          trailing = punct[0];
          inner = inner.slice(0, -trailing.length);
        }
      }
      if (!inner || SAFE_LITERAL_RE.test(inner)) return match;
      const ambiguous = AMBIGUOUS_SECRET_LABEL.test(label);
      if (isQuoted) {
        if (ambiguous && (inner.length < 4 || PUNCTUATION_ONLY_RE.test(inner))) return match;
      } else {
        if (CODE_CALL_RE.test(inner) || DOTTED_IDENTIFIER_RE.test(inner)) return match;
        if (ambiguous && PURE_IDENTIFIER_RE.test(inner)) return match;
      }
      return prefix + quote + makePlaceholder(AUTH_FIELD.test(label) ? "AUTH" : "SECRET", inner, counter) + quote + trailing;
    });
    return result;
  }

  function redactValueInternal(value, counter, depth = 0) {
    if (depth > 64) throw new Error("credential_redaction_failed");
    if (typeof value === "string") return redactTextOrJsonInternal(value, counter, depth);
    if (Array.isArray(value)) return value.map(item => redactValueInternal(item, counter, depth + 1));
    if (!value || typeof value !== "object") return value;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new Error("credential_redaction_failed");
    return Object.fromEntries(Object.entries(value).map(([field, item]) => {
      if (SENSITIVE_FIELD.test(field) && !NON_SECRET_TOKEN_FIELD.test(field) && typeof item === "string" && item.trim() !== "" && !SAFE_LITERAL_RE.test(item.trim())) {
        return [field, makePlaceholder(AUTH_FIELD.test(field) ? "AUTH" : "SECRET", item, counter)];
      }
      return [field, redactValueInternal(item, counter, depth + 1)];
    }));
  }

  function redactTextOrJsonInternal(value, counter, depth = 0) {
    if (typeof value !== "string") throw new Error("credential_redaction_failed");
    if (Buffer.byteLength(value, "utf8") > maxTextBytes) throw new Error("credential_redaction_failed");
    const trimmed = value.trimStart();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      let parsed;
      try {
        parsed = JSON.parse(value);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // Non-JSON text that starts with "{" or "[" (for example "[2026-12-25] ..." or
        // truncated snippets) is still redacted safely as plain text.
        return redactTextInternal(value, counter);
      }
      if (parsed && typeof parsed === "object") {
        const before = counter.count;
        // Redaction failures must propagate; falling back would bypass structural checks.
        const redacted = redactValueInternal(parsed, counter, depth + 1);
        return counter.count === before ? value : JSON.stringify(redacted);
      }
    }
    return redactTextInternal(value, counter);
  }

  return {
    redactText(value) {
      const counter = { count: 0 };
      const text = redactTextInternal(value, counter);
      return { value: text, redactions: counter.count };
    },
    redactTextOrJson(value) {
      const counter = { count: 0 };
      const text = redactTextOrJsonInternal(value, counter, 0);
      return { value: text, redactions: counter.count };
    },
    redactValue(value) {
      const counter = { count: 0 };
      const redacted = redactValueInternal(value, counter, 0);
      return { value: redacted, redactions: counter.count };
    },
  };
}

const defaultMcpRedactor = createSecretRedactor({ deterministic: false });

export function redactMcpResponse(result) {
  if (!result || typeof result !== "object" || !Array.isArray(result.content)) throw new Error("credential_redaction_failed");
  const content = result.content.map(item => {
    if (!item || typeof item !== "object") throw new Error("credential_redaction_failed");
    if (item.type === "text" && typeof item.text === "string") {
      return { ...item, text: defaultMcpRedactor.redactTextOrJson(item.text).value };
    }
    if ((item.type === "image" || item.type === "audio") && typeof item.data === "string" && typeof item.mimeType === "string") {
      return { ...item };
    }
    if (item.type === "resource" && item.resource && typeof item.resource === "object" && typeof item.resource.uri === "string") {
      const resource = { ...item.resource };
      if (typeof resource.text === "string") resource.text = defaultMcpRedactor.redactTextOrJson(resource.text).value;
      return { ...item, resource };
    }
    throw new Error("credential_redaction_failed");
  });
  const safe = { ...result, content };
  if (Object.hasOwn(result, "structuredContent")) safe.structuredContent = defaultMcpRedactor.redactValue(result.structuredContent).value;
  return safe;
}

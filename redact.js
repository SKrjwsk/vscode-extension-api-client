const { domainToASCII } = require('url');

const MIN_SECRET_LENGTH = 4;
const MASKED_HEADERS = new Set(['set-cookie', 'authorization', 'proxy-authorization']);
const REGEX_SYNTAX = /[.*+?^${}()|[\]\\]/g;

/**
 * The ways a secret value can reappear in a response or an error: as is, URL-encoded, base64,
 * JSON-escaped, and as a host name label (punycode). Matching ignores case, because a URL parser
 * lowercases the host and error messages repeat it that way.
 */
function spellingsOf(value) {
  const spellings = [
    value,
    encodeURIComponent(value),
    Buffer.from(value, 'utf8').toString('base64'),
    JSON.stringify(value).slice(1, -1),
    domainToASCII(value),
  ];
  return [...new Set(spellings)].filter((spelling) => spelling.length >= MIN_SECRET_LENGTH);
}

/** Replaces every spelling of every secret value in `text` with its `{{name}}` placeholder. */
function redactText(text, secrets) {
  const replacements = [];
  for (const [name, value] of Object.entries(secrets)) {
    if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH) {
      continue;
    }
    for (const spelling of spellingsOf(value)) {
      replacements.push({ spelling, placeholder: `{{${name}}}` });
    }
  }

  let redacted = text;
  for (const { spelling, placeholder } of replacements.sort((a, b) => b.spelling.length - a.spelling.length)) {
    redacted = redacted.replace(new RegExp(spelling.replace(REGEX_SYNTAX, '\\$&'), 'gi'), () => placeholder);
  }
  return redacted;
}

/** Response headers as `[name, value]` pairs with credentials masked and secret values replaced. */
function redactHeaderPairs(pairs, secrets) {
  return pairs.map(([name, value]) => [name, MASKED_HEADERS.has(name.toLowerCase()) ? '***' : redactText(value, secrets)]);
}

module.exports = { redactText, redactHeaderPairs };
